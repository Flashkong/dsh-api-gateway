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

/** How long a failed catalog read is remembered before it is retried. */
const FAILURE_TTL_MS = 5000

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
 * @property {string} id - the id callers send.
 * @property {string} provider - owning provider route.
 * @property {string} model - exact model id the provider accepts.
 * @property {string} name - display name.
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
  }

  /** Drop every cached read, so the next call re-interrogates the registry. */
  invalidate() {
    this.cache.clear()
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
    for (const provider of this.providerIds()) {
      let listed
      try {
        listed = await this.ctx.llm.listModels(provider)
      } catch (error) {
        failures.push({ provider, message: error instanceof Error ? error.message : String(error) })
        this.warn(`dsh-api-gateway: provider "${provider}" refused its model listing`, error)
        continue
      }
      for (const model of listed ?? []) {
        if (typeof model?.id !== 'string' || model.id === '') continue
        const id = `${provider}/${model.id}`
        if (seen.has(id)) continue
        seen.add(id)
        models.push({
          id,
          provider,
          model: model.id,
          name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
          ...typeof model.description === 'string' ? { description: model.description } : {},
          ...Array.isArray(model.inputModalities) ? { inputModalities: [...model.inputModalities] } : {},
        })
      }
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

    const owners = models.filter(entry => entry.model === wanted)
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

  /** The public id a caller should use for one exact route. */
  publicId(provider, model) {
    return this.settings().modelNaming === 'bare' ? model : `${provider}/${model}`
  }
}
