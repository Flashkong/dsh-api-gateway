// Render the settings page headlessly and assert it produces visible content.
//
// A blank settings page has two very different causes that look identical on
// screen: the component threw (React swallows it inside a slot), or the element
// tree came out empty because `jsx(type, props)` has no third argument and the
// children were dropped. This test catches the second kind by rendering for
// real, with a fake `configForms` service, and checking the output text.

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

// --- a minimal module loader stand-in -------------------------------------
// The bundle registers itself on window.__ModuleLoader__; capture the factory
// instead of executing it at import time, exactly as the shell does.
let registration
globalThis.window = {
  __ModuleLoader__: {
    load: (value) => { registration = value },
  },
}
// Node 22+ defines `navigator` as a getter-only global; override it on the
// prototype descriptor rather than by assignment.
Object.defineProperty(globalThis, 'navigator', {
  value: { language: 'zh-CN' },
  configurable: true,
  writable: true,
})

// The shell provides React through the factory's `require`. The test needs its
// own copy; React and ReactDOM are not dependencies of this package, so look in
// the environment variable the test runner sets, falling back to a local
// install. Nothing here is published.
const reactRoot = process.env.DSH_GATEWAY_TEST_MODULES
  ?? new URL('../node_modules/', import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/u, '')
const React = require(`${reactRoot}/react`)
const jsxRuntime = require(`${reactRoot}/react/jsx-runtime`)
const renderToStaticMarkup = require(`${reactRoot}/react-dom/server`).renderToStaticMarkup

await import('../lib/client.js')

if (registration === undefined) {
  console.log('FAIL bundle registers with the module loader')
  process.exit(1)
}
console.log('PASS bundle registers with the module loader')

const provided = {
  react: React,
  'react/jsx-runtime': jsxRuntime,
}
const exports_ = registration.factory((id) => {
  if (id in provided) return provided[id]
  throw new Error(`unexpected require: ${id}`)
})

// --- fake settings scope ---------------------------------------------------
const snapshot = {
  status: 'ready',
  writable: true,
  revision: 1,
  value: { enabled: true, port: 8787, apiKey: '123456', host: '127.0.0.1' },
  base: { enabled: true, port: 8787, apiKey: '123456', host: '127.0.0.1' },
  user: {},
}
const scope = {
  getSnapshot: () => snapshot,
  subscribe: () => () => {},
  set: async () => true,
  unset: async () => true,
  mutate: async () => true,
}

// --- drive apply() ---------------------------------------------------------
const registered = []
const ctx = {
  get: (name) => (name === 'configForms' ? {
    get: () => scope,
    whileServed: (namespaces, register) => {
      const off = register(new Set(namespaces))
      return () => { if (typeof off === 'function') off() }
    },
  } : undefined),
  effect: (fn) => { fn() },
  slots: {
    register: (options, component) => {
      registered.push({ options, component })
      return () => {}
    },
    inject: (name, fn) => fn(),
  },
}

exports_.apply(ctx)

const page = registered.find(entry => entry.options.name === 'settings.section')
if (page === undefined) {
  console.log('FAIL registers a settings.section page')
  process.exit(1)
}
console.log('PASS registers a settings.section page')

const glyph = registered.find(entry => entry.options.name === 'settings.section.icon')
console.log((glyph === undefined ? 'FAIL' : 'PASS') + ' registers a settings.section.icon glyph')

// --- render ----------------------------------------------------------------
const props = { ...page.options.inject(), close: () => {} }
const html = renderToStaticMarkup(React.createElement(page.component, props))
console.log('rendered bytes:', html.length)

let failed = 0
const check = (name, ok) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name)
  if (!ok) failed += 1
}
check('page renders non-empty markup', html.length > 200)
check('shows the endpoint', html.includes('127.0.0.1:8787'))
check('shows the port field', html.includes('8787'))
check('shows the key field', html.includes('123456'))
check('shows the save button', html.includes('保存'))
check('shows the agent snippet', html.includes('ANTHROPIC_BASE_URL'))

if (failed > 0) {
  console.log('\n--- markup ---')
  console.log(html.slice(0, 1200))
}
process.exit(failed === 0 ? 0 : 1)
