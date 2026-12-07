// Verify the Claude Desktop alias round trip through the real handler.
//
// Claude Desktop's gateway validator keeps a model id only when it contains
// `claude`, `anthropic`, `sonnet`, `opus`, or `haiku`. Every id this gateway
// serves is a provider-prefixed routing name, so the picker cannot offer the
// catalogue under its real names — the client refuses the configuration with
// "Doesn't look like an Anthropic model" before a single request is sent.
//
// The gateway therefore advertises a reversible alias and decodes it on the way
// in. This test pins both halves against the actual handler, because a break in
// either direction produces a 404 that looks like a wrong model name.
//
// Usage: node scripts/test-alias.mjs

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createHandler } = await import('../lib/index.js')
const { ModelCatalog } = await import('../lib/catalog.js')
const { Readable } = require('node:stream')

let failed = 0
const check = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : `  ${detail}`))
  if (!ok) failed += 1
}

// The validator Claude Desktop applies, as reported in anthropics/claude-code#56990.
const ANTHROPIC_MARKERS = ['claude', 'sonnet', 'opus', 'haiku', 'anthropic']
const looksAnthropic = (id) => ANTHROPIC_MARKERS.some(marker => id.includes(marker))

const SERVED = [
  { id: 'trae/glm-5.3', provider: 'trae', model: 'glm-5.3' },
  { id: 'trae/deepseek-v4.1-flash', provider: 'trae', model: 'deepseek-v4.1-flash' },
  { id: 'qoder-global/qmodel_latest', provider: 'qoder-global', model: 'qmodel_latest' },
  { id: 'workbuddy/hy4flash-free', provider: 'workbuddy', model: 'hy4flash-free' },
]

const catalog = new ModelCatalog({
  ctx: {},
  settings: () => ({ modelNaming: 'provider-slash', defaultProvider: '' }),
  warn: () => {},
})
// Serve a fixed catalogue instead of reading providers.
catalog.read = async () => ({ models: SERVED, failures: [] })

// 1. Every advertised alias must pass the client's validator.
for (const entry of SERVED) {
  const alias = catalog.aliasOf(entry.id)
  check(`alias passes the client validator: ${entry.id}`, looksAnthropic(alias), alias)
}

// 2. The alias must decode back to the exact model, not a near miss.
for (const entry of SERVED) {
  const alias = catalog.aliasOf(entry.id)
  const back = catalog.resolveAlias(alias, SERVED)
  check(`alias decodes exactly: ${alias}`, back !== undefined && back.entry.id === entry.id)
}

// 3. An alias naming nothing served must not resolve — otherwise a typo would
//    silently route to a different model.
check(
  'unknown alias does not resolve',
  catalog.resolveAlias('claude-gw-trae--does-not-exist', SERVED) === undefined,
)

// 4. Drive the real handler: `/v1/models?aliases=claude` and a POST naming the alias.
const settings = () => ({
  enabled: true,
  host: '127.0.0.1',
  port: 8899,
  apiKey: '123456',
  allowAnonymous: false,
  modelNaming: 'provider-slash',
  defaultProvider: '',
})

/** Stub `ctx.llm` so a POST can complete without a provider. */
const ctx = {
  llm: {
    listProviders: () => ['trae'],
    listModels: async () => SERVED.map(entry => ({ id: entry.model })),
    resolveModelInfo: async () => ({ inputModalities: ['text'] }),
    stream: async function* () {
      yield { type: 'text', text: 'ok' }
      yield { type: 'finish', reason: 'stop' }
    },
  },
}

const handler = createHandler({ ctx, catalog, settings, warn: () => {} })

async function call(method, url, body) {
  const req = Object.assign(new Readable({ read() {} }), {
    method,
    url,
    headers: { authorization: 'Bearer 123456', 'content-type': 'application/json' },
  })
  req.push(body === undefined ? null : JSON.stringify(body))
  req.push(null)

  let status
  let text = ''
  const res = {
    headersSent: false,
    writableEnded: false,
    // The SSE path arms a disconnect listener; without it the handler throws
    // `res.once is not a function` and the alias never gets exercised.
    once() { return this },
    on() { return this },
    off() { return this },
    removeListener() { return this },
    writeHead(code) { status = code; this.headersSent = true },
    write(chunk) { text += chunk },
    end(chunk) { if (chunk !== undefined) text += chunk; this.writableEnded = true },
  }
  await handler(req, res)
  return { status, text }
}

// 5. The list must keep the real names: the alias lives only in the Claude
//    Desktop document, so every other client keeps seeing provider ids.
{
  const { text } = await call('GET', '/v1/models')
  const ids = JSON.parse(text).data.map(row => row.id)
  check('model list keeps real ids', ids.includes('trae/glm-5.3'))
  check('model list carries no alias', !ids.some(id => id.startsWith('claude-gw-')))
}

// 6. A POST naming the alias must reach a model rather than 404. This is the
//    half the gateway owns: the app sends back what the generated document wrote.
{
  const { status, text } = await call('POST', '/v1/messages', {
    model: 'claude-gw-trae--glm-5.3',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  })
  check('POST with an alias resolves the model', status === 200, `status ${status}`)
  if (status !== 200) console.log('  body:', text.slice(0, 200))
}

// 7. The generator must produce exactly the aliases the gateway decodes. The two
//    sides spell the encoding out separately, so a change to one that misses the
//    other would only show up as a 404 in the app.
{
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('./claude-desktop-config.mjs', import.meta.url), 'utf8')
  const emitted = /const aliasOf = \(id\) => `([^`]+)`/u.exec(source)?.[1]
  check('generator declares an alias form', emitted !== undefined)
  if (emitted !== undefined) {
    // Rebuild the generator's expression and compare against the gateway's.
    const generator = (id) => emitted.replace('${String(id).replaceAll(\'/\', \'--\')}', id.replaceAll('/', '--'))
    const mismatched = SERVED.filter(entry => generator(entry.id) !== catalog.aliasOf(entry.id))
    check(
      'generator and gateway agree on every alias',
      mismatched.length === 0,
      mismatched.map(entry => `${entry.id}: ${generator(entry.id)} != ${catalog.aliasOf(entry.id)}`).join('; '),
    )
  }
}

process.exit(failed === 0 ? 0 : 1)
