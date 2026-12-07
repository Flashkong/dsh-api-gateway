/**
 * HTTP, SSE, authentication, and error-envelope plumbing shared by the three
 * wire surfaces this gateway serves.
 *
 * Nothing here knows about models: it owns request bodies, response framing,
 * bearer comparison, and the two error dialects (OpenAI-shaped and
 * Anthropic-shaped) so the codecs can stay pure.
 *
 * @module dsh-api-gateway/wire
 */

import crypto from 'node:crypto'

/** Default ceiling for one request body. A gateway on loopback rarely needs more. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024

/** How long a streaming answer may stay silent before an SSE comment frame goes out. */
export const SSE_HEARTBEAT_MS = 15000

/** An error carrying the HTTP status the caller should see. */
export class WireError extends Error {
  constructor(message, statusCode = 400, code) {
    super(String(message))
    this.name = 'WireError'
    this.statusCode = statusCode
    if (typeof code === 'string' && code !== '') this.code = code
  }
}

/**
 * Read and JSON-parse one request body.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit - maximum accepted byte length
 * @returns {Promise<any>} the parsed body (`{}` for an empty body)
 */
export function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        fail(new WireError(`request body exceeds ${limit} bytes`, 413, 'PAYLOAD_TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', error => fail(new WireError(String(error?.message ?? error), 400, 'BODY_READ_FAILED')))
    req.on('end', () => {
      if (settled) return
      settled = true
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch (error) {
        reject(new WireError(`request body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, 400, 'INVALID_JSON'))
      }
    })
  })
}

/** Headers every answer carries so a browser-based client on another origin works. */
export function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, x-goog-api-key, anthropic-version, anthropic-beta, openai-organization, openai-beta, x-stainless-lang, x-stainless-package-version, x-stainless-os, x-stainless-arch, x-stainless-runtime, x-stainless-runtime-version, x-stainless-retry-count, x-stainless-timeout',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-max-age': '600',
  }
}

/** Answer with a JSON body. */
export function json(res, status, value) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    ...corsHeaders(),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Open an SSE response. */
export function openSse(res) {
  if (res.writableEnded || res.destroyed) return false
  res.writeHead(200, {
    ...corsHeaders(),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  return true
}

/**
 * Keep the transport active while a reasoning model thinks.
 *
 * A comment frame is ignored by every SSE client but is a real byte on the
 * socket, which is what keeps proxies and the client's own idle watchdog from
 * giving up during a long silence before the first token.
 * @returns {() => void} stop function
 */
export function startHeartbeat(res, intervalMs = SSE_HEARTBEAT_MS) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {}
  const timer = setInterval(() => {
    if (res.writableEnded === true || res.destroyed === true) return
    res.write(': ping\n\n')
  }, intervalMs)
  timer.unref?.()
  const stop = () => clearInterval(timer)
  res.once('close', stop)
  return stop
}

/** Write one `data:`-only SSE frame (the OpenAI shape). */
export function sendSse(res, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

/** Write one named-event SSE frame (the Anthropic / Responses shape). */
export function sendEvent(res, event, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
}

/** The bearer token a caller presented, from either header spelling. */
export function bearerOf(req) {
  const header = String(req.headers.authorization ?? '')
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim()
  const key = req.headers['x-api-key']
  return typeof key === 'string' ? key.trim() : ''
}

/** Constant-time comparison of a presented token against the configured key. */
export function keyMatches(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false
  if (expected === '') return false
  const a = crypto.createHash('sha256').update(presented).digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

/** OpenAI's error envelope. */
export function openAiError(res, status, type, message, code) {
  json(res, status, {
    error: {
      message: String(message),
      type,
      ...typeof code === 'string' && code !== '' ? { code } : {},
    },
  })
}

/** Anthropic's error envelope. */
export function anthropicError(res, status, type, message) {
  json(res, status, { type: 'error', error: { type, message: String(message) } })
}

/** OpenAI error type for an HTTP status, when no better classification exists. */
export function openAiTypeFor(status) {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'server_error'
  return 'invalid_request_error'
}

/** Anthropic error type for an HTTP status. */
export function anthropicTypeFor(status) {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'api_error'
  return 'invalid_request_error'
}

/** Status an adapter failure should surface as, from its stable code or HTTP status. */
export function statusForFailure(failure) {
  const code = typeof failure?.code === 'string' ? failure.code : ''
  const byCode = {
    INVALID_CREDENTIAL: 401,
    MISSING_CREDENTIAL: 401,
    AUTHORIZATION_REQUIRED: 403,
    PERMISSION_DENIED: 403,
    QUOTA_EXHAUSTED: 429,
    RATE_LIMIT: 429,
    CLIENT_ERROR: 400,
    INVALID_REQUEST: 400,
    UNSUPPORTED_CONTENT: 400,
    UNSUPPORTED_OPTION: 400,
    UNSUPPORTED_REASONING_EFFORT: 400,
    MODEL_NOT_FOUND: 404,
    ABORTED: 400,
    TIMEOUT: 504,
    LLM_STREAM_IDLE_TIMEOUT: 504,
  }
  if (byCode[code] !== undefined) return byCode[code]
  const status = Number(failure?.status)
  if (Number.isInteger(status) && status >= 400 && status <= 599) return status
  // A connector adapter that wraps an upstream HTTP failure reports it inside
  // its message rather than in a structured field. Passing that status through
  // is what lets a caller see "your credential expired" instead of a generic
  // gateway fault it cannot act on.
  const carried = /(?:^|\D)(4\d{2}|5\d{2})(?:\D|$)/.exec(String(failure?.message ?? ''))
  if (carried !== null) {
    const parsed = Number(carried[1])
    if (parsed >= 400 && parsed <= 599) return parsed
  }
  return 502
}

/** A short, safe description of a thrown value. */
export function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}
