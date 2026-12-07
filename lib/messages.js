/**
 * Projections between harness messages and the three wire dialects.
 *
 * The harness message vocabulary is the one `@deepseek-ai/dsh-llm` defines:
 * a role, a list of typed content blocks, and a source. Every wire this gateway
 * serves is a lossy view of that, and each view has its own rules about how a
 * tool call must be paired with its result and where a system prompt may live.
 * Keeping all three projections here means the endpoints stay routing shells.
 *
 * @module dsh-api-gateway/messages
 */

/** Media types an `image` block may carry onto a wire. */
const IMAGE_MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Longest tool name the OpenAI-compatible wires accept. */
export const MAX_TOOL_NAME_LEN = 64

/** The blocks of one message, tolerating a bare string. */
export function blocksOf(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  return Array.isArray(content) ? content : []
}

/** Concatenated text of a block list. */
export function textOf(blocks) {
  const parts = []
  for (const block of blocksOf(blocks)) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n\n')
}

/** Does any block carry an inline image? */
export function hasImage(blocks) {
  return blocksOf(blocks).some(block => block?.type === 'image' && block.offloaded !== true)
}

/**
 * The tool results one harness message answers.
 *
 * Two generations of the log are readable here: a first-class `role:'tool'`
 * message whose content *is* the result, and a `tool-result` block inside a
 * user turn. A projector that understands only one of them sends every
 * tool-using turn upstream with its results missing.
 * @returns {Array<{callId: string, content: Array<object>, isError: boolean}>}
 */
function toolResultsOf(message) {
  if (message?.role === 'tool') {
    const id = callIdOf(message)
    return id === null ? [] : [{ callId: id, content: blocksOf(message.content), isError: message.isError === true }]
  }
  const out = []
  for (const block of blocksOf(message?.content)) {
    if (block?.type !== 'tool-result') continue
    const id = String(block.toolCallId ?? message?.source?.callId ?? '')
    if (id === '') continue
    out.push({ callId: id, content: blocksOf(block.content), isError: block.isError === true })
  }
  return out
}

function callIdOf(message) {
  const id = String(message?.toolCallId ?? message?.source?.callId ?? '')
  return id === '' ? null : id
}

/**
 * Drop tool calls that were never answered, and answers with no call.
 *
 * Every supported wire enforces that a call is followed by its result. A turn
 * interrupted between the two leaves exactly that in the durable history, and
 * replaying it makes the provider refuse the *whole* conversation from then on,
 * not just the turn that broke. Repairing here covers all three wires at once.
 * @param {Array<object>} messages
 * @returns {Array<object>}
 */
export function repairToolPairing(messages) {
  const list = Array.isArray(messages) ? messages : []
  const answered = new Set()
  for (const message of list) {
    for (const result of toolResultsOf(message)) answered.add(result.callId)
  }

  const keptCalls = new Set()
  const out = []
  for (const message of list) {
    const results = toolResultsOf(message)
    if (results.length > 0) {
      if (message.role === 'tool') {
        if (keptCalls.has(results[0].callId)) out.push(message)
        continue
      }
      const kept = new Set(results.filter(result => keptCalls.has(result.callId)).map(result => result.callId))
      const blocks = blocksOf(message.content)
      const rest = blocks.filter(block => block?.type !== 'tool-result'
        || kept.has(String(block.toolCallId ?? message.source?.callId ?? '')))
      if (rest.length === blocks.length) out.push(message)
      else if (rest.length > 0) out.push({ ...message, content: rest })
      continue
    }
    if (message?.role === 'tool') continue
    if (message?.role !== 'assistant') {
      out.push(message)
      continue
    }
    const blocks = blocksOf(message.content)
    const toolBlocks = blocks.filter(block => block?.type === 'tool-call')
    // A call with no name is not executable; keeping it makes every later turn
    // fail on a provider that rejects a nameless call.
    const calls = toolBlocks.filter(block => answered.has(String(block.id ?? '')) && String(block.name ?? '') !== '')
    for (const call of calls) keptCalls.add(String(call.id))
    if (calls.length === toolBlocks.length) {
      if (calls.length > 0 || blocks.some(block => block?.type === 'text' && block.text)) out.push(message)
      continue
    }
    if (calls.length === 0) {
      if (blocks.some(block => block?.type === 'text' && block.text)) {
        out.push({ ...message, content: blocks.filter(block => block?.type !== 'tool-call') })
      }
      continue
    }
    out.push({ ...message, content: blocks.filter(block => block?.type !== 'tool-call' || calls.includes(block)) })
  }
  return out
}

/**
 * An image block as a data URL or remote URL the wire can carry.
 *
 * A caller-supplied base64 image arrives with the URL already in
 * `attachment.url`; a durable attachment is resolved by the caller, which owns
 * the attachment service. An image that cannot travel is reported through
 * `warnings` instead of silently disappearing.
 */
export function imageUrl(block, resolveImage, warnings) {
  const attachment = block?.attachment
  if (attachment === undefined) {
    if (warnings) warnings.push('image-dropped')
    return undefined
  }
  if (typeof attachment.url === 'string' && attachment.url !== '') return attachment.url
  const resolved = typeof resolveImage === 'function' ? resolveImage(attachment) : undefined
  if (typeof resolved === 'string' && resolved !== '') return resolved
  if (warnings) warnings.push('image-dropped')
  return undefined
}

/** One Anthropic `image` block from a resolved URL, or undefined when it cannot travel. */
function claudeImageBlock(url, warnings) {
  if (url === undefined) {
    if (warnings) warnings.push('image-dropped')
    return undefined
  }
  const comma = String(url).indexOf(',')
  const head = comma === -1 ? '' : String(url).slice(0, comma)
  const media = head.match(/data:([^;]+)/)?.[1]
  if (media === undefined || !IMAGE_MEDIA.has(media)) {
    if (warnings) warnings.push('image-dropped')
    return undefined
  }
  return { type: 'image', source: { type: 'base64', media_type: media, data: String(url).slice(comma + 1) } }
}

/** Project harness messages onto OpenAI Chat Completions. */
export function toChatMessages(messages, resolveImage, warnings) {
  const out = []
  const followUp = []
  const flushFollowUp = () => {
    if (followUp.length > 0) out.push({ role: 'user', content: followUp.splice(0) })
  }
  for (const message of messages ?? []) {
    const results = toolResultsOf(message)
    if (results.length === 0) flushFollowUp()
    let blocks = blocksOf(message.content)
    if (results.length > 0) {
      // `role:'tool'` carries text only, so an image a tool returned travels as
      // the user turn after it rather than being silently lost.
      for (const result of results) {
        const images = []
        for (const block of result.content) {
          if (block?.type !== 'image') continue
          const url = imageUrl(block, resolveImage, warnings)
          if (url !== undefined) images.push({ type: 'image_url', image_url: { url } })
        }
        const text = textOf(result.content)
        out.push({
          role: 'tool',
          tool_call_id: result.callId,
          content: text || (images.length > 0 ? '(see attached image)' : '(no output)'),
        })
        if (images.length > 0) {
          followUp.push({ type: 'text', text: `The result of tool call ${result.callId} is ${images.length} image(s), attached below.` }, ...images)
        }
      }
      blocks = blocks.filter(block => block?.type !== 'tool-result')
    }
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(blocks)
        if (text) out.push({ role: 'system', content: text })
        break
      }
      case 'user': {
        const parts = []
        for (const block of blocks) {
          if (block?.type === 'text' && block.text) parts.push({ type: 'text', text: block.text })
          else if (block?.type === 'image') {
            const url = imageUrl(block, resolveImage, warnings)
            if (url !== undefined) parts.push({ type: 'image_url', image_url: { url } })
          }
        }
        if (parts.length === 0) {
          const fallback = textOf(blocks)
          if (fallback) out.push({ role: 'user', content: fallback })
          break
        }
        if (results.length > 0) followUp.push(...parts)
        else out.push({
          role: 'user',
          content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts,
        })
        break
      }
      case 'assistant': {
        const text = textOf(blocks)
        const calls = []
        for (const block of blocks) {
          if (block?.type !== 'tool-call') continue
          calls.push({
            id: String(block.id ?? ''),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.arguments === 'string' ? block.arguments : '{}',
            },
          })
        }
        if (!text && calls.length === 0) break
        const entry = { role: 'assistant', content: text || null }
        if (calls.length > 0) entry.tool_calls = calls
        out.push(entry)
        break
      }
      default:
        break
    }
  }
  flushFollowUp()
  return out
}

/** Project harness messages onto the Anthropic Messages shape. */
export function toClaudeMessages(messages, resolveImage, warnings) {
  const out = []
  let systemText = ''
  // One turn per role, merged: a pre-V4 history answers tool calls as separate
  // user messages, which would otherwise land as consecutive user turns — the
  // exact shape the `messages` wire rejects.
  const push = (role, blocks) => {
    const previous = out[out.length - 1]
    if (previous?.role === role) previous.content.push(...blocks)
    else out.push({ role, content: [...blocks] })
  }
  for (const message of messages ?? []) {
    const results = toolResultsOf(message)
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(blocksOf(message.content))
      if (text) systemText = systemText ? `${systemText}\n\n${text}` : text
      continue
    }
    if (results.length > 0) {
      const lead = []
      for (const result of results) {
        const inner = []
        for (const block of result.content) {
          if (block?.type === 'text' && block.text) inner.push({ type: 'text', text: block.text })
          else if (block?.type === 'image') {
            const image = claudeImageBlock(imageUrl(block, resolveImage, warnings), warnings)
            if (image !== undefined) inner.push(image)
          }
        }
        lead.push({
          type: 'tool_result',
          tool_use_id: result.callId,
          content: inner.length > 0 ? inner : [{ type: 'text', text: '(no output)' }],
          is_error: result.isError,
        })
      }
      push('user', lead)
      // A tool message's content *is* the result and all of it just went out
      // inside `tool_result`; falling through would send it twice.
      if (message.role === 'tool') continue
    }
    const blocks = blocksOf(message.content).filter(block => block?.type !== 'tool-result')
    const content = []
    for (const block of blocks) {
      if (block?.type === 'text' && block.text) content.push({ type: 'text', text: block.text })
      else if (block?.type === 'tool-call') {
        let input = {}
        try {
          const parsed = JSON.parse(block.arguments || '{}')
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed
        } catch { input = {} }
        content.push({ type: 'tool_use', id: String(block.id ?? ''), name: String(block.name ?? ''), input })
      } else if (block?.type === 'image') {
        const image = claudeImageBlock(imageUrl(block, resolveImage, warnings), warnings)
        if (image !== undefined) content.push(image)
      }
    }
    if (content.length === 0) continue
    push(message.role === 'assistant' ? 'assistant' : 'user', content)
  }
  return { system: systemText || undefined, messages: out }
}

/** Project harness messages onto the OpenAI Responses input item list. */
export function toResponseInput(messages, resolveImage, warnings) {
  const out = []
  const followUp = []
  const flushFollowUp = () => {
    if (followUp.length > 0) out.push({ type: 'message', role: 'user', content: followUp.splice(0) })
  }
  for (const message of messages ?? []) {
    const results = toolResultsOf(message)
    if (results.length === 0) flushFollowUp()
    if (results.length > 0) {
      for (const result of results) {
        const images = []
        for (const block of result.content) {
          if (block?.type !== 'image') continue
          const url = imageUrl(block, resolveImage, warnings)
          if (url !== undefined) images.push({ type: 'input_image', image_url: url })
        }
        const text = textOf(result.content)
        out.push({
          type: 'function_call_output',
          call_id: result.callId,
          output: text || (images.length > 0 ? '(see attached image)' : '(no output)'),
        })
        if (images.length > 0) {
          followUp.push(
            { type: 'input_text', text: `The result of tool call ${result.callId} is ${images.length} image(s), attached below.` },
            ...images,
          )
        }
      }
    }
    if (message.role === 'tool') continue
    const blocks = blocksOf(message.content).filter(block => block?.type !== 'tool-result')
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(blocks)
      if (text) out.push({ type: 'message', role: 'system', content: [{ type: 'input_text', text }] })
      continue
    }
    if (message.role === 'assistant') {
      const text = textOf(blocks)
      if (text) out.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
      for (const block of blocks) {
        if (block?.type !== 'tool-call') continue
        out.push({
          type: 'function_call',
          call_id: String(block.id ?? ''),
          name: String(block.name ?? ''),
          arguments: typeof block.arguments === 'string' ? block.arguments : '{}',
        })
      }
      continue
    }
    const parts = []
    for (const block of blocks) {
      if (block?.type === 'text' && block.text) parts.push({ type: 'input_text', text: block.text })
      else if (block?.type === 'image') {
        const url = imageUrl(block, resolveImage, warnings)
        if (url !== undefined) parts.push({ type: 'input_image', image_url: url })
      }
    }
    if (parts.length > 0) {
      if (results.length > 0) followUp.push(...parts)
      else out.push({ type: 'message', role: 'user', content: parts })
    }
  }
  flushFollowUp()
  return out
}

/**
 * Caller tool declarations -> harness `ToolSchema`s.
 *
 * Three spellings reach here: Anthropic's flat `{name, description,
 * input_schema}`, OpenAI's nested `{type:'function', function:{…}}`, and the
 * Responses API's flat `{type:'function', name, parameters}`. A declaration
 * whose name is empty is dropped rather than sent upstream nameless.
 */
export function toToolSchemas(tools) {
  const out = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool === null || typeof tool !== 'object') continue
    const source = tool.function !== null && typeof tool.function === 'object' && !Array.isArray(tool.function)
      ? tool.function
      : tool
    const name = String(source?.name ?? '').trim()
    if (name === '') continue
    const parameters = source?.parameters ?? source?.input_schema
    out.push({
      name: name.slice(0, MAX_TOOL_NAME_LEN),
      description: typeof source?.description === 'string' ? source.description : '',
      parameters: parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters)
        ? parameters
        : { type: 'object', properties: {} },
    })
  }
  return out
}
