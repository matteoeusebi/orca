import { isIPv4 } from 'node:net'

const ID = /^[0-9a-f]{64}$/
const PROJECT = 'orca.worker.project'
const MODE = 'com.docker.network.bridge.gateway_mode_ipv4'

export function egressBlocker(docker, settings) {
  if (!settings.policy?.egress) {
    return 'egress-unconfigured'
  }
  try {
    requireNetwork(docker, settings)
    return null
  } catch {
    return 'egress-unverified'
  }
}

function inspectRelay(docker, egress) {
  const { relayId: id, policySha256, port, ingressIp } = egress
  const test = JSON.stringify([
    'CMD-SHELL',
    `/usr/local/bin/orca-egress-check --policy-sha256 ${policySha256}`
  ])
  // Avoid requesting proxy configuration, environment variables or health logs.
  const fields = [
    '.Id',
    '.Image',
    '.State.Status',
    '.State.Health.Status',
    `eq (json .Config.Healthcheck.Test) ${JSON.stringify(test)}`,
    '.HostConfig.ReadonlyRootfs',
    '.HostConfig.Privileged',
    'len .Mounts',
    `index .Config.Labels "${PROJECT}"`,
    'json .NetworkSettings.Ports',
    'json .HostConfig.PortBindings',
    'index .Config.Labels "orca.worker.ingress"',
    'index .Config.Labels "orca.worker.policy"',
    'json .NetworkSettings.Networks',
    'len .NetworkSettings.Networks',
    'eq .Config.User "node"',
    'eq (json .Config.Entrypoint) "[\\"/usr/local/bin/orca-egress-check\\"]"',
    'eq (json .Config.Cmd) "[\\"--serve\\"]"',
    'eq (json .HostConfig.CapDrop) "[\\"ALL\\"]"',
    'not .HostConfig.CapAdd',
    'eq .HostConfig.RestartPolicy.Name "no"'
  ]
  const output = docker([
    'container',
    'inspect',
    '--format',
    fields.map((field) => `{{${field}}}`).join('\n'),
    id
  ]).stdout
  const [
    container,
    image,
    state,
    health,
    policyTest,
    readonly,
    privileged,
    mounts,
    project,
    rawPorts,
    fixedPorts,
    ingress,
    policyVersion,
    rawNetworks,
    interfaces,
    user,
    entry,
    args,
    dropped,
    noExtraCaps,
    noRestart
  ] = output.split('\n')
  const endpoints = Object.values(JSON.parse(rawNetworks))
  const uplink = endpoints.find((endpoint) => endpoint.NetworkID === egress.uplinkId)
  const ports = JSON.parse(rawPorts)
  const bindings = ports['6768/tcp']
  if (
    policyVersion !== 'exclusive-ip-v1' ||
    ingress !== ingressIp ||
    uplink?.Gateway !== ingressIp ||
    uplink?.IPAddress !== egress.outsideIp ||
    container !== id ||
    state !== 'running' ||
    health !== 'healthy' ||
    policyTest !== 'true' ||
    readonly !== 'true' ||
    privileged !== 'false' ||
    mounts !== '0' ||
    interfaces !== '2' ||
    user !== 'true' ||
    entry !== 'true' ||
    args !== 'true' ||
    dropped !== 'true' ||
    noExtraCaps !== 'true' ||
    noRestart !== 'true' ||
    Object.values(ports).filter(Boolean).length !== 1 ||
    bindings?.length !== 1 ||
    bindings[0].HostIp !== '127.0.0.1' ||
    bindings[0].HostPort !== String(port) ||
    JSON.stringify(JSON.parse(fixedPorts)['6768/tcp']) !== JSON.stringify(bindings)
  ) {
    throw new Error('Expected a healthy, immutable project relay with one loopback binding.')
  }
  return { image, project, port: bindings[0].HostPort }
}

function checkUplink(docker, egress, project) {
  const { uplinkId, networkId, ingressIp, outsideIp, port } = egress
  if (
    !ID.test(uplinkId) ||
    uplinkId === networkId ||
    !isIPv4(ingressIp) ||
    !isIPv4(outsideIp) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535
  ) {
    throw new Error('Pin a second bridge, relay addresses and a fixed loopback port.')
  }
  const [uplink] = JSON.parse(docker(['network', 'inspect', uplinkId]).stdout)
  if (
    uplink.Id !== uplinkId ||
    uplink.Driver !== 'bridge' ||
    uplink.Scope !== 'local' ||
    uplink.Internal !== false ||
    uplink.EnableIPv6 !== false ||
    uplink.Labels?.[PROJECT] !== project ||
    uplink.IPAM?.Config?.length !== 1 ||
    uplink.IPAM.Config[0].Gateway !== ingressIp ||
    !uplink.Containers?.[egress.relayId] ||
    Object.keys(uplink.Containers).length !== 1
  ) {
    throw new Error('Expected a dedicated second bridge with the approved ingress gateway.')
  }
}

function checkAttachment(network, worker, workerIp) {
  const endpoints = Object.values(worker.NetworkSettings.Networks)
  if (
    endpoints.length !== 1 ||
    endpoints[0].NetworkID !== network.Id ||
    network.Containers[worker.Id]?.IPv4Address?.split('/')[0] !== workerIp ||
    Object.keys(worker.HostConfig.PortBindings ?? {}).length ||
    worker.HostConfig.Privileged !== false ||
    worker.Mounts.length ||
    worker.HostConfig.ReadonlyRootfs !== true ||
    worker.HostConfig.Dns?.length !== 1 ||
    worker.HostConfig.Dns[0] !== '127.0.0.1' ||
    endpoints[0].Gateway ||
    endpoints[0].IPv6Gateway ||
    endpoints[0].GlobalIPv6Address
  ) {
    throw new Error('Worker is outside the isolated project network.')
  }
}

export function requireNetwork(docker, settings, worker) {
  const { networkId, relayId, relayImageId, policySha256, workerIp, relayIp } =
    settings.policy?.egress ?? {}
  if (
    !isIPv4(workerIp) ||
    !isIPv4(relayIp) ||
    workerIp === relayIp ||
    !ID.test(policySha256) ||
    !ID.test(networkId) ||
    !ID.test(relayId) ||
    !/^sha256:[a-f0-9]{64}$/.test(relayImageId)
  ) {
    throw new Error('A pinned, isolated project network and relay are required.')
  }
  const [network] = JSON.parse(docker(['network', 'inspect', networkId]).stdout)
  if (
    network.Id !== networkId ||
    network.Driver !== 'bridge' ||
    network.Scope !== 'local' ||
    network.Internal !== true ||
    network.EnableIPv6 !== false ||
    network.Options?.[MODE] !== 'isolated' ||
    network.Labels?.[PROJECT] !== settings.project ||
    !network.Containers?.[relayId] ||
    Object.keys(network.Containers).length !== (worker ? 2 : 1)
  ) {
    throw new Error('Expected an isolated internal bridge dedicated to one worker and its relay.')
  }
  if (worker) {
    checkAttachment(network, worker, workerIp)
  }
  const address = network.Containers[relayId].IPv4Address.split('/')[0]
  const egress = settings.policy.egress
  checkUplink(docker, egress, settings.project)
  const relay = inspectRelay(docker, egress)
  if (address !== relayIp || relay.image !== relayImageId || relay.project !== settings.project) {
    throw new Error('Unverified project relay.')
  }
  const proxy = `http://${address}:3128`
  return {
    port: relay.port,
    args: [
      '--network',
      networkId,
      '--ip',
      workerIp,
      '--network-alias',
      'worker',
      '--dns',
      '127.0.0.1',
      '-e',
      `HTTPS_PROXY=${proxy}`,
      '-e',
      `HTTP_PROXY=${proxy}`,
      '-e',
      'NO_PROXY=localhost,127.0.0.1,::1'
    ]
  }
}
