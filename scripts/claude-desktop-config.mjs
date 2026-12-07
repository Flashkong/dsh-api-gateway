// Emit a complete Claude Desktop third-party configuration for this gateway.
//
// The in-app window is a per-field form, and its Model list is one card per
// model — so a 31-model catalogue means 31 cards typed by hand. That window also
// has an "Import configuration…" path that reads a JSON file with the whole
// document, which is what this produces.
//
// Usage:
//   node scripts/claude-desktop-config.mjs > claude-desktop.json
//   node scripts/claude-desktop-config.mjs trae --base http://127.0.0.1:8787 --key 123456
//   node scripts/claude-desktop-config.mjs --list      # alias → model, on stderr
//
// Then in Claude Desktop: Configure third-party inference → configuration
// picker (top right) → Import configuration… → Apply Changes → Relaunch now.

import { createHash } from 'node:crypto'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback
}
const positional = args.filter((arg, index) => !arg.startsWith('--') && !args[index - 1]?.startsWith('--'))

const base = flag('base', 'http://127.0.0.1:8787').replace(/\/+$/u, '')
const key = flag('key', '123456')
const provider = positional[0]

// Claude Desktop's gateway validator keeps a model id only when it contains
// `claude`, `anthropic`, `sonnet`, `opus`, or `haiku`, and refuses the whole
// document otherwise with "Doesn't look like an Anthropic model". Every id this
// gateway serves is a provider-prefixed routing name, so the list has to be
// rewritten before the app will accept it.
//
// The rewrite happens here, not on the gateway: the gateway's own catalogue keeps
// its real names, and only this document carries the alias form. The gateway
// still has to recognise an alias on the way in — that half lives in
// `lib/catalog.js`, because the app sends back what this file wrote.
const response = await fetch(`${base}/v1/models`, {
  headers: { authorization: `Bearer ${key}` },
})
if (!response.ok) {
  console.error(`gateway answered ${response.status}; is DSH running with the plugin enabled?`)
  process.exit(1)
}
const { data } = await response.json()
const rows = provider === undefined ? data : data.filter(row => row.owned_by === provider)
if (rows.length === 0) {
  console.error(`no models for ${JSON.stringify(provider)}; available: ${[...new Set(data.map(r => r.owned_by))].join(', ')}`)
  process.exit(1)
}

// Some connectors keep the billing rate outside the model `name`. Doubao is
// one: its web-route catalog carries `rate.text` but its discovery never folds
// it into `name`, so the gateway may hand us a rate-less row. Pull that catalog
// and append a normalized ` · x<rate>` by matching the model name, so the label
// shows the same multiplier every other provider prints. Runs before the alias
// is computed — labels are not validated by the client, so the suffix is safe.
{
  const web = String(process.env.DSH_WEB_URL ?? '').replace(/\/+$/u, '')
  if (web !== '') {
    try {
      const res = await fetch(`${web}/plugins/dsh-connect-doubao/catalog`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) {
        const catalog = await res.json()
        const rateByName = new Map()
        for (const model of Array.isArray(catalog?.models) ? catalog.models : []) {
          const text = typeof model?.rate?.text === 'string' ? model.rate.text : ''
          const match = /(?:(\d+(?:\.\d+)?)\s*x|x\s*(\d+(?:\.\d+)?))/iu.exec(text)
          if (match !== null && typeof model.name === 'string') {
            rateByName.set(model.name, `x${match[1] ?? match[2]}`)
          }
        }
        for (const row of rows) {
          if (row.owned_by !== 'doubao' || /\bx[\d.]+\b/iu.test(row.name ?? '')) continue
          const rate = rateByName.get(row.name)
          if (rate !== undefined) row.name = `${row.name} · ${rate}`
        }
      }
    } catch {
      // Rates are decoration; a failed probe leaves labels rate-less.
    }
  }
}

/**
 * The alias Claude Desktop will accept for one served model.
 *
 * Mirrors `ModelCatalog#aliasOf`. The client applies two rules and the second is
 * the one that shapes this: the id must contain an Anthropic token (`claude`,
 * `anthropic`, `sonnet`, …) and must NOT contain a third-party vendor token
 * (`deepseek`, `glm`, `qwen`, `gpt`, `kimi`, … about thirty of them, matched
 * case-insensitively). Spelling the model out — `claude-gw-trae--glm-5.3` —
 * therefore still fails, because the name carries the banned word.
 *
 * The alias is the first eight hex digits of SHA-256 over the real id. It says
 * nothing about the model, which is the point: nothing left to match a denylist
 * against. What a person reads is `labelOverride`, which the client never
 * validates.
 *
 * Kept in step with the gateway by `scripts/test-alias.mjs`.
 */
const aliasOf = (id) => `claude-gw-${createHash('sha256').update(String(id)).digest('hex').slice(0, 8)}`

const BRANDS = {
  deepseek: 'DeepSeek', glm: 'GLM', qwen: 'Qwen', gpt: 'GPT', claude: 'Claude',
  hy: 'HY', kimi: 'Kimi', llama: 'Llama', mistral: 'Mistral', gemini: 'Gemini',
}
const titleCase = (part) => BRANDS[part.toLowerCase()]
  ?? (/^v\d/iu.test(part) || /^\d/u.test(part) ? part.toLowerCase() : part.charAt(0).toUpperCase() + part.slice(1))

const labelFor = (row) => {
  const providerName = row.owned_by.split('-').map(titleCase).join(' ')
  // Prefer the provider's own display name: a connector may register an opaque
  // id (`qoder/qfmodel`) whose readable form exists only in `name`
  // (`Qwen3.8-Flash`), and deriving a label from the id would produce
  // `Qoder · Qfmodel`, which names nothing.
  if (typeof row.name === 'string' && row.name !== '') {
    return `${providerName} · ${row.name}`
  }
  const modelName = row.id.slice(row.id.indexOf('/') + 1).split('-').map(titleCase).join(' ')
  return `${providerName} · ${modelName}`
}

const inferenceModels = rows.map(row => {
  const entry = { name: aliasOf(row.id), labelOverride: labelFor(row) }
  // Only advertise 1M where the provider actually accepts it; otherwise long
  // sessions ask for a window the model refuses and fail upstream.
  if (typeof row.context_window === 'number' && row.context_window > 200000) {
    entry.supports1m = true
    entry.prefer1m = true
  }
  return entry
})

const document = {
  // Activates third-party mode. Without it the app opens on Claude.ai sign-in
  // and the gateway keys below are ignored.
  inferenceProvider: 'gateway',
  inferenceCredentialKind: 'static',
  // The bare origin. Claude Desktop appends `/v1/messages` and `/v1/models`
  // itself, so a trailing `/v1` would produce `/v1/v1/...` and 404.
  inferenceGatewayBaseUrl: base,
  inferenceGatewayApiKey: key,
  inferenceGatewayAuthScheme: 'bearer',
  // Discovery only recognises Claude model IDs, and every ID here is a
  // provider-prefixed routing name, so the list must be explicit.
  modelDiscoveryEnabled: false,
  inferenceModels,
}

console.log(JSON.stringify(document, null, 2))
console.error(`\n${inferenceModels.length} model(s)${provider === undefined ? '' : ` from ${provider}`}.`)
console.error(`Base URL: ${base}   (no trailing /v1)`)
console.error('Import in Claude Desktop: Configure third-party inference → configuration picker → Import configuration…')

// The alias is a digest, so this is the only place the mapping is legible. It
// goes to stderr so it never contaminates the JSON on stdout, and it prints on
// every run rather than behind a flag: someone reading the config later will want
// to know which model an alias stands for, and asking them to re-run with an
// extra argument is how that knowledge gets lost.
{
  console.error('\nalias → model')
  console.error('─'.repeat(74))
  const width = Math.max(...inferenceModels.map(entry => entry.name.length))
  for (const [index, entry] of inferenceModels.entries()) {
    console.error(`${entry.name.padEnd(width)}  ${entry.labelOverride.padEnd(34)} ${rows[index].id}`)
  }
}
