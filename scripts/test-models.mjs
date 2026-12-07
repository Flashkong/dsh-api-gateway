// Verify the model list carries each provider's display name.
//
// A connector can register opaque model ids. The qoder plugin, for instance,
// registers `qfmodel` / `dfmodel` / `gmodel` and puts the real names —
// `Qwen3.8-Flash`, `DeepSeek-Flash`, `GLM-5.3` — in the `name` field. A client
// that only ever sees the id has nothing to show a person but a code, which is
// what `/v1/models` used to do: it read `name` into the catalog and then dropped
// it on the way out.
//
// Usage: node scripts/test-models.mjs

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createHandler } = await import('../lib/index.js')
const { modelRow } = await import('../lib/openai.js')
const { Readable } = require('node:stream')

let failed = 0
const check = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : `  ${detail}`))
  if (!ok) failed += 1
}

// 1. The row shape: a display name rides along, an identical one is dropped.
{
  const opaque = modelRow({ id: 'qoder/qfmodel', provider: 'qoder', model: 'qfmodel', name: 'Qwen3.8-Flash' }, 1)
  check('display name is carried through', opaque.name === 'Qwen3.8-Flash', JSON.stringify(opaque))

  const same = modelRow({ id: 'trae/glm-5.3', provider: 'trae', model: 'glm-5.3', name: 'glm-5.3' }, 1)
  check('a name equal to the id is omitted', !('name' in same), JSON.stringify(same))

  const absent = modelRow({ id: 'x/y', provider: 'x', model: 'y' }, 1)
  check('an absent name adds no key', !('name' in absent), JSON.stringify(absent))
}

// 2. End to end: the handler lists what the adapter advertised.
{
  const catalog = {
    providerIds: () => ['qoder'],
    read: async () => ({
      models: [
        { id: 'qoder/qfmodel', provider: 'qoder', model: 'qfmodel', name: 'Qwen3.8-Flash', contextWindow: 1000000 },
        { id: 'qoder/dfmodel', provider: 'qoder', model: 'dfmodel', name: 'DeepSeek-Flash' },
      ],
      failures: [],
    }),
  }
  const settings = () => ({
    enabled: true, host: '127.0.0.1', port: 8787, apiKey: '123456',
    allowAnonymous: false, modelNaming: 'provider-slash', defaultProvider: '',
  })
  const handler = createHandler({ ctx: {}, catalog, settings, warn: () => {} })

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

  check('listing answers 200', status === 200, `status ${status}`)
  const rows = JSON.parse(text).data
  const named = rows.filter(row => typeof row.name === 'string')
  check('every opaque id carries its name', named.length === rows.length,
    rows.map(row => `${row.id}=${row.name ?? '(none)'}`).join(', '))
  check('the name is the provider\'s, not the id', rows[0].name === 'Qwen3.8-Flash', rows[0].name)
}

process.exit(failed === 0 ? 0 : 1)
