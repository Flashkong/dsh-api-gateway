/**
 * Anthropic Messages codec for `/v1/messages`.
 *
 * Claude Code and the Anthropic SDKs speak a dialect that differs from OpenAI's
 * in every structural place: `system` travels outside the turn list, content is
 * a list of typed blocks, tools are declared with `input_schema`, and the answer
 * streams as a named-event protocol whose `content_block_*` frames carry an
 * index. This module is the pure half of that surface — a parsed body in,
 * harness rows or complete SSE frames out — so the endpoint stays a shell.
 *
 * Block discipline on the way out, which is what clients actually depend on:
 *
 * - `message_start` is emitted once, before the first chunk's own frames.
 * - One text/thinking block is open at a time; a delta of the other kind closes
 *   it first. Tool blocks are the exception: each closes on its own `block-end`,
 *   so parallel calls stream concurrently and an index-keyed client sees one
 *   block per call.
 * - A tool block cannot be announced without a name, so argument fragments are
 *   held until the call names itself.
 * - `usage` has no frame of its own: Anthropic reports input tokens in
 *   `message_start` and both counts in `message_delta`.
 *
 * @module dsh-api-gateway/anthropic
 */

import { blocksOf, textOf } from './messages.js'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function string(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * Flatten `system` — a string or a list of text blocks — into one string.
 *
 * Blocks are joined with a blank line, the same separator the history projector
 * uses when it merges several system rows, so a round trip is stable.
 */
export function flattenSystem(system) {
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) return ''
  const parts = []
  for (const block of system) {
    if (typeof block === 'string') {
      if (block !== '') parts.push(block)
      continue
    }
    if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n\n')
}

/**
 * One Anthropic image source -> a pending image block.
 *
 * The harness validates every image reference against its attachment service
 * (`sha256:<64 hex>`), so a wire payload cannot be turned into a usable block
 * here: the bytes must first be committed. This codec therefore emits a
 * *pending* image carrying the encoded payload, and the endpoint — which owns
 * the attachment service — promotes it to a durable reference before the
 * request is dispatched.
 */
function harnessImage(source) {
  if (!isObject(source)) return undefined
  if (source.type === 'base64' && typeof source.data === 'string' && source.data !== '') {
    const mediaType = typeof source.media_type === 'string' && source.media_type !== '' ? source.media_type : 'image/png'
    return { type: 'image', pending: { mediaType, data: source.data } }
  }
  if (source.type === 'url' && typeof source.url === 'string' && source.url !== '') {
    return { type: 'image', pending: { mediaType: 'image/png', url: source.url } }
  }
  return undefined
}

/** A `tool_result` body (string or block list) -> harness content blocks. */
function toolResultBlocks(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') out.push({ type: 'text', text: block.text })
    else if (block?.type === 'image') {
      const image = harnessImage(block.source)
      if (image !== undefined) out.push(image)
    }
  }
  return out
}

/**
 * An assistant turn's blocks.
 *
 * `thinking` becomes a `reasoning` block because that is the harness spelling
 * for streamed thinking; every projector drops reasoning on the way upstream,
 * so keeping it cannot replay prior thinking to a provider while dropping it
 * would erase a turn's reasoning from anything that inspects the history.
 * `redacted_thinking` is dropped: its `data` is opaque ciphertext bound to the
 * account that produced it and this codec cannot tell a valid blob from a stale
 * one.
 */
function assistantBlocks(blocks) {
  const content = []
  for (const block of blocks) {
    if (block?.type === 'text') {
      if (typeof block.text === 'string' && block.text !== '') content.push({ type: 'text', text: block.text })
      continue
    }
    if (block?.type === 'tool_use') {
      content.push({
        type: 'tool-call',
        id: String(block.id ?? ''),
        name: String(block.name ?? ''),
        arguments: JSON.stringify(isObject(block.input) ? block.input : {}),
      })
      continue
    }
    if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking !== '') {
      content.push({ type: 'reasoning', text: block.thinking })
    }
  }
  return content
}

/**
 * Anthropic `thinking` -> a reasoning-effort id.
 *
 * The budget is bucketed rather than forwarded: a provider accepts its own
 * effort ladder, not Anthropic's token budget, so the closest rung is the only
 * honest translation. `disabled` stays `off`, which is the one spelling every
 * adapter understands.
 */
function reasoningEffortFor(thinking) {
  if (!isObject(thinking)) return undefined
  if (thinking.type === 'disabled') return 'off'
  if (thinking.type !== 'enabled') return undefined
  const budget = number(thinking.budget_tokens)
  if (budget === undefined) return 'high'
  if (budget >= 16384) return 'max'
  if (budget >= 4096) return 'high'
  return 'low'
}

/**
 * The reasoning effort an Anthropic-shaped caller asked for.
 *
 * There are two wire spellings, and Claude Code 2.1.x switched from the first
 * to the second:
 *
 * - classic `thinking: { type, budget_tokens }`, already handled above, and
 * - adaptive `output_config: { effort }`, whose value is already an effort id
 *   (`low` / `medium` / `high` / `xhigh` / `max`) rather than a token budget.
 *
 * Reading only `thinking` left every `/effort` and `--effort` choice from a
 * modern Claude Code silently dropped: the connectors accept these ids, but
 * the request never carried one. The explicit effort wins when both are
 * present — it is what the caller just chose — and the classic form stays as
 * the fallback so older clients keep working unchanged.
 */
function reasoningEffortOf(body) {
  const effort = body?.output_config?.effort
  if (typeof effort === 'string' && effort.trim() !== '') return effort.trim()
  return reasoningEffortFor(body?.thinking)
}

/**
 * Anthropic Messages request -> this gateway's wire-neutral request.
 * @param {object} body - parsed Anthropic Messages body
 * @returns {{error: string} | object}
 */
export function fromAnthropicRequest(body) {
  if (!isObject(body)) return { error: 'the request body must be a JSON object' }
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (model === '') return { error: '`model` is required' }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { error: '`messages` must be a non-empty array' }
  }

  let system = flattenSystem(body.system)
  const messages = []
  for (const row of body.messages) {
    if (!isObject(row)) continue
    const blocks = Array.isArray(row.content)
      ? row.content
      : typeof row.content === 'string' ? [{ type: 'text', text: row.content }] : []

    // Anthropic's wire has no system role inside `messages`; a caller that
    // sends one anyway gets it hoisted into `system`, which is strictly more
    // useful than an error.
    if (row.role === 'system' || row.role === 'developer') {
      const text = blocks
        .map(block => (typeof block === 'string' ? block : block?.type === 'text' ? string(block.text) : ''))
        .filter(part => part !== '')
        .join('\n\n')
      if (text !== '') system = system === '' ? text : `${system}\n\n${text}`
      continue
    }

    if (row.role === 'assistant') {
      const content = assistantBlocks(blocks)
      if (content.length === 0) continue
      messages.push({ role: 'assistant', content })
      continue
    }

    // Every other role is a user turn; tool results split into their own rows,
    // one per result, which the history projector merges back into a single
    // wire turn.
    const content = []
    for (const block of blocks) {
      if (block?.type === 'tool_result') {
        const callId = String(block.tool_use_id ?? '')
        messages.push({
          role: 'tool',
          content: toolResultBlocks(block.content),
          toolCallId: callId,
          ...block.is_error === true ? { isError: true } : {},
        })
        continue
      }
      if (block?.type === 'text') {
        if (typeof block.text === 'string' && block.text !== '') content.push({ type: 'text', text: block.text })
        continue
      }
      if (block?.type === 'image') {
        const image = harnessImage(block.source)
        if (image !== undefined) content.push(image)
      }
    }
    if (content.length === 0) continue
    messages.push({ role: 'user', content })
  }
  if (messages.length === 0) return { error: 'the request carried no convertible content' }

  const tools = []
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    if (!isObject(tool)) continue
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (name === '') continue
    tools.push({
      name,
      description: string(tool.description),
      parameters: isObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} },
    })
  }

  const maxTokens = number(body.max_tokens)
  const temperature = number(body.temperature)
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice
    if (!isObject(choice) || !['auto', 'none', 'any', 'tool'].includes(choice.type)) {
      return { error: '`tool_choice` must select auto, none, any or a declared tool' }
    }
    if (choice.type === 'tool' && (typeof choice.name !== 'string' || !tools.some(tool => tool.name === choice.name))) {
      return { error: '`tool_choice.name` must name a declared tool' }
    }
  }

  // A non-positive ceiling is "no ceiling" to the adapter, so it is reported as
  // unset rather than passed along as 0.
  return {
    model,
    system,
    messages,
    tools,
    ...maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {},
    ...temperature !== undefined ? { temperature } : {},
    stream: body.stream === true,
    ...reasoningEffortOf(body) === undefined ? {} : { reasoningEffort: reasoningEffortOf(body) },
    ...Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0 ? { stop: body.stop_sequences.filter(s => typeof s === 'string') } : {},
  }
}

/** One complete SSE frame; Anthropic clients dispatch on `event:`. */
function sseFrame(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

function contentDelta(index, delta) {
  return sseFrame('content_block_delta', { type: 'content_block_delta', index, delta })
}

/** Repair a partially seeded state object so it is usable instead of producing `undefined` indices. */
function ensureState(state) {
  if (!Number.isSafeInteger(state.blockIndex) || state.blockIndex < 0) state.blockIndex = 0
  if (state.openBlock === undefined) state.openBlock = null
  if (!(state.toolSlots instanceof Map)) state.toolSlots = new Map()
  if (number(state.inputTokens) === undefined) state.inputTokens = 0
  if (number(state.outputTokens) === undefined) state.outputTokens = 0
}

function closeStreamingBlock(frames, state) {
  if (state.openBlock !== 'text' && state.openBlock !== 'thinking') return
  frames.push(sseFrame('content_block_stop', { type: 'content_block_stop', index: state.openIndex }))
  state.openBlock = null
  state.openIndex = null
}

function openStreamingBlock(frames, state, kind) {
  if (state.openBlock === kind) return
  closeStreamingBlock(frames, state)
  const index = state.blockIndex++
  state.openIndex = index
  state.openBlock = kind
  const content_block = kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' }
  frames.push(sseFrame('content_block_start', { type: 'content_block_start', index, content_block }))
}

function toolSlot(state, key) {
  let slot = state.toolSlots.get(key)
  if (slot === undefined) {
    slot = { block: null, open: false, id: '', name: '', held: '' }
    state.toolSlots.set(key, slot)
  }
  return slot
}

function openToolBlock(frames, state, slot) {
  closeStreamingBlock(frames, state)
  const index = state.blockIndex++
  slot.block = index
  slot.open = true
  state.openBlock = 'tool_use'
  frames.push(sseFrame('content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id: slot.id, name: slot.name, input: {} },
  }))
  if (slot.held !== '') {
    frames.push(contentDelta(index, { type: 'input_json_delta', partial_json: slot.held }))
    slot.held = ''
  }
}

function closeToolBlock(frames, state, slot) {
  if (slot.open !== true) return
  frames.push(sseFrame('content_block_stop', { type: 'content_block_stop', index: slot.block }))
  slot.open = false
  const another = [...state.toolSlots.values()].some(other => other.open === true)
  if (!another && state.openBlock === 'tool_use') state.openBlock = null
}

function closeAllBlocks(frames, state) {
  closeStreamingBlock(frames, state)
  for (const slot of state.toolSlots.values()) closeToolBlock(frames, state, slot)
}

function hasToolBlock(state) {
  for (const slot of state.toolSlots.values()) if (slot.block !== null) return true
  return false
}

/**
 * One harness chunk -> zero or more Anthropic SSE frames.
 *
 * The caller seeds `state` once per stream:
 * `{messageId, model, started:false, blockIndex:0, openBlock:null,
 *   toolSlots:new Map(), inputTokens:0, outputTokens:0, stopReason:null}`.
 *
 * @param {object} chunk - harness `StreamChunk`
 * @param {object} state - per-stream state, mutated in place
 * @returns {string[]} complete frames
 */
export function anthropicFrames(chunk, state) {
  const frames = []
  if (!isObject(chunk) || !isObject(state)) return frames
  ensureState(state)
  if (state.started !== true) {
    state.started = true
    frames.push(sseFrame('message_start', {
      type: 'message_start',
      message: {
        id: String(state.messageId ?? ''),
        type: 'message',
        role: 'assistant',
        model: String(state.model ?? ''),
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: state.inputTokens, output_tokens: 0 },
      },
    }))
  }

  switch (chunk.type) {
    case 'text-delta': {
      const text = string(chunk.text)
      if (text === '') break
      openStreamingBlock(frames, state, 'text')
      frames.push(contentDelta(state.openIndex, { type: 'text_delta', text }))
      break
    }
    case 'reasoning-delta': {
      const text = string(chunk.text)
      if (text === '') break
      openStreamingBlock(frames, state, 'thinking')
      frames.push(contentDelta(state.openIndex, { type: 'thinking_delta', thinking: text }))
      break
    }
    case 'tool-call-delta': {
      const slot = toolSlot(state, chunk.index)
      const fragment = string(chunk.argumentsDelta)
      if (slot.open === true) {
        if (fragment !== '') frames.push(contentDelta(slot.block, { type: 'input_json_delta', partial_json: fragment }))
        break
      }
      // The name can trail the first argument fragments on a relayed stream;
      // hold them until the call can be announced with a name.
      if (slot.name === '' && typeof chunk.name === 'string' && chunk.name !== '') slot.name = chunk.name
      if (slot.id === '' && typeof chunk.id === 'string' && chunk.id !== '') slot.id = chunk.id
      if (slot.name === '') {
        slot.held += fragment
        break
      }
      openToolBlock(frames, state, slot)
      if (fragment !== '') frames.push(contentDelta(slot.block, { type: 'input_json_delta', partial_json: fragment }))
      break
    }
    case 'block-end': {
      const block = isObject(chunk.block) ? chunk.block : {}
      if (block.type === 'tool-call') {
        const slot = toolSlot(state, chunk.index)
        if (slot.open === true) {
          closeToolBlock(frames, state, slot)
          break
        }
        // The block never opened: either the call carried no argument delta at
        // all, or its name arrived only here. The block-end carries the
        // assembled arguments, so it replaces any held fragments — they are that
        // same string's prefix.
        if (slot.name === '') slot.name = string(block.name)
        if (slot.id === '') slot.id = string(block.id)
        slot.held = string(block.arguments)
        // A call that never learned a name is not executable: the harness
        // downgrades such a turn to max-tokens and Anthropic's `tool_use`
        // requires a name, so announcing it would hand the client a call it
        // cannot run.
        if (slot.name === '') {
          slot.held = ''
          break
        }
        openToolBlock(frames, state, slot)
        closeToolBlock(frames, state, slot)
        break
      }
      if (block.type === 'text' && state.openBlock === 'text') closeStreamingBlock(frames, state)
      if (block.type === 'reasoning' && state.openBlock === 'thinking') closeStreamingBlock(frames, state)
      break
    }
    case 'usage': {
      const usage = isObject(chunk.usage) ? chunk.usage : {}
      const input = number(usage.inputTokens)
      const output = number(usage.outputTokens)
      if (input !== undefined) state.inputTokens = input
      if (output !== undefined) state.outputTokens = output
      break
    }
    case 'finish': {
      const reason = isObject(chunk.reason) ? chunk.reason : {}
      // Recorded first: a caller driving this renderer over a stream it did not
      // originate needs to know the turn already closed its own stream, or it
      // appends a second `message_stop` that strict clients reject.
      state.finished = true
      closeAllBlocks(frames, state)
      // `error` and `aborted` have no Anthropic stop_reason: the protocol
      // answers such a turn with an error event and no `message_delta`, because
      // a stop_reason would claim the turn ended on purpose.
      if (reason.kind === 'error' || reason.kind === 'aborted') {
        const carried = string(reason.failure?.message)
        const message = carried !== '' ? carried : reason.kind === 'aborted' ? 'request aborted' : 'the model call failed'
        state.stopReason = null
        frames.push(sseFrame('error', {
          type: 'error',
          error: { type: reason.kind === 'aborted' ? 'invalid_request_error' : 'api_error', message },
        }))
        frames.push(sseFrame('message_stop', { type: 'message_stop' }))
        break
      }
      const stopReason = reason.kind === 'max-tokens'
        ? 'max_tokens'
        : reason.kind === 'tool-calls' || hasToolBlock(state) ? 'tool_use' : 'end_turn'
      state.stopReason = stopReason
      frames.push(sseFrame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        // `message_start` already carried input_tokens, but usage arrives at the
        // end of the turn; repeating it here keeps a client's final count from
        // staying at the 0 that went out first.
        usage: state.inputTokens > 0
          ? { input_tokens: state.inputTokens, output_tokens: state.outputTokens }
          : { output_tokens: state.outputTokens },
      }))
      frames.push(sseFrame('message_stop', { type: 'message_stop' }))
      break
    }
    default:
      break
  }
  return frames
}

/** The per-turn renderer state `anthropicFrames` threads through. */
export function newMessageState(messageId, model) {
  return {
    messageId,
    model,
    started: false,
    finished: false,
    blockIndex: 0,
    openBlock: null,
    openIndex: null,
    toolSlots: new Map(),
    inputTokens: 0,
    outputTokens: 0,
    stopReason: null,
  }
}

/** Tool arguments -> the `input` object of a `tool_use` block. */
function parseInput(argumentsText) {
  if (typeof argumentsText !== 'string' || argumentsText.trim() === '') return {}
  try {
    const parsed = JSON.parse(argumentsText)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Non-streaming: fold an outcome into one Anthropic Message object.
 *
 * Content order follows Anthropic's rule that a thinking block precedes the
 * answer: thinking, then text, then one `tool_use` block per call. The thinking
 * block carries no `signature` — no valid signature exists on this side of the
 * wire, and an empty string would be a lie a replaying client could not verify.
 */
export function anthropicMessage(outcome, { model, id } = {}) {
  const thinking = string(outcome?.thinking)
  const text = string(outcome?.text)
  const calls = Array.isArray(outcome?.toolCalls) ? outcome.toolCalls : []
  const content = []
  if (thinking !== '') content.push({ type: 'thinking', thinking })
  if (text !== '') content.push({ type: 'text', text })
  for (const call of calls) {
    content.push({
      type: 'tool_use',
      id: String(call?.id ?? ''),
      name: String(call?.name ?? ''),
      input: parseInput(call?.arguments),
    })
  }
  const usage = outcome?.usage ?? { inputTokens: 0, outputTokens: 0 }
  return {
    id: String(id ?? ''),
    type: 'message',
    role: 'assistant',
    model: String(model ?? ''),
    content,
    // A ceiling cut wins over a tool call: reporting `tool_use` for a call the
    // ceiling cut mid-JSON is how a client ends up executing a truncated call.
    stop_reason: outcome?.truncated === true ? 'max_tokens' : calls.length > 0 ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: Number(usage.inputTokens) || 0,
      output_tokens: Number(usage.outputTokens) || 0,
      ...Number(usage.cacheReadTokens) > 0 ? { cache_read_input_tokens: Number(usage.cacheReadTokens) } : {},
      ...Number(usage.cacheWriteTokens) > 0 ? { cache_creation_input_tokens: Number(usage.cacheWriteTokens) } : {},
    },
  }
}

/**
 * Cheap token estimate for `POST /v1/messages/count_tokens`.
 *
 * This is an estimate, not a tokenizer. One token per four characters of text,
 * a flat 1024 tokens per image, one token per four characters of serialized
 * tool schemas plus 8 tokens of framing per tool, and a fixed 16-token request
 * overhead so an empty body does not answer 0.
 */
export function countTokens(body) {
  const CHARS_PER_TOKEN = 4
  const IMAGE_TOKENS = 1024
  const TOOL_FRAME_TOKENS = 8
  const BASE_TOKENS = 16

  let textChars = flattenSystem(body?.system).length
  let images = 0
  for (const row of Array.isArray(body?.messages) ? body.messages : []) {
    const blocks = Array.isArray(row?.content)
      ? row.content
      : typeof row?.content === 'string' ? [{ type: 'text', text: row.content }] : []
    for (const block of blocks) {
      if (block?.type === 'text') textChars += string(block.text).length
      else if (block?.type === 'image') images += 1
      else if (block?.type === 'tool_use') textChars += string(block.name).length + JSON.stringify(block.input ?? {}).length
      else if (block?.type === 'tool_result') {
        if (typeof block.content === 'string') textChars += block.content.length
        else if (Array.isArray(block.content)) {
          for (const inner of block.content) {
            if (inner?.type === 'text') textChars += string(inner.text).length
            else if (inner?.type === 'image') images += 1
          }
        }
      } else if (block?.type === 'thinking') textChars += string(block.thinking).length
      else if (block?.type === 'redacted_thinking') textChars += string(block.data).length
    }
  }
  let toolChars = 0
  let toolCount = 0
  for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
    if (!isObject(tool)) continue
    toolCount += 1
    toolChars += string(tool.name).length + string(tool.description).length + JSON.stringify(tool.input_schema ?? {}).length
  }
  const toolTokens = toolCount === 0 ? 0 : Math.ceil(toolChars / CHARS_PER_TOKEN) + toolCount * TOOL_FRAME_TOKENS
  return { input_tokens: BASE_TOKENS + Math.ceil(textChars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS + toolTokens }
}

export { blocksOf, textOf }
