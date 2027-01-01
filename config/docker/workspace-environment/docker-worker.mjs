#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { CONFIG_DIR, connectDockerHost, log, run } from './docker-host.mjs'
import {
  inspectInputs,
  verifyOperation,
  projectSettings,
  requireApproval
} from './worker-project.mjs'
import { egressBlocker, requireNetwork } from './worker-network.mjs'
import { APPROVAL, withWorkerSlot } from './worker-slot.mjs'
import {
  recordPairing,
  resumeWorker,
  verifyPairing,
  requireWorkerPolicy
} from './worker-pairing.mjs'
import { prepareRecovery } from './worker-recovery.mjs'

const ROOT = '/home/node/project'
const DIR = join(CONFIG_DIR, 'workers')
const LABEL = 'orca.worker.instance'
const cli = process.env.ORCA_CLI_COMMAND

function orca(args, input) {
  const result = run(cli, [...args, '--json'], { input, allowFailure: true })
  if (args[1] === 'worker-start' && result.stdout) {
    const receipt = JSON.parse(result.stdout).result
    if (receipt?.dispatchId) {
      process.exitCode = result.code
      return receipt
    }
  }
  if (result.code !== 0) {
    if (input) {
      throw new Error(
        'Pairing failed. Use an Orca CLI supporting environment add --pairing-code -.'
      )
    }
    throw new Error(result.stdout || result.stderr || 'Orca command failed.')
  }
  return JSON.parse(result.stdout).result
}

function withFile(path, mode, action) {
  const fd = openSync(path, mode, 0o600)
  try {
    return action(fd)
  } finally {
    closeSync(fd)
  }
}

function inspectImage(docker, config) {
  const tag = config.image ?? 'worker-base'
  if (!['worker-base', 'base'].includes(tag)) {
    throw new Error('Unsupported worker image.')
  }
  const [image] = JSON.parse(docker(['image', 'inspect', `orca-workspace-env:${tag}`]).stdout)
  if (
    image.Id !== config.baseId ||
    image.Config.Volumes ||
    image.RepoTags.some((tag) => tag.endsWith(':authenticated'))
  ) {
    throw new Error('Expected the pinned, unauthenticated base without volumes.')
  }
  return image.Id
}

function create(docker, project, recovery) {
  const settings = projectSettings(DIR, project)
  const { config, limits, policy } = settings
  requireApproval(DIR, settings, cli)
  const branch = recovery?.branch ?? settings.branch
  if (typeof branch !== 'string' || !/^[\w][\w./-]*$/.test(branch)) {
    throw new Error('Invalid branch.')
  }
  const bundle = recovery?.bundle ?? join(DIR, `${project}.bundle`)
  const runtime = join(DIR, 'orcad.tar')
  if (!existsSync(bundle) || !existsSync(runtime)) {
    throw new Error('Missing approved bundle or orcad.tar.')
  }
  if (
    policy &&
    recovery &&
    (recovery.runtimeHash !== policy.runtimeSha256 ||
      (!recovery.bundle && recovery.bundleHash !== policy.bundleSha256))
  ) {
    throw new Error('Recovery inputs conflict with project approval.')
  }
  const imageId = inspectImage(docker, config)
  const network = requireNetwork(docker, settings)
  const id = randomUUID()
  const name = `orca-worker-${id}`
  const dir = join(DIR, id)
  mkdirSync(dir, { mode: 0o700 })
  log(`Worker ${id} for ${project}`)
  const container = docker([
    'create',
    '--name',
    name,
    '--label',
    `${LABEL}=${id}`,
    ...(recovery ? ['--label', recovery.label] : []),
    ...(policy ? ['--label', `${APPROVAL}=${settings.fingerprint}`] : []),
    '--pull=never',
    '--init',
    '--user',
    'node',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--memory=${limits.memoryGiB}g`,
    `--memory-swap=${limits.memoryGiB}g`,
    `--cpus=${limits.cpus}`,
    `--pids-limit=${limits.pids}`,
    '--log-driver=none',
    '--tmpfs',
    `/home/node:rw,exec,nosuid,nodev,size=${limits.homeMiB}m,uid=1000,gid=1000,mode=700`,
    '--tmpfs',
    `/tmp:rw,exec,nosuid,nodev,size=${limits.tmpMiB}m,mode=1777`,
    '--shm-size=64m',
    ...network.args,
    '-e',
    'ORCA_BACKGROUND_LAUNCH=1',
    ...(policy?.agent === 'codex'
      ? ['-e', 'ORCA_DOCKER_WORKER_CODEX_SANDBOX=workspace-write']
      : []),
    ...(policy?.agent === 'claude'
      ? ['-e', 'ORCA_DOCKER_WORKER_CLAUDE_PERMISSIONS=delivery-only']
      : []),
    '-e',
    'ORCA_USER_DATA=/home/node/.orca',
    '--entrypoint',
    'sh',
    imageId,
    '-ec',
    `umask 077
    while [ ! -s port ]; do sleep 0.2; done
    exec node runtime/slot/orcad.js --bind 0.0.0.0 --refuse-public --port 6768 --pairing-address "127.0.0.1:$(cat port)" --project-root ${ROOT} --recipe-json >ready 2>startup.log`
  ]).stdout
  let environment
  try {
    writeFileSync(join(dir, 'container'), container)
    writeFileSync(join(dir, 'project'), project)
    docker(['start', container])
    const checkNetwork = () => {
      const [info] = JSON.parse(docker(['container', 'inspect', container]).stdout)
      if (info.Id !== container || requireNetwork(docker, settings, info).port !== network.port) {
        throw new Error('Project relay changed during startup.')
      }
    }
    checkNetwork()
    const exec = (args, options) => docker(['exec', '-i', container, ...args], options)
    exec([
      'sh',
      '-ec',
      `
      test "$(cat /sys/fs/cgroup/memory.max)" = ${limits.memoryGiB * 1024 ** 3}
      test "$(cat /sys/fs/cgroup/cpu.max)" = "${limits.cpus * 100000} 100000"
      test "$(cat /sys/fs/cgroup/pids.max)" = ${limits.pids}
      test "$(ls /sys/class/net | wc -l)" = 2
      test -d /sys/class/net/lo
      awk '$2 == "00000000" { exit 1 }' /proc/net/route
      mkdir runtime
    `
    ])
    withFile(bundle, 'r', (inputFd) => exec(['sh', '-ec', 'cat > source.bundle'], { inputFd }))
    withFile(runtime, 'r', (inputFd) => exec(['sh', '-ec', 'cat > release.tar'], { inputFd }))
    const hashes = exec(['sha256sum', '--check', '--strict', '-'], {
      input: `${recovery?.runtimeHash ?? policy.runtimeSha256}  release.tar\n${recovery?.bundleHash ?? policy.bundleSha256}  source.bundle\n`,
      allowFailure: true
    })
    if (hashes.code !== 0) {
      throw new Error('Runtime or bundle digest mismatch.')
    }
    if (
      exec(
        [
          'sh',
          '-ec',
          'tar -xf release.tar -C runtime && test -s runtime/slot/orcad.js && rm release.tar'
        ],
        { allowFailure: true }
      ).code !== 0
    ) {
      throw new Error('Invalid runtime archive.')
    }
    exec(['git', 'init', ROOT])
    const git = (...args) => exec(['git', '-C', ROOT, ...args])
    if (
      exec(['git', '-C', ROOT, 'bundle', 'verify', '../source.bundle'], { allowFailure: true })
        .code !== 0
    ) {
      throw new Error('Invalid or incomplete Git bundle.')
    }
    git('remote', 'add', 'origin', '/home/node/source.bundle')
    git('fetch', '--tags', '--update-head-ok', 'origin', 'refs/heads/*:refs/heads/*')
    git('fsck', '--strict')
    git('show-ref', '--verify', `refs/heads/${branch}`)
    git('checkout', '--force', branch)
    git('branch', '--set-upstream-to', `origin/${branch}`, branch)
    checkNetwork()
    exec(['sh', '-ec', 'cat >port'], { input: network.port })
    const ready = exec([
      'sh',
      '-ec',
      "timeout 30 sh -c 'until [ -s ready ]; do sleep 0.2; done'; cat ready; rm ready"
    ])
    let pairingCode
    try {
      pairingCode = JSON.parse(ready.stdout).pairingCode
    } catch {
      throw new Error('Invalid runtime readiness response.')
    }
    if (!pairingCode) {
      throw new Error('Runtime did not offer pairing.')
    }
    environment = orca(['environment', 'add', '--name', name, '--pairing-code', '-'], pairingCode)
      .environment.id
    writeFileSync(join(dir, 'environment'), environment)
    const { repo } = orca(['repo', 'add', '--environment', environment, '--path', ROOT])
    writeFileSync(join(dir, 'repo'), repo.id)
    recordPairing(orca, dir, environment, network.port)
    return { id, project, container, environment, repo: repo.id, branch }
  } catch (error) {
    try {
      if (environment) {
        orca(['environment', 'rm', '--environment', environment])
      }
    } finally {
      docker(['rm', '-f', container])
    }
    throw error
  }
}

function operate(docker, command, id, values) {
  if (!/^[a-f0-9-]{36}$/.test(id)) {
    throw new Error('Expected worker UUID.')
  }
  const dir = join(DIR, id)
  const lock = join(dir, 'busy')
  mkdirSync(lock)
  try {
    return operateLocked(docker, command, id, values, dir)
  } finally {
    rmdirSync(lock)
  }
}

function verifyWorkerNetwork(docker, info, read, command, agent) {
  const approval = info.Config.Labels[APPROVAL]
  if (approval !== undefined) {
    const settings = verifyOperation(DIR, read('project'), cli, command, agent, approval)
    if (command === 'start' || command === 'resume') {
      return requireNetwork(docker, settings, info)
    }
  } else if (command === 'start' || command === 'resume') {
    throw new Error('Cannot start or resume a worker without verified network isolation.')
  }
}

function inspectWorker(docker, command, id, container) {
  const [info] = JSON.parse(docker(['container', 'inspect', container]).stdout)
  if (
    info.Id !== container ||
    info.Config.Labels?.[LABEL] !== id ||
    info.Name !== `/orca-worker-${id}`
  ) {
    throw new Error('Worker ownership mismatch.')
  }
  const expected = command === 'recover' ? 'exited' : command === 'resume' ? 'paused' : 'running'
  if (info.State.Status !== expected) {
    if (info.State.Status === 'exited') {
      throw new Error(
        'Exited worker lost its tmpfs. Use recover with verified inputs, never restart it.'
      )
    }
    throw new Error(`Expected worker state ${expected}, found ${info.State.Status}.`)
  }
  return info
}

function operateLocked(docker, command, id, values, dir) {
  const read = (key) => readFileSync(join(dir, key), 'utf8')
  const container = read('container')
  const info = inspectWorker(docker, command, id, container)
  const environment = read('environment')
  const probe =
    command === 'check-sandbox' ? 'codex' : command === 'check-claude' ? 'claude' : undefined
  const agent = probe ?? values.agent
  const network = verifyWorkerNetwork(docker, info, read, probe ? 'start' : command, agent)
  if (command === 'suspend') {
    docker(['pause', container])
    return { id, command }
  }
  const saved = orca(['environment', 'show', '--environment', environment]).environment
  if (saved.id !== environment || saved.name !== `orca-worker-${id}`) {
    throw new Error('Pairing ownership mismatch.')
  }
  if (network) {
    const runtime = verifyPairing(dir, saved, network.port)
    if (probe || command === 'start') {
      requireWorkerPolicy(docker, orca, container, environment, runtime, agent)
      if (probe) {
        return { id, command }
      }
    }
    if (command === 'resume') {
      resumeWorker(docker, orca, container, environment, runtime)
      return { id, command }
    }
  }
  if (command === 'recover') {
    if (values.from || values.task || values.agent) {
      throw new Error('Recovery cannot start tasks.')
    }
    const recovery = prepareRecovery({ docker, orca, id, dir, values })
    const replacement = create(docker, recovery.project, recovery)
    writeFileSync(join(dir, 'replacement'), replacement.id, { flag: 'wx' })
    return { ...replacement, replaces: id, loginRequired: true }
  }
  if (command === 'start') {
    const { task, from } = values
    if (!['codex', 'claude'].includes(agent) || !task || !from) {
      throw new Error('Pass --agent codex|claude --task <id> --from <handle>.')
    }
    const status = agent === 'codex' ? ['codex', 'login', 'status'] : ['claude', 'auth', 'status']
    if (docker(['exec', container, ...status], { allowFailure: true }).code !== 0) {
      throw new Error('Sign in with a dedicated worker account first.')
    }
    const [current] = JSON.parse(docker(['container', 'inspect', container]).stdout)
    if (current.Id !== container || current.State.Status !== 'running') {
      throw new Error('Worker changed before launch.')
    }
    verifyWorkerNetwork(docker, current, read, command, agent)
    writeFileSync(join(dir, 'task'), task, { flag: 'wx' })
    const receipt = orca([
      'orchestration',
      'worker-start',
      '--environment',
      'local',
      '--from',
      from,
      '--task',
      task,
      '--agent',
      agent,
      '--on',
      environment,
      '--worktree',
      'new-top-level',
      '--repo',
      `id:${read('repo')}`,
      '--setup',
      'skip'
    ])
    writeFileSync(join(dir, 'dispatch'), receipt.dispatchId)
    return receipt
  }
  if (command !== 'checkpoint' && (command !== 'destroy' || !values.saved)) {
    throw new Error('After saving all work and closing the worker, use destroy <uuid> --saved.')
  }
  if (command === 'destroy' && existsSync(join(dir, 'task'))) {
    if (!existsSync(join(dir, 'dispatch'))) {
      throw new Error('Unconfirmed launch. Reconcile this task with worker-list before cleanup.')
    }
    const worker = orca([
      'orchestration',
      'worker-show',
      '--environment',
      'local',
      '--dispatch',
      read('dispatch')
    ])
    if (
      worker.taskId !== read('task') ||
      worker.followedBy ||
      worker.handedOnTo ||
      !['succeeded', 'failed', 'stopped'].includes(worker.state)
    ) {
      throw new Error('Worker has not settled.')
    }
  }
  const backup = join(dir, `${randomUUID()}.bundle`)
  withFile(backup, 'wx', (outputFd) => {
    try {
      docker(
        [
          'exec',
          '-w',
          ROOT,
          container,
          'bash',
          '-ec',
          `
    git worktree list --porcelain -z > /tmp/trees
    while IFS= read -r -d '' row; do
      if [[ $row == 'worktree '* ]]; then
        path=\${row#worktree }
        git -C "$path" symbolic-ref -q HEAD >/dev/null
        changes=$(git -C "$path" status --porcelain)
        if [[ -n $changes ]]; then echo "Save changes in $path first" >&2; exit 1; fi
      fi
    done < /tmp/trees
    git bundle create - --all
  `
        ],
        { outputFd }
      )
    } catch (error) {
      unlinkSync(backup)
      throw error
    }
  })
  if (!run('git', ['bundle', 'list-heads', backup]).stdout.includes(' refs/heads/')) {
    throw new Error('Missing branch in saved bundle.')
  }
  if (command === 'checkpoint') {
    return {
      id,
      backup,
      sha256: withFile(
        backup,
        'r',
        (inputFd) => run('sha256sum', [], { inputFd }).stdout.split(' ')[0]
      )
    }
  }
  orca(['environment', 'rm', '--environment', environment])
  docker(['rm', '-f', container])
  writeFileSync(join(dir, 'removed'), container, { flag: 'wx' })
  return { id, backup }
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      task: { type: 'string' },
      agent: { type: 'string' },
      saved: { type: 'boolean' },
      project: { type: 'string' },
      checkpoint: { type: 'string' },
      branch: { type: 'string' },
      'runtime-sha256': { type: 'string' },
      'bundle-sha256': { type: 'string' },
      'queue-reviewed': { type: 'boolean' }
    }
  })
  if ((!cli && positionals[0] !== 'validate') || positionals.length !== 2) {
    throw new Error(
      'Set ORCA_CLI_COMMAND and pass validate|create <project> or check-sandbox|check-claude|start|suspend|resume|checkpoint|recover|destroy <uuid>.'
    )
  }
  const [command, key] = positionals
  const { docker } = connectDockerHost({ rootless: true })
  if (command === 'validate') {
    const settings = projectSettings(DIR, key)
    inspectImage(docker, settings.config)
    const result = inspectInputs(DIR, settings, cli)
    const network = egressBlocker(docker, settings)
    if (network) {
      result.blockers.push(network)
    }
    console.log(JSON.stringify(result))
    if (result.blockers.length) {
      process.exitCode = 2
    }
  } else {
    const result = withWorkerSlot(docker, command, key, () =>
      command === 'create' ? create(docker, key) : operate(docker, command, key, values)
    )
    console.log(JSON.stringify(result))
  }
} catch (error) {
  log(error.message)
  process.exitCode = 1
}
