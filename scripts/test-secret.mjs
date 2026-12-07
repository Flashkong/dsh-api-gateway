// Verify the loopback-only key read-back.
//
// The settings page cannot read the key from the settings wire: `apiKey` is
// `role('secret')`, so the Host strips it before answering. The gateway
// therefore exposes `/api-gateway/secret`, and this pins the one property that
// makes that acceptable — it answers only a caller on this machine, and only
// when the gateway itself is bound to loopback.
//
// Usage: node scripts/test-secret.mjs

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createHandler } = await import('../lib/index.js')
const { Readable } = require('node:stream')

let failed = 0
const check = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : `  ${detail}`))
  if (!ok) failed += 1
}

/** Drive the handler with a chosen peer address and bind address. */
async function call(url, { peer = '127.0.0.1', host = '127.0.0.1', apiKey = '123456' } = {}) {
  const catalog = { providerIds: () => [], read: async () => ({ models: [], failures: [] }) }
  const settings = () => ({
    enabled: true, host, port: 8787, apiKey, allowAnonymous: false, modelNaming: 'provider-slash',
  })
  const handler = createHandler({ ctx: {}, catalog, settings, warn: () => {} })

  const req = Object.assign(new Readable({ read() {} }), {
    method: 'GET',
    url,
    headers: {},
    socket: { remoteAddress: peer },
  })
  req.push(null)

  let status
  let body = ''
  const res = {
    headersSent: false,
    writableEnded: false,
    once() { return this },
    on() { return this },
    off() { return this },
    removeListener() { return this },
    writeHead(code) { status = code; this.headersSent = true },
    write(chunk) { body += chunk },
    end(chunk) { if (chunk !== undefined) body += chunk; this.writableEnded = true },
  }
  await handler(req, res)
  return { status, body }
}

// 1. The settings page's case: loopback peer, loopback bind.
{
  const { status, body } = await call('/api-gateway/secret')
  check('loopback peer gets the key', status === 200, `status ${status}`)
  let parsed
  try { parsed = JSON.parse(body) } catch { parsed = undefined }
  check('response carries the key', parsed?.apiKey === '123456', JSON.stringify(parsed))
}

// 2. A remote peer must not learn it, and must not learn the route exists.
{
  const { status } = await call('/api-gateway/secret', { peer: '192.168.1.40' })
  check('remote peer is refused', status === 404, `status ${status}`)
}

// 3. A gateway bound to a LAN address has no loopback-only guarantee, so the
//    read-back stays closed even for a local caller.
{
  const { status } = await call('/api-gateway/secret', { host: '192.168.1.10' })
  check('non-loopback bind closes the read-back', status === 404, `status ${status}`)
}

// 4. IPv6 loopback is still this machine.
{
  const { status } = await call('/api-gateway/secret', { peer: '::1' })
  check('IPv6 loopback is accepted', status === 200, `status ${status}`)
}

// 5. An unset key reads back as empty rather than 404, so the page can say
//    "not set" instead of "unknown".
{
  const { status, body } = await call('/api-gateway/secret', { apiKey: '' })
  check('unset key reads back as empty', status === 200 && JSON.parse(body).apiKey === '', body.slice(0, 60))
}

process.exit(failed === 0 ? 0 : 1)
