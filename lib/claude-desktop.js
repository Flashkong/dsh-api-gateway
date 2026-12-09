/**
 * Build the Claude Desktop third-party-inference configuration document.
 *
 * Pure module shared by the CLI exporter and the in-page export endpoint, so
 * a config downloaded from the web UI is byte-for-byte the same one the CLI
 * would print. No I/O, no credentials read from disk — the caller supplies the
 * base URL, the key and the model rows.
 *
 * @module dsh-api-gateway/claude-desktop
 */

import { createHash } from 'node:crypto'

/**
 * The alias Claude Desktop accepts for one served model.
 *
 * Claude Desktop's gateway validator rejects ids containing a third-party
 * vendor token (`deepseek`, `glm`, `qwen`, …) and requires an Anthropic token.
 * A digest of the real id satisfies both. Mirrors `ModelCatalog#aliasOf`; the
 * round trip is pinned by scripts/test-alias.mjs.
 */
export function aliasOf(id) {
  return `claude-gw-${createHash('sha256').update(String(id)).digest('hex').slice(0, 8)}`
}

const BRANDS = {
  deepseek: 'DeepSeek', glm: 'GLM', qwen: 'Qwen', gpt: 'GPT', claude: 'Claude',
  hy: 'HY', kimi: 'Kimi', llama: 'Llama', mistral: 'Mistral', gemini: 'Gemini',
}
const titleCase = (part) => BRANDS[part.toLowerCase()]
  ?? (/^v\d/iu.test(part) || /^\d/u.test(part) ? part.toLowerCase() : part.charAt(0).toUpperCase() + part.slice(1))

/** Human label for one model row, preferring the provider's display name. */
export function labelFor(row) {
  const providerName = String(row.owned_by ?? '').split('-').map(titleCase).join(' ')
  if (typeof row.name === 'string' && row.name !== '') {
    return `${providerName} · ${row.name}`
  }
  const modelName = String(row.id ?? '').slice(String(row.id ?? '').indexOf('/') + 1).split('-').map(titleCase).join(' ')
  return `${providerName} · ${modelName}`
}

/**
 * Normalize a rate into `x<number>` form. Accepts `0.65x`, `x0.06`, and promo
 * labels like `限时优惠 0.01x`; returns undefined when there is no number.
 */
export function normalizeRate(rate) {
  const text = typeof rate === 'string' ? rate : typeof rate?.text === 'string' ? rate.text : ''
  const match = /(?:(\d+(?:\.\d+)?)\s*x|x\s*(\d+(?:\.\d+)?))/iu.exec(text)
  return match === null ? undefined : `x${match[1] ?? match[2]}`
}

/**
 * Append a rate to a row's display name when the connector did not fold one
 * into `name` itself. Mutates a copy; the input rows are left untouched.
 */
export function withRates(rows, rateByName) {
  return rows.map((row) => {
    if (row.owned_by !== 'doubao' || /\bx[\d.]+\b/iu.test(row.name ?? '')) return row
    const rate = rateByName.get(row.name)
    return rate === undefined ? row : { ...row, name: `${row.name} · ${rate}` }
  })
}

/**
 * Build the complete importable document.
 *
 * @param {object} options
 * @param {string} options.base - bare gateway origin (no trailing /v1).
 * @param {string} options.key - gateway API key to embed for the client.
 * @param {Array<object>} options.rows - /v1/models rows, already rate-decorated.
 * @returns {object} the Claude Desktop configuration document.
 */
export function buildDocument({ base, key, rows }) {
  // Do not declare supports1m / prefer1m. A gateway model's real window can be
  // anything (500K, 960K, 1M...), but those two flags are a binary 200K-vs-1M
  // claim: `prefer1m` forces every new session to assume 1M, and `supports1m`
  // adds a `[1m]` variant the gateway does not route. Both cause a model whose
  // window is below 1M to be treated as 1M and fail past its real limit.
  // Leaving them unset lets the runtime decide the window instead of hard-
  // claiming 1M — the same way a direct Claude-model configuration behaves.
  const inferenceModels = rows.map((row) => ({
    name: aliasOf(row.id),
    labelOverride: labelFor(row),
  }))
  return {
    inferenceProvider: 'gateway',
    inferenceCredentialKind: 'static',
    // Claude Desktop appends /v1/messages and /v1/models itself.
    inferenceGatewayBaseUrl: base,
    inferenceGatewayApiKey: key,
    inferenceGatewayAuthScheme: 'bearer',
    modelDiscoveryEnabled: false,
    inferenceModels,
  }
}
