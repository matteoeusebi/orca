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
  return result.runtime.runtimeId
}

export function recordPairing(orca, dir, environment, port) {
  const saved = orca(['environment', 'show', '--environment', environment]).environment
  const revision = pairing(saved, port)
  const runtime = liveRuntime(orca, environment)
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
    if (liveRuntime(orca, environment) !== expected) {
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
