import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function pairing(saved, port) {
  const endpoint = saved.endpoints?.[0]
  if (
    saved.endpoints?.length !== 1 ||
    endpoint.kind !== 'websocket' ||
    ![`ws://127.0.0.1:${port}`, `ws://127.0.0.1:${port}/`].includes(endpoint.endpoint) ||
    !Number.isSafeInteger(saved.pairingRevision)
  ) {
    throw new Error('Pairing no longer matches the fixed relay endpoint.')
  }
  return saved.pairingRevision
}

function liveRuntime(orca, environment) {
  const result = orca(['status', '--environment', environment])
  if (
    result.target?.kind !== 'environment' ||
    result.target.environment !== environment ||
    result.runtime?.reachable !== true ||
    !result.runtime.runtimeId
  ) {
    throw new Error('Paired worker is unreachable.')
  }
  return result.runtime
}

export function recordPairing(orca, dir, environment, port) {
  const saved = orca(['environment', 'show', '--environment', environment]).environment
  const revision = pairing(saved, port)
  const runtime = liveRuntime(orca, environment).runtimeId
  writeFileSync(join(dir, 'pairing'), JSON.stringify({ port, revision, runtime }), { flag: 'wx' })
}

export function verifyPairing(dir, saved, port) {
  const receipt = JSON.parse(readFileSync(join(dir, 'pairing'), 'utf8'))
  if (receipt.port !== port || receipt.revision !== pairing(saved, port) || !receipt.runtime) {
    throw new Error('Worker pairing changed since creation.')
  }
  return receipt.runtime
}

export function resumeWorker(docker, orca, container, environment, expected) {
  docker(['unpause', container])
  try {
    if (liveRuntime(orca, environment).runtimeId !== expected) {
      throw new Error('Unexpected runtime identity.')
    }
  } catch {
    const paused = docker(['pause', container], { allowFailure: true })
    throw new Error(
      paused.code === 0
        ? 'Paired runtime check failed. Worker paused again.'
        : 'Paired runtime check failed and pause failed. Inspect the worker immediately.'
    )
  }
}

function requireCodexSandbox(docker, container, expected) {
  const sandbox = (...command) =>
    docker(
      [
        'exec',
        '-w',
        '/home/node/project',
        container,
        'timeout',
        '10',
        'codex',
        'sandbox',
        '-c',
        'sandbox_mode="workspace-write"',
        '-c',
        'sandbox_workspace_write.network_access=false',
        '--',
        ...command
      ],
      { allowFailure: true }
    )
  const probe = sandbox('/bin/echo', 'sandbox-ready')
  if (probe.code !== 0 || probe.stdout !== 'sandbox-ready') {
    throw new Error('Codex workspace sandbox unavailable. Refusing dispatch.')
  }
  const status = sandbox(
    '/home/node/.orca/cli/bin/orca',
    'status',
    '--environment',
    'local',
    '--json'
  )
  try {
    const runtime = JSON.parse(status.stdout).result.runtime
    if (status.code === 0 && runtime.reachable === true && runtime.runtimeId === expected) {
      return
    }
  } catch {
    // CLI diagnostics may include private runtime metadata.
  }
  throw new Error('Codex sandbox cannot verify the local Orca delivery channel. Refusing dispatch.')
}

export function requireWorkerPolicy(docker, orca, container, environment, expected, agent) {
  if (agent === 'codex') {
    requireCodexSandbox(docker, container, expected)
  } else if (agent === 'claude') {
    const version = docker(['exec', container, 'timeout', '10', 'claude', '--version'], {
      allowFailure: true
    })
    if (version.code !== 0 || version.stdout !== '2.1.358 (Claude Code)') {
      throw new Error('Unverified Claude Code version. Refusing dispatch.')
    }
  } else {
    throw new Error('Unsupported Docker worker agent.')
  }
  const capability =
    agent === 'codex'
      ? 'orchestration.dockerCodexSandbox.v1'
      : 'orchestration.dockerClaudeDelivery.v1'
  const runtime = liveRuntime(orca, environment)
  if (
    runtime.runtimeId !== expected ||
    !Array.isArray(runtime.capabilities) ||
    !runtime.capabilities.includes(capability)
  ) {
    throw new Error('Paired runtime does not enforce the required worker policy.')
  }
}
