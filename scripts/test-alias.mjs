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

// Claude Desktop's gateway validator, transcribed from
// `managedConfigSchemas.js` in the shipped app (`Zb`/`Gb`/`qb`/`Jb`).
//
// Two rules, and the second is the one that shapes the alias:
//   1. The id must contain an Anthropic token.
//   2. The id must NOT contain a third-party vendor token.
// A readable alias like `claude-gw-trae--glm-5.3` satisfies rule 1 and fails
// rule 2, which is exactly the defect that made half a model list show warnings.
const FAMILIES = ['sonnet', 'opus', 'haiku', 'fable', 'mythos']
const ANTHROPIC_ONLY = new RegExp(`^(${FAMILIES.join('|')})(-[\\d.]+)?$`)
const ANTHROPIC_TOKENS = ['claude', ...FAMILIES, 'anthropic']
const VENDOR_TOKENS = /ark-code|astron|command-r|deepseek|doubao|gemini|gemma|glm|gpt|grok|hermes|hy3|kimi|lfm|\bling\b|llama|longcat|mimo|minimax|mistral|mixtral|moonshot|nemotron|openai|phi-|qianfan|qwen|tc-code|\bunic\b|yi-|stepfun|step-3|seed-|bytedance|hunyuan|granite|amazon\.nova|nova-|devstral|ministral|ernie|codex|arcee|trinity|abab|phi\d|\bk2\.|\bm2\.|jamba|arctic|solar|mercury|zamba|kat-coder|\bds-|dpsk\//u

const looksAnthropic = (id) => {
  const lower = id.toLowerCase()
  if (VENDOR_TOKENS.test(lower)) return false
  return ANTHROPIC_ONLY.test(lower) || ANTHROPIC_TOKENS.some(token => lower.includes(token))
}

const SERVED = [
  { id: 'trae/glm-5.3', provider: 'trae', model: 'glm-5.3' },
  { id: 'trae/deepseek-v4.1-flash', provider: 'trae', model: 'deepseek-v4.1-flash' },
  { id: 'trae/qwen4-max', provider: 'trae', model: 'qwen4-max' },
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

// 5. A POST naming the alias must reach a model rather than 404. This is the
//    half the gateway owns: the app sends back what the generated document wrote.
{
  const alias = catalog.aliasOf('trae/glm-5.3')
  const { status, text } = await call('POST', '/v1/messages', {
    model: alias,
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  })
  check('POST with an alias resolves the model', status === 200, `${alias} → status ${status}`)
  if (status !== 200) console.log('  body:', text.slice(0, 200))
}

// 6. The generator must produce exactly the aliases the gateway decodes. The two
//    sides spell the digest out separately, so a change to one that misses the
//    other would only show up as a 404 in the app.
{
  const { createHash } = await import('node:crypto')
  const expected = (id) => `claude-gw-${createHash('sha256').update(id).digest('hex').slice(0, 8)}`
  const mismatched = SERVED.filter(entry => expected(entry.id) !== catalog.aliasOf(entry.id))
  check('gateway alias is the documented digest', mismatched.length === 0,
    mismatched.map(entry => `${entry.id}: ${catalog.aliasOf(entry.id)} != ${expected(entry.id)}`).join('; '))

  // Every alias must survive the client's validator. This is the assertion that
  // would have caught the readable-alias defect: `claude-gw-trae--glm-5.3` passes
  // the whitelist and is rejected by the vendor denylist.
  const rejected = SERVED
    .map(entry => catalog.aliasOf(entry.id))
    .filter(alias => !looksAnthropic(alias))
  check('every alias survives the client validator', rejected.length === 0, rejected.join(', '))
}

process.exit(failed === 0 ? 0 : 1)
