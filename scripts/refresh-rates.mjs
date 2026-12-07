// Refresh model-rates.json from the connectors' live catalog routes.
//
// The gateway spawns this in a separate process because it cannot fetch the DSH
// web route reliably from inside the Electron host process. The child inherits
// the host's DSH_WEB_URL, which can be STALE (the web port is allocated late and
// changes every launch). So we never trust that value alone: try it first, then
// scan the loopback port range for the one that actually answers the catalog
// route.
//
// Usage: node scripts/refresh-rates.mjs
//        node scripts/refresh-rates.mjs --debug   # also write a diagnostic file

import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const debug = process.argv.includes('--debug')
const envBase = String(process.env.DSH_WEB_URL ?? '').replace(/\/+$/u, '')
const ROUTES = {
  doubao: '/plugins/dsh-connect-doubao/catalog',
}
const LOG = fileURLToPath(new URL('../refresh-rates.debug.log', import.meta.url))

const trace = (line) => {
  console.error(line)
  if (debug) {
    try { writeFileSync(LOG, `${new Date().toISOString()} ${line}\n`, { flag: 'a' }) } catch {}
  }
}

const normalize = (text) => {
  const match = /(?:(\d+(?:\.\d+)?)\s*x|x\s*(\d+(?:\.\d+)?))/iu.exec(text ?? '')
  return match === null ? undefined : `x${match[1] ?? match[2]}`
}

/** Try one host+route; return the parsed catalog body on HTTP 200. */
async function tryCatalog(base, route) {
  try {
    const response = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(1500) })
    if (!response.ok) return null
    const body = await response.json()
    return body && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

/** Is something listening on this loopback port? Fast TCP connect probe. */
function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(400)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * Find the DSH web base for a route. env first, then scan 10000-65535.
 * Every probe is a local TCP connect (RST is immediate when closed), so the
 * scan takes a couple of seconds even when the env port is stale.
 */
async function findCatalog(route) {
  if (envBase !== '') {
    const body = await tryCatalog(envBase, route)
    if (body !== null) {
      trace(`found via env ${envBase}`)
      return body
    }
  }
  // Collect listening loopback ports in batches.
  const listening = []
  const portMatch = /^https?:\/\/127\.0\.0\.1:(\d+)$/iu.exec(envBase)
  const preferred = portMatch !== null ? Number(portMatch[1]) : -1
  // Scan the common DSH web range first, then the rest.
  const ranges = [[50000, 60000], [10000, 49999], [60001, 65535]]
  for (const [start, end] of ranges) {
    for (let p = start; p <= end; p += 128) {
      const batch = []
      for (let q = p; q < p + 128 && q <= end; q += 1) {
        if (q === preferred) continue
        batch.push(portOpen(q).then(ok => ok ? q : null))
      }
      const open = (await Promise.all(batch)).filter(value => value !== null)
      for (const port of open) {
        const base = `http://127.0.0.1:${port}`
        const body = await tryCatalog(base, route)
        if (body !== null) {
          trace(`found via scan ${base}`)
          return body
        }
      }
    }
  }
  trace(`no web port answered ${route}`)
  return null
}

const result = {}
for (const [provider, route] of Object.entries(ROUTES)) {
  const body = await findCatalog(route)
  if (body === null) {
    trace(`${provider}: catalog not reachable`)
    continue
  }
  const rates = {}
  for (const model of Array.isArray(body?.models) ? body.models : []) {
    if (typeof model?.id !== 'string') continue
    const rate = normalize(typeof model.rate?.text === 'string' ? model.rate.text : model.rate)
    if (rate !== undefined) rates[model.id] = rate
  }
  result[provider] = rates
  trace(`${provider}: ${Object.keys(rates).length} rate(s)`)
}

const path = fileURLToPath(new URL('../model-rates.json', import.meta.url))
writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`)
trace(`wrote ${path}`)
process.exit(Object.keys(result).length > 0 ? 0 : 1)
