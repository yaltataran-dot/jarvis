import { Resolver } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'

const blocked = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(prefix, bits)
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
for (const [prefix, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])
  blocked.addSubnet(prefix, bits, 'ipv6')

export function publicAddress(ip) {
  const family = isIP(ip)
  if (family === 4) return !blocked.check(ip)
  return family === 6 && globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6')
}

export function callbackAllowed(value, origin) {
  if (!origin || typeof value !== 'string' || value.length > 2000) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === origin && !url.port
      && !url.username && !url.password && !url.hash && !isIP(url.hostname.replace(/^\[|\]$/g, ''))
  } catch { return false }
}

export function httpsCallback(target, origin, headers, raw, signal) {
  if (!callbackAllowed(target, origin)) throw new Error('Callback origin not allowed')
  return new Promise((resolve, reject) => {
    const resolver = new Resolver({ timeout: 2000, tries: 1 })
    const cancelDns = () => resolver.cancel()
    signal.addEventListener('abort', cancelDns, { once: true })
    const req = request(target, {
      method: 'POST', signal, headers, agent: false, autoSelectFamily: false,
      lookup(hostname, options, done) {
        const query = (method, family) => resolver[method](hostname)
          .then((addresses) => addresses.map((address) => ({ address, family })))
          .catch((e) => { if (!['ENODATA', 'ENOTFOUND'].includes(e.code)) throw e; return [] })
        Promise.all([query('resolve4', 4), query('resolve6', 6)]).then((groups) => {
          const addresses = groups.flat()
          if (!addresses.length || !addresses.every(({ address }) => publicAddress(address)))
            return done(new Error('Callback resolves to a prohibited address'))
          const { address, family } = addresses[0]
          done(null, address, family)
        }, done)
      },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (part) => {
        body += part
        if (body.length > 4096) res.destroy(new Error('Oversized callback response'))
      })
      res.on('error', reject)
      res.on('end', () => resolve({ code: res.statusCode, body }))
    })
    req.on('close', () => { signal.removeEventListener('abort', cancelDns); cancelDns() })
    req.on('error', reject)
    req.end(raw)
  })
}
