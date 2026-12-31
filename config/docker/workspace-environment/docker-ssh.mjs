#!/usr/bin/env node
import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { connectDockerHost, log, run, saveConfig } from './docker-host.mjs'
import { ensureIdentity, forgetHostKey, probeSsh, trustHostKey } from './ssh-access.mjs'

const HERE = import.meta.dirname
const REPO_ROOT = join(HERE, '..', '..', '..')
const BASE_IMAGE = 'orca-workspace-env:base'
const AUTH_IMAGE = 'orca-workspace-env:authenticated'
const AUTH_CONTAINER = 'orca-workspace-env-auth'
const PROJECT_ROOT = '/home/node/orca'
const INSTANCE_LABEL = 'orca.workspace-env.instance'
const ENTRYPOINT = '["/usr/local/bin/orca-workspace-entrypoint"]'
const AGENTS = [
  { name: 'Claude', login: 'claude auth login', status: 'claude auth status' },
  { name: 'Codex', login: 'codex login --device-auth', status: 'codex login status' }
]

function containerName(instanceId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(instanceId ?? '')) {
    throw new Error('Missing or invalid Orca VM instance id.')
  }
  return `orca-workspace-${instanceId}`
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function inspect(host, name) {
  const found = host.docker(['container', 'inspect', name], { allowFailure: true })
  if (found.code !== 0) {
    if (/no such container/i.test(found.stderr)) {
      return null
    }
    throw new Error(`Could not inspect ${name}: ${found.stderr}`)
  }
  const [container] = JSON.parse(found.stdout)
  if (!container.Config.Labels?.[INSTANCE_LABEL]) {
    throw new Error(`Refusing to touch ${name}: this recipe did not create it.`)
  }
  return container
}

function publishedPort(container) {
  return Number(container.HostConfig.PortBindings['22/tcp'][0].HostPort)
}

function build(host) {
  const repo = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const git = (...args) => run('git', ['-C', REPO_ROOT, ...args]).stdout
  const url = new URL(process.env.ORCA_DOCKER_SSH_REPO_URL || git('remote', 'get-url', 'origin'))
  url.username = ''
  url.password = ''
  const ref = process.env.ORCA_DOCKER_SSH_REPO_REF || 'main'
  const head = git('ls-remote', url.href, `refs/heads/${ref}`).split(/\s/)[0]
  if (!head) {
    throw new Error(`Branch ${ref} not found on ${url.href}`)
  }
  const buildArgs = {
    PNPM_VERSION: repo.packageManager.match(/^pnpm@([^+]+)/)[1],
    BUN_VERSION: readFileSync(join(REPO_ROOT, 'config', '.bun-version'), 'utf8').trim(),
    REPO_URL: url.href,
    REPO_REF: ref,
    REPO_HEAD: head
  }
  const result = host.docker(
    [
      'build',
      '--progress=plain',
      '-t',
      BASE_IMAGE,
      ...Object.entries(buildArgs).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]),
      '-'
    ],
    { input: readFileSync(join(HERE, 'Dockerfile'), 'utf8'), allowFailure: true }
  )
  log(result.stderr.slice(-6000))
  if (result.code !== 0) {
    throw new Error(`Image build failed (exit ${result.code}).`)
  }
  log(`Built ${BASE_IMAGE}. Next: docker-ssh.mjs auth`)
}

/** Interactive. sshd never runs here, so no host key reaches the committed image. */
function auth(host) {
  host.docker(['rm', '-f', AUTH_CONTAINER], { allowFailure: true })
  host.docker([
    'run',
    '-d',
    '--name',
    AUTH_CONTAINER,
    '--entrypoint',
    'sleep',
    BASE_IMAGE,
    'infinity'
  ])
  try {
    for (const agent of AGENTS) {
      log(`Sign in to ${agent.name}:`)
      host.docker(['exec', '-it', '-u', 'node', AUTH_CONTAINER, 'bash', '-lc', agent.login], {
        inherit: true,
        tty: true
      })
      const status = ['exec', '-u', 'node', AUTH_CONTAINER, 'bash', '-lc', agent.status]
      if (host.docker(status, { allowFailure: true }).code !== 0) {
        throw new Error(`${agent.name} is not signed in; nothing was saved.`)
      }
    }
    host.docker([
      'commit',
      '--change',
      `ENTRYPOINT ${ENTRYPOINT}`,
      '--change',
      'CMD []',
      AUTH_CONTAINER,
      AUTH_IMAGE
    ])
    log(`Saved ${AUTH_IMAGE}. It holds your agent sign-ins: never push it to a registry.`)
  } finally {
    host.docker(['rm', '-f', AUTH_CONTAINER], { allowFailure: true })
  }
}

function startContainer(host, name, instanceId, publicKey) {
  const image = process.env.ORCA_DOCKER_SSH_IMAGE || AUTH_IMAGE
  if (host.docker(['image', 'inspect', image], { allowFailure: true }).code !== 0) {
    throw new Error(
      `Image ${image} is missing. Run docker-ssh.mjs build, then docker-ssh.mjs auth.`
    )
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    // Fixed at creation and below the ephemeral range, so it survives stop/start and reboots.
    const port = randomInt(20000, 30000)
    const started = host.docker(
      [
        'run',
        '-d',
        '--init',
        '--name',
        name,
        '--label',
        `${INSTANCE_LABEL}=${instanceId}`,
        '--restart',
        'unless-stopped',
        '-p',
        `127.0.0.1:${port}:22`,
        '--shm-size',
        '1g',
        '--memory',
        host.limits.memory,
        '--cpus',
        host.limits.cpus,
        '--pids-limit',
        '8192',
        '-e',
        `ORCA_SSH_PUBLIC_KEY=${publicKey}`,
        image
      ],
      { allowFailure: true }
    )
    if (started.code === 0) {
      return
    }
    host.docker(['rm', '-f', name], { allowFailure: true })
    if (!/port is already allocated|address already in use/i.test(started.stderr)) {
      throw new Error(`Could not start ${name}: ${started.stderr}`)
    }
  }
  throw new Error('No free port found for the container.')
}

function githubToken(host) {
  const fromEnv = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (fromEnv) {
    return fromEnv
  }
  const args = ['auth', 'token', '--hostname', 'github.com']
  const local = run('gh', args, { allowFailure: true })
  return (
    local.stdout || (host.sshHost ? host.onHost('gh', args, { allowFailure: true }).stdout : '')
  )
}

function configureGit(host, name) {
  const asNode = (args, options) =>
    host.docker(['exec', '-i', '-u', 'node', name, ...args], options)
  for (const key of ['user.name', 'user.email']) {
    const value = run('git', ['-C', REPO_ROOT, 'config', key], { allowFailure: true }).stdout
    if (value) {
      asNode(['git', 'config', '--global', key, value])
    }
  }
  const token = githubToken(host)
  if (!token) {
    return false
  }
  asNode(['gh', 'auth', 'login', '--hostname', 'github.com', '--with-token'], { input: token })
  asNode(['gh', 'auth', 'setup-git'])
  return true
}

/** Waits for sshd, trusts the key read through Docker, and returns the recipe result. */
function connect(host, name, { identityFile }) {
  let hostKey = ''
  for (let attempt = 0; attempt < 30 && !hostKey; attempt += 1) {
    const read = host.docker(['exec', name, 'cat', '/etc/ssh/ssh_host_ed25519_key.pub'], {
      allowFailure: true
    })
    hostKey = read.code === 0 ? read.stdout.split(/\s+/).slice(0, 2).join(' ') : ''
    if (!hostKey) {
      sleep(500)
    }
  }
  if (!hostKey) {
    throw new Error(`${name} did not start: ${host.docker(['logs', '--tail', '20', name]).stderr}`)
  }
  const port = publishedPort(inspect(host, name))
  trustHostKey(port, hostKey)
  const jumpHost = host.sshHost || undefined
  let probe
  for (let attempt = 0; attempt < 10; attempt += 1) {
    probe = probeSsh({ port, identityFile, jumpHost })
    if (probe.code === 0) {
      break
    }
    sleep(500)
  }
  if (probe.code !== 0) {
    throw new Error(`SSH to ${name} failed: ${probe.stderr}`)
  }
  return {
    schemaVersion: 1,
    connection: {
      type: 'ssh',
      projectRoot: PROJECT_ROOT,
      target: {
        label: name,
        host: '127.0.0.1',
        port,
        username: 'node',
        identityFile,
        identitiesOnly: true,
        ...(jumpHost ? { jumpHost } : {})
      }
    },
    userData: { provider: 'docker-ssh', resourceId: name, port, hostKey }
  }
}

function create(host) {
  const instanceId = process.env.ORCA_VM_INSTANCE_ID
  const name = containerName(instanceId)
  const identity = ensureIdentity()
  // A retry reuses its container, which may already hold work.
  if (inspect(host, name)) {
    return resume(host, name)
  }
  startContainer(host, name, instanceId, identity.publicKey)
  try {
    const result = connect(host, name, identity)
    if (!configureGit(host, name)) {
      throw new Error('No GitHub token: run gh auth login, or set GH_TOKEN.')
    }
    host.docker([
      'exec',
      '-u',
      'node',
      '-w',
      PROJECT_ROOT,
      name,
      'git',
      'pull',
      '--quiet',
      '--ff-only'
    ])
    return result
  } catch (error) {
    host.docker(['rm', '-f', '-v', name], { allowFailure: true })
    throw error
  }
}

function resume(host, name) {
  if (!inspect(host, name)) {
    throw new Error(`${name} no longer exists.`)
  }
  host.docker(['start', name])
  const result = connect(host, name, ensureIdentity())
  if (!configureGit(host, name)) {
    log('No GitHub token found; the workspace keeps its previous one.')
  }
  return result
}

/** A failed create leaves no recipe result, so the endpoint comes from the container itself. */
function destroy(host, name) {
  const container = inspect(host, name)
  if (!container) {
    return
  }
  // docker cp also reads stopped containers; the key is plain text inside its tar stream.
  const archive = host.docker(['cp', `${name}:/etc/ssh/ssh_host_ed25519_key.pub`, '-'], {
    allowFailure: true
  })
  const hostKey = archive.stdout.match(/ssh-ed25519 [A-Za-z0-9+/=]+/)?.[0]
  host.docker(['rm', '-f', '-v', name])
  if (hostKey) {
    forgetHostKey(publishedPort(container), hostKey)
  }
}

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { daemon: { type: 'string' }, 'ssh-host': { type: 'string' } }
  })
  const command = positionals[0]
  if (command === 'configure') {
    if (!values.daemon) {
      throw new Error('configure needs --daemon <name>, as printed by docker info on that host.')
    }
    saveConfig({
      daemon: values.daemon,
      ...(values['ssh-host'] ? { sshHost: values['ssh-host'] } : {})
    })
    connectDockerHost()
    return
  }
  const setup = { build, auth }[command]
  if (setup) {
    setup(connectDockerHost())
    return
  }
  if (command === 'create') {
    console.log(JSON.stringify(create(connectDockerHost())))
    return
  }
  if (!['suspend', 'resume', 'destroy'].includes(command)) {
    throw new Error('Usage: docker-ssh.mjs configure|build|auth|create|suspend|resume|destroy')
  }
  const payload = JSON.parse(readFileSync(0, 'utf8'))
  const name = payload.recipeResult?.userData?.resourceId ?? containerName(payload.instanceId)
  const host = connectDockerHost()
  if (command === 'suspend') {
    if (!inspect(host, name)) {
      throw new Error(`${name} no longer exists.`)
    }
    host.docker(['stop', name])
  } else if (command === 'resume') {
    console.log(JSON.stringify(resume(host, name)))
  } else {
    destroy(host, name)
  }
}

try {
  main()
} catch (error) {
  log(error.message)
  process.exitCode = 1
}
