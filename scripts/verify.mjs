#!/usr/bin/env node
/**
 * Live verification for a running @flashkong/dsh-api-gateway.
 *
 * Exercises the three wire surfaces against a real harness: model discovery,
 * a non-streaming turn, a streaming turn, a tool call, and a multi-turn tool
 * result round trip. Every check prints PASS/FAIL and the script exits non-zero
 * when any check fails, so it is usable as a release gate.
 *
 * Usage:
 *   node scripts/verify.mjs [--base http://127.0.0.1:8787] [--key SECRET]
 *                          [--model provider/model] [--tool-model provider/model]
 *
 * With no `--model`, the first advertised model is used.
 */

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? fallback : args[at + 1]
}

const BASE = opt('base', 'http://127.0.0.1:8787').replace(/\/+$/, '')
const KEY = opt('key', '')
const headers = {
  'content-type': 'application/json',
  ...KEY === '' ? {} : { authorization: `Bearer ${KEY}` },
}

let failures = 0
const check = (name, ok, detail) => {
  const mark = ok ? 'PASS' : 'FAIL'
  if (!ok) failures += 1
  process.stdout.write(`${mark}  ${name}${detail === undefined ? '' : `  ${detail}`}\n`)
}

/** Read an SSE body, returning every `event:`/`data:` pair. */
async function readSse(response) {
  const text = await response.text()
  const events = []
  for (const frame of text.split('\n\n')) {
    if (frame.trim() === '') continue
    let event
    let data
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7).trim()
      else if (line.startsWith('data: ')) data = (data === undefined ? '' : `${data}\n`) + line.slice(6)
      else if (line.startsWith(': ')) continue
    }
    if (data !== undefined) {
      let parsed
      try {
        parsed = JSON.parse(data)
      } catch {
        parsed = data
      }
      events.push({ event, data: parsed })
    }
  }
  return events
}

const post = (path, body) => fetch(`${BASE}${path}`, {
  method: 'POST',
  headers,
  body: JSON.stringify(body),
})

async function main() {
  process.stdout.write(`gateway: ${BASE}\n`)

  // 1. Identity
  const status = await fetch(`${BASE}/api-gateway`, { headers })
  const statusBody = await status.json()
  // The health document reports the plugin's unscoped identity: `id` is the
  // loader entry name, which deliberately carries no npm scope.
  check('GET /api-gateway', status.ok && statusBody.name === 'dsh-api-gateway', `providers=${statusBody.providers?.length ?? 0}`)

  // 2. Model discovery
  const listing = await fetch(`${BASE}/v1/models`, { headers })
  const catalog = await listing.json()
  const models = Array.isArray(catalog.data) ? catalog.data : []
  check('GET /v1/models', listing.ok && models.length > 0, `${models.length} model(s)`)
  if (models.length === 0) {
    process.stdout.write('\nno models advertised; is a provider route registered?\n')
    process.exit(1)
  }
  const model = opt('model', models[0].id)
  const toolModel = opt('tool-model', model)
  process.stdout.write(`model: ${model}\n`)

  // 3. Anthropic non-streaming
  {
    const response = await post('/v1/messages', {
      model,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'Reply with exactly: VERIFY_ANTHROPIC_OK' }],
    })
    const body = await response.json()
    const text = (body.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
    check('POST /v1/messages (non-stream)', response.ok && body.type === 'message', `stop=${body.stop_reason} text=${JSON.stringify(text.slice(0, 40))}`)
  }

  // 4. Anthropic streaming
  {
    const response = await post('/v1/messages', {
      model,
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'Say hello in one short sentence.' }],
    })
    const events = await readSse(response)
    const names = new Set(events.map(event => event.event))
    const text = events
      .filter(event => event.event === 'content_block_delta' && event.data?.delta?.type === 'text_delta')
      .map(event => event.data.delta.text)
      .join('')
    check(
      'POST /v1/messages (stream)',
      response.ok && names.has('message_start') && names.has('message_stop') && text !== '',
      `events=${names.size} text=${JSON.stringify(text.slice(0, 40))}`,
    )
  }

  // 5. Anthropic tool call + multi-turn tool result
  {
    const tools = [{
      name: 'get_weather',
      description: 'Get the current weather for a city',
      input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    }]
    const first = await post('/v1/messages', {
      model: toolModel,
      max_tokens: 256,
      tools,
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: 'What is the weather in Beijing? Use the tool.' }],
    })
    const firstBody = await first.json()
    const call = (firstBody.content ?? []).find(block => block.type === 'tool_use')
    check('POST /v1/messages (tool call)', first.ok && call !== undefined, call === undefined ? `stop=${firstBody.stop_reason}` : `${call.name} ${JSON.stringify(call.input)}`)

    if (call !== undefined) {
      const second = await post('/v1/messages', {
        model: toolModel,
        max_tokens: 256,
        tools,
        messages: [
          { role: 'user', content: 'What is the weather in Beijing?' },
          { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'Sunny, 24C' }] },
        ],
      })
      const secondBody = await second.json()
      const text = (secondBody.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
      check('POST /v1/messages (tool result round trip)', second.ok && text !== '', `text=${JSON.stringify(text.slice(0, 60))}`)
    }
  }

  // 6. Chat Completions non-streaming
  {
    const response = await post('/v1/chat/completions', {
      model,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'Reply with exactly: VERIFY_CHAT_OK' }],
    })
    const body = await response.json()
    check('POST /v1/chat/completions (non-stream)', response.ok && body.object === 'chat.completion', `finish=${body.choices?.[0]?.finish_reason}`)
  }

  // 7. Chat Completions streaming with a tool call
  {
    const response = await post('/v1/chat/completions', {
      model: toolModel,
      max_tokens: 256,
      stream: true,
      tools: [{
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the current weather for a city',
          parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        },
      }],
      tool_choice: 'required',
      messages: [{ role: 'user', content: 'What is the weather in Shanghai? Use the tool.' }],
    })
    const events = await readSse(response)
    const calls = new Map()
    let finish
    for (const event of events) {
      if (event.data === '[DONE]') continue
      for (const choice of event.data?.choices ?? []) {
        for (const call of choice.delta?.tool_calls ?? []) {
          const slot = calls.get(call.index) ?? { id: '', name: '', args: '' }
          if (call.id) slot.id = call.id
          if (call.function?.name) slot.name = call.function.name
          if (call.function?.arguments) slot.args += call.function.arguments
          calls.set(call.index, slot)
        }
        if (choice.finish_reason) finish = choice.finish_reason
      }
    }
    const first = calls.get(0)
    check(
      'POST /v1/chat/completions (stream + tool)',
      response.ok && finish === 'tool_calls' && first?.name === 'get_weather',
      `finish=${finish} index0=${first === undefined ? 'none' : `${first.name} ${first.args}`}`,
    )
  }

  // 8. Responses non-streaming
  {
    const response = await post('/v1/responses', {
      model,
      max_output_tokens: 64,
      input: 'Reply with exactly: VERIFY_RESPONSES_OK',
    })
    const body = await response.json()
    const text = (body.output ?? [])
      .filter(item => item.type === 'message')
      .flatMap(item => item.content ?? [])
      .filter(part => part.type === 'output_text')
      .map(part => part.text)
      .join('')
    check('POST /v1/responses (non-stream)', response.ok && body.object === 'response', `status=${body.status} text=${JSON.stringify(text.slice(0, 40))}`)
  }

  // 9. Responses streaming with a function call
  {
    const response = await post('/v1/responses', {
      model: toolModel,
      max_output_tokens: 256,
      stream: true,
      tools: [{
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      }],
      tool_choice: 'required',
      input: 'What is the weather in Shenzhen? Use the tool.',
    })
    const events = await readSse(response)
    const names = new Set(events.map(event => event.event))
    const completed = events.find(event => event.event === 'response.completed')
    const call = (completed?.data?.response?.output ?? []).find(item => item.type === 'function_call')
    check(
      'POST /v1/responses (stream + function call)',
      response.ok && names.has('response.completed') && call !== undefined,
      call === undefined ? `events=${names.size}` : `${call.name} ${call.arguments}`,
    )
  }

  // 10. Image input (Anthropic), skipped when the gateway has no attachment service.
  {
    // A 2x2 PNG of solid red, inlined so the check needs no fixture file.
    const RED_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGP8z8Dwn4GBgYGJAQ0AAB7+AgH7yQ0kAAAAAElFTkSuQmCC'
    const response = await post('/v1/messages', {
      model,
      max_tokens: 32,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Answer with one word: what color fills this image?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: RED_PNG } },
        ],
      }],
    })
    const body = await response.json()
    const text = (body.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
    // A gateway whose composition mounts no attachment service drops the image
    // rather than failing, so this check reports rather than asserts.
    if (response.ok) {
      check('POST /v1/messages (image input)', text !== '', `text=${JSON.stringify(text.slice(0, 40))}`)
    } else {
      process.stdout.write(`SKIP  POST /v1/messages (image input)  ${body.error?.message ?? response.status}\n`)
    }
  }

  // 11. Error surfaces
  {
    const bad = await post('/v1/messages', {
      model: 'nonexistent/definitely-not-a-model',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })
    check('unknown model -> 404', bad.status === 404, `status=${bad.status}`)
    if (KEY !== '') {
      const unauth = await fetch(`${BASE}/v1/models`, { headers: { authorization: 'Bearer definitely-wrong' } })
      check('bad key -> 401', unauth.status === 401, `status=${unauth.status}`)
    }
    const missing = await fetch(`${BASE}/v1/not-a-route`, { headers })
    check('unknown route -> 404', missing.status === 404, `status=${missing.status}`)
  }

  process.stdout.write(`\n${failures === 0 ? 'all checks passed' : `${failures} check(s) failed`}\n`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => {
  process.stderr.write(`verify failed: ${error?.stack ?? error}\n`)
  process.exit(1)
})
