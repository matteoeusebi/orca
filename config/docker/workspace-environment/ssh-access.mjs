import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_DIR, run } from './docker-host.mjs'

const KEY_FILE = join(CONFIG_DIR, 'docker-ssh_ed25519')
const SSH_DIR = join(homedir(), '.ssh')
const KNOWN_HOSTS = join(SSH_DIR, 'known_hosts')

export function ensureIdentity() {
  if (!existsSync(KEY_FILE)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
    run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'orca-workspace', '-f', KEY_FILE])
  }
  return { identityFile: KEY_FILE, publicKey: readFileSync(`${KEY_FILE}.pub`, 'utf8').trim() }
}

const endpoint = (port) => `[127.0.0.1]:${port}`

function recordedKeys(port) {
  if (!existsSync(KNOWN_HOSTS)) {
    return []
  }
  const found = run('ssh-keygen', ['-F', endpoint(port), '-f', KNOWN_HOSTS], { allowFailure: true })
  return found.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split(/\s+/).slice(1, 3).join(' '))
}

export function trustHostKey(port, hostKey) {
  const recorded = recordedKeys(port)
  if (recorded.length === 1 && recorded[0] === hostKey) {
    return
  }
  if (recorded.length > 0) {
    run('ssh-keygen', ['-R', endpoint(port), '-f', KNOWN_HOSTS])
  }
  mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 })
  const current = existsSync(KNOWN_HOSTS) ? readFileSync(KNOWN_HOSTS, 'utf8') : ''
  const separator = current && !current.endsWith('\n') ? '\n' : ''
  appendFileSync(KNOWN_HOSTS, `${separator}${endpoint(port)} ${hostKey}\n`, { mode: 0o600 })
}

/** Another workspace may own the port by now, so only the destroyed container's key is dropped. */
export function forgetHostKey(port, hostKey) {
  if (recordedKeys(port).includes(hostKey)) {
    run('ssh-keygen', ['-R', endpoint(port), '-f', KNOWN_HOSTS])
  }
}

/** Dials exactly what Orca will dial. */
export function probeSsh({ port, identityFile, jumpHost }) {
  return run(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'IdentitiesOnly=yes',
      '-i',
      identityFile,
      '-p',
      String(port),
      ...(jumpHost ? ['-J', jumpHost] : []),
      'node@127.0.0.1',
      'true'
    ],
    { allowFailure: true }
  )
}
