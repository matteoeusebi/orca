import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { prepareRecovery } from '../../docker/workspace-environment/worker-recovery.mjs'

it('recovers successive checkpoints only for uniquely receipted closed pairings', () => {
  const parent = mkdtempSync(join(tmpdir(), 'recovery-'))
  const workers = []
  const tasks = []
  const orca = ([, command]) =>
    ({
      'worker-list': {
        scope: { source: 'all' },
        page: { hasMore: false, nextCursor: null, total: workers.length },
        workers
      },
      'run-list': { runs: [{ id: 'run' }], nextCursor: null },
      'task-list': { runId: 'run', tasks, count: tasks.length }
    })[command]
  const checkpoint = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.bundle'
  const values = {
    checkpoint,
    branch: 'result',
    'queue-reviewed': true,
    'runtime-sha256': 'a'.repeat(64),
    'bundle-sha256': 'b'.repeat(64)
  }
  const docker = () => ({ stdout: '' })
  try {
    for (const n of ['1', '2', '3']) {
      const id = n.repeat(36)
      const dir = join(parent, id)
      mkdirSync(dir)
      const container = n.repeat(64)
      const task = `task-${n}`
      const dispatch = `dispatch-${n}`
      const environment = `env-${n}`
      for (const [name, value] of Object.entries({
        project: 'test',
        environment,
        task,
        dispatch,
        container
      })) {
        writeFileSync(join(dir, name), value)
      }
      const server = { environmentId: environment, asOf: '2027-01-01T10:00:00Z' }
      workers.push({
        taskId: task,
        dispatchId: dispatch,
        runId: 'run',
        server,
        workerState: 'succeeded',
        dispatchStatus: 'completed',
        terminalState: null
      })
      const entry = { id: task, dispatch_id: dispatch, status: 'completed' }
      tasks.push(entry)
      const recover = () => prepareRecovery({ docker, orca, id, dir, values })
      expect(recover().bundle).toBe(join(dir, checkpoint))
      expect(() =>
        prepareRecovery({
          docker,
          orca,
          id,
          dir,
          values: { ...values, checkpoint: undefined, branch: undefined }
        })
      ).toThrow(/discard saved work/)
      const current = workers.at(-1)
      current.server = undefined
      current.terminalState = 'released'
      expect(recover).toThrow(/queue busy/)
      current.server = server
      current.terminalState = null
      entry.status = 'blocked'
      expect(recover).toThrow(/queue busy/)
      entry.status = 'completed'
      server.repaired = true
      expect(recover).toThrow(/queue busy/)
      writeFileSync(join(dir, 'removed'), container)
      const unused = join(parent, 'f'.repeat(36))
      mkdirSync(unused, { recursive: true })
      const next = () =>
        prepareRecovery({
          docker,
          orca,
          id: 'f'.repeat(36),
          dir: unused,
          values: { ...values, project: 'test', checkpoint: undefined, branch: undefined }
        })
      expect(next().project).toBe('test')
      expect(recover).toThrow(/already recorded/)
      writeFileSync(join(unused, 'environment'), 'unused')
      const duplicate = join(parent, 'd'.repeat(36))
      mkdirSync(duplicate)
      writeFileSync(join(duplicate, 'environment'), environment)
      expect(next).toThrow(/queue busy/)
      rmSync(duplicate, { recursive: true })
      writeFileSync(join(dir, 'replacement'), 'e'.repeat(36))
      expect(next).toThrow(/queue busy/)
      rmSync(join(dir, 'replacement'))
      writeFileSync(join(dir, 'removed'), '0'.repeat(64))
      expect(next).toThrow(/queue busy/)
      writeFileSync(join(dir, 'removed'), container)
      workers.push(workers.at(-1))
      expect(next).toThrow(/queue busy/)
      workers.pop()
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})
