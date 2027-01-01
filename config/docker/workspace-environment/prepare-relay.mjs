#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectDockerHost } from './docker-host.mjs'
import { relayRules } from './relay-policy.mjs'

const [file, base, dir] = process.argv.slice(2)
if (!file || !dir || !/^sha256:[a-f0-9]{64}$/.test(base)) {
  throw new Error(
    'Pass policy.json, a reviewed local Node 24 image ID and a new private staging directory.'
  )
}
const raw = readFileSync(file)
const policy = JSON.parse(raw)
if (!relayRules(policy).size) {
  throw new Error('Empty destination list. No relay prepared.')
}
const digest = createHash('sha256').update(raw).digest('hex')
const { docker } = connectDockerHost({ rootless: true })
const [image] = JSON.parse(docker(['image', 'inspect', base]).stdout)
if (
  image.Id !== base ||
  image.Config.Volumes ||
  image.RepoTags?.some((tag) => tag.endsWith(':authenticated'))
) {
  throw new Error('Expected the reviewed local base without volumes.')
}
mkdirSync(dir, { mode: 0o700 })
// A never-started container avoids registry resolution by the Dockerfile frontend.
const container = docker([
  'create',
  '--pull=never',
  '--network=none',
  '--user',
  'node',
  '--label',
  `orca.worker.project=${policy.project}`,
  '--label',
  `orca.worker.ingress=${policy.ingressIp}`,
  '--label',
  'orca.worker.policy=exclusive-ip-v1',
  '--health-cmd',
  `/usr/local/bin/orca-egress-check --policy-sha256 ${digest}`,
  '--health-interval=10s',
  '--health-timeout=4s',
  '--health-retries=2',
  '--entrypoint',
  '/usr/local/bin/orca-egress-check',
  base,
  '--serve'
]).stdout
try {
  function put(name, data, mode = 0o444) {
    const path = join(dir, name)
    writeFileSync(path, data, { flag: 'wx' })
    chmodSync(path, mode)
    docker(['cp', path, `${container}:/usr/local/bin/${name}`])
  }
  put('policy.json', raw)
  for (const name of ['relay-policy.mjs', 'worker-relay.mjs']) {
    put(name, readFileSync(new URL(name, import.meta.url)))
  }
  put(
    'orca-egress-check',
    '#!/bin/sh\nexec /usr/local/bin/node /usr/local/bin/worker-relay.mjs "$@"\n',
    0o555
  )
  const relayImageId = docker(['commit', container]).stdout
  console.log(
    JSON.stringify({
      project: policy.project,
      policySha256: digest,
      workerIp: policy.workerIp,
      relayIp: policy.insideIp,
      ingressIp: policy.ingressIp,
      outsideIp: policy.outsideIp,
      relayImageId
    })
  )
} finally {
  docker(['rm', container])
}
