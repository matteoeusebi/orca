import { mkdirSync, rmdirSync } from 'node:fs'

export const APPROVAL = 'orca.worker.approval'

export function withWorkerSlot(docker, command, key, action) {
  if (!['create', 'recover', 'start', 'resume'].includes(command)) {
    return action()
  }
  // All coordinator homes target one rootless daemon under this Linux UID.
  const lock = `/run/user/${process.getuid()}/orca-worker-launch.lock`
  mkdirSync(lock, { mode: 0o700 })
  try {
    const current = ['start', 'resume'].includes(command) ? `orca-worker-${key}` : null
    const inventory = docker([
      'ps',
      '--all',
      '--filter',
      `label=${APPROVAL}`,
      '--format',
      '{{.State}} {{.Names}}'
    ]).stdout
    for (const row of inventory ? inventory.split('\n') : []) {
      const match = /^(\w+) (orca-worker-[a-f0-9-]{36})$/.exec(row)
      if (!match || (match[1] !== 'exited' && match[2] !== current)) {
        throw new Error('Another worker holds the server slot or its state cannot be verified.')
      }
    }
    return action()
  } finally {
    rmdirSync(lock)
  }
}
