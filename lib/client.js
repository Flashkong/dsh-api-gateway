/**
 * Browser half of dsh-api-gateway: the plugin's configuration page.
 *
 * This module is loaded by the DSH client module system, not by Node. It
 * registers a factory under `window.__ModuleLoader__` and materializes only when
 * the shell first requires it, so nothing here runs at script-evaluation time.
 *
 * ## Why this file is hand-written rather than bundled
 *
 * A client bundle is normally produced by tsdown from TSX. The only external
 * modules this page needs are `react` and `react/jsx-runtime`, both of which the
 * shell already provides through the `require` handed to a factory — so a build
 * step would add a toolchain without adding anything to the output. The page is
 * small enough that the compiled form is readable, which also means the shipped
 * artifact can be audited without rebuilding it.
 *
 * ## What it renders
 *
 * The gateway has four settings a person actually changes: port, key, listen
 * address, and the enabled switch. Each is written through the shared
 * `ConfigPageForm` the Host supplies, so validation, revision fencing and
 * composition-layer fallback all stay Host-owned — this file never touches the
 * settings document directly.
 *
 * `plugins.item` is the slot that puts a configuration page inside the plugin's
 * own detail page in the Plugins view. `view: 'summary'` renders the one-line
 * description on the card; `view: 'page'` renders the form.
 *
 * @module dsh-api-gateway/client
 */

window.__ModuleLoader__.load({
  id: '@flashkong/dsh-api-gateway',
  factory: (require) => {
    const React = require('react')
    const jsxRuntime = require('react/jsx-runtime')
    const h = jsxRuntime.jsx
    const Fragment = jsxRuntime.Fragment

    const NS = 'ui-api-gateway'

    /** Field descriptors: the order they appear in, and how each is edited. */
    const FIELDS = [
      {
        field: 'port',
        kind: 'number',
        label: '端口',
        labelEn: 'Port',
        hint: '编码代理连接这个端口。默认 8787。',
        hintEn: 'The port a coding agent connects to. Default 8787.',
      },
      {
        field: 'apiKey',
        kind: 'secret',
        label: '密钥',
        labelEn: 'API key',
        hint: '客户端要带的密钥。默认 123456 是公开占位符，仅本机使用时够用。',
        hintEn: 'The key clients must present. The default 123456 is a public placeholder, fine for loopback only.',
      },
      {
        field: 'host',
        kind: 'text',
        label: '监听地址',
        labelEn: 'Listen address',
        hint: '必须是具体 IP。127.0.0.1 表示仅本机；改成局域网地址前务必换掉密钥。',
        hintEn: 'Must be a concrete IP. 127.0.0.1 is loopback; change the key before using a LAN address.',
      },
      {
        field: 'enabled',
        kind: 'boolean',
        label: '启用',
        labelEn: 'Enabled',
        hint: '关掉后网关不再监听，编码代理会连接失败。',
        hintEn: 'When off the gateway stops listening and coding agents cannot connect.',
      },
    ]

    /** Copy for one language, with English as the fallback. */
    function copyFor(locale) {
      const zh = String(locale ?? '').toLowerCase().startsWith('zh')
      return {
        title: zh ? 'API 网关配置' : 'API Gateway settings',
        loading: zh ? '正在读取配置…' : 'Reading configuration…',
        unavailable: zh ? '此配置页不可用' : 'This configuration page is unavailable',
        readOnly: zh ? '配置为只读' : 'Configuration is read-only',
        save: zh ? '保存' : 'Save',
        saved: zh ? '已保存' : 'Saved',
        failed: zh ? '保存失败' : 'Save failed',
        reset: zh ? '恢复默认' : 'Reset to default',
        overridden: zh ? '已修改' : 'Modified',
        summary: zh
          ? '通过 Anthropic / OpenAI 协议对外提供 DSH 已注册的全部模型'
          : 'Serve every registered DSH model through the Anthropic / OpenAI protocols',
        endpoint: zh ? '接入地址' : 'Endpoint',
        label: (spec) => (zh ? spec.label : spec.labelEn),
        hint: (spec) => (zh ? spec.hint : spec.hintEn),
      }
    }

    /** Inline styles, so this module needs no stylesheet and no CSS-in-JS runtime. */
    const css = {
      root: { display: 'flex', flexDirection: 'column', gap: '14px', fontSize: '13px' },
      head: { display: 'flex', flexDirection: 'column', gap: '4px' },
      title: { fontSize: '14px', fontWeight: 600 },
      endpoint: { opacity: 0.7, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' },
      row: { display: 'flex', flexDirection: 'column', gap: '4px' },
      labelRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      label: { fontWeight: 500 },
      badge: {
        fontSize: '11px',
        padding: '1px 6px',
        borderRadius: '999px',
        border: '1px solid currentColor',
        opacity: 0.65,
      },
      hint: { opacity: 0.65, fontSize: '12px', lineHeight: 1.5 },
      input: {
        font: 'inherit',
        padding: '6px 8px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.4)',
        background: 'transparent',
        color: 'inherit',
        width: '100%',
        boxSizing: 'border-box',
      },
      actions: { display: 'flex', alignItems: 'center', gap: '10px' },
      button: {
        font: 'inherit',
        padding: '5px 14px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.4)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      status: { fontSize: '12px', opacity: 0.75 },
      note: { fontSize: '12px', opacity: 0.6, lineHeight: 1.5 },
    }

    /**
     * One editable field.
     *
     * The draft is local until Save: writing on every keystroke would queue one
     * Host mutation per character, and the port field in particular would try to
     * bind a listener for every intermediate number.
     */
    function Field({ spec, value, base, overridden, disabled, t, onDraft, draft }) {
      const current = draft === undefined ? value : draft
      const hint = t.hint(spec)

      const control = (() => {
        if (spec.kind === 'boolean') {
          return h('input', {
            type: 'checkbox',
            checked: current === true,
            disabled,
            onChange: (event) => onDraft(event.target.checked),
          })
        }
        return h('input', {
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
      })()

      return h('div', { style: css.row }, [
        h('div', { style: css.labelRow, key: 'label' }, [
          h('span', { style: css.label, key: 'name' }, t.label(spec)),
          overridden ? h('span', { style: css.badge, key: 'badge' }, t.overridden) : null,
        ]),
        control,
        h('div', { style: css.hint, key: 'hint' }, hint),
      ])
    }

    /** The configuration page itself. */
    function ConfigPage(props) {
      const { view, form } = props
      const t = copyFor(props.locale ?? navigator.language)

      // `summary` is the card's one-liner: no form, no subscription.
      if (view === 'summary') {
        return h('div', { style: css.note }, t.summary)
      }

      if (form === undefined) {
        return h('div', { style: css.note }, t.unavailable)
      }

      const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
      const [draft, setDraft] = React.useState({})
      const [status, setStatus] = React.useState('')

      React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])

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
            // An empty input clears the override so the field re-inherits the
            // bundled default, which is what a person means by emptying it.
            accepted = next === undefined || next === ''
              ? await form.unset(spec.field)
              : await form.set(spec.field, next)
            if (!accepted) break
          }
          if (accepted) {
            setDraft({})
            setStatus(t.saved)
          } else {
            setStatus(t.failed)
          }
        } catch (error) {
          setStatus(`${t.failed}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const reset = async () => {
        setStatus('…')
        try {
          let accepted = true
          for (const spec of FIELDS) accepted = await form.unset(spec.field) && accepted
          setDraft({})
          setStatus(accepted ? t.saved : t.failed)
        } catch (error) {
          setStatus(`${t.failed}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const endpoint = `http://${value.host ?? '127.0.0.1'}:${value.port ?? 8787}`

      return h('div', { style: css.root }, [
        h('div', { style: css.head, key: 'head' }, [
          h('div', { style: css.title, key: 'title' }, t.title),
          h('div', { style: css.endpoint, key: 'endpoint' }, `${t.endpoint}: ${endpoint}`),
        ]),
        ...FIELDS.map(spec => h(Field, {
          key: spec.field,
          spec,
          value: value[spec.field],
          base: snapshot.base,
          draft: draft[spec.field],
          overridden: Object.prototype.hasOwnProperty.call(user ?? {}, spec.field),
          disabled,
          t,
          onDraft: (next) => setDraft(previous => ({ ...previous, [spec.field]: next })),
        })),
        h('div', { style: css.actions, key: 'actions' }, [
          h('button', {
            key: 'save',
            type: 'button',
            style: { ...css.button, opacity: !pending || disabled ? 0.5 : 1 },
            disabled: !pending || disabled,
            onClick: save,
          }, t.save),
          h('button', {
            key: 'reset',
            type: 'button',
            style: css.button,
            disabled,
            onClick: reset,
          }, t.reset),
          status === '' ? null : h('span', { key: 'status', style: css.status }, status),
        ]),
        snapshot.status === 'loading'
          ? h('div', { key: 'loading', style: css.note }, t.loading)
          : null,
        snapshot.writable !== true
          ? h('div', { key: 'ro', style: css.note }, t.readOnly)
          : null,
      ])
    }

    /**
     * Register the page.
     *
     * The seat is `plugins.row.config`, not `plugins.item`. A bundle's detail
     * page is `PackageDetail` — it lists the bundle's rows and offers each one a
     * "configure" control — and clicking that control opens `RowDetail`, which
     * is the view that renders `plugins.row.config` with a `form`. Registering
     * `plugins.item` puts the page on a *different* list (the official-plugin
     * cards) that this plugin never appears on, which is why the form seemed to
     * be missing entirely.
     *
     * The key is `<package name>#<row id>`, which is exactly what the page
     * computes for its own lookup; a key that disagrees registers successfully
     * and then never renders, so it is spelled out rather than derived.
     *
     * `slots.inject` waits for the slot to be declared, so a host build without
     * the Plugins view never calls this back instead of failing at load.
     */
    const SLOT = 'plugins.row.config'
    const ENTRY_KEY = '@flashkong/dsh-api-gateway#dsh-api-gateway'

    function apply(ctx) {
      const slots = ctx.slots
      if (slots === undefined || typeof slots.inject !== 'function') return

      ctx.effect(() => slots.inject(SLOT, () => slots.register({
        name: SLOT,
        id: 'dsh-api-gateway',
        key: ENTRY_KEY,
        locale: NS,
        inject: () => ({ locale: typeof navigator === 'undefined' ? 'en' : navigator.language }),
      }, ConfigPage)), 'api-gateway: configuration page')
    }

    return { name: 'api-gateway-ui', inject: ['slots'], apply }
  },
})
