/**
 * Plugin configuration.
 *
 * Every field is optional so a bare `- id: dsh-api-gateway` row works: the
 * defaults describe a loopback gateway with no key, which is what a local
 * Claude Code / Codex / OpenCode setup wants.
 *
 * @module dsh-api-gateway/config
 */

import z from '@deepseek-ai/schemastery'

/** Default listen port. Chosen to sit outside DSH's own web port range. */
export const DEFAULT_PORT = 8787

/** Default listen address: loopback only. */
export const DEFAULT_HOST = '127.0.0.1'

/**
 * Default shared secret.
 *
 * A coding agent's configuration demands a key field even when the server would
 * accept anything, so a fresh install needs *some* value to paste. This one is
 * a placeholder, not a secret: it is printed in the README and offers no
 * protection. It is still better than an empty default, because an empty key
 * disables the check and silently accepts every request, which leaves no way to
 * notice a wrong value in a client.
 */
export const DEFAULT_API_KEY = '123456'

export const Config = z.object({
  /** Whether the listener runs at all. */
  enabled: z.boolean().default(true).volatile(),

  /**
   * Listen address. A concrete IPv4/IPv6 literal. Loopback keeps the gateway on
   * this machine; any other literal exposes it on that interface, which is why
   * it stays a literal and never a hostname.
   */
  host: z.string().default(DEFAULT_HOST).volatile(),

  /** Listen port; `0` asks the OS for a free one. */
  port: z.natural().max(65535).default(DEFAULT_PORT).volatile(),

  /**
   * When the configured port is taken, bind a free one instead of failing.
   * The port actually bound is always logged.
   */
  portFallback: z.boolean().default(true),

  /**
   * Shared secret every request must present as `Authorization: Bearer …` or
   * `x-api-key`.
   *
   * The default is a well-known placeholder, not a secret: it exists so a fresh
   * install has something to paste into a coding agent, which insists on a key
   * field even when the server ignores it. Change it before binding a
   * non-loopback address.
   *
   * An empty string disables the check entirely — every caller is trusted.
   */
  apiKey: z.string().role('secret').default(DEFAULT_API_KEY).volatile(),

  /**
   * Accept requests with no credential even when {@link apiKey} is set.
   * Off by default: a configured key is meant to be enforced.
   */
  allowAnonymous: z.boolean().default(false),

  /**
   * Provider routes to expose. Empty exposes every route registered in the
   * `llm` registry — including ones a connector plugin adds later.
   */
  exposeProviders: z.array(z.string()).default([]),

  /** Provider routes to withhold, applied after {@link exposeProviders}. */
  hideProviders: z.array(z.string()).default([]),

  /**
   * How a model id is spelled to callers.
   * - `provider-slash`: `<provider>/<model>`, always unambiguous.
   * - `bare`: `<model>` alone when exactly one exposed route owns it.
   * Either style is always accepted on the way in.
   */
  modelNaming: z.union([z.const('provider-slash'), z.const('bare')]).default('provider-slash'),

  /**
   * Route used when a caller names a model without a provider prefix and more
   * than one route advertises it. Empty refuses such a call instead of guessing.
   */
  defaultProvider: z.string().default(''),

  /** Maximum accepted request body. */
  maxBodyBytes: z.natural().default(8 * 1024 * 1024),

  /** SSE comment-frame interval; `0` disables the heartbeat. */
  heartbeatMs: z.natural().default(15000),

  /** How long an advertised model catalog stays cached. */
  catalogTtlMs: z.natural().default(30000),

  /** Ceiling for one model call, after which the stream is aborted. */
  requestTimeoutMs: z.natural().default(600000),

  /**
   * Advertise every model a route reports, including ones a connector plugin
   * marks unreachable. Off by default: an advertised model a caller cannot use
   * is worse than a short list.
   */
  advertiseUnreachable: z.boolean().default(false),
})
