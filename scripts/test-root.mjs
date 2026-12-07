// Verify the root status page.
//
// A browser address bar cannot send an Authorization header, so this route must
// answer an unauthenticated GET — otherwise the page is unreachable for the exact
// person it is for. It is safe to do so only because it never prints the key, and
// that property is what this test pins down: the day someone "helpfully" adds the
// key to the page, this fails instead of leaking it.
//
// Usage: node scripts/test-root.mjs

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createHandler } = await import('../lib/index.js')
const { Readable } = require('node:stream')

let failed = 0
const check = (name, ok) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name)
  if (!ok) failed += 1
}

/** Drive the handler with a synthetic request and collect the response. */
async function call(url, { apiKey = '123456', allowAnonymous = false } = {}) {
  const catalog = {
    providerIds: () => ['trae', 'qoder'],
    read: async () => ({ models: [{ id: 'trae/a' }, { id: 'qoder/b' }], failures: [] }),
  }
  const settings = () => ({
    enabled: true,
    host: '127.0.0.1',
    port: 8787,
    apiKey,
    allowAnonymous,
    modelNaming: 'provider-slash',
  })
  const handler = createHandler({ ctx: {}, catalog, settings, warn: () => {} })

  const req = Object.assign(new Readable({ read() {} }), {
    method: 'GET',
    url,
    headers: {},
  })
  req.push(null)

  let status
  let body = ''
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(code) { status = code; this.headersSent = true },
    write(chunk) { body += chunk },
    end(chunk) { if (chunk !== undefined) body += chunk; this.writableEnded = true },
  }

  await handler(req, res)
  return { status, body }
}

// 1. Unauthenticated GET must succeed: this is the browser case.
{
  const { status, body } = await call('/', {})
  check('root answers an unauthenticated GET', status === 200)
  check('root serves HTML', /<html/iu.test(body))
  check('root names the endpoint', body.includes('127.0.0.1:8787'))
  check('root lists models', body.includes('trae/a'))
  check('root lists providers', body.includes('trae'))
  // The whole reason this route may skip the key.
  check('root never prints the key', !body.includes('123456'))
}

// 2. An API route still enforces the key, so the exemption is scoped to `/`.
{
  const { status } = await call('/v1/models', {})
  check('API routes still require the key', status === 401)
}

// 3. With no key configured there is nothing to withhold, and the page says so.
{
  const { status, body } = await call('/', { apiKey: '' })
  check('root works with no key configured', status === 200)
  check('root reports an unset key', body.includes('未设置'))
}

process.exit(failed === 0 ? 0 : 1)
