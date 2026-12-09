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
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

import { ModelCatalog } from './catalog.js'
import { Config, DEFAULT_API_KEY } from './config.js'
import { handleCountTokens, handleMessages } from './endpoints/anthropic.js'
import { handleChatCompletions } from './endpoints/chat.js'
import { handleResponses } from './endpoints/responses.js'
import { modelRow } from './openai.js'
import { buildDocument, normalizeRate, withRates } from './claude-desktop.js'
import {
  bearerOf,
  corsHeaders,
  json,
  keyMatches,
  messageOf,
  openAiError,
  readBody,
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

  /**
   * Whether a request came from this machine.
   *
   * The settings page runs inside the DSH web app on loopback, so it can ask for
   * a value the settings wire deliberately redacts. Everything that is not
   * loopback is treated as remote, including a missing address.
   *
   * @param {import('node:http').IncomingMessage} req - the request.
   * @returns {boolean} true for a loopback peer.
   */
  const fromThisMachine = (req) => {
    const address = req.socket?.remoteAddress ?? ''
    return address === '127.0.0.1'
      || address === '::1'
      || address === '::ffff:127.0.0.1'
      || address.startsWith('127.')
  }

  /**
   * Reveal the configured key to the settings page.
   *
   * ## Why this exists
   *
   * `apiKey` is declared `role('secret')`, so the settings wire strips it from
   * every value it carries — the form can learn that a key is set, never what it
   * is. That is the right default for a configuration surface, but it leaves a
   * real gap: someone who set a key and later forgot it had no way to read it
   * back from the one screen that shows everything else about the gateway.
   *
   * ## Why this is safe
   *
   * The value is only returned to a loopback peer, and only on a loopback bind.
   * A remote caller gets 404, indistinguishable from a route that does not
   * exist, so this endpoint's presence is not itself information. The DSH web app
   * is already authenticated, so whoever can load the settings page is already
   * the person who configured the gateway.
   */
  const handleSecret = (req, res) => {
    if (req.method !== 'GET') {
      openAiError(res, 405, 'invalid_request_error', 'method not allowed')
      return
    }
    const current = settings()
    if (!fromThisMachine(req) || !isLoopback(current.host)) {
      openAiError(res, 404, 'not_found_error', `no route for ${req.method} ${req.url ?? '/'}`)
      return
    }
    json(res, 200, { apiKey: current.apiKey })
  }

  /**
   * Export a ready-to-import Claude Desktop configuration.
   *
   * The caller supplies the gateway key in the POST body: it is checked against
   * the configured key (a wrong key gets 401), then embedded in the downloaded
   * document because Claude Desktop needs it. The base URL is taken from the
   * live settings, so a caller never has to know or type it. The response is a
   * file download, never stored on the server.
   */
  const handleExportClaudeDesktop = async (req, res) => {
    if (req.method !== 'POST') {
      openAiError(res, 405, 'invalid_request_error', 'method not allowed')
      return
    }
    let body
    try {
      body = await readBody(req, Number(settings().maxBodyBytes) || undefined)
    } catch (error) {
      openAiError(res, error.statusCode ?? 400, 'invalid_request_error', messageOf(error))
      return
    }
    const current = settings()
    const supplied = typeof body?.key === 'string' ? body.key : ''
    // A configured key must match; with no key configured, any input is fine.
    if (current.apiKey !== '' && !keyMatches(supplied, current.apiKey)) {
      openAiError(res, 401, 'authentication_error', 'invalid gateway key')
      return
    }
    const { models } = await catalog.read()
    // `modelRow` is the wire shape Claude Desktop would see from /v1/models;
    // build the document from the same rows so display names and rates match.
    const created = Math.floor(Date.now() / 1000)
    const rows = models.map(entry => modelRow(entry, created))
    const document = buildDocument({
      base: `http://${current.host}:${current.port}`,
      key: supplied,
      rows,
    })
    const payload = `${JSON.stringify(document, null, 2)}\n`
    res.writeHead(200, {
      ...corsHeaders(),
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="claude-desktop.json"',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    })
    res.end(payload)
  }

  // A browser pointed at the bare root would otherwise get the API's JSON 404,
  // which reads as "the gateway is broken" to anyone who just pasted the URL
  // from the settings page. A short human page answers the only question they
  // have there — is it running, and what do I point a client at.
  //
  // ## Why this route is not behind the API key
  //
  // A browser address bar cannot send an Authorization header, so requiring one
  // makes the page permanently unreachable for the exact person it is for. It is
  // safe to serve unauthenticated because it never reveals the key: it says a
  // key is required and leaves the value to the settings page, which is already
  // behind the app's own authentication. Everything an unauthenticated caller
  // can learn here is that a gateway is listening — which a TCP connect already
  // told them.
  const handleRoot = async (req, res) => {
    if (req.method !== 'GET') {
      openAiError(res, 405, 'invalid_request_error', 'method not allowed')
      return
    }
    const current = settings()
    const needsKey = current.apiKey !== '' && !current.allowAnonymous
    const providers = catalog.providerIds()
    // A provider that refuses its listing must not turn this page into a 500:
    // the page's job is to say "running, and here is what I can see", so an
    // empty model list with the provider names is the honest answer.
    // This section is the caller's guide to which models exist, what to put in
    // `model`, and how much context each one has. Show the real id (not the
    // `name`/`rate` display metadata) so it can be copied straight into an API
    // call, alongside the raw model name and its context window in K/M.
    const models = await catalog.read().then(
      listed => listed.models.map(row => ({
        id: row.id,
        model: row.model,
        name: row.name,
        contextWindow: row.contextWindow,
      })),
      () => [],
    )
    // Human-friendly token counts in decimal units, matching how context
    // windows are advertised: 1_000_000 -> "1M", 960_000 -> "960K",
    // 500_000 -> "500K". One decimal only when it carries information.
    const humanTokens = (value) => {
      if (!Number.isFinite(value) || value <= 0) return '—'
      if (value >= 1_000_000) {
        const m = value / 1_000_000
        // 1_048_576 is the common 2^20 window; call it "1M", not "1.0M".
        return `${Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : m.toFixed(1)}M`
      }
      if (value >= 1_000) {
        const k = value / 1_000
        return `${Number.isInteger(k) ? k : k.toFixed(0)}K`
      }
      return String(value)
    }
    const esc = (value) => String(value).replace(/[&<>"']/gu, ch => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ))
    const base = `http://${current.host}:${current.port}`
    const keyCell = needsKey
      ? '已设置（在「设置 → API 网关」里查看）'
      : '未设置，不校验'
    const body = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>DSH API 网关</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark}
body{font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:760px;margin:40px auto;padding:0 20px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:13px;margin:24px 0 6px;opacity:.7;font-weight:600}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
pre{background:rgba(127,127,127,.12);padding:12px;border-radius:8px;overflow-x:auto;margin:0}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid #3c9;color:#3c9;font-size:12px;margin-left:8px;vertical-align:middle}
table{border-collapse:collapse;width:100%;font-size:13px}
td{padding:4px 0;border-bottom:1px solid rgba(127,127,127,.18);vertical-align:top}
td:first-child{width:230px;opacity:.75}
.model-table td:first-child,.model-table td:nth-child(2){width:auto;opacity:1}
.model-table td:nth-child(2){opacity:.75}
.model-table td:last-child{width:90px;text-align:right;opacity:.75;white-space:nowrap}
.model-table code{font-size:12px}
.export-box{display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid rgba(127,127,127,.25);border-radius:8px}
.export-box label{display:flex;align-items:center;gap:8px;font-size:12.5px}
.export-box label:first-child{white-space:nowrap}
.exp-input{flex:1;min-width:0;font:inherit;font-size:12.5px;padding:5px 8px;border:1px solid rgba(127,127,127,.35);border-radius:6px;background:transparent;color:inherit}
.exp-btn{align-self:flex-start;font:inherit;font-size:12.5px;padding:6px 14px;border:1px solid #3c9;border-radius:6px;background:transparent;color:#3c9;cursor:pointer}
.exp-btn:disabled{opacity:.5;cursor:default}
.exp-msg{font-size:12.5px;opacity:.8}
</style></head><body>
<h1>DSH API 网关<span class="badge">运行中</span></h1>
<p style="opacity:.7;margin:0">把 DSH 已注册的模型通过 Anthropic / OpenAI 协议对外提供。</p>

<h2>接入地址</h2>
<table>
<tr><td>Anthropic 协议</td><td><code>${esc(base)}</code></td></tr>
<tr><td>OpenAI 协议</td><td><code>${esc(base)}/v1</code></td></tr>
<tr><td>密钥</td><td>${esc(keyCell)}</td></tr>
</table>

<h2>导出 Claude Desktop 配置</h2>
<p style="opacity:.7;margin:0 0 8px">生成一份可导入 Claude Desktop 的配置文件。网关地址会自动填入；密钥需你手动输入（不会被保存）。导出的文件包含密钥，请妥善保管。</p>
<div class="export-box">
  <label>网关地址（自动）<input id="gw-base" class="exp-input" readonly value="${esc(base)}"></label>
  <label>网关密钥<input id="gw-key" class="exp-input" type="password" placeholder="输入当前网关密钥" autocomplete="off"></label>
  <button id="gw-export" class="exp-btn">生成并下载配置</button>
  <span id="gw-msg" class="exp-msg"></span>
</div>
<script>
(function(){
  var btn=document.getElementById('gw-export'), keyEl=document.getElementById('gw-key'), msg=document.getElementById('gw-msg');
  if(!btn) return;
  btn.addEventListener('click', async function(){
    msg.textContent='';
    var key=keyEl.value;
    if(!key){ msg.textContent='请输入密钥'; return; }
    btn.disabled=true; msg.textContent='生成中…';
    try{
      var res=await fetch('/export/claude-desktop',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:key})});
      if(!res.ok){ var e=await res.json().catch(function(){return{}}); throw new Error((e.error&&e.error.message)||('HTTP '+res.status)); }
      var blob=await res.blob();
      var url=URL.createObjectURL(blob);
      var a=document.createElement('a'); a.href=url; a.download='claude-desktop.json'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function(){URL.revokeObjectURL(url)},1000);
      keyEl.value='';
      msg.textContent='已生成 claude-desktop.json';
    }catch(err){ msg.textContent='失败：'+err.message; }
    finally{ btn.disabled=false; }
  });
})();
</script>

<h2>路由</h2>
<pre>GET  ${esc(base)}/v1/models
POST ${esc(base)}/v1/messages
POST ${esc(base)}/v1/messages/count_tokens
POST ${esc(base)}/v1/chat/completions
POST ${esc(base)}/v1/responses</pre>

<h2>供应商 (${providers.length})</h2>
<pre>${esc(providers.join(', ') || '(无)')}</pre>

<h2>模型和上下文大小 (${models.length})</h2>
<table class="model-table">
<tr><td>ID</td><td>原始名</td><td>上下文</td></tr>
${models.map(row => `<tr><td><code>${esc(row.id)}</code></td><td>${esc(row.name || row.model)}</td><td>${esc(humanTokens(row.contextWindow))}</td></tr>`).join('') || '<tr><td colspan="3">(无)</td></tr>'}
</table>
</body></html>`
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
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
    // Read-back for the settings page only; loopback-gated inside the handler.
    ['/api-gateway/secret', handleSecret],
    // Export the Claude Desktop config; the key is supplied in the POST body.
    ['/export/claude-desktop', handleExportClaudeDesktop],
    ['/', handleRoot],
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

  // Refresh model-rates.json automatically at startup. Run the script in a
  // separate process: DSH_WEB_URL points at the live web port there, whereas an
  // in-process fetch races the port allocation and hits the connector's
  // loopback-origin guard. Retry a few times while the web port comes up.
  // In the Electron host process `process.execPath` is the app exe, not node —
  // spawning it with a .mjs argument silently does nothing. Find the real node
  // from the runtime dir the harness passes as a CLI argument (…/runtime/…),
  // falling back to execPath when running under a plain node process.
  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  const runtimeCandidates = process.argv
    .map(arg => typeof arg === 'string' ? arg : '')
    .filter(arg => /[\\/]runtime[\\/][^\\/]+[\\/]?$/u.test(arg))
    .map(dir => join(dir, 'dependencies', 'node', 'bin', exe))
  const nodeBin = runtimeCandidates.find(candidate => existsSync(candidate)) ?? process.execPath
  ctx.logger?.info?.(`dsh-api-gateway: rate refresh will use node at ${nodeBin}`)
  const refreshRates = (attempt = 0) => {
    const script = fileURLToPath(new URL('../scripts/refresh-rates.mjs', import.meta.url))
    if (!existsSync(script)) {
      // Defensive: the helper ships in the package, but a partial local install
      // could omit it. Degrade quietly to no rates rather than spawn a missing
      // file on every retry.
      return
    }
    const child = spawn(nodeBin, [script, '--debug'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      stdio: 'ignore',
      env: process.env,
    })
    child.once('close', (code) => {
      if (code === 0) {
        catalog.invalidate() // pick up the freshly written rates
      } else if (attempt < 2) {
        setTimeout(() => refreshRates(attempt + 1), 5000)
      }
    })
    child.once('error', () => {})
  }
  // The script scans all loopback ports itself, so it does not depend on the
  // (possibly stale) inherited DSH_WEB_URL or on any startup delay. Run it right
  // away; the retries cover the rare case where the web server is not up yet.
  setTimeout(() => refreshRates(), 500)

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
