import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const SHA256 = /^[a-f0-9]{64}$/

function pairedReceipt(dir, row, current) {
  const parent = join(dir, '..')
  const matches = readdirSync(parent).filter((id) => {
    const path = join(parent, id)
    if (!/^[a-f0-9-]{36}$/.test(id) || !existsSync(join(path, 'environment'))) {
      return false
    }
    return readFileSync(join(path, 'environment'), 'utf8') === row.server.environmentId
  })
  if (matches.length !== 1) {
    return false
  }
  const path = join(parent, matches[0])
  if (current || path === dir) {
    return current && path === dir && !row.server.repaired
  }
  const read = (key) => readFileSync(join(path, key), 'utf8')
  if (read('task') !== row.taskId || read('dispatch') !== row.dispatchId) {
    return false
  }
  const removed = existsSync(join(path, 'removed'))
  const replaced = existsSync(join(path, 'replacement'))
  if (removed) {
    const container = read('container')
    return !replaced && SHA256.test(container) && read('removed') === container
  }
  return !row.server.repaired && replaced && /^[a-f0-9-]{36}$/.test(read('replacement'))
}

function settled(row, dir, task, dispatch) {
  if (!['succeeded', 'failed', 'stopped'].includes(row.workerState)) {
    return false
  }
  if (!row.server) {
    return row.terminalState === 'released' && row.dispatchId !== dispatch && row.taskId !== task
  }
  // Paired rows report no terminal. Bind their final dispatch to a known exited or retired worker.
  if (
    row.terminalState !== null ||
    (row.server.repaired !== undefined && row.server.repaired !== true) ||
    !row.server.environmentId ||
    !Number.isFinite(Date.parse(row.server.asOf)) ||
    row.dispatchStatus !== (row.workerState === 'succeeded' ? 'completed' : 'failed')
  ) {
    return false
  }
  return pairedReceipt(dir, row, row.dispatchId === dispatch && row.taskId === task)
}

function incomplete(result) {
  return (
    result.partialHostErrors?.length ||
    result.warnings?.length ||
    result.nextCursor ||
    result.page?.hasMore
  )
}

function completedTasks(list) {
  const summary = list('run-list')
  const { runs, nextCursor } = summary
  if (!Array.isArray(runs) || !runs.length || nextCursor !== null || incomplete(summary)) {
    return
  }
  const seen = new Set()
  const tasks = new Map()
  for (const { id } of runs) {
    if (!id || seen.has(id)) {
      return
    }
    seen.add(id)
    const result = list('task-list', '--brief', '--run', id)
    if (
      result.runId !== id ||
      !Array.isArray(result.tasks) ||
      result.count !== result.tasks.length ||
      incomplete(result)
    ) {
      return
    }
    for (const row of result.tasks) {
      if (!row.id || tasks.has(row.id) || !['completed', 'failed'].includes(row.status)) {
        return
      }
      tasks.set(row.id, { run: id, status: row.status, dispatch: row.dispatch_id })
    }
  }
  return tasks
}

function verifyIdle(orca, dir, task, dispatch) {
  const list = (command, ...args) =>
    orca(['orchestration', command, '--environment', 'local', '--full', ...args])
  const inventory = list('worker-list', '--limit', '100')
  if (
    inventory.scope?.source !== 'all' ||
    inventory.page?.hasMore !== false ||
    inventory.page.nextCursor !== null ||
    !Array.isArray(inventory.workers) ||
    inventory.page.total !== inventory.workers.length ||
    incomplete(inventory)
  ) {
    return false
  }
  const tasks = completedTasks(list)
  if (!tasks) {
    return false
  }
  const ids = new Set()
  const environments = new Set()
  const assignments = new Set()
  let matched = !dispatch
  for (const row of inventory.workers) {
    if (
      !row.dispatchId ||
      ids.has(row.dispatchId) ||
      (row.server && environments.has(row.server.environmentId)) ||
      assignments.has(row.taskId) ||
      !settled(row, dir, task, dispatch)
    ) {
      return false
    }
    ids.add(row.dispatchId)
    if (row.server) {
      environments.add(row.server.environmentId)
    }
    assignments.add(row.taskId)
    const entry = tasks.get(row.taskId)
    if (
      !entry ||
      entry.run !== row.runId ||
      (entry.dispatch && entry.dispatch !== row.dispatchId) ||
      (row.server && entry.status !== row.dispatchStatus)
    ) {
      return false
    }
    if (row.dispatchId === dispatch && row.taskId === task) {
      matched = true
    }
  }
  return matched
}

export function prepareRecovery({ docker, orca, id, dir, values }) {
  const label = `orca.worker.replaces=${id}`
  if (
    existsSync(join(dir, 'removed')) ||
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
    idle = verifyIdle(orca, dir, task, dispatch)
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
