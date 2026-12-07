// Verify the catalog advertises readable model ids while keeping raw ids routable.
//
// Connectors register opaque internal keys (`5`, `person-deepseek-v4-1-flash-261017`,
// `qfmodel`) that name nothing to a person. The readable form lives in the
// provider's `name` field. The gateway derives the public id from that name;
// raw keys are not accepted as caller-supplied ids.
//
// Usage: node scripts/test-readable-ids.mjs

import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { ModelCatalog, normalizeRate } = await import('../lib/catalog.js')
const { createHandler } = await import('../lib/index.js')
const { Readable } = require('node:stream')

// Keep rate lookup deterministic and isolated from the shipped model-rates.json:
// use a temp rates file we control, and a dead loopback port for the HTTP probe.
const savedWebUrl = process.env.DSH_WEB_URL
const savedRatesFile = process.env.DSH_GATEWAY_RATES_FILE
const tmp = mkdtempSync(join(tmpdir(), 'gw-rates-'))
const ratesFile = join(tmp, 'rates.json')
writeFileSync(ratesFile, '{}')
process.env.DSH_WEB_URL = 'http://127.0.0.1:1'
process.env.DSH_GATEWAY_RATES_FILE = ratesFile

let failed = 0
const check = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : `  ${detail}`))
  if (!ok) failed += 1
}

// A representative registry: doubao uses opaque keys, qoder uses short codes,
// workbuddy has two models whose readable name collides after pricing removal.
const REGISTRY = {
  'doubao': [
    { id: '5', name: '豆包 2.1 Pro' },
    { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' },
    { id: 'person-kimi-k3-1-pro-highspeed-261111', name: 'Kimi K3.1 Pro 高速' },
    { id: 'seed-lite-7b', name: '豆包 2.1 Lite' },
  ],
  'qoder': [
    { id: 'qmodel_latest', name: 'Qwen4-Max · x0.40' },
    { id: 'qfmodel', name: 'Qwen3.8-Flash · x0.02' },
  ],
  'workbuddy': [
    { id: 'hy4flash-free', name: 'Hy4 flash · x0.00' },
    { id: 'hy4flash', name: 'Hy4 flash · x0.03' },
  ],
}

const ctx = {
  llm: {
    listProviders: () => Object.keys(REGISTRY).map(id => ({ id })),
    listModels: async (provider) => REGISTRY[provider] ?? [],
    resolveModelInfo: async () => ({ context: { contextWindow: 128000 } }),
    stream: async function* () {
      yield { type: 'text', text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
}
const settings = () => ({
  enabled: true, host: '127.0.0.1', port: 8787, apiKey: '123456',
  allowAnonymous: false, modelNaming: 'provider-slash', defaultProvider: '',
  exposeProviders: [], hideProviders: [],
  catalogTtlMs: 0, heartbeatMs: 0, requestTimeoutMs: 60000,
})
const catalog = new ModelCatalog({ ctx, settings, warn: () => {} })
const { models } = await catalog.read()
const byRaw = (id) => models.find(row => row.rawId === id)

// 1. Readable ids are derived from the display name.
{
  check('doubao/5 -> doubao/豆包-2.1-Pro', byRaw('doubao/5')?.id === 'doubao/豆包-2.1-Pro', byRaw('doubao/5')?.id)
  check('person-* key -> readable name', byRaw('doubao/person-deepseek-v4-1-flash-261017')?.id === 'doubao/DeepSeek-V4.1-Flash', byRaw('doubao/person-deepseek-v4-1-flash-261017')?.id)
  check('CJK + space slugified', byRaw('doubao/person-kimi-k3-1-pro-highspeed-261111')?.id === 'doubao/Kimi-K3.1-Pro-高速', byRaw('doubao/person-kimi-k3-1-pro-highspeed-261111')?.id)
  check('pricing suffix removed', byRaw('qoder/qmodel_latest')?.id === 'qoder/Qwen4-Max', byRaw('qoder/qmodel_latest')?.id)
  check('qoder code -> readable name', byRaw('qoder/qfmodel')?.id === 'qoder/Qwen3.8-Flash', byRaw('qoder/qfmodel')?.id)
}

// 2. A collision after pricing removal: the first keeps the readable id, each
//    later one gets a numeric suffix (-2, -3, …) so all stay readable and unique.
{
  const a = byRaw('workbuddy/hy4flash-free')
  const b = byRaw('workbuddy/hy4flash')
  check('collision: first keeps readable id', a?.id === 'workbuddy/Hy4-flash', a?.id)
  check('collision: second gets -2 suffix', b?.id === 'workbuddy/Hy4-flash-2', b?.id)
  const ids = models.map(row => row.id)
  check('all advertised ids are unique', new Set(ids).size === ids.length, `${ids.length} models, ${new Set(ids).size} unique`)
}

// 3. resolve() accepts readable ids only; raw internal keys are rejected.
{
  const readable = await catalog.resolve('doubao/豆包-2.1-Pro')
  check('readable id resolves', readable.model === '5' && readable.provider === 'doubao', JSON.stringify(readable.model))

  const readableQoder = await catalog.resolve('qoder/Qwen3.8-Flash')
  check('readable qoder id resolves', readableQoder.model === 'qfmodel', JSON.stringify(readableQoder.model))

  const bare = await catalog.resolve('豆包-2.1-Pro')
  check('bare readable segment resolves', bare.model === '5', JSON.stringify(bare.model))

  // Both collision winners resolve by their (suffixed) readable ids.
  const first = await catalog.resolve('workbuddy/Hy4-flash')
  const second = await catalog.resolve('workbuddy/Hy4-flash-2')
  check('collision first id resolves', first.model === 'hy4flash-free', JSON.stringify(first.model))
  check('collision -2 id resolves', second.model === 'hy4flash', JSON.stringify(second.model))
  const bareSecond = await catalog.resolve('Hy4-flash-2')
  check('bare -2 segment resolves', bareSecond.model === 'hy4flash', JSON.stringify(bareSecond.model))

  // Raw keys must no longer resolve — neither prefixed nor bare.
  const rawPrefixed = await catalog.resolve('doubao/5')
  check('raw prefixed id is rejected', rawPrefixed.error !== undefined, JSON.stringify(rawPrefixed))
  const rawQoder = await catalog.resolve('qoder/qfmodel')
  check('raw qoder code is rejected', rawQoder.error !== undefined, JSON.stringify(rawQoder))
  const rawBare = await catalog.resolve('qfmodel')
  check('bare raw key is rejected', rawBare.error !== undefined, JSON.stringify(rawBare))
}

// 4. /v1/models echoes readable ids; publicId in responses matches.
{
  const handler = createHandler({ ctx, catalog, settings, warn: () => {} })
  const req = Object.assign(new Readable({ read() {} }), {
    method: 'GET', url: '/v1/models', headers: { authorization: 'Bearer 123456' },
  })
  req.push(null)
  let status
  let text = ''
  const res = {
    headersSent: false, writableEnded: false,
    once() { return this }, on() { return this }, off() { return this }, removeListener() { return this },
    writeHead(code) { status = code; this.headersSent = true },
    write(chunk) { text += chunk },
    end(chunk) { if (chunk !== undefined) text += chunk; this.writableEnded = true },
  }
  await handler(req, res)
  const rows = JSON.parse(text).data
  const ids = rows.map(row => row.id)
  check('listing shows readable ids', ids.includes('doubao/豆包-2.1-Pro') && ids.includes('qoder/Qwen3.8-Flash'), ids.slice(0, 4).join(', '))
  check('listing hides raw opaque keys', !ids.includes('doubao/5') && !ids.includes('qoder/qfmodel'), ids.filter(id => id.endsWith('/5') || id.endsWith('/qfmodel')).join(', '))

  check('publicId returns readable id', catalog.publicId('doubao', '5') === 'doubao/豆包-2.1-Pro', catalog.publicId('doubao', '5'))
}

// 5. Rate normalization: connectors spell rates differently; one display form.
{
  check('normalize plain ratio', normalizeRate({ text: '0.65x' }) === 'x0.65', normalizeRate({ text: '0.65x' }))
  check('normalize promo ratio', normalizeRate({ text: '限时优惠 0.01x' }) === 'x0.01', normalizeRate({ text: '限时优惠 0.01x' }))
  check('normalize new-model ratio', normalizeRate({ text: '新上线 0.80x' }) === 'x0.80', normalizeRate({ text: '新上线 0.80x' }))
  check('normalize plain string', normalizeRate('1.44x') === 'x1.44', normalizeRate('1.44x'))
  check('no number means no rate', normalizeRate({ text: '小额免费' }) === undefined, String(normalizeRate({ text: '小额免费' })))
  check('already-x form is stable', normalizeRate({ text: 'x0.06' }) === 'x0.06', normalizeRate({ text: 'x0.06' }))
}

// 6. A connector that publishes rates outside `name` (doubao): the gateway
//    reads model-rates.json and appends ` · x<rate>` to the display name. The
//    readable ID must stay untouched because the slug is cut at `·`.
{
  writeFileSync(ratesFile, JSON.stringify({ doubao: {
    '5': 'x0.65',
    'person-deepseek-v4-1-flash-261017': 'x0.01',
    'seed-lite-7b': '小额免费', // no number -> ignored by normalizeRate
  } }))
  // Fresh catalog so the new rates file is picked up (no cache).
  const rateCatalog = new ModelCatalog({ ctx: { llm: ctx.llm }, settings, warn: () => {} })
  const { models: rated } = await rateCatalog.read()
  const pro = rated.find(row => row.model === '5')
  const flash = rated.find(row => row.model === 'person-deepseek-v4-1-flash-261017')
  const lite = rated.find(row => row.model === 'seed-lite-7b')
  check('rate appended to doubao name', pro?.name === '豆包 2.1 Pro · x0.65', pro?.name)
  check('promo rate normalized in name', flash?.name === 'DeepSeek V4.1 Flash · x0.01', flash?.name)
  check('no-number rate adds nothing', lite?.name === '豆包 2.1 Lite', lite?.name)
  check('rate does not change readable id', pro?.id === 'doubao/豆包-2.1-Pro', pro?.id)
  check('rate exposed as own field', pro?.rate === 'x0.65', pro?.rate)
  check('qoder keeps its own rate, not duplicated', rated.find(row => row.model === 'qfmodel')?.name === 'Qwen3.8-Flash · x0.02', rated.find(row => row.model === 'qfmodel')?.name)
}

// Restore the caller's environment and clean up the temp rates file.
if (savedWebUrl === undefined) delete process.env.DSH_WEB_URL
else process.env.DSH_WEB_URL = savedWebUrl
if (savedRatesFile === undefined) delete process.env.DSH_GATEWAY_RATES_FILE
else process.env.DSH_GATEWAY_RATES_FILE = savedRatesFile
rmSync(tmp, { recursive: true, force: true })

process.exit(failed === 0 ? 0 : 1)
