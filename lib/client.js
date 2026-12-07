/**
 * Browser half of dsh-api-gateway: the plugin's page in the Settings panel.
 *
 * Loaded by the DSH client module system, not by Node. The module registers a
 * factory under `window.__ModuleLoader__` and materializes only when the shell
 * first requires it, so nothing here runs at script-evaluation time.
 *
 * ## Where the page lives, and why
 *
 * `settings.section` is the seat the shell gives a plugin that owns a Settings
 * page: it adds a nav row on the left of 设置 and renders the registered
 * component as that page. This is the same seat `dsh-connect-workbuddy` and
 * `dsh-connect-trae` use, and it is the one a person finds by opening Settings —
 * the `plugins.*` slots instead draw inside the Plugins view, which is where a
 * bundle's own market page lives and where nobody looks for a port number.
 *
 * ## How the form is obtained
 *
 * The shell does not hand a settings page its form. The page asks the shared
 * `configForms` service for one: `forms.get(namespace)` returns a
 * `ConfigForm` whose `set`/`unset` write through the Host's own revision-fenced
 * settings path. Two consequences shape this file:
 *
 * - The namespace must be one the Host actually serves. The mirror behind
 *   `configForms` is filled by an async describe, so at apply time the answer is
 *   usually not available yet. `forms.whileServed(namespaces, cb)` waits for the
 *   served set and calls back on the unserved→served edge; reading
 *   `forms.get(...)` once at startup would bind a form that stays `unavailable`
 *   forever.
 * - Because the callback runs on an edge, everything it registers must be
 *   disposed when that edge goes away. The renderer caches each entry's `inject`
 *   result by object identity, so a stale registration is never re-evaluated —
 *   late binding only works if the old entries are withdrawn.
 *
 * @module dsh-api-gateway/client
 */

window.__ModuleLoader__.load({
  id: '@flashkong/dsh-api-gateway',
  factory: (require) => {
    const React = require('react')
    const jsxRuntime = require('react/jsx-runtime')
    const jsx = jsxRuntime.jsx

    /**
     * Create an element from a tag, props, and children.
     *
     * `react/jsx-runtime`'s `jsx(type, props)` takes children *inside* props —
     * there is no third argument. A third argument is silently ignored, which
     * produces a correctly-shaped but empty element: the page mounts, renders
     * nothing, and reports no error. This wrapper exists so the children
     * position is explicit at every call site.
     *
     * `key` travels as the runtime's separate third parameter rather than inside
     * props: React 18 warns on a spread `key` and React 19 drops it, which would
     * turn a keyed list into a reconcilation bug that only shows up on reorder.
     */
    const h = (type, props, children) => {
      const { key, ...rest } = props ?? {}
      if (children !== undefined) rest.children = children
      return key === undefined ? jsx(type, rest) : jsx(type, rest, key)
    }

    /** Locale namespace this page's copy is registered under. */
    const LOCALE_NS = 'settings.api-gateway'

    /** The nav row's id, and the id the shell matches the nav glyph against. */
    const SECTION_ID = 'dsh-api-gateway'

    /**
     * Every namespace spelling the Host might serve this entry under, in
     * preference order. A profile row's settings namespace is its entry id; an
     * included entry can be prefixed; a plugin that declares its own short name
     * uses that. Following all three is what keeps the page working across
     * composition styles instead of silently binding nothing.
     */
    const NAMESPACE_CANDIDATES = ['dsh-api-gateway', 'include:dsh-api-gateway', 'api-gateway']

    /** The fields the page edits, in display order. */
    const FIELDS = [
      {
        field: 'enabled',
        kind: 'boolean',
        label: { zh: '启用', en: 'Enabled' },
        hint: {
          zh: '关掉后网关不再监听，编码代理会连接失败。',
          en: 'When off the gateway stops listening and coding agents cannot connect.',
        },
      },
      {
        field: 'port',
        kind: 'number',
        label: { zh: '端口', en: 'Port' },
        hint: {
          zh: '编码代理连接这个端口。默认 8787，改完重启 DSH 生效。',
          en: 'The port a coding agent connects to. Default 8787; restart DSH after changing it.',
        },
      },
      {
        field: 'apiKey',
        kind: 'text',
        label: { zh: '密钥', en: 'API key' },
        hint: {
          zh: '客户端要带的密钥。默认 123456 是公开占位符，仅本机使用时够用。',
          en: 'The key clients must present. The default 123456 is a public placeholder, fine for loopback only.',
        },
      },
      {
        field: 'host',
        kind: 'text',
        label: { zh: '监听地址', en: 'Listen address' },
        hint: {
          zh: '必须是具体 IP。127.0.0.1 表示仅本机；改成局域网地址前务必换掉密钥。',
          en: 'Must be a concrete IP. 127.0.0.1 is loopback; change the key before using a LAN address.',
        },
      },
    ]

    /** Copy for one language, English as the fallback. */
    function text(locale) {
      const zh = String(locale ?? '').toLowerCase().startsWith('zh')
      const pick = (pair) => (zh ? pair.zh : pair.en)
      return {
        pick,
        title: zh ? 'API 网关' : 'API Gateway',
        intro: zh
          ? '把 DSH 已注册的模型通过 Anthropic / OpenAI 协议对外提供，供 Claude Code、Codex、OpenCode 接入。'
          : 'Serve every registered DSH model through the Anthropic / OpenAI protocols for Claude Code, Codex, and OpenCode.',
        endpoint: zh ? '接入地址' : 'Endpoint',
        loading: zh ? '正在读取配置…' : 'Reading configuration…',
        noForm: zh ? '这个页面拿不到配置表单，网关仍按配置文件运行。' : 'This page could not reach the configuration form; the gateway still runs from the profile file.',
        readOnly: zh ? '配置为只读。' : 'Configuration is read-only.',
        save: zh ? '保存' : 'Save',
        reset: zh ? '恢复默认' : 'Reset to default',
        saved: zh ? '已保存，重启 DSH 后生效。' : 'Saved. Restart DSH to apply.',
        saveFailed: zh ? '保存失败' : 'Save failed',
        overridden: zh ? '已修改' : 'Modified',
        agents: zh ? '编码代理接入' : 'Coding agent setup',
        agentNote: zh
          ? '把 baseURL 指向上面那个地址，密钥填下面这个。'
          : 'Point each agent at the endpoint above and give it the key below.',
      }
    }

    /** Inline styles, so this module needs no stylesheet and no CSS-in-JS runtime. */
    const css = {
      root: { display: 'flex', flexDirection: 'column', gap: '16px', fontSize: '13px', maxWidth: '640px' },
      intro: { opacity: 0.72, lineHeight: 1.6, margin: 0 },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '12px 14px',
        borderRadius: '8px',
        border: '1px solid rgba(127,127,127,0.25)',
      },
      cardLabel: { fontSize: '12px', opacity: 0.65 },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '13px' },
      row: { display: 'flex', flexDirection: 'column', gap: '5px' },
      labelRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      label: { fontWeight: 500 },
      badge: {
        fontSize: '11px',
        padding: '1px 6px',
        borderRadius: '999px',
        border: '1px solid currentColor',
        opacity: 0.6,
      },
      hint: { opacity: 0.6, fontSize: '12px', lineHeight: 1.5 },
      input: {
        font: 'inherit',
        padding: '6px 8px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.35)',
        background: 'transparent',
        color: 'inherit',
        width: '100%',
        boxSizing: 'border-box',
      },
      actions: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      button: {
        font: 'inherit',
        padding: '5px 14px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.35)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      status: { fontSize: '12px', opacity: 0.75 },
      sectionTitle: { fontSize: '13px', fontWeight: 600, margin: 0 },
      pre: {
        margin: 0,
        padding: '10px 12px',
        borderRadius: '8px',
        background: 'rgba(127,127,127,0.1)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: '12px',
        lineHeight: 1.6,
        overflowX: 'auto',
        whiteSpace: 'pre',
      },
    }

    /** One editable field. Local draft until Save. */
    function Field({ spec, value, overridden, disabled, t, draft, onDraft }) {
      const current = draft === undefined ? value : draft
      const control = spec.kind === 'boolean'
        ? h('input', {
          key: 'c',
          type: 'checkbox',
          checked: current === true,
          disabled,
          onChange: (event) => onDraft(event.target.checked),
        })
        : h('input', {
          key: 'c',
          style: css.input,
          type: spec.kind === 'number' ? 'number' : 'text',
          value: current === undefined || current === null ? '' : String(current),
          disabled,
          spellCheck: false,
          autoComplete: 'off',
          onChange: (event) => {
            const raw = event.target.value
            if (spec.kind === 'number') onDraft(raw === '' ? undefined : Number(raw))
            else onDraft(raw)
          },
        })

      return h('div', { style: css.row }, [
        h('div', { key: 'l', style: css.labelRow }, [
          h('span', { key: 'n', style: css.label }, t.pick(spec.label)),
          overridden ? h('span', { key: 'b', style: css.badge }, t.overridden) : null,
        ]),
        control,
        h('div', { key: 'h', style: css.hint }, t.pick(spec.hint)),
      ])
    }

    /** The settings page. */
    function GatewaySettingsPage(props) {
      // A settings page that renders nothing looks identical to one that threw,
      // and React swallows a render error inside a slot. Log the shape of what
      // arrived, once per mount, so a blank page is diagnosable from the console
      // instead of guesswork.
      const logged = React.useRef(false)
      if (!logged.current) {
        logged.current = true
        console.info('[dsh-api-gateway] settings page mounted; props:', Object.keys(props ?? {}))
      }

      const t = text(props.locale ?? (typeof navigator === 'undefined' ? 'en' : navigator.language))
      const scope = props.settingsScope

      // No form means the Host never served this entry's namespace. The gateway
      // still runs from the profile file, so say that rather than showing an
      // empty page that looks broken.
      if (scope === undefined) {
        return h('div', { style: css.root }, [
          h('p', { key: 'i', style: css.intro }, t.intro),
          h('div', { key: 'n', style: css.hint }, t.noForm),
        ])
      }

      const [snapshot, setSnapshot] = React.useState(() => scope.getSnapshot())
      const [draft, setDraft] = React.useState({})
      const [status, setStatus] = React.useState('')

      React.useEffect(() => scope.subscribe(() => setSnapshot(scope.getSnapshot())), [scope])

      const value = snapshot.value ?? {}
      const user = snapshot.user ?? {}
      const disabled = snapshot.writable !== true || snapshot.status !== 'ready'
      const pending = Object.keys(draft).length > 0
      const dirty = (spec) => Object.prototype.hasOwnProperty.call(draft, spec.field)

      const save = async () => {
        setStatus('…')
        try {
          let accepted = true
          for (const spec of FIELDS) {
            if (!dirty(spec)) continue
            const next = draft[spec.field]
            // An emptied input clears the override, so the field re-inherits the
            // bundled default — which is what emptying it means.
            accepted = next === undefined || next === ''
              ? await scope.unset(spec.field)
              : await scope.set(spec.field, next)
            if (!accepted) break
          }
          setDraft({})
          setStatus(accepted ? t.saved : t.saveFailed)
        } catch (error) {
          setStatus(`${t.saveFailed}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const reset = async () => {
        setStatus('…')
        try {
          let accepted = true
          for (const spec of FIELDS) accepted = (await scope.unset(spec.field)) && accepted
          setDraft({})
          setStatus(accepted ? t.saved : t.saveFailed)
        } catch (error) {
          setStatus(`${t.saveFailed}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const host = value.host ?? '127.0.0.1'
      const port = value.port ?? 8787
      const key = value.apiKey ?? '123456'
      const endpoint = `http://${host}:${port}`

      return h('div', { style: css.root }, [
        h('p', { key: 'intro', style: css.intro }, t.intro),

        h('div', { key: 'ep', style: css.card }, [
          h('div', { key: 'l', style: css.cardLabel }, t.endpoint),
          h('div', { key: 'v', style: css.mono }, endpoint),
        ]),

        ...FIELDS.map(spec => h(Field, {
          key: spec.field,
          spec,
          value: value[spec.field],
          draft: draft[spec.field],
          overridden: Object.prototype.hasOwnProperty.call(user ?? {}, spec.field),
          disabled,
          t,
          onDraft: (next) => setDraft(previous => ({ ...previous, [spec.field]: next })),
        })),

        h('div', { key: 'actions', style: css.actions }, [
          h('button', {
            key: 's',
            type: 'button',
            style: { ...css.button, opacity: pending && !disabled ? 1 : 0.5 },
            disabled: !pending || disabled,
            onClick: save,
          }, t.save),
          h('button', { key: 'r', type: 'button', style: css.button, disabled, onClick: reset }, t.reset),
          status === '' ? null : h('span', { key: 'st', style: css.status }, status),
        ]),

        snapshot.status === 'loading' ? h('div', { key: 'ld', style: css.hint }, t.loading) : null,
        snapshot.writable !== true ? h('div', { key: 'ro', style: css.hint }, t.readOnly) : null,

        h('h4', { key: 'at', style: css.sectionTitle }, t.agents),
        h('div', { key: 'an', style: css.hint }, t.agentNote),
        h('pre', { key: 'ap', style: css.pre }, [
          '# Claude Code',
          `export ANTHROPIC_BASE_URL="${endpoint}"`,
          `export ANTHROPIC_AUTH_TOKEN="${key}"`,
          '',
          '# Codex / OpenCode',
          `export OPENAI_BASE_URL="${endpoint}/v1"`,
          `export OPENAI_API_KEY="${key}"`,
        ].join('\n')),
      ])
    }

    /** Register the page and its nav glyph. */
    function apply(ctx) {
      const slots = ctx.slots
      if (slots === undefined || typeof slots.register !== 'function') return

      const locale = typeof navigator === 'undefined' ? 'en' : navigator.language
      const t = text(locale)

      // The shared form service. `ctx.get` rather than an injected dependency:
      // a host build without the Settings shell has no `configForms`, and the
      // page must then degrade to "no form" instead of failing to load.
      const forms = typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
      let scope
      let disposers = []

      const registerAll = () => {
        const list = []
        const injected = () => (scope === undefined
          ? { t: (key) => key, locale }
          : { t: (key) => key, locale, settingsScope: scope, surface: 'settings' })

        try {
          list.push(slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: 40,
            label: () => t.title,
            locale: LOCALE_NS,
            inject: injected,
          }, GatewaySettingsPage))
        } catch (error) {
          console.error('[dsh-api-gateway] settings section failed to register:', error)
        }

        // The nav glyph is a separate slot the shell filters by `{ only: id }`.
        // A missing glyph is the shell's default gear — a degraded look, not a
        // missing page — so its failure must not take the page down with it.
        try {
          const off = slots.inject('settings.section.icon', () => slots.register({
            name: 'settings.section.icon',
            id: SECTION_ID,
            locale: LOCALE_NS,
          }, (iconProps) => h('span', {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: typeof iconProps?.size === 'number' ? iconProps.size : 16,
              height: typeof iconProps?.size === 'number' ? iconProps.size : 16,
              fontSize: '13px',
              lineHeight: 1,
              opacity: iconProps?.active === false ? 0.75 : 1,
            },
          }, '⇄')))
          if (typeof off === 'function') list.push(off)
        } catch (error) {
          console.error('[dsh-api-gateway] settings nav glyph failed to register (page unaffected):', error)
        }

        return list
      }

      const rebind = () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* disposal must not stop the rest */ }
        }
        disposers = registerAll()
      }
      if (forms === undefined || typeof forms.whileServed !== 'function') {
        // Older or trimmed host: bind once and register. The page shows its
        // "no form" line if the namespace turns out not to be served.
        scope = forms?.get?.(NAMESPACE_CANDIDATES[0])
        disposers = registerAll()
        return
      }

      // Register the page unconditionally, before waiting for the namespace.
      //
      // `whileServed` calls back only on an unserved→served EDGE. If the
      // namespace never arrives — a slow describe that loses the race, a profile
      // where the settings document failed to load, or simply a host that serves
      // it later than the first paint — the callback never runs, so a page that
      // registered only inside it would be missing entirely. That is the
      // intermittent "the settings page is sometimes not there" failure: the
      // page's presence must not depend on a race it does not control.
      //
      // So the page exists from the start and degrades: with no scope it renders
      // its "no form" line and says the gateway still runs from the profile file.
      // The edge callback below replaces these registrations with bound ones.
      disposers = registerAll()

      ctx.effect(() => forms.whileServed(NAMESPACE_CANDIDATES, (served) => {
        const ns = NAMESPACE_CANDIDATES.find(candidate => served.has(candidate))
          ?? [...served].find(entry => /api-gateway/u.test(entry))
        scope = ns === undefined ? undefined : forms.get(ns)
        // Re-register only when the answer actually changed: `whileServed` fires
        // on the edge, but a re-fire with the same namespace would otherwise
        // churn registrations the renderer caches by object identity.
        rebind()
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch { /* keep disposing */ }
          }
          disposers = []
        }
      }), 'api-gateway: settings namespace binding')
    }

    return { name: 'api-gateway-ui', inject: ['slots', 'locale'], apply }
  },
})
