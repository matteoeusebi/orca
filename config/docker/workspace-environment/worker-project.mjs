import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { run } from './docker-host.mjs'

const sizes = {
  small: { cpus: 1, memoryGiB: 2, homeMiB: 1024, tmpMiB: 128, pids: 256 },
  standard: { cpus: 2, memoryGiB: 4, homeMiB: 2048, tmpMiB: 256, pids: 512 }
}

const digest = /^[a-f0-9]{64}$/

export function projectSettings(dir, project) {
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
  if (!/^[\w-]+$/.test(project) || !Object.hasOwn(config.projects, project)) {
    throw new Error('Project not enabled for Docker workers.')
  }
  const entry = config.projects[project]
  if (
    Object.keys(config.projects).length > 1 &&
    Object.values(config.projects).some((value) => typeof value !== 'string')
  ) {
    throw new Error('Isolated projects require a separate configuration directory.')
  }
  const legacy = typeof entry === 'string'
  const branch = legacy ? entry : entry?.branch
  if (
    typeof branch !== 'string' ||
    !/^[\w][\w./-]*$/.test(branch) ||
    run('git', ['check-ref-format', '--branch', branch], { allowFailure: true }).code !== 0
  ) {
    throw new Error('Invalid branch.')
  }
  if (
    !legacy &&
    (typeof entry.enabled !== 'boolean' ||
      ![null, 'codex', 'claude'].includes(entry.agent) ||
      !Object.hasOwn(sizes, entry.size) ||
      typeof entry.size !== 'string' ||
      !digest.test(entry.runtimeSha256) ||
      !(entry.bundleSha256 === null || digest.test(entry.bundleSha256)) ||
      !digest.test(entry.cliSha256) ||
      !/^sha256:[a-f0-9]{64}$/.test(config.baseId) ||
      config.image !== 'worker-base')
  ) {
    throw new Error('Invalid isolated worker configuration.')
  }
  return {
    project,
    branch,
    config,
    limits: legacy ? sizes.standard : sizes[entry.size],
    policy: legacy ? null : entry,
    fingerprint: legacy ? null : createHash('sha256').update(JSON.stringify(config)).digest('hex')
  }
}

function matches(path, hash) {
  return (
    existsSync(path) &&
    statSync(path).isFile() &&
    run('sha256sum', ['--', path]).stdout.split(' ')[0] === hash
  )
}

function profileBlockers(dir, policy, cli) {
  const blockers = []
  const profile = join(dir, 'coordinator')
  if (
    process.env.ORCA_USER_DATA_PATH !== profile ||
    process.env.ORCA_ENVIRONMENT ||
    process.env.ORCA_PAIRING_CODE ||
    (process.env.ORCA_USER_DATA && process.env.ORCA_USER_DATA !== profile)
  ) {
    blockers.push('wrong-coordinator')
  } else if (!existsSync(profile)) {
    blockers.push('coordinator-unprovisioned')
  } else {
    const stat = lstatSync(profile)
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0 ||
      realpathSync(profile) !== profile
    ) {
      blockers.push('unsafe-coordinator')
    }
  }
  if (!cli || !isAbsolute(cli) || !matches(cli, policy.cliSha256)) {
    blockers.push('cli-unverified')
  } else {
    const help = run(cli, ['environment', 'add', '--help'], { allowFailure: true })
    if (help.code !== 0 || !/^\s*--pairing-code .* - .*stdin/m.test(help.stdout)) {
      blockers.push('cli-stdin-unsupported')
    }
  }
  return blockers
}

export function inspectInputs(dir, settings, cli) {
  const { project, branch, policy, limits } = settings
  const bundle = join(dir, `${project}.bundle`)
  const runtime = join(dir, 'orcad.tar')
  const blockers = []
  if (policy) {
    if (!policy.enabled) {
      blockers.push('disabled')
    }
    if (!policy.agent) {
      blockers.push('agent-unassigned')
    }
    if (policy.agent === 'codex' && policy.codexSandbox !== 'workspace-write') {
      blockers.push('codex-sandbox-unverified')
    }
    if (policy.agent === 'claude' && policy.claudePermissions !== 'delivery-only') {
      blockers.push('claude-permissions-unverified')
    }
    blockers.push(...profileBlockers(dir, policy, cli))
    if (!matches(runtime, policy.runtimeSha256)) {
      blockers.push('runtime-unverified')
    }
    if (!policy.bundleSha256 || !matches(bundle, policy.bundleSha256)) {
      blockers.push('bundle-unverified')
    }
  } else {
    if (!cli) {
      blockers.push('missing-cli')
    }
    if (!existsSync(runtime)) {
      blockers.push('missing-runtime')
    }
    if (!existsSync(bundle)) {
      blockers.push('missing-bundle')
    }
  }
  if (!blockers.includes('missing-bundle') && !blockers.includes('bundle-unverified')) {
    const heads = run('git', ['bundle', 'list-heads', bundle], { allowFailure: true })
    if (
      heads.code !== 0 ||
      !heads.stdout.split('\n').some((line) => line.endsWith(` refs/heads/${branch}`))
    ) {
      blockers.push('missing-branch')
    }
  }
  return { project, branch, limits, blockers }
}

export function requireApproval(dir, settings, cli, agent) {
  if (!settings.policy) {
    return
  }
  const { blockers } = inspectInputs(dir, settings, cli)
  if (blockers.length || (agent && agent !== settings.policy.agent)) {
    throw new Error(
      'Project is disabled or not approved for this launch. Check validate and the selected agent.'
    )
  }
}

export function verifyOperation(dir, project, cli, command, agent, approval) {
  const settings = projectSettings(dir, project)
  if (['start', 'resume', 'recover'].includes(command)) {
    if (settings.fingerprint !== approval) {
      throw new Error('Project approval changed since creation.')
    }
    requireApproval(dir, settings, cli, agent)
  } else if (
    command !== 'suspend' &&
    (!settings.policy || profileBlockers(dir, settings.policy, cli).length)
  ) {
    throw new Error('Verify the dedicated coordinator and CLI before continuing.')
  }
  return settings
}
