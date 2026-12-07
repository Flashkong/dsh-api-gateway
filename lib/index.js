/**
 * DSH API Gateway — expose every registered model provider through the
 * Anthropic Messages, OpenAI Chat Completions, and OpenAI Responses APIs.
 *
 * The gateway is a *consumer* of the harness `llm` registry, never a provider
 * of it: it registers no adapter, so it cannot collide with — or duplicate the
 * login and credential work of — connector plugins such as `dsh-connect-trae`
 * or `dsh-connect-workbuddy`. Whatever those plugins mount shows up here the
 * moment it appears in `ctx.llm.listProviders()`.
 *
 * ```
 * Claude Code / Codex / OpenCode
 *   -> POST /v1/messages | /v1/chat/completions | /v1/responses
 *   -> dsh-api-gateway (this plugin, its own listener)
 *   -> ctx.llm.stream({provider, model, messages, tools, …})
 *   -> the adapter the connector plugin registered
 *   -> upstream
 * ```
 *
 * The listener is its own socket rather than a route on DSH's web server: the
 * port a coding agent is pointed at belongs to the user and must stay stable
 * across DSH restarts and web-port changes.
 *
 * @module dsh-api-gateway
 */

import http from 'node:http'

import { ModelCatalog } from './catalog.js'
import { Config, DEFAULT_API_KEY } from './config.js'
import { handleCountTokens, handleMessages } from './endpoints/anthropic.js'
import { handleChatCompletions } from './endpoints/chat.js'
import { handleResponses } from './endpoints/responses.js'
import { modelRow } from './openai.js'
import {
  bearerOf,
  corsHeaders,
  json,
  keyMatches,
  messageOf,
  openAiError,
} from './wire.js'

export const name = 'dsh-api-gateway'

/** The `llm` registry is the only dependency: no adapter, no web server row. */
export const inject = ['llm']

export { Config } from './config.js'
export { ModelCatalog } from './catalog.js'

/** Every surface lives under this prefix. */
const PREFIX = '/v1'

/**
 * Resolve the effective settings once per request.
 *
 * Schemastery hands back a live config object whose fields are accessors, so a
 * changed value reaches the next request without re-mounting the plugin.
 */
export function readSettings(config) {
  const read = (key, fallback) => {
    const value = config?.[key]
    if (value === undefined) return fallback
    return typeof value?.get === 'function' ? value.get() : value
  }
  return {
    enabled: read('enabled', true) !== false,
    host: String(read('host', '127.0.0.1') ?? '127.0.0.1'),
    port: Number(read('port', 8787)) || 0,
    portFallback: read('portFallback', true) !== false,
    apiKey: String(read('apiKey', '') ?? ''),
    allowAnonymous: read('allowAnonymous', false) === true,
    exposeProviders: Array.isArray(read('exposeProviders', [])) ? read('exposeProviders', []) : [],
    hideProviders: Array.isArray(read('hideProviders', [])) ? read('hideProviders', []) : [],
    modelNaming: read('modelNaming', 'provider-slash') === 'bare' ? 'bare' : 'provider-slash',
    defaultProvider: String(read('defaultProvider', '') ?? ''),
    maxBodyBytes: Number(read('maxBodyBytes', 8 * 1024 * 1024)) || 8 * 1024 * 1024,
    heartbeatMs: Number(read('heartbeatMs', 15000)) || 0,
    catalogTtlMs: Number(read('catalogTtlMs', 30000)) || 0,
    requestTimeoutMs: Number(read('requestTimeoutMs', 600000)) || 0,
    advertiseUnreachable: read('advertiseUnreachable', false) === true,
  }
}

/**
 * Build the request handler for one gateway instance.
 *
 * Exported so a test — or a caller that wants the surface without the DSH
 * plugin lifecycle — can mount the same routes on any `http.Server`.
 *
 * @param {object} deps - `{ctx, catalog, settings, warn}`
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createHandler(deps) {
  const { catalog, settings, warn } = deps

  /** Answer a CORS preflight, and report whether the request was one. */
  const preflight = (req, res) => {
    if (req.method !== 'OPTIONS') return false
    res.writeHead(204, corsHeaders())
    res.end()
    return true
  }

  /**
   * Enforce the shared secret.
   *
   * A configured key is enforced unless `allowAnonymous` is set; with no key
   * configured the caller is trusted, which is only sound together with the
   * loopback bind the default config applies.
   */
  const authorized = (req, res) => {
    const { apiKey, allowAnonymous } = settings()
    if (apiKey === '') return true
    if (keyMatches(bearerOf(req), apiKey)) return true
    if (allowAnonymous) return true
    openAiError(res, 401, 'authentication_error', 'missing or invalid API key')
    return false
  }

  const handleModels = async (req, res) => {
    if (req.method !== 'GET') {
      openAiError(res, 405, 'invalid_request_error', 'method not allowed')
      return
    }
    if (!authorized(req, res)) return
    const { models, failures } = await catalog.read()
    const created = Math.floor(Date.now() / 1000)
    json(res, 200, {
      object: 'list',
      data: models.map(entry => modelRow(entry, created)),
      ...failures.length > 0 ? { x_gateway_failures: failures } : {},
    })
  }

  const handleStatus = (req, res) => {
    if (req.method !== 'GET') {
      openAiError(res, 405, 'invalid_request_error', 'method not allowed')
      return
    }
    const current = settings()
    json(res, 200, {
      name,
      version: '1.0.0',
      enabled: current.enabled,
      providers: catalog.providerIds(),
      routes: [
        'GET /v1/models',
        'POST /v1/messages',
        'POST /v1/messages/count_tokens',
        'POST /v1/chat/completions',
        'POST /v1/responses',
      ],
      modelNaming: current.modelNaming,
    })
  }

  const table = new Map([
    [`${PREFIX}/models`, handleModels],
    [`${PREFIX}/messages`, handleMessages],
    [`${PREFIX}/messages/count_tokens`, handleCountTokens],
    [`${PREFIX}/chat/completions`, handleChatCompletions],
    [`${PREFIX}/responses`, handleResponses],
    // Health lives outside the client-facing prefix so a model picker probing
    // `/v1/models` never confuses it for a model.
    ['/api-gateway', handleStatus],
  ])

  return async (req, res) => {
    if (preflight(req, res)) return
    let path
    try {
      path = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') || '/'
    } catch {
      openAiError(res, 400, 'invalid_request_error', 'malformed request URL')
      return
    }
    const handler = table.get(path)
    if (handler === undefined) {
      openAiError(res, 404, 'not_found_error', `no route for ${req.method} ${path}`)
      return
    }
    if (!settings().enabled) {
      openAiError(res, 503, 'server_error', 'the API gateway is switched off')
      return
    }
    try {
      await handler(req, res, deps)
    } catch (error) {
      warn(`dsh-api-gateway: ${path} failed`, error)
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      openAiError(res, 500, 'server_error', messageOf(error))
    }
  }
}

/**
 * Bind the listener, falling back to a free port when the configured one is taken.
 * @returns {Promise<{server: import('node:http').Server, port: number, fellBack: boolean}>}
 */
function listen(server, host, port, allowFallback) {
  return new Promise((resolve, reject) => {
    const attempt = (candidate, fallback) => {
      const onError = (error) => {
        server.off('listening', onListening)
        if (fallback && (error.code === 'EADDRINUSE' || error.code === 'EACCES')) {
          attempt(0, false)
          return
        }
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve({ port: server.address().port, fellBack: candidate !== port })
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(candidate, host)
    }
    attempt(port, allowFallback)
  })
}

/**
 * Verify the harness `llm` surface this gateway is written against.
 *
 * `engines.dsh` already pins the DSH release range, but it cannot prove the
 * shape of a service interface: a future release could keep the version range
 * valid and still rename `stream` or `listModels`. Checking the methods at
 * mount turns that from a confusing 500 on the first request into one clear
 * diagnostic at load time.
 *
 * @returns {string[]} names of the methods that are missing, empty when the
 *   surface is usable.
 */
export function missingLlmMethods(ctx) {
  const llm = ctx.get?.('llm')
  if (llm === undefined) return ['llm (the service is not registered)']
  const required = ['stream', 'listProviders', 'listModels', 'resolveModelInfo']
  return required.filter(method => typeof llm[method] !== 'function')
}

/**
 * Mount the gateway.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {object} config - resolved plugin config.
 */
export function apply(ctx, config) {
  const settings = () => readSettings(config)
  const warn = (message, error) => {
    ctx.logger?.warn?.(message)
    if (error !== undefined) ctx.logger?.warn?.(error)
  }

  const missing = missingLlmMethods(ctx)
  if (missing.length > 0) {
    // Refuse loudly instead of mounting a listener that answers every request
    // with a generic 500. The message names what to check.
    const detail = missing.join(', ')
    ctx.logger?.error?.(
      `dsh-api-gateway: this DSH build does not expose the llm surface the gateway needs (missing: ${detail}). `
      + 'The plugin was written for DSH 0.2.x; install a build that provides it, or upgrade the plugin.',
    )
    throw new Error(`dsh-api-gateway requires ctx.llm.${missing[0]}; missing: ${detail}`)
  }

  const catalog = new ModelCatalog({ ctx, settings, warn })
  // A provider topology change invalidates the catalog immediately: a connector
  // plugin that finishes signing in should not wait out a TTL.
  ctx.on('llm/adapters-updated', () => { catalog.invalidate() })
  ctx.on('llm/models-updated', () => { catalog.invalidate() })

  // Publish this entry's settings namespace so the Plugins view can render a
  // form for it. Without this the page's `formFor(entryId)` finds no namespace
  // in the served configuration list and returns undefined, so the form slot is
  // registered but never given a form — the page renders as if it had no fields.
  //
  // `auto: false` keeps writes explicit: the surface shows the bundled defaults
  // and only stores what the user actually changes, instead of materializing a
  // full user section on first read.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const handler = createHandler({ ctx, catalog, settings, warn })
  const server = http.createServer((req, res) => {
    void handler(req, res).catch((error) => {
      warn('dsh-api-gateway: unhandled request failure', error)
      if (!res.headersSent) {
        res.writeHead(400)
        res.end()
      } else if (!res.writableEnded) {
        res.destroy()
      }
    })
  })

  ctx.effect(async () => {
    const current = settings()
    if (!current.enabled) {
      ctx.logger?.info?.('dsh-api-gateway: disabled by configuration')
      return () => {}
    }
    // Two configurations are dangerous enough to say out loud at every start,
    // because neither shows up as an error until someone else finds it.
    if (current.apiKey === '') {
      ctx.logger?.warn?.(
        'dsh-api-gateway: apiKey is empty, so every request is accepted without a credential. '
        + 'This is only safe while listening on loopback.',
      )
    } else if (current.apiKey === DEFAULT_API_KEY && !isLoopback(current.host)) {
      ctx.logger?.warn?.(
        `dsh-api-gateway: listening on ${current.host} with the default apiKey. `
        + 'Anyone on this network can use your models. Set a real apiKey in the profile configuration.',
      )
    }
    const bound = await listen(server, current.host, current.port, current.portFallback)
    if (bound.fellBack) {
      ctx.logger?.warn?.(`dsh-api-gateway: port ${current.port} was taken; listening on ${bound.port} instead`)
    }
    ctx.logger?.info?.(`dsh-api-gateway: listening on http://${current.host}:${bound.port}${PREFIX}`)
    return async () => {
      server.closeAllConnections?.()
      await new Promise((resolve) => { server.close(() => resolve()) })
    }
  }, 'dsh-api-gateway.listen')
}

/**
 * Whether a bind address stays on this machine.
 *
 * A narrow check on purpose: the listener already rejects wildcard addresses,
 * so this only needs to answer "is this loopback" for the startup warning, and
 * anything it does not recognize is treated as reachable from the network.
 */
function isLoopback(host) {
  const bare = String(host ?? '').replace(/%.*$/u, '')
  return bare === '::1' || bare === 'localhost' || /^127\./u.test(bare) || /^::ffff:127\./u.test(bare)
}
