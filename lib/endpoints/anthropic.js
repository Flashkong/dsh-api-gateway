/**
 * `POST /v1/messages` and `POST /v1/messages/count_tokens`.
 *
 * This is the surface Claude Code and the Anthropic SDKs speak. The request is
 * projected into the same harness messages every other caller builds, so tool
 * pairing repair and image handling apply here unchanged, and the answer is
 * rendered straight from the chunk stream — no lossy round trip through
 * OpenAI's spelling.
 *
 * @module dsh-api-gateway/endpoints/anthropic
 */

import crypto from 'node:crypto'
import {
  anthropicFrames,
  anthropicMessage,
  countTokens,
  fromAnthropicRequest,
  newMessageState,
} from '../anthropic.js'
import { executableCalls, runModel } from '../runner.js'
import { toClaudeMessages } from '../messages.js'
import {
  anthropicError,
  anthropicTypeFor,
  json,
  messageOf,
  openSse,
  readBody,
  startHeartbeat,
  statusForFailure,
} from '../wire.js'

/**
 * Answer one Anthropic Messages request.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} deps - `{ctx, catalog, settings, warn}`
 */
export async function handleMessages(req, res, deps) {
  const { ctx, catalog, settings, warn } = deps
  let body
  try {
    body = await readBody(req, Number(settings.maxBodyBytes) || undefined)
  } catch (error) {
    anthropicError(res, error.statusCode ?? 400, 'invalid_request_error', messageOf(error))
    return
  }

  const parsed = fromAnthropicRequest(body)
  if (parsed.error !== undefined) {
    anthropicError(res, 400, 'invalid_request_error', parsed.error)
    return
  }

  const route = await catalog.resolve(parsed.model)
  if (route.error !== undefined) {
    anthropicError(res, 404, 'not_found_error', route.error)
    return
  }
  const publicModel = catalog.publicId(route.provider, route.model)
  const id = `msg_${crypto.randomBytes(12).toString('hex')}`

  // The system prompt rides the transcript as a leading system row rather than a
  // separate `system` field: the history projector folds a system row correctly
  // and the harness request vocabulary carries one either way.
  const messages = parsed.system === '' || parsed.system === undefined
    ? parsed.messages
    : [{ role: 'system', content: [{ type: 'text', text: parsed.system }] }, ...parsed.messages]

  const request = {
    model: parsed.model,
    messages,
    tools: parsed.tools,
    ...parsed.maxTokens === undefined ? {} : { maxTokens: parsed.maxTokens },
    ...parsed.temperature === undefined ? {} : { temperature: parsed.temperature },
    ...parsed.stop === undefined ? {} : { stop: parsed.stop },
    ...parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort },
  }

  const controller = new AbortController()
  const abort = () => { if (!controller.signal.aborted) controller.abort() }
  req.once('aborted', abort)
  req.socket?.once('close', abort)
  res.once('close', abort)

  try {
    if (parsed.stream !== true) {
      const outcome = await runModel({ ctx, catalog, settings, request, signal: controller.signal, warn })
      if (outcome.error !== undefined) {
        const status = statusForFailure(outcome.failure)
        anthropicError(res, status, anthropicTypeFor(status), outcome.error)
        return
      }
      json(res, 200, anthropicMessage(outcome, { model: publicModel, id }))
      return
    }

    if (!openSse(res)) return
    const stopHeartbeat = startHeartbeat(res, Number(settings.heartbeatMs) || 0)
    const state = newMessageState(id, publicModel)
    const write = frame => { if (!res.destroyed) res.write(frame) }

    const outcome = await runModel({
      ctx,
      catalog,
      settings,
      request,
      signal: controller.signal,
      warn,
      onChunk: (chunk) => {
        for (const frame of anthropicFrames(chunk, state)) write(frame)
      },
    })

    if (outcome.error !== undefined && state.finished !== true) {
      // The headers went out with the first frame's slot, so the status line is
      // spent. A client watching for `message_stop` would otherwise see a
      // truncated stream instead of the reason, so the failure is rendered as
      // the error event the protocol has for exactly this.
      for (const frame of anthropicFrames({
        type: 'finish',
        reason: { kind: outcome.aborted === true ? 'aborted' : 'error', failure: outcome.failure },
      }, state)) write(frame)
    }
    stopHeartbeat()
    if (!res.writableEnded && !res.destroyed) res.end()
  } finally {
    req.removeListener('aborted', abort)
    req.socket?.removeListener('close', abort)
    res.removeListener('close', abort)
  }
}

/**
 * `POST /v1/messages/count_tokens` — a local estimate, never a model call.
 */
export async function handleCountTokens(req, res, deps) {
  const { settings } = deps
  let body
  try {
    body = await readBody(req, Number(settings.maxBodyBytes) || undefined)
  } catch (error) {
    anthropicError(res, error.statusCode ?? 400, 'invalid_request_error', messageOf(error))
    return
  }
  json(res, 200, countTokens(body))
}

export { executableCalls, toClaudeMessages }
