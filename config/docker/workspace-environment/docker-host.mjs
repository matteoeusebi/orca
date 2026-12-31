import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca-vm')
const CONFIG_FILE = join(CONFIG_DIR, 'docker-ssh.json')

export function log(message) {
  process.stderr.write(`[docker-ssh] ${message}\n`)
}

export function run(program, args, { input, allowFailure = false, inherit = false } = {}) {
  const result = spawnSync(program, args, {
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // stdout is reserved for the recipe result.
    stdio: inherit ? ['inherit', 2, 2] : ['pipe', 'pipe', 'pipe']
  })
  if (result.error && !allowFailure) {
    throw new Error(`Could not run ${program}: ${result.error.message}`)
  }
  const code = result.status ?? 1
  if (code !== 0 && !allowFailure) {
    throw new Error(`${program} ${args[0]} exited ${code}: ${(result.stderr ?? '').trim()}`)
  }
  return { code, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() }
}

function quotePosix(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function saveConfig(config) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  log(`Saved ${CONFIG_FILE}`)
}

/** The Docker host is always named explicitly, so a desktop's own daemon is never used by accident. */
export function connectDockerHost() {
  const saved = existsSync(CONFIG_FILE) ? JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) : {}
  const sshHost = process.env.ORCA_DOCKER_SSH_HOST || saved.sshHost || ''
  const daemon = process.env.ORCA_DOCKER_SSH_DAEMON || saved.daemon || ''
  if (!daemon) {
    throw new Error(
      `No Docker host configured. Run docker-ssh.mjs configure --daemon <docker host name> [--ssh-host user@host]`
    )
  }
  if (sshHost.startsWith('-')) {
    throw new Error(`Invalid SSH host: ${sshHost}`)
  }
  const onHost = (program, args, options = {}) =>
    sshHost
      ? run(
          'ssh',
          [
            ...(options.tty ? ['-t'] : ['-o', 'BatchMode=yes']),
            '-o',
            'StrictHostKeyChecking=yes',
            sshHost,
            [program, ...args].map(quotePosix).join(' ')
          ],
          options
        )
      : run(program, args, options)
  const docker = (args, options) => onHost('docker', args, options)

  const actual = docker(['info', '--format', '{{.Name}}']).stdout
  if (actual !== daemon) {
    throw new Error(`Refusing to use Docker on "${actual}"; expected "${daemon}".`)
  }
  return { sshHost, docker, onHost, limits: { memory: '12g', cpus: '6', ...saved.limits } }
}
