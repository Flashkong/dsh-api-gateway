// Generate a Claude Desktop `inferenceModels` list from the running gateway.
//
// Claude Desktop on 3P only auto-discovers model IDs it recognises as Claude
// models, and every ID this gateway serves is a provider-prefixed routing name
// (`trae/glm-5.3`, `qoder/qfmodel`). Discovery therefore yields an empty picker,
// so the list has to be declared explicitly. Writing it by hand invites typos
// that only surface as a failed request much later, so this reads the live
// catalogue instead.
//
// Usage:
//   node scripts/claude-desktop-models.mjs                 # every model
//   node scripts/claude-desktop-models.mjs trae            # one provider
//   node scripts/claude-desktop-models.mjs --base http://127.0.0.1:8787 --key 123456

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback
}

const base = flag('base', 'http://127.0.0.1:8787').replace(/\/+$/u, '')
const key = flag('key', '123456')
const provider = args.find(arg => !arg.startsWith('--') && !args[args.indexOf(arg) - 1]?.startsWith('--'))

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
  const owners = [...new Set(data.map(row => row.owned_by))].join(', ')
  console.error(`no models for provider ${JSON.stringify(provider)}; available: ${owners}`)
  process.exit(1)
}

/**
 * Turn a routing id into a readable label.
 * `trae/deepseek-v4.1-flash` → `Trae · DeepSeek V4.1 Flash`
 *
 * The row carries only `id` (plus `owned_by`); there is no separate model field,
 * so the model half comes from the id after the provider prefix.
 */
const BRANDS = {
  deepseek: 'DeepSeek', glm: 'GLM', qwen: 'Qwen', gpt: 'GPT', claude: 'Claude',
  hy: 'HY', kimi: 'Kimi', llama: 'Llama', mistral: 'Mistral', gemini: 'Gemini',
}

function titleCase(part) {
  const known = BRANDS[part.toLowerCase()]
  if (known !== undefined) return known
  // Version-ish tokens (`v4.1`, `5.3`, `max`, `flash`) read best left alone;
  // a bare word gets sentence case.
  if (/^v\d/iu.test(part) || /^\d/u.test(part)) return part.toLowerCase()
  return part.charAt(0).toUpperCase() + part.slice(1)
}

function labelFor(row) {
  const providerName = row.owned_by.split('-').map(titleCase).join(' ')
  const modelName = row.id
    .slice(row.id.indexOf('/') + 1)
    .split('-')
    .map(titleCase)
    .join(' ')
  return `${providerName} · ${modelName}`
}

// `behavesAs` is deliberately NOT set: it would make the picker show a Claude
// model's Effort control and assume that model's context window, which is wrong
// for these models. `contextWindow` is carried through only when it is larger
// than the 200K default Claude Desktop assumes for an unrecognised id, so long
// sessions compact at the real limit instead of early.
const models = rows.map(row => {
  const entry = {
    name: row.id,
    labelOverride: labelFor(row),
  }
  if (typeof row.context_window === 'number' && row.context_window > 200000) {
    entry.supports1m = true
    entry.prefer1m = true
  }
  return entry
})

// Probe each model so an unusable entry is not silently offered in the picker.
// A listed model that answers 402 (the upstream plan does not cover it) looks
// like a gateway failure to whoever picks it, and the cause is upstream — the
// list should say so instead.
if (!args.includes('--no-probe')) {
  const unusable = []
  for (const entry of models) {
    const probe = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: entry.name,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }).catch(() => undefined)
    if (probe === undefined) {
      unusable.push(`${entry.name}: gateway unreachable during probe`)
    } else if (!probe.ok) {
      const text = await probe.text().catch(() => '')
      const reason = /hard_credit|out-of-credit/iu.test(text)
        ? 'upstream plan does not cover it'
        : `HTTP ${probe.status}`
      unusable.push(`${entry.name}: ${reason}`)
      entry.labelOverride += ' ⚠'
    }
  }
  if (unusable.length > 0) {
    console.error(`\n${unusable.length} model(s) failed a live probe (kept in the list, marked ⚠):`)
    for (const line of unusable) console.error(`  - ${line}`)
  }
}

const document = { inferenceModels: models }
console.log(JSON.stringify(document, null, 2))
console.error(`\n${models.length} model(s)${provider === undefined ? '' : ` from ${provider}`}.`)
console.error('Paste the JSON above into Configure third-party inference → Models.')
console.error('The first entry is the default model for new conversations.')
