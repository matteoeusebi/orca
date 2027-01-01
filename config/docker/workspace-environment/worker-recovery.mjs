import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const SHA256 = /^[a-f0-9]{64}$/

function verifyIdle(orca, task, dispatch) {
  const list = (command, ...args) =>
    orca(['orchestration', command, '--environment', 'local', '--full', ...args])
  const inventory = list('worker-list', '--limit', '100')
  if (
    inventory.scope?.source !== 'all' ||
    inventory.page?.hasMore !== false ||
    inventory.page.nextCursor !== null ||
    !Array.isArray(inventory.workers) ||
    inventory.page.total !== inventory.workers.length ||
    inventory.partialHostErrors?.length ||
    inventory.warnings?.length ||
    inventory.workers.some(
      (row) =>
        row.server ||
        row.terminalState !== 'released' ||
        !['succeeded', 'failed', 'stopped'].includes(row.workerState)
    )
  ) {
    return false
  }
  if (
    dispatch &&
    !inventory.workers.some((row) => row.dispatchId === dispatch && row.taskId === task)
  ) {
    return false
  }
  const { runs, nextCursor } = list('run-list')
  if (!Array.isArray(runs) || !runs.length || nextCursor !== null) {
    return false
  }
  let matched = !task
  for (const { id } of runs) {
    if (!id) {
      return false
    }
    const result = list('task-list', '--brief', '--run', id)
    if (
      result.runId !== id ||
      !Array.isArray(result.tasks) ||
      result.count !== result.tasks.length
    ) {
      return false
    }
    for (const row of result.tasks) {
      if (!['completed', 'failed'].includes(row.status)) {
        return false
      }
      if (row.id === task) {
        matched = true
      }
    }
  }
  return matched
}

export function prepareRecovery({ docker, orca, id, dir, values }) {
  const label = `orca.worker.replaces=${id}`
  if (
    existsSync(join(dir, 'replacement')) ||
    docker(['ps', '-aq', '--filter', `label=${label}`]).stdout
  ) {
    throw new Error('Replacement already recorded. Reconcile the existing container and receipt.')
  }
  const read = (key) =>
    existsSync(join(dir, key)) ? readFileSync(join(dir, key), 'utf8') : undefined
  const project = read('project') ?? values.project
  if (!project || (values.project && values.project !== project)) {
    throw new Error('Confirm the receipt and specify the matching --project for a legacy worker.')
  }
  const task = read('task')
  const dispatch = read('dispatch')
  if ((task !== undefined || dispatch !== undefined) && (!task || !dispatch)) {
    throw new Error('Unconfirmed launch. Reconcile the source receipt before recovery.')
  }
  const { checkpoint, branch } = values
  if (checkpoint !== undefined) {
    if (!/^[a-f0-9-]{36}\.bundle$/.test(checkpoint) || !branch) {
      throw new Error('Specify a saved checkpoint filename and --branch.')
    }
  } else if (
    branch !== undefined ||
    task ||
    readdirSync(dir).some((name) => name.endsWith('.bundle'))
  ) {
    throw new Error('Select a reviewed --checkpoint and --branch. Refusing to discard saved work.')
  }
  if (!SHA256.test(values['runtime-sha256']) || !SHA256.test(values['bundle-sha256'])) {
    throw new Error('Supply reviewed --runtime-sha256 and --bundle-sha256 digests.')
  }
  if (!values['queue-reviewed']) {
    throw new Error('Quiesce the coordinator and confirm external queues with --queue-reviewed.')
  }
  let idle
  try {
    idle = verifyIdle(orca, task, dispatch)
  } catch {
    // Inventory errors can contain private task details.
  }
  if (!idle) {
    throw new Error('Coordinator queue busy or unverifiable. Do not retry until reconciled.')
  }
  return {
    label,
    project,
    branch,
    bundle: checkpoint && join(dir, checkpoint),
    runtimeHash: values['runtime-sha256'],
    bundleHash: values['bundle-sha256']
  }
}
