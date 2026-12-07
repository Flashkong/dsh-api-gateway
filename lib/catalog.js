/**
 * Model discovery and request routing over the harness `llm` registry.
 *
 * The gateway never registers a provider of its own. It reads what every
 * mounted adapter already advertises — including routes a connector plugin
 * adds at runtime — and answers two questions: "what can a caller ask for?"
 * and "which provider/model does this id mean?".
 *
 * @module dsh-api-gateway/catalog
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** How long a failed catalog read is remembered before it is retried. */
const FAILURE_TTL_MS = 5000

/** How long fetched connector rate tables are cached, in ms. */
const RATE_TTL_MS = 5 * 60 * 1000

/**
 * Normalize a connector rate into the gateway's `x<number>` display form.
 *
 * Doubao sends `{ text: '0.65x' }`, `{ text: '限时优惠 0.01x' }`, or a promo
 * label with no number. Other connectors already use `x0.06`. Extracting the
 * number keeps one spelling everywhere. Returns undefined for a promo label
 * with no parseable multiplier so a model never shows a misleading `x`.
 */
export function normalizeRate(rate) {
  const text = typeof rate === 'string' ? rate : typeof rate?.text === 'string' ? rate.text : ''
  // Accept both the doubao spelling (`0.65x`, `限时优惠 0.01x`) and the
  // already-normalized one (`x0.06`). Require an `x` next to the number so a
  // promo label with other digits is not mistaken for a rate.
  const match = /(?:(\d+(?:\.\d+)?)\s*x|x\s*(\d+(?:\.\d+)?))/iu.exec(text)
  if (match === null) return undefined
  return `x${match[1] ?? match[2]}`
}

/**
 * Read the rate table for one provider from model-rates.json.
 *
 * That file is generated at gateway startup by `scripts/refresh-rates.mjs`,
 * which runs in its own process where DSH_WEB_URL points at the live web port.
 * Reading the file here (rather than fetching in-process) avoids the late port
 * allocation and loopback-origin guard that make an in-process fetch fail.
 *
 * @returns {Map<string, string>} raw model id -> `x<rate>`.
 */
function readRates(provider) {
  try {
    const path = process.env.DSH_GATEWAY_RATES_FILE
      || fileURLToPath(new URL('../model-rates.json', import.meta.url))
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const table = parsed?.[provider]
    if (table === null || typeof table !== 'object') return new Map()
    const out = new Map()
    for (const [id, value] of Object.entries(table)) {
      const rate = normalizeRate(value)
      if (rate !== undefined) out.set(id, rate)
    }
    return out
  } catch {
    return new Map()
  }
}

/**
 * Turn a provider's human-facing model name into a readable id segment.
 *
 * Connectors register opaque internal keys (`5`, `person-deepseek-v4-1-flash-261017`,
 * `qfmodel`) that name nothing to a person. The readable form is already in the
 * `name` field, so this derives the public id from it instead: whitespace becomes
 * a hyphen, a trailing pricing suffix (` · x0.06`) is dropped, and characters
 * that make poor ids are removed. CJK letters and dots are kept, so the result
 * stays close to what the provider calls the model (`豆包-2.1-Pro`).
 *
 * Returns undefined when no usable name is left, in which case the caller keeps
 * the raw id rather than inventing one.
 */
function slugOf(name) {
  if (typeof name !== 'string' || name === '') return undefined
  // Everything after a middle dot is usage/pricing metadata, not part of a name.
  let segment = name.split('·')[0].trim()
  if (segment === '') return undefined
  segment = segment
    .replace(/\s+/gu, '-')
    .replace(/[()（）[\]{}<>/\\|,"'`*_^~!?。、，；：]/gu, '')
  return segment === '' ? undefined : segment
}

/**
 * Prefix every Claude Desktop alias carries.
 *
 * `claude` satisfies the client's whitelist; nothing after it may contain a
 * third-party vendor token, which is why the remainder is a digest rather than a
 * readable name. See {@link ModelCatalog#aliasOf}.
 */
const ALIAS_PREFIX = 'claude-gw-'

/** A catalog entry as this gateway presents it. */
/**
 * @typedef {object} CatalogModel
 * @property {string} id - the readable public id callers send (`provider/中文名`).
 * @property {string} provider - owning provider route.
 * @property {string} model - exact model id the provider accepts (routing key).
 * @property {string} name - display name.
 * @property {string} rawId - the raw `provider/key` id, used only as a collision fallback.
 * @property {string} publicIdSegment - the readable id segment after the provider.
 * @property {string} [description]
 * @property {number} [contextWindow]
 * @property {number} [maxTokens]
 * @property {readonly string[]} [inputModalities]
 */

/**
 * Read and index the models of every exposed provider route.
 *
 * One broken adapter must not blank the catalog: a route whose `listModels`
 * throws contributes nothing and is reported through `failures`, which the
 * health surface and the log both read.
 */
export class ModelCatalog {
  /**
   * @param {object} options
   * @param {import('@deepseek-ai/cordis').Context} options.ctx - host context holding `llm`.
   * @param {() => object} options.settings - current resolved plugin config.
   * @param {(message: string, error?: unknown) => void} [options.warn]
   */
  constructor({ ctx, settings, warn }) {
    this.ctx = ctx
    this.settings = settings
    this.warn = warn ?? (() => {})
    /** @type {Map<string, {at: number, models: CatalogModel[], failures: Array<{provider: string, message: string}>}>} */
    this.cache = new Map()
    /** @type {Map<string, {at: number, rates: Map<string, string>}>} */
    this.rateCache = new Map()
  }

  /** Drop every cached read, so the next call re-interrogates the registry. */
  invalidate() {
    this.cache.clear()
    this.rateCache.clear()
  }

  /**
   * Rate table for a provider, cached briefly so /v1/models does not hammer the
   * connector's web route on every listing.
   */
  ratesFor(provider) {
    const hit = this.rateCache.get(provider)
    const now = Date.now()
    if (hit !== undefined && now - hit.at < RATE_TTL_MS) return hit.rates
    const rates = readRates(provider)
    this.rateCache.set(provider, { at: now, rates })
    return rates
  }

  /** Provider routes currently exposed by configuration. */
  providerIds() {
    const settings = this.settings()
    const exposed = settings.exposeProviders ?? []
    const hidden = new Set(settings.hideProviders ?? [])
    const registered = this.ctx.llm.listProviders().map(provider => provider.id)
    const selected = exposed.length === 0 ? registered : exposed.filter(id => registered.includes(id))
    return selected.filter(id => !hidden.has(id))
  }

  /** Display metadata for one provider route, or undefined when unregistered. */
  providerInfo(provider) {
    return this.ctx.llm.listProviders().find(candidate => candidate.id === provider)
  }

  /**
   * Every model of every exposed route, cached for `catalogTtlMs`.
   * @returns {Promise<{models: CatalogModel[], failures: Array<{provider: string, message: string}>}>}
   */
  async read() {
    const ttl = Number(this.settings().catalogTtlMs) || 0
    const key = this.providerIds().join('\u0000')
    const hit = this.cache.get(key)
    const now = Date.now()
    if (hit !== undefined && now - hit.at < (hit.failures.length > 0 ? Math.min(ttl, FAILURE_TTL_MS) : ttl)) {
      return { models: hit.models, failures: hit.failures }
    }

    const models = []
    const failures = []
    const seen = new Set()
    const providerIds = this.providerIds()
    // Fetch rate tables for providers that keep rates outside the model name.
    // Done once per read, not per model.
    const rateTables = new Map()
    for (const provider of providerIds) rateTables.set(provider, this.ratesFor(provider))
    for (const provider of providerIds) {
      let listed
      try {
        listed = await this.ctx.llm.listModels(provider)
      } catch (error) {
        failures.push({ provider, message: error instanceof Error ? error.message : String(error) })
        this.warn(`dsh-api-gateway: provider "${provider}" refused its model listing`, error)
        continue
      }
      const rates = rateTables.get(provider) ?? new Map()
      for (const model of listed ?? []) {
        if (typeof model?.id !== 'string' || model.id === '') continue
        const rawId = `${provider}/${model.id}`
        if (seen.has(rawId)) continue
        seen.add(rawId)
        let displayName = typeof model.name === 'string' && model.name !== '' ? model.name : model.id
        // Append the connector's rate when it did not fold one into `name`
        // itself. Other connectors already print ` · x0.06`; keep one shape.
        const rate = rates.get(model.id)
        if (rate !== undefined && !/\bx[\d.]+\b/iu.test(displayName)) {
          displayName = `${displayName} · ${rate}`
        }
        // Extract the normalized rate for surfaces that format the model row
        // themselves (e.g. the status page) instead of printing `name` verbatim.
        const rateMatch = /(x\d+(?:\.\d+)?)/iu.exec(displayName)
        models.push({
          id: rawId,
          provider,
          model: model.id,
          name: displayName,
          ...rateMatch !== null ? { rate: rateMatch[1] } : {},
          // The raw `provider/key` id, kept only as the collision fallback: two
          // models in one provider can share a readable name, and the loser
          // needs a distinct id. It is never accepted as a caller-supplied id.
          rawId,
          ...typeof model.description === 'string' ? { description: model.description } : {},
          ...Array.isArray(model.inputModalities) ? { inputModalities: [...model.inputModalities] } : {},
        })
      }
    }

    // Derive the public id from each model's display name. When two models in
    // one provider share a readable name (e.g. workbuddy's two "Hy4 flash"
    // tiers), the first keeps the plain name and each later one gets a numeric
    // suffix: `Hy4-flash`, `Hy4-flash-2`, `Hy4-flash-3`. Every entry stays
    // readable and uniquely addressable.
    for (const entry of models) {
      const slug = slugOf(entry.name)
      entry.baseSegment = slug ?? entry.model
    }
    const usedIds = new Set()
    for (const entry of models) {
      let segment = entry.baseSegment
      let suffix = 1
      let candidate = `${entry.provider}/${segment}`
      while (usedIds.has(candidate)) {
        suffix += 1
        segment = `${entry.baseSegment}-${suffix}`
        candidate = `${entry.provider}/${segment}`
      }
      usedIds.add(candidate)
      entry.publicIdSegment = segment
      entry.id = candidate
    }

    // Context windows come from the per-model resolver, which is a second round
    // trip per model. It is best-effort: an adapter that does not answer leaves
    // the field out rather than failing the listing.
    await Promise.all(models.map(async (entry) => {
      try {
        const resolved = await this.ctx.llm.resolveModelInfo(entry.provider, entry.model)
        const contextWindow = resolved?.context?.contextWindow
        if (Number.isInteger(contextWindow) && contextWindow > 0) entry.contextWindow = contextWindow
        const maxTokens = resolved?.defaultMaxTokens
        if (Number.isInteger(maxTokens) && maxTokens > 0) entry.maxTokens = maxTokens
      } catch {
        // A model whose exact metadata is unavailable is still routable.
      }
    }))

    const snapshot = { at: now, models, failures }
    this.cache.set(key, snapshot)
    return { models, failures }
  }

  /**
   * Resolve a caller-supplied model id to the exact provider route and model.
   *
   * Accepted spellings, in order: an exact catalog id (`provider/model`), a
   * bare model id owned by exactly one route, and a bare model id whose owner
   * is named by `defaultProvider`. Anything else is a 404 the caller can act
   * on, because guessing would silently bill the wrong route.
   *
   * @param {string} requested - the id as the caller sent it.
   * @returns {Promise<{provider: string, model: string, entry: CatalogModel} | {error: string}>}
   */
  async resolve(requested) {
    const wanted = typeof requested === 'string' ? requested.trim() : ''
    if (wanted === '') return { error: '`model` is required' }
    const { models, failures } = await this.read()

    const exact = models.find(entry => entry.id === wanted)
    if (exact !== undefined) return { provider: exact.provider, model: exact.model, entry: exact }

    // Claude Desktop rejects any model id that does not look Anthropic: its
    // gateway validator keeps a name only when it contains `claude`, `anthropic`,
    // `sonnet`, `opus`, or `haiku`. A provider-prefixed id like `trae/glm-5.3` is
    // therefore refused before a request is ever sent, so the picker cannot offer
    // this catalogue under its real names.
    //
    // The workaround is an alias the client accepts and this side maps back. The
    // mapping is derived, not stored: the alias encodes the real id in a form
    // that survives the client's naming rules, and `aliasOf`/`resolveAlias` are
    // exact inverses. Nothing is guessed — an alias that does not decode to a
    // served id still 404s with the real catalogue in the message.
    const aliased = this.resolveAlias(wanted, models)
    if (aliased !== undefined) return aliased

    // A bare readable segment (`豆包-2.1-Pro`, `Qwen3.8-Flash`) resolves when
    // exactly one model owns it. Raw upstream keys (`5`, `qfmodel`) are not
    // accepted — callers must use the advertised readable id.
    const owners = models.filter(entry => entry.publicIdSegment === wanted)
    if (owners.length === 1) {
      return { provider: owners[0].provider, model: owners[0].model, entry: owners[0] }
    }

    const preferred = this.settings().defaultProvider
    if (owners.length > 1 && preferred !== '') {
      const chosen = owners.find(entry => entry.provider === preferred)
      if (chosen !== undefined) return { provider: chosen.provider, model: chosen.model, entry: chosen }
    }

    if (models.length === 0) {
      const detail = failures.length > 0
        ? `every exposed provider refused its listing (${failures.map(f => `${f.provider}: ${f.message}`).join('; ')})`
        : 'no provider route is registered in the harness'
      return { error: `no models are available: ${detail}` }
    }
    if (owners.length > 1) {
      const providers = [...new Set(owners.map(entry => entry.provider))].join(', ')
      return {
        error: `model "${wanted}" is offered by several providers (${providers}); send "${owners[0].id}" or set a default provider`,
      }
    }
    return { error: `model "${wanted}" is not offered by any exposed provider` }
  }

  /**
   * The alias a Claude Desktop client can accept for one served model.
   *
   * Claude Desktop's gateway validator is two rules, not one, and the second is
   * the one that bites:
   *
   * 1. The id must contain `claude`, `anthropic`, `sonnet`, `opus`, `haiku`,
   *    `fable`, or `mythos`.
   * 2. The id must NOT contain a third-party vendor token. Its denylist covers
   *    `deepseek`, `glm`, `qwen`, `gpt`, `kimi`, `llama`, `mistral`, `gemini`,
   *    `openai`, and about thirty more, matched case-insensitively.
   *
   * Rule 2 means a readable alias like `claude-gw-trae--glm-5.3` is still
   * rejected — the model name carries the banned word. The alias therefore must
   * not spell the model out at all, which is why it is a digest: the first eight
   * hex digits of SHA-256 over the real id.
   *
   * A digest is resolved by recomputing it for every served model rather than by
   * storing a table, so the mapping is still derived and cannot drift from the
   * catalogue. Eight hex digits give 4.3e9 values; the collision check in
   * {@link resolveAlias} turns a clash into a clear error instead of a wrong
   * model.
   *
   * @param {string} id - the served model id.
   * @returns {string} the alias to advertise to a Claude Desktop client.
   */
  aliasOf(id) {
    return `${ALIAS_PREFIX}${createHash('sha256').update(String(id)).digest('hex').slice(0, 8)}`
  }

  /**
   * Decode an alias produced by {@link aliasOf} and resolve it against the
   * catalogue.
   *
   * Resolution recomputes each served model's digest and compares, so an alias
   * naming a model that is not served returns undefined and the caller falls
   * through to its normal "not offered" error. Two models sharing a digest is
   * reported rather than resolved arbitrarily — silently picking one would bill
   * the wrong route.
   *
   * @param {string} wanted - the id the caller sent.
   * @param {ReadonlyArray<CatalogModel>} models - the served catalogue.
   * @returns {{provider: string, model: string, entry: CatalogModel} | {error: string} | undefined}
   */
  resolveAlias(wanted, models) {
    if (!wanted.startsWith(ALIAS_PREFIX)) return undefined
    const matches = models.filter(candidate => this.aliasOf(candidate.id) === wanted)
    if (matches.length === 0) return undefined
    if (matches.length > 1) {
      return {
        error: `alias "${wanted}" is ambiguous: it maps to ${matches.map(entry => `"${entry.id}"`).join(', ')}`,
      }
    }
    const [entry] = matches
    return { provider: entry.provider, model: entry.model, entry }
  }

  /**
   * The public id a caller should use for one exact route.
   *
   * Prefers the readable advertised id from the catalog so a response echoes
   * the same name the caller saw in /v1/models, not the raw upstream key. Falls
   * back to the constructed form when the entry is not in the catalog (e.g. a
   * synthetic route in a test).
   */
  publicId(provider, model) {
    const bare = this.settings().modelNaming === 'bare'
    const cached = this.cache
    for (const snapshot of cached.values()) {
      const entry = snapshot.models.find(row => row.provider === provider && row.model === model)
      if (entry !== undefined) {
        return bare ? entry.publicIdSegment : entry.id
      }
    }
    return bare ? model : `${provider}/${model}`
  }
}
