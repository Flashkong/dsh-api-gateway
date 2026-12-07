/**
 * `POST /v1/responses`.
 *
 * Codex speaks this wire. Its item model differs from Chat Completions in three
 * ways that matter: the answer is an `output` item list rather than one message,
 * every item is announced before its deltas, and the terminal event is
 * `response.completed` carrying the whole response object.
 *
 * Every announced item takes the next `output_index` in announcement order — a
 * message hardwired to 0 collides with the first function call whenever a turn
 * mixes text and tool calls, and neither would match its position in the
 * completed output.
 *
 * @module dsh-api-gateway/endpoints/responses
 */

import crypto from 'node:crypto'
import { fromResponsesRequest } from '../openai.js'
import { executableCalls, runModel } from '../runner.js'
import {
  json,
  messageOf,
  openAiError,
  openAiTypeFor,
  openSse,
  readBody,
  sendEvent,
  startHeartbeat,
  statusForFailure,
} from '../wire.js'

/**
 * Answer one Responses request.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} deps - `{ctx, catalog, settings, warn}`
 */
export async function handleResponses(req, res, deps) {
  const { ctx, catalog, settings, warn } = deps
  let body
  try {
    body = await readBody(req, Number(settings.maxBodyBytes) || undefined)
  } catch (error) {
    openAiError(res, error.statusCode ?? 400, 'invalid_request_error', messageOf(error))
    return
  }

  const parsed = fromResponsesRequest(body)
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
  const id = `resp_${crypto.randomBytes(12).toString('hex')}`
  const createdAt = Math.floor(Date.now() / 1000)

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
    ...parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort },
    ...parsed.sessionId === undefined ? {} : { sessionId: parsed.sessionId },
  }

  const usageOf = (usage) => {
    if (usage === undefined) return undefined
    const input = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0)
    const output = Number(usage.outputTokens) || 0
    return {
      input_tokens: input,
      output_tokens: output,
      total_tokens: input + output,
      input_tokens_details: { cached_tokens: Number(usage.cacheReadTokens) || 0 },
      output_tokens_details: { reasoning_tokens: Number(usage.reasoningTokens) || 0 },
    }
  }

  const statusOf = outcome => (outcome.truncated === true ? 'incomplete' : 'completed')
  const incompleteOf = outcome => (outcome.truncated === true ? { reason: 'max_output_tokens' } : undefined)

  const outputRows = outcome => [
    ...(outcome.text !== ''
      ? [{ type: 'message', id: `msg_${id}`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: outcome.text, annotations: [] }] }]
      : []),
    ...executableCalls(outcome).map(call => ({
      type: 'function_call',
      id: `fc_${call.id}`,
      status: 'completed',
      call_id: call.id,
      name: call.name,
      arguments: call.arguments,
    })),
  ]

  try {
    if (parsed.stream !== true) {
      const outcome = await runModel({ ctx, catalog, settings, request, signal: controller.signal, warn })
      if (outcome.error !== undefined) {
        const status = statusForFailure(outcome.failure)
        openAiError(res, status, openAiTypeFor(status), outcome.error, outcome.failure?.code)
        return
      }
      const incomplete = incompleteOf(outcome)
      json(res, 200, {
        id,
        object: 'response',
        created_at: createdAt,
        model: publicModel,
        status: statusOf(outcome),
        ...incomplete === undefined ? {} : { incomplete_details: incomplete },
        output: outputRows(outcome),
        usage: usageOf(outcome.usage),
      })
      return
    }

    if (!openSse(res)) return
    const stopHeartbeat = startHeartbeat(res, Number(settings.heartbeatMs) || 0)
    const say = (type, payload) => sendEvent(res, type, { type, ...payload })
    const response = (over = {}) => ({
      id,
      object: 'response',
      created_at: createdAt,
      model: publicModel,
      status: 'in_progress',
      output: [],
      ...over,
    })

    say('response.created', { response: response() })

    let nextOutputIndex = 0
    let messageIndex
    const callIndexes = new Map()
    const order = []
    const announceMessage = () => {
      if (messageIndex !== undefined) return
      messageIndex = nextOutputIndex++
      order.push('message')
      say('response.output_item.added', {
        output_index: messageIndex,
        item: { id: `msg_${messageIndex}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      })
      say('response.content_part.added', {
        item_id: `msg_${messageIndex}`,
        output_index: messageIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
    }
    const announceCall = (key, name) => {
      if (callIndexes.has(key)) return
      const index = nextOutputIndex++
      callIndexes.set(key, index)
      order.push(key)
      say('response.output_item.added', {
        output_index: index,
        item: { id: `fc_${index}`, type: 'function_call', status: 'in_progress', call_id: `fc_${index}`, name, arguments: '' },
      })
    }

    // Harness block index -> the Responses item key, so one call's deltas land
    // on one item even when its name arrives late.
    const slotKeys = new Map()
    let nextSlot = 0
    const keyOf = (blockIndex) => {
      let key = slotKeys.get(blockIndex)
      if (key === undefined) {
        key = nextSlot++
        slotKeys.set(blockIndex, key)
      }
      return key
    }

    let usage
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
          announceMessage()
          say('response.output_text.delta', {
            item_id: `msg_${messageIndex}`,
            output_index: messageIndex,
            content_index: 0,
            delta: chunk.text,
          })
          return
        }
        if (chunk.type === 'tool-call-delta') {
          const key = keyOf(chunk.index)
          if (typeof chunk.name === 'string' && chunk.name !== '') announceCall(key, chunk.name)
          if (!callIndexes.has(key)) return
          if (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== '') {
            say('response.function_call_arguments.delta', {
              item_id: `fc_${callIndexes.get(key)}`,
              output_index: callIndexes.get(key),
              delta: chunk.argumentsDelta,
            })
          }
          return
        }
        if (chunk.type === 'usage') usage = usageOf(chunk.usage)
      },
    })

    if (outcome.error !== undefined) {
      // `response.created` is already on the wire; report the failure with the
      // event the protocol defines rather than ending a 200 after one frame.
      say('response.failed', {
        response: response({ status: 'failed', error: { message: outcome.error, code: outcome.failure?.code ?? 'server_error' } }),
      })
      stopHeartbeat()
      if (!res.writableEnded && !res.destroyed) res.end()
      return
    }

    const finalCalls = executableCalls(outcome)
    // A turn that produced only text on the fold side but streamed no delta
    // (a non-streaming provider behind a streaming adapter) still announces.
    if (messageIndex === undefined && outcome.text !== '') {
      announceMessage()
      say('response.output_text.delta', {
        item_id: `msg_${messageIndex}`,
        output_index: messageIndex,
        content_index: 0,
        delta: outcome.text,
      })
    }
    // Calls that never streamed a delta are announced here so the completed
    // output can list them.
    const announcedCalls = order.filter(entry => entry !== 'message').length
    for (let position = announcedCalls; position < finalCalls.length; position += 1) {
      const row = finalCalls[position]
      const key = `outcome:${position}`
      announceCall(key, row.name)
      if (row.arguments !== '') {
        say('response.function_call_arguments.delta', {
          item_id: `fc_${callIndexes.get(key)}`,
          output_index: callIndexes.get(key),
          delta: row.arguments,
        })
      }
    }

    const output = []
    let callPos = 0
    for (const entry of order) {
      if (entry === 'message') {
        if (outcome.text === '') continue
        const item = {
          id: `msg_${messageIndex}`,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: outcome.text, annotations: [] }],
        }
        output.push(item)
        say('response.output_text.done', {
          item_id: item.id,
          output_index: messageIndex,
          content_index: 0,
          text: outcome.text,
        })
        say('response.content_part.done', {
          item_id: item.id,
          output_index: messageIndex,
          content_index: 0,
          part: item.content[0],
        })
        say('response.output_item.done', { output_index: messageIndex, item })
        continue
      }
      const row = finalCalls[callPos]
      callPos += 1
      if (row === undefined) continue
      const index = callIndexes.get(entry)
      const item = {
        id: `fc_${index}`,
        type: 'function_call',
        status: 'completed',
        call_id: row.id,
        name: row.name,
        arguments: row.arguments,
      }
      output.push(item)
      say('response.function_call_arguments.done', {
        item_id: item.id,
        output_index: index,
        name: row.name,
        arguments: row.arguments,
      })
      say('response.output_item.done', { output_index: index, item })
    }

    const incomplete = incompleteOf(outcome)
    say('response.completed', {
      response: response({
        status: statusOf(outcome),
        output,
        ...usage === undefined ? {} : { usage },
        ...incomplete === undefined ? {} : { incomplete_details: incomplete },
      }),
    })
    stopHeartbeat()
    if (!res.writableEnded && !res.destroyed) res.end()
  } finally {
    req.removeListener('aborted', abort)
    req.socket?.removeListener('close', abort)
    res.removeListener('close', abort)
  }
}
