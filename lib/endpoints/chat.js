/**
 * `POST /v1/chat/completions`.
 *
 * The dialect every OpenAI SDK, OpenCode, and most local harnesses speak. Two
 * wire-hygiene rules matter here and both are about the caller being able to
 * *execute* what comes back:
 *
 * - `tool_calls[].index` is renumbered from 0 per request. Upstream block
 *   indices are shared with reasoning and text blocks, so the first tool call of
 *   a thinking turn usually arrives as index 2+, and a client accumulating by
 *   index builds a sparse array with holes.
 * - A call the ceiling cut mid-JSON is not reported as executable, and
 *   `finish_reason` follows the calls that actually survived.
 *
 * @module dsh-api-gateway/endpoints/chat
 */

import crypto from 'node:crypto'
import { fromChatRequest, toOpenAiUsage } from '../openai.js'
import { executableCalls, runModel } from '../runner.js'
import {
  json,
  messageOf,
  openAiError,
  openAiTypeFor,
  openSse,
  readBody,
  sendSse,
  startHeartbeat,
  statusForFailure,
} from '../wire.js'

/**
 * Per-request tool-wire state: harness block index -> OpenAI tool index.
 *
 * A block is classified the moment it names itself; until then its argument
 * fragments are held, because a provider that streams arguments before the name
 * would otherwise leak fragments under an index the client cannot attach to a
 * call.
 */
function createToolWire() {
  const slots = new Map()
  const held = new Map()
  let nextIndex = 0
  const indexOf = (blockIndex) => {
    let assigned = slots.get(blockIndex)
    if (assigned === undefined) {
      assigned = nextIndex++
      slots.set(blockIndex, assigned)
    }
    return assigned
  }
  return {
    admit(chunk) {
      const blockIndex = chunk.index
      const name = typeof chunk.name === 'string' && chunk.name !== '' ? chunk.name : undefined
      const parked = held.get(blockIndex)
      if (name !== undefined) {
        held.delete(blockIndex)
        return {
          kind: 'forward',
          openAiIndex: indexOf(blockIndex),
          first: true,
          id: chunk.id ?? parked?.id,
          name,
          args: [...parked?.args ?? [], typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''].join(''),
        }
      }
      const id = chunk.id !== undefined && chunk.id !== '' ? chunk.id : parked?.id
      if (slots.has(blockIndex)) {
        return {
          kind: 'forward',
          openAiIndex: indexOf(blockIndex),
          first: false,
          id,
          args: typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '',
        }
      }
      const args = parked?.args ?? []
      if (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== '') args.push(chunk.argumentsDelta)
      held.set(blockIndex, { id, args })
      return { kind: 'hold' }
    },
  }
}

/**
 * Answer one Chat Completions request.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} deps - `{ctx, catalog, settings, warn}`
 */
export async function handleChatCompletions(req, res, deps) {
  const { ctx, catalog, settings, warn } = deps
  let body
  try {
    body = await readBody(req, Number(settings.maxBodyBytes) || undefined)
  } catch (error) {
    openAiError(res, error.statusCode ?? 400, 'invalid_request_error', messageOf(error))
    return
  }

  const parsed = fromChatRequest(body)
  if (parsed.error !== undefined) {
    openAiError(res, 400, 'invalid_request_error', parsed.error)
    return
  }

  const route = await catalog.resolve(parsed.model)
  if (route.error !== undefined) {
    openAiError(res, 404, 'not_found_error', route.error)
    return
  }
  const publicModel = catalog.publicId(route.provider, route.model)
  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)

  const controller = new AbortController()
  const abort = () => { if (!controller.signal.aborted) controller.abort() }
  req.once('aborted', abort)
  req.socket?.once('close', abort)
  res.once('close', abort)

  const request = {
    model: parsed.model,
    messages: parsed.messages,
    tools: parsed.tools,
    ...parsed.maxTokens === undefined ? {} : { maxTokens: parsed.maxTokens },
    ...parsed.temperature === undefined ? {} : { temperature: parsed.temperature },
    ...parsed.stop === undefined ? {} : { stop: parsed.stop },
    ...parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort },
    ...parsed.sessionId === undefined ? {} : { sessionId: parsed.sessionId },
  }

  try {
    if (parsed.stream !== true) {
      const outcome = await runModel({ ctx, catalog, settings, request, signal: controller.signal, warn })
      if (outcome.error !== undefined) {
        const status = statusForFailure(outcome.failure)
        openAiError(res, status, openAiTypeFor(status), outcome.error, outcome.failure?.code)
        return
      }
      const calls = executableCalls(outcome)
      json(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model: publicModel,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: outcome.text === '' ? null : outcome.text,
            refusal: null,
            ...calls.length > 0
              ? {
                tool_calls: calls.map(call => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
              : {},
            ...outcome.thinking !== '' ? { reasoning_content: outcome.thinking } : {},
          },
          finish_reason: calls.length > 0 ? 'tool_calls' : outcome.truncated === true ? 'length' : 'stop',
        }],
        usage: toOpenAiUsage(outcome.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
      return
    }

    if (!openSse(res)) return
    const stopHeartbeat = startHeartbeat(res, Number(settings.heartbeatMs) || 0)
    const tools = createToolWire()
    const envelope = () => ({ id, object: 'chat.completion.chunk', created, model: publicModel })

    sendSse(res, {
      ...envelope(),
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    })

    const outcome = await runModel({
      ctx,
      catalog,
      settings,
      request,
      signal: controller.signal,
      warn,
      onChunk: (chunk) => {
        if (res.destroyed) return
        if (chunk.type === 'text-delta') {
          sendSse(res, { ...envelope(), choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }] })
          return
        }
        if (chunk.type === 'reasoning-delta') {
          sendSse(res, { ...envelope(), choices: [{ index: 0, delta: { reasoning_content: chunk.text }, finish_reason: null }] })
          return
        }
        if (chunk.type === 'tool-call-delta') {
          const action = tools.admit(chunk)
          if (action.kind !== 'forward') return
          if (action.first) {
            sendSse(res, {
              ...envelope(),
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: action.openAiIndex,
                    id: action.id ?? `call_${action.openAiIndex}`,
                    type: 'function',
                    function: { name: action.name ?? '', arguments: '' },
                  }],
                },
                finish_reason: null,
              }],
            })
          }
          if (action.args !== '') {
            sendSse(res, {
              ...envelope(),
              choices: [{
                index: 0,
                delta: { tool_calls: [{ index: action.openAiIndex, function: { arguments: action.args } }] },
                finish_reason: null,
              }],
            })
          }
          return
        }
        if (chunk.type === 'usage') {
          sendSse(res, { ...envelope(), choices: [], usage: toOpenAiUsage(chunk.usage) })
        }
      },
    })

    if (outcome.error !== undefined) {
      // The status line went out with the first SSE header, so 200 is spent. A
      // turn the lane refused must still say so: answering it with a clean
      // `finish_reason: stop` and no content is the empty-200 this endpoint's
      // non-streaming branch exists to avoid.
      sendSse(res, {
        error: {
          message: outcome.error,
          type: outcome.aborted === true ? 'invalid_request_error' : 'server_error',
          ...outcome.failure?.code === undefined ? {} : { code: outcome.failure.code },
        },
      })
      if (!res.destroyed) res.write('data: [DONE]\n\n')
      stopHeartbeat()
      if (!res.writableEnded && !res.destroyed) res.end()
      return
    }

    const calls = executableCalls(outcome)
    sendSse(res, {
      ...envelope(),
      choices: [{
        index: 0,
        delta: {},
        finish_reason: calls.length > 0 ? 'tool_calls' : outcome.truncated === true ? 'length' : 'stop',
      }],
    })
    if (!res.destroyed) res.write('data: [DONE]\n\n')
    stopHeartbeat()
    if (!res.writableEnded && !res.destroyed) res.end()
  } finally {
    req.removeListener('aborted', abort)
    req.socket?.removeListener('close', abort)
    res.removeListener('close', abort)
  }
}
