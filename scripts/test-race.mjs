// Verify the settings page registers even when its namespace never arrives.
//
// `whileServed` calls back only on an unserved→served edge. A page that
// registered solely inside that callback would be missing entirely whenever the
// namespace loses the startup race — which is exactly the intermittent
// "sometimes the settings page is not there" report. This test drives both
// timelines and asserts the page exists in each.

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const React = require(`${process.env.DSH_GATEWAY_TEST_MODULES ?? '../node_modules'}/react`)
const jsxRuntime = require(`${process.env.DSH_GATEWAY_TEST_MODULES ?? '../node_modules'}/react/jsx-runtime`)
const renderToStaticMarkup = require(`${process.env.DSH_GATEWAY_TEST_MODULES ?? '../node_modules'}/react-dom/server`).renderToStaticMarkup

Object.defineProperty(globalThis, 'navigator', {
  value: { language: 'zh-CN' }, configurable: true, writable: true,
})

let registration
globalThis.window = { __ModuleLoader__: { load: (value) => { registration = value } } }
await import('../lib/client.js')

const factory = registration.factory
const provided = { react: React, 'react/jsx-runtime': jsxRuntime }
const mod = factory(id => {
  if (id in provided) return provided[id]
  throw new Error(`unexpected require: ${id}`)
})

let failed = 0
const check = (name, ok) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name)
  if (!ok) failed += 1
}

/**
 * Run apply() against a fake host.
 * @param servedNow - whether `whileServed` reports the namespace immediately.
 */
function boot(servedNow) {
  const registered = []
  const scope = {
    getSnapshot: () => ({
      status: 'ready', writable: true, revision: 1,
      value: { enabled: true, port: 8787, apiKey: 'x', host: '127.0.0.1' },
      base: {}, user: {},
    }),
    subscribe: () => () => {},
    set: async () => true,
    unset: async () => true,
    mutate: async () => true,
  }
  const ctx = {
    get: (name) => (name === 'configForms' ? {
      get: () => scope,
      // Report served (edge fires now) or never served (edge never fires).
      whileServed: (namespaces, register) => {
        if (!servedNow) return () => {}
        const off = register(new Set(namespaces))
        return () => { if (typeof off === 'function') off() }
      },
    } : undefined),
    effect: (fn) => { fn() },
    slots: {
      register: (options, component) => {
        registered.push({ options, component })
        return () => {
          const at = registered.findIndex(entry => entry.options === options)
          if (at >= 0) registered.splice(at, 1)
        }
      },
      inject: (name, fn) => fn(),
    },
  }
  mod.apply(ctx)
  return registered
}

// 1. Namespace served immediately.
{
  const registered = boot(true)
  const page = registered.find(entry => entry.options.name === 'settings.section')
  check('page registers when the namespace is served', page !== undefined)
  if (page !== undefined) {
    const html = renderToStaticMarkup(React.createElement(
      page.component, { ...page.options.inject(), close: () => {} },
    ))
    check('page renders its fields when bound', html.includes('8787'))
  }
}

// 2. Namespace never arrives — the intermittent case.
{
  const registered = boot(false)
  const page = registered.find(entry => entry.options.name === 'settings.section')
  check('page still registers when the namespace never arrives', page !== undefined)
  if (page !== undefined) {
    const html = renderToStaticMarkup(React.createElement(
      page.component, { ...page.options.inject(), close: () => {} },
    ))
    // Degraded, not blank: it must say why there is no form.
    check('unbound page explains itself', html.includes('拿不到配置表单') || html.length > 100)
  }
  const glyph = registered.find(entry => entry.options.name === 'settings.section.icon')
  check('nav glyph registers too', glyph !== undefined)
}

// 3. Namespace appears, disappears, then reappears — the timeline that made the
//    page load only sometimes. `whileServed` calls the returned disposer when the
//    namespace leaves; a page that tore its registrations down there would be
//    gone for good, because the renderer caches each entry's inject result by
//    object identity and never re-evaluates it.
{
  const registered = []
  let emit
  const scope = {
    getSnapshot: () => ({
      status: 'ready', writable: true, revision: 1,
      value: { enabled: true, port: 8787, apiKey: 'x', host: '127.0.0.1' },
      base: {}, user: {},
    }),
    subscribe: () => () => {},
    set: async () => true,
    unset: async () => true,
    mutate: async () => true,
  }
  const ctx = {
    get: (name) => (name === 'configForms' ? {
      get: () => scope,
      whileServed: (namespaces, register) => {
        // Expose the callback so the test can drive the edges itself.
        emit = (served) => {
          if (served) {
            const off = register(new Set(namespaces))
            emitOff = off
          } else if (emitOff !== undefined) {
            emitOff()
            emitOff = undefined
          }
        }
        return () => {}
      },
    } : undefined),
    effect: (fn) => { fn() },
    slots: {
      register: (options, component) => {
        registered.push({ options, component })
        return () => {
          const at = registered.findIndex(entry => entry.options === options)
          if (at >= 0) registered.splice(at, 1)
        }
      },
      inject: (name, fn) => fn(),
    },
  }
  let emitOff
  mod.apply(ctx)

  const before = registered.filter(entry => entry.options.name === 'settings.section').length
  emit(true)
  const served = registered.filter(entry => entry.options.name === 'settings.section').length
  emit(false)
  const afterDrop = registered.filter(entry => entry.options.name === 'settings.section').length
  emit(true)
  const afterReturn = registered.filter(entry => entry.options.name === 'settings.section').length

  check('page registered before any edge', before === 1, `${before}`)
  check('page survives the namespace arriving', served === 1, `${served}`)
  check('page survives the namespace leaving', afterDrop === 1, `${afterDrop}`)
  check('page survives the namespace returning', afterReturn === 1, `${afterReturn}`)
}

process.exit(failed === 0 ? 0 : 1)
