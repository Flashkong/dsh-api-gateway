/**
 * OpenAI wire codecs: Chat Completions and the Responses API.
 *
 * Both surfaces take a JSON body and hand back a wire-neutral request; the
 * endpoint owns the SSE spelling. Keeping the parsing here means the two
 * endpoints share one reading of `messages`, `input`, `tools`, and the
 * reasoning-effort spellings, which is what stops the two dialects from
 * drifting apart.
 *
 * @module dsh-api-gateway/openai
 */

import { blocksOf, toToolSchemas } from './messages.js'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function string(value) {
  return typeof value === 'string' ? value : ''
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * An `image_url` part -> a pending image block.
 *
 * The harness validates image references against its attachment service, so the
 * bytes must be committed before the block is usable. This codec emits a
 * *pending* image and the endpoint promotes it to a durable reference.
 */
function harnessImage(url) {
  if (typeof url !== 'string' || url === '') return undefined
  const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(url)
  if (dataUrl !== null) {
    return { type: 'image', pending: { mediaType: dataUrl[1], data: dataUrl[2] } }
  }
  return { type: 'image', pending: { mediaType: 'image/png', url } }
}

/**
 * Content of one Chat Completions message -> harness blocks.
 *
 * Handles a bare string, the typed-part list (`text`, `image_url`,
 * `input_audio` is dropped because no adapter accepts it), and the legacy
 * `{type:'image_url', image_url:{url}}` nesting.
 */
function chatContent(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part !== '') out.push({ type: 'text', text: part })
      continue
    }
    const text = part?.text ?? part?.input_text ?? part?.output_text
    if (typeof text === 'string' && text !== '') out.push({ type: 'text', text })
    const url = typeof part?.image_url === 'string' ? part.image_url : part?.image_url?.url
    const image = harnessImage(url)
    if (image !== undefined) out.push(image)
  }
  return out
}

/** The effort a caller asked for, from either the top-level field or a model suffix. */
export function callerEffort(body) {
  for (const value of [body?.reasoning_effort, body?.reasoning?.effort]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return /\(([^()]+)\)\s*$/.exec(String(body?.model ?? ''))?.[1]?.trim() || undefined
}

/**
 * Chat Completions body -> wire-neutral request.
 * @returns {{error: string} | object}
 */
export function fromChatRequest(body) {
  if (!isObject(body)) return { error: 'the request body must be a JSON object' }
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (model === '') return { error: '`model` is required' }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { error: '`messages` must be a non-empty array' }
  }

  const messages = []
  for (const row of body.messages) {
    if (!isObject(row)) continue
    const role = typeof row.role === 'string' ? row.role : 'user'
    const content = chatContent(row.content)
    if (role === 'tool') {
      const callId = string(row.tool_call_id)
      messages.push({
        role: 'tool',
        content: content.length > 0 ? content : [{ type: 'text', text: '(no output)' }],
        toolCallId: callId,
        ...row.is_error === true ? { isError: true } : {},
      })
      continue
    }
    if (role === 'assistant') {
      for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
        if (!isObject(call)) continue
        content.push({
          type: 'tool-call',
          id: string(call.id),
          name: string(call.function?.name),
          arguments: typeof call.function?.arguments === 'string' && call.function.arguments !== ''
            ? call.function.arguments
            : '{}',
        })
      }
      if (content.length === 0) continue
      messages.push({ role: 'assistant', content })
      continue
    }
    if (content.length === 0) continue
    messages.push({ role: role === 'system' || role === 'developer' ? 'system' : 'user', content })
  }
  if (messages.length === 0) return { error: 'the request carried no convertible content' }

  const maxTokens = number(body.max_completion_tokens) ?? number(body.max_tokens)
  const temperature = number(body.temperature)
  const effort = callerEffort(body)
  return {
    model,
    messages,
    tools: toToolSchemas(body.tools),
    ...maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {},
    ...temperature !== undefined ? { temperature } : {},
    ...Array.isArray(body.stop)
      ? { stop: body.stop.filter(value => typeof value === 'string') }
      : typeof body.stop === 'string' ? { stop: [body.stop] } : {},
    ...effort === undefined ? {} : { reasoningEffort: effort },
    stream: body.stream === true,
    ...typeof body.user === 'string' ? { sessionId: `gateway:${body.user}` } : {},
  }
}

/**
 * Responses `input` -> Chat-shaped rows.
 *
 * `input` may be a string, a message list, or the item list Codex sends, which
 * interleaves `function_call` and `function_call_output` items with messages.
 */
function responsesInput(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }]
  if (!Array.isArray(input)) return []
  const out = []
  for (const item of input) {
    if (typeof item === 'string') {
      out.push({ role: 'user', content: item })
      continue
    }
    if (!isObject(item)) continue
    if (item.type === 'function_call') {
      out.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id: item.call_id ?? item.id, function: { name: item.name, arguments: item.arguments } }],
      })
      continue
    }
    if (item.type === 'function_call_output') {
      out.push({ role: 'tool', content: String(item.output ?? ''), tool_call_id: item.call_id })
      continue
    }
    if (item.type === 'reasoning' || item.type === 'item_reference') continue
    out.push(item)
  }
  return out
}

/**
 * Responses body -> wire-neutral request.
 *
 * `instructions` is the Responses spelling of a system prompt and
 * `max_output_tokens` of the generation ceiling; dropping either makes the
 * endpoint read compatible while silently ignoring what callers asked for.
 * @returns {{error: string} | object}
 */
export function fromResponsesRequest(body) {
  if (!isObject(body)) return { error: 'the request body must be a JSON object' }
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (model === '') return { error: '`model` is required' }

  const rows = []
  if (typeof body.instructions === 'string' && body.instructions !== '') {
    rows.push({ role: 'system', content: body.instructions })
  }
  if (Array.isArray(body.input)) rows.push(...responsesInput(body.input))
  else if (typeof body.input === 'string') rows.push({ role: 'user', content: body.input })
  else if (Array.isArray(body.messages)) rows.push(...body.messages)
  if (rows.length === 0) return { error: '`input` must carry at least one item' }

  const messages = []
  for (const row of rows) {
    if (!isObject(row)) continue
    const role = typeof row.role === 'string' ? row.role : 'user'
    const content = chatContent(row.content)
    if (role === 'tool') {
      messages.push({
        role: 'tool',
        content: content.length > 0 ? content : [{ type: 'text', text: String(row.output ?? '(no output)') }],
        toolCallId: string(row.tool_call_id ?? row.call_id),
      })
      continue
    }
    if (role === 'assistant') {
      for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
        if (!isObject(call)) continue
        content.push({
          type: 'tool-call',
          id: string(call.id),
          name: string(call.function?.name),
          arguments: typeof call.function?.arguments === 'string' && call.function.arguments !== ''
            ? call.function.arguments
            : '{}',
        })
      }
      if (content.length === 0) continue
      messages.push({ role: 'assistant', content })
      continue
    }
    if (content.length === 0) continue
    messages.push({ role: role === 'system' || role === 'developer' ? 'system' : 'user', content })
  }
  if (messages.length === 0) return { error: 'the request carried no convertible content' }

  const maxTokens = number(body.max_output_tokens) ?? number(body.max_tokens)
  const temperature = number(body.temperature)
  const effort = callerEffort(body)
  return {
    model,
    messages,
    tools: toToolSchemas(body.tools),
    ...maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {},
    ...temperature !== undefined ? { temperature } : {},
    ...effort === undefined ? {} : { reasoningEffort: effort },
    stream: body.stream === true,
    ...typeof body.user === 'string' ? { sessionId: `gateway:${body.user}` } : {},
  }
}

/** Harness usage -> the OpenAI spelling. */
export function toOpenAiUsage(usage) {
  if (usage === undefined) return undefined
  const prompt = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0)
  const completion = Number(usage.outputTokens) || 0
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: Number(usage.cacheReadTokens) || 0 },
    completion_tokens_details: { reasoning_tokens: Number(usage.reasoningTokens) || 0 },
  }
}

/** One `{object:'model'}` row, in the shape both OpenAI listings use. */
export function modelRow(entry, created) {
  return {
    id: entry.id,
    object: 'model',
    created,
    owned_by: entry.provider,
    // A provider's `name` is the human-readable label it registers for its own
    // selector, and it is often the only place the real model name appears: a
    // connector can register opaque ids (`qoder/qfmodel`) whose readable form
    // lives only in `name` (`Qwen3.8-Flash`). Dropping it left a client with
    // nothing to display but the opaque id.
    ...typeof entry.name === 'string' && entry.name !== '' && entry.name !== entry.model
      ? { name: entry.name }
      : {},
    // The normalized billing rate (`x0.65`) as its own field, so a client that
    // formats model rows itself can show the multiplier without parsing `name`.
    ...typeof entry.rate === 'string' ? { rate: entry.rate } : {},
    ...Number.isInteger(entry.contextWindow) ? { context_window: entry.contextWindow } : {},
    ...Number.isInteger(entry.maxTokens) ? { max_output_tokens: entry.maxTokens } : {},
  }
}

export { blocksOf }
