import { isIPv4 } from 'node:net'

function privateAddress(ip) {
  return isIPv4(ip) && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)
}

function documentationAddress(ip) {
  return isIPv4(ip) && ip.startsWith('192.0.2.')
}

function publicAddress(ip) {
  if (!isIPv4(ip) || privateAddress(ip)) {
    return false
  }
  const [a, b, c] = ip.split('.').map(Number)
  return !(
    a === 0 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 192 && (b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  )
}

export function relayRules(policy) {
  const { project, workerIp, insideIp, outsideIp, ingressIp, destinations } = policy
  const local = [workerIp, insideIp, outsideIp, ingressIp]
  const fixture = documentationAddress(outsideIp)
  const uplink = fixture ? documentationAddress : privateAddress
  if (
    typeof project !== 'string' ||
    !/^[\w-]+$/.test(project) ||
    !privateAddress(workerIp) ||
    !privateAddress(insideIp) ||
    !uplink(outsideIp) ||
    !uplink(ingressIp) ||
    new Set(local).size !== local.length ||
    !Array.isArray(destinations) ||
    destinations.length > 64 ||
    Object.keys(policy).length !== 6
  ) {
    throw new Error('Invalid project or relay addresses.')
  }
  const rules = new Map()
  const addresses = new Set()
  for (const destination of destinations) {
    const { host, ip } = destination
    if (
      fixture
        ? Object.keys(destination).length !== 2
        : Object.keys(destination).length !== 3 || destination.exclusiveIpReviewed !== true
    ) {
      throw new Error('Public destinations require independent confirmation of exclusive IP use.')
    }
    if (
      typeof host !== 'string' ||
      host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) ||
      host.endsWith('.invalid') ||
      host.endsWith('.localhost') ||
      host.endsWith('.local')
    ) {
      throw new Error('Expected an exact destination hostname.')
    }
    const valid =
      fixture === host.endsWith('.test') && (fixture ? documentationAddress(ip) : publicAddress(ip))
    if (!valid || addresses.has(ip) || rules.has(`${host}:443`)) {
      throw new Error('Invalid or duplicate relay destination.')
    }
    addresses.add(ip)
    rules.set(`${host}:443`, ip)
  }
  return rules
}
