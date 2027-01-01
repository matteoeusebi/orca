#!/usr/local/bin/node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { connect, createServer as tcpServer } from 'node:net'
import { relayRules } from './relay-policy.mjs'

const raw = readFileSync(new URL('./policy.json', import.meta.url))
const digest = createHash('sha256').update(raw).digest('hex')
const policy = JSON.parse(raw)
const { workerIp, insideIp, outsideIp, ingressIp } = policy
const rules = relayRules(policy)
const forbidden = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n'

function tunnel(client, host, port, head) {
  const upstream = connect({
    host,
    port,
    family: 4,
    localAddress: port === 443 ? outsideIp : insideIp
  })
  const close = () => {
    client.destroy()
    upstream.destroy()
  }
  for (const socket of [client, upstream]) {
    socket.once('error', close)
    socket.once('close', close)
    socket.setTimeout(10000, close)
  }
  upstream.once('connect', () => {
    for (const socket of [client, upstream]) {
      socket.setTimeout(300000)
    }
    if (head) {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) {
        upstream.write(head)
      }
    }
    client.pipe(upstream).pipe(client)
  })
}

function serve() {
  const proxy = createServer({ maxHeaderSize: 8192, headersTimeout: 5000 }, (_req, res) => {
    res.writeHead(403, { connection: 'close' }).end()
  })
  proxy.on('connect', (req, client, head) => {
    const ip = rules.get(req.url)
    const authority = req.headers.host
    if (
      client.remoteAddress !== workerIp ||
      !ip ||
      req.headersDistinct.host?.length !== 1 ||
      (authority !== req.url && `${authority}:443` !== req.url)
    ) {
      client.on('error', () => client.destroy())
      client.end(`${forbidden}X-Policy: ${digest}\r\n\r\n`)
      return
    }
    tunnel(client, ip, 443, head)
  })
  proxy.maxConnections = 64
  proxy.listen(3128, insideIp)
  const ingress = tcpServer((client) => {
    if (client.remoteAddress !== ingressIp) {
      client.destroy()
      return
    }
    tunnel(client, workerIp, 6768)
  })
  ingress.maxConnections = 16
  ingress.listen(6768, outsideIp)
}

function check(expected) {
  if (expected !== digest || !rules.size) {
    process.exitCode = 1
    return
  }
  const host = 'deny.invalid:443'
  const probe = request({
    host: insideIp,
    port: 3128,
    path: host,
    method: 'CONNECT',
    headers: { host },
    agent: false
  })
  probe.on('connect', (res, socket) => {
    socket.destroy()
    process.exitCode = res.statusCode === 403 && res.headers['x-policy'] === expected ? 0 : 1
  })
  probe.on('error', () => {
    process.exitCode = 1
  })
  probe.setTimeout(2000, () => probe.destroy())
  probe.end()
}

if (process.argv[2] === '--serve') {
  serve()
} else if (process.argv[2] === '--policy-sha256') {
  check(process.argv[3])
} else {
  process.exitCode = 1
}
