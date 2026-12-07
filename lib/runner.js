/**
 * The one bridge between a wire request and the harness model call.
 *
 * Every endpoint converges here so there is exactly one place that decides
 * which provider runs, how history is repaired, and how a chunk stream becomes
 * an outcome. Nothing in this module knows about SSE framing: it hands each raw
 * `StreamChunk` to the caller's sink and returns a folded outcome.
 *
 * @module dsh-api-gateway/runner
 */

import {
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { blocksOf, repairToolPairing } from './messages.js'

/**
 * Commit every pending wire image to the attachment service.
 *
 * The harness validates an image block's reference against its attachment store
 * (`sha256:<64 hex>`), so a caller's inline base64 cannot travel as-is. Each
 * pending image is committed once and replaced by its durable reference; an
 * image the service refuses is dropped rather than failing the whole turn,
 * because a text-only answer is still worth returning.
 *
 * A remote URL is left as a pending `url` and dropped too: the gateway does not
 * fetch third-party URLs on a caller's behalf.
 *
 * @returns {Promise<Array<object>>} messages with pending images resolved.
 */
async function commitImages(ctx, messages, warn) {
  const attachments = ctx.get?.('attachments')
  const hasPending = messages.some(message => message.content.some(block => block?.type === 'image' && block.pending !== undefined))
  if (!hasPending) return messages
  if (attachments === undefined) {
    warn?.('dsh-api-gateway: an image was dropped because the attachment service is not mounted')
    return messages.map(message => ({
      ...message,
      content: message.content.filter(block => block?.type !== 'image' || block.pending === undefined),
    }))
  }

  const cache = new Map()
  const commit = async (pending) => {
    const key = pending.data === undefined ? `url:${pending.url}` : `${pending.mediaType}:${pending.data.length}:${pending.data.slice(0, 64)}`
    if (cache.has(key)) return cache.get(key)
    if (pending.data === undefined) {
      cache.set(key, undefined)
      return undefined
    }
    try {
      const bytes = Uint8Array.from(Buffer.from(pending.data, 'base64'))
      const ref = await attachments.saveImage({ data: bytes, mediaType: pending.mediaType })
      cache.set(key, ref)
      return ref
    } catch (error) {
      warn?.('dsh-api-gateway: the attachment service refused an image', error)
      cache.set(key, undefined)
      return undefined
    }
  }

  const out = []
  for (const message of messages) {
    if (!message.content.some(block => block?.type === 'image' && block.pending !== undefined)) {
      out.push(message)
      continue
    }
    const content = []
    for (const block of message.content) {
      if (block?.type !== 'image' || block.pending === undefined) {
        content.push(block)
        continue
      }
      const ref = await commit(block.pending)
      if (ref !== undefined) content.push({ type: 'image', attachment: ref })
    }
    out.push({ ...message, content })
  }
  return out
}

/**
 * Build harness messages from a wire-neutral description.
 *
 * The wire codecs produce `{role, content, toolCallId?, isError?, source?}`
 * rows; this turns them into the frozen, identified message objects the
 * harness request vocabulary requires. Only a user turn may travel without an
 * identity, which is why every other role is constructed through its factory.
 *
 * @param {Array<object>} rows
 * @param {{provider: string, model: string}} route
 * @returns {Array<object>}
 */
export function toHarnessMessages(rows, route) {
  const out = []
  for (const row of rows ?? []) {
    const content = blocksOf(row.content)
    switch (row.role) {
      case 'system':
        out.push(createSystemMessage(content.map(block => (block?.type === 'text' ? block.text : '')).filter(Boolean).join('\n\n')))
        break
      case 'developer':
        out.push(createDeveloperMessage({ content, source: { kind: 'user' } }))
        break
      case 'assistant':
        if (content.length === 0) break
        out.push(createAssistantMessage({ content, source: { provider: route.provider, model: route.model } }))
        break
      case 'tool': {
        const callId = String(row.toolCallId ?? '')
        if (callId === '') break
        out.push(createToolResultMessage({
          callId,
          content: content.length > 0 ? content : [{ type: 'text', text: '(no output)' }],
          isError: row.isError === true,
        }))
        break
      }
      default:
        if (content.length === 0) break
        out.push(createUserMessage({ content, source: { kind: 'user' } }))
        break
    }
  }
  return repairToolPairing(out)
}

/**
 * Fold one chunk stream into a wire-neutral outcome.
 *
 * Tool calls merge by harness block index: a call's arguments arrive as several
 * deltas and its `block-end` may be the only chunk that carries it whole. A
 * relayed stream can also carry the id or name late, so both are adopted
 * whenever a chunk supplies them.
 */
export function foldOutcome(outcome, chunk) {
  switch (chunk?.type) {
    case 'text-delta':
      outcome.text += typeof chunk.text === 'string' ? chunk.text : ''
      break
    case 'reasoning-delta':
      outcome.thinking += typeof chunk.text === 'string' ? chunk.text : ''
      break
    case 'tool-call-delta': {
      let call = outcome.toolCalls.find(candidate => candidate.slot === chunk.index)
      if (call === undefined) {
        call = {
          slot: chunk.index,
          id: typeof chunk.id === 'string' ? chunk.id : '',
          name: typeof chunk.name === 'string' ? chunk.name : '',
          arguments: typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '',
        }
        outcome.toolCalls.push(call)
      } else {
        call.arguments += typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
      }
      if (chunk.name) call.name = chunk.name
      if (chunk.id) call.id = chunk.id
      break
    }
    case 'block-end': {
      if (chunk.block?.type !== 'tool-call') break
      const bySlot = outcome.toolCalls.find(candidate => candidate.slot === chunk.index)
      if (bySlot !== undefined) {
        if (typeof chunk.block.id === 'string' && chunk.block.id !== '') bySlot.id = chunk.block.id
        if (typeof chunk.block.name === 'string' && chunk.block.name !== '') bySlot.name = chunk.block.name
        if (typeof chunk.block.arguments === 'string') bySlot.arguments = chunk.block.arguments
        break
      }
      const byId = outcome.toolCalls.find(candidate => candidate.id !== '' && candidate.id === chunk.block.id)
      if (byId === undefined) {
        outcome.toolCalls.push({
          slot: chunk.index,
          id: typeof chunk.block.id === 'string' ? chunk.block.id : '',
          name: typeof chunk.block.name === 'string' ? chunk.block.name : '',
          arguments: typeof chunk.block.arguments === 'string' ? chunk.block.arguments : '',
        })
      }
      break
    }
    case 'usage': {
      const usage = chunk.usage ?? {}
      outcome.usage = {
        inputTokens: Number(usage.inputTokens) || 0,
        outputTokens: Number(usage.outputTokens) || 0,
        totalTokens: Number(usage.totalTokens) || 0,
        cacheReadTokens: Number(usage.cacheReadTokens) || 0,
        cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
        reasoningTokens: Number(usage.reasoningTokens) || 0,
      }
      break
    }
    case 'finish': {
      const reason = chunk.reason ?? {}
      if (reason.kind === 'max-tokens') outcome.truncated = true
      if (reason.kind === 'error' || reason.kind === 'aborted') {
        outcome.failure = {
          message: typeof reason.failure?.message === 'string' && reason.failure.message !== ''
            ? reason.failure.message
            : reason.kind === 'aborted' ? 'request aborted' : 'the model call failed',
          ...typeof reason.failure?.code === 'string' ? { code: reason.failure.code } : {},
          ...Number.isInteger(reason.failure?.status) ? { status: reason.failure.status } : {},
        }
        outcome.error = outcome.failure.message
        if (reason.kind === 'aborted') outcome.aborted = true
      }
      break
    }
    default:
      break
  }
  return outcome
}

/** A fresh outcome object. */
export function newOutcome() {
  return { text: '', thinking: '', toolCalls: [], usage: undefined, truncated: false, error: undefined, aborted: false }
}

/**
 * Calls that survived the ceiling cut.
 *
 * A turn the ceiling cut mid-JSON leaves a call whose arguments never closed;
 * reporting it as executable is how a client ends up running a truncated call.
 * A nameless call is likewise unexecutable.
 */
export function executableCalls(outcome) {
  let calls = (outcome.toolCalls ?? []).filter(call => typeof call.name === 'string' && call.name !== '')
  if (outcome.truncated === true) {
    calls = calls.filter((call) => {
      try {
        JSON.parse(call.arguments === '' ? '{}' : call.arguments)
        return true
      } catch {
        return false
      }
    })
  }
  return calls.map((call, index) => ({
    id: call.id || `call_${index}`,
    name: call.name,
    arguments: call.arguments === '' ? '{}' : call.arguments,
  }))
}

/**
 * Drive one model call.
 *
 * @param {object} options
 * @param {object} options.ctx - host context holding `llm`.
 * @param {object} options.catalog - the model catalog.
 * @param {object} options.settings - resolved plugin config.
 * @param {object} options.request - `{model, messages, tools?, toolChoice?, maxTokens?, temperature?, stop?, reasoningEffort?, sessionId?}`
 * @param {(chunk: object) => void} [options.onChunk] - sink for every raw chunk.
 * @param {AbortSignal} [options.signal]
 * @param {(message: string, error?: unknown) => void} [options.warn]
 * @returns {Promise<object>} the folded outcome; `outcome.error` is set on failure.
 */
export async function runModel({ ctx, catalog, settings, request, onChunk, signal, warn }) {
  const outcome = newOutcome()
  const sink = typeof onChunk === 'function' ? onChunk : () => {}

  const route = await catalog.resolve(request.model)
  if (route.error !== undefined) {
    outcome.error = route.error
    outcome.failure = { message: route.error, code: 'MODEL_NOT_FOUND', status: 404 }
    return outcome
  }

  const rows = await commitImages(ctx, request.messages, warn)
  const messages = toHarnessMessages(rows, { provider: route.provider, model: route.model })
  if (messages.length === 0) {
    outcome.error = 'the request carried no convertible content'
    outcome.failure = { message: outcome.error, code: 'CLIENT_ERROR', status: 400 }
    return outcome
  }

  // One controller owns both the caller's cancellation and the ceiling, so the
  // adapter sees a single signal and a timeout looks exactly like an abort.
  const timeoutMs = Number(settings.requestTimeoutMs) || 0
  const ceiling = new AbortController()
  const timer = timeoutMs > 0
    ? setTimeout(() => ceiling.abort(new Error(`the model call exceeded ${timeoutMs} ms`)), timeoutMs)
    : undefined
  timer?.unref?.()
  const combined = signal === undefined
    ? ceiling.signal
    : AbortSignal.any([signal, ceiling.signal])

  try {
    const tools = Array.isArray(request.tools) && request.tools.length > 0 ? request.tools : undefined
    const options = {
      provider: route.provider,
      model: route.model,
      messages,
      ...tools === undefined ? {} : { tools },
      ...Number.isFinite(request.temperature) ? { temperature: request.temperature } : {},
      ...Number.isFinite(request.maxTokens) && request.maxTokens > 0 ? { maxTokens: request.maxTokens } : {},
      ...Array.isArray(request.stop) && request.stop.length > 0 ? { stop: request.stop } : {},
      ...typeof request.reasoningEffort === 'string' && request.reasoningEffort !== ''
        ? { reasoningEffort: request.reasoningEffort }
        : {},
      ...typeof request.sessionId === 'string' && request.sessionId !== '' ? { sessionId: request.sessionId } : {},
      signal: combined,
    }
    for await (const chunk of ctx.llm.stream(options)) {
      sink(chunk)
      foldOutcome(outcome, chunk)
    }
  } catch (error) {
    // `LlmRuntime.stream` normalizes adapter failures into a terminal finish
    // chunk, so reaching here means the dispatch itself failed — an unroutable
    // route, a registry race, or the consumer throwing.
    const message = error instanceof Error ? error.message : String(error)
    outcome.error = message
    outcome.failure = {
      message,
      code: combined.aborted ? 'ABORTED' : 'CLIENT_ERROR',
      status: combined.aborted ? 400 : 500,
    }
    warn?.('dsh-api-gateway: model dispatch failed', error)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  return outcome
}
