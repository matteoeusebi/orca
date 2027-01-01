#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { relayRules } from './relay-policy.mjs'

const [file, base, dir] = process.argv.slice(2)
if (!file || !dir || !/^sha256:[a-f0-9]{64}$/.test(base)) {
  throw new Error(
    'Pass policy.json, a reviewed local Node 24 image ID and a new private build directory.'
  )
}
const raw = readFileSync(file)
const policy = JSON.parse(raw)
const rules = relayRules(policy)
if (!rules.size) {
  throw new Error('Empty destination list. No relay prepared.')
}
const digest = createHash('sha256').update(raw).digest('hex')
mkdirSync(dir, { mode: 0o700 })
const put = (name, data, mode = 0o600) => writeFileSync(join(dir, name), data, { flag: 'wx', mode })
put('policy.json', raw)
for (const name of ['relay-policy.mjs', 'worker-relay.mjs']) {
  put(name, readFileSync(new URL(name, import.meta.url)))
}
put('check', '#!/bin/sh\nexec /usr/local/bin/node /opt/orca/worker-relay.mjs "$@"\n', 0o755)
put(
  'Dockerfile',
  `FROM ${base}
LABEL orca.worker.project="${policy.project}"
USER node
WORKDIR /opt/orca
COPY --chown=node:node relay-policy.mjs worker-relay.mjs policy.json ./
COPY --chown=node:node check /usr/local/bin/orca-egress-check
ENTRYPOINT ["/usr/local/bin/orca-egress-check"]
CMD ["--serve"]
HEALTHCHECK --interval=10s --timeout=4s --retries=2 CMD ["/usr/local/bin/orca-egress-check","--policy-sha256","${digest}"]
`
)
console.log(
  JSON.stringify({
    project: policy.project,
    policySha256: digest,
    workerIp: policy.workerIp,
    relayIp: policy.insideIp
  })
)
