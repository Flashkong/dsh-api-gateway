/**
 * Browser half of dsh-api-gateway: the plugin's page in the Settings panel.
 *
 * Loaded by the DSH client module system, not by Node. The module registers a
 * factory under `window.__ModuleLoader__` and materializes only when the shell
 * first requires it, so nothing here runs at script-evaluation time.
 *
 * ## Where the page lives
 *
 * `settings.section` is the seat the shell gives a plugin that owns a Settings
 * page: it adds a nav row and renders the registered component as that page.
 * This is the same seat `dsh-connect-workbuddy` uses.
 *
 * ## How the form is obtained
 *
 * The shell does not hand a settings page its form. The page asks the shared
 * `configForms` service: `forms.get(namespace)` returns a `ConfigForm` whose
 * `set`/`unset` write through the Host's revision-fenced settings path. The
 * mirror behind that service is filled by an async describe, so the namespace is
 * usually not available at apply time — `forms.whileServed()` reports it when it
 * arrives.
 *
 * ## Why registration never depends on the namespace
 *
 * `whileServed` invokes its callback on the unserved→served EDGE and calls the
 * returned disposer when the namespace leaves again. A page that registered only
 * inside that callback — and cleared everything in the disposer — therefore
 * vanished whenever the mirror briefly lost the namespace, which is what made the
 * page load only sometimes. The page here is registered exactly once, at apply
 * time, and never torn down; only the *scope* it holds changes. With no scope it
 * renders a short explanation instead of disappearing.
 *
 * @module dsh-api-gateway/client
 */

window.__ModuleLoader__.load({
  id: '@flashkong/dsh-api-gateway',
  factory: (require) => {
    const React = require('react')
    const jsxRuntime = require('react/jsx-runtime')
    const jsx = jsxRuntime.jsx

    /** Locale namespace this page's copy is registered under. */
    const LOCALE_NS = 'settings.api-gateway'

    /** The nav row's id, and the id the shell matches the nav glyph against. */
    const SECTION_ID = 'dsh-api-gateway'

    /**
     * Every namespace spelling the Host might serve this entry under, in
     * preference order. A profile row's settings namespace is its entry id; an
     * included entry can be prefixed; a plugin that declares its own short name
     * uses that.
     */
    const NAMESPACE_CANDIDATES = ['dsh-api-gateway', 'include:dsh-api-gateway', 'api-gateway']

    /**
     * Create an element from a tag, props, and children.
     *
     * `react/jsx-runtime`'s `jsx(type, props)` takes children *inside* props —
     * there is no third argument, and a third argument is silently dropped, which
     * yields a correctly-shaped but empty element. `key` travels as the runtime's
     * separate parameter: React 18 warns on a spread key and React 19 drops it.
     */
    const h = (type, props, children) => {
      const { key, ...rest } = props ?? {}
      if (children !== undefined) rest.children = children
      return key === undefined ? jsx(type, rest) : jsx(type, rest, key)
    }

    /** The fields the page edits, in display order. */
    const FIELDS = [
      {
        field: 'enabled',
        kind: 'boolean',
        label: { zh: '启用网关', en: 'Enable gateway' },
        hint: {
          zh: '关掉后端口不再监听，已配置的编码代理会连接失败。',
          en: 'When off the port stops listening and configured agents fail to connect.',
        },
      },
      {
        field: 'port',
        kind: 'number',
        label: { zh: '端口', en: 'Port' },
        hint: {
          zh: '编码代理连接这个端口。默认 8787，改动后需重启 DSH。',
          en: 'The port an agent connects to. Default 8787; restart DSH after changing it.',
        },
      },
      {
        field: 'apiKey',
        kind: 'secret',
        label: { zh: '访问密钥', en: 'API key' },
        hint: {
          zh: '客户端请求需携带此密钥。默认密钥 123456。',
          en: 'Clients must present this key. Default key: 123456.',
        },
      },
      {
        field: 'host',
        kind: 'text',
        label: { zh: '监听地址', en: 'Listen address' },
        hint: {
          zh: '必须是具体 IP。127.0.0.1 仅本机；改为局域网地址前务必更换密钥。',
          en: 'A concrete IP. 127.0.0.1 is loopback; change the key before using a LAN address.',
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
        subtitle: zh
          ? '把 DSH 已注册的模型通过 Anthropic 与 OpenAI 协议对外提供'
          : 'Serve registered DSH models through the Anthropic and OpenAI protocols',
        statusOn: zh ? '运行中' : 'Running',
        statusOff: zh ? '已关闭' : 'Off',
        endpoint: zh ? '接入地址' : 'Endpoint',
        anthropic: zh ? 'Anthropic 协议' : 'Anthropic',
        openai: zh ? 'OpenAI 协议' : 'OpenAI',
        keyLabel: zh ? '密钥' : 'Key',
        keySet: zh ? '已设置' : 'set',
        keyNone: zh ? '未设置，不校验' : 'not set, unchecked',
        keyKeep: zh ? '已设置，输入新值可替换' : 'set — type a new value to replace',
        loading: zh ? '正在读取配置…' : 'Reading configuration…',
        noForm: zh
          ? '暂时读不到配置表单，网关仍按配置文件运行。稍后重新打开设置面板即可。'
          : 'The configuration form is not reachable right now; the gateway still runs from the profile file. Reopen Settings shortly.',
        readOnly: zh ? '当前配置为只读。' : 'Configuration is read-only.',
        save: zh ? '保存' : 'Save',
        reset: zh ? '恢复默认' : 'Reset to default',
        saved: zh ? '已保存，重启 DSH 后生效' : 'Saved — restart DSH to apply',
        saveFailed: zh ? '保存失败' : 'Save failed',
        overridden: zh ? '已修改' : 'modified',
        sectionSettings: zh ? '网关设置' : 'Gateway settings',
        sectionAgents: zh ? '编码代理接入' : 'Connect a coding agent',
        agentsHint: zh
          ? '把下面的变量写进对应的代理环境，即可通过本网关调用 DSH 的模型。'
          : 'Set these variables for each agent to route its requests through this gateway.',
        copy: zh ? '复制' : 'Copy',
        copied: zh ? '已复制' : 'Copied',
        models: zh ? '可用模型' : 'Available models',
        modelsHint: zh ? '共 {n} 个，覆盖 {p} 个供应商' : '{n} models across {p} providers',
      }
    }

    /** Design tokens. One place, so the page stays consistent as it grows. */
    const T = {
      radius: '10px',
      radiusSm: '7px',
      mono: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
      gap: '20px',
    }

    const css = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: T.gap,
        fontSize: '13px',
        maxWidth: '720px',
        lineHeight: 1.55,
      },
      // Header: title + status pill, subtitle under it.
      header: { display: 'flex', flexDirection: 'column', gap: '6px' },
      headerTop: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      title: { fontSize: '15px', fontWeight: 600, letterSpacing: '-0.01em' },
      pill: (on) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        fontSize: '11.5px',
        fontWeight: 500,
        padding: '2px 9px 2px 7px',
        borderRadius: '999px',
        border: `1px solid ${on ? 'rgba(52,199,123,0.4)' : 'rgba(127,127,127,0.35)'}`,
        background: on ? 'rgba(52,199,123,0.1)' : 'transparent',
        color: on ? '#2fa96b' : 'inherit',
        opacity: on ? 1 : 0.7,
      }),
      dot: (on) => ({
        width: '6px',
        height: '6px',
        borderRadius: '50%',
        background: on ? '#34c77b' : 'currentColor',
        opacity: on ? 1 : 0.5,
        boxShadow: on ? '0 0 0 3px rgba(52,199,123,0.18)' : 'none',
      }),
      subtitle: { opacity: 0.62, margin: 0, fontSize: '12.5px' },

      // Endpoint summary: two rows, label left, value right, monospace.
      summary: {
        display: 'flex',
        flexDirection: 'column',
        borderRadius: T.radius,
        border: '1px solid rgba(127,127,127,0.22)',
        overflow: 'hidden',
      },
      summaryRow: (first) => ({
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        padding: '9px 13px',
        borderTop: first ? 'none' : '1px solid rgba(127,127,127,0.14)',
        background: 'rgba(127,127,127,0.045)',
      }),
      summaryLabel: { fontSize: '12px', opacity: 0.6, flex: '0 0 92px' },
      summaryValue: {
        fontFamily: T.mono,
        fontSize: '12.5px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        flex: 1,
        minWidth: 0,
      },

      // Section heading.
      sectionTitle: {
        fontSize: '12px',
        fontWeight: 600,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        opacity: 0.5,
        margin: 0,
      },
      section: { display: 'flex', flexDirection: 'column', gap: '12px' },

      // One editable field: label + override badge on top, control, hint.
      field: { display: 'flex', flexDirection: 'column', gap: '5px' },
      fieldHead: { display: 'flex', alignItems: 'center', gap: '8px' },
      fieldLabel: { fontWeight: 500, fontSize: '12.5px' },
      badge: {
        fontSize: '10.5px',
        padding: '0 6px',
        lineHeight: '16px',
        borderRadius: '999px',
        border: '1px solid rgba(127,127,127,0.4)',
        opacity: 0.6,
        letterSpacing: '0.02em',
      },
      input: {
        font: 'inherit',
        fontSize: '12.5px',
        padding: '7px 10px',
        borderRadius: T.radiusSm,
        border: '1px solid rgba(127,127,127,0.32)',
        background: 'rgba(127,127,127,0.06)',
        color: 'inherit',
        width: '100%',
        boxSizing: 'border-box',
        transition: 'border-color 120ms ease, background 120ms ease',
      },
      hint: { opacity: 0.55, fontSize: '11.5px', lineHeight: 1.5 },

      // Boolean field renders as a switch row instead of a bare checkbox.
      switchRow: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        padding: '10px 13px',
        borderRadius: T.radiusSm,
        border: '1px solid rgba(127,127,127,0.22)',
        background: 'rgba(127,127,127,0.045)',
      },
      switchText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      switch: (on) => ({
        position: 'relative',
        flex: '0 0 auto',
        width: '34px',
        height: '19px',
        borderRadius: '999px',
        border: 'none',
        padding: 0,
        cursor: 'pointer',
        background: on ? '#34c77b' : 'rgba(127,127,127,0.35)',
        transition: 'background 140ms ease',
      }),
      knob: (on) => ({
        position: 'absolute',
        top: '2px',
        left: on ? '17px' : '2px',
        width: '15px',
        height: '15px',
        borderRadius: '50%',
        background: '#fff',
        transition: 'left 140ms ease',
        pointerEvents: 'none',
      }),

      actions: { display: 'flex', alignItems: 'center', gap: '9px', flexWrap: 'wrap' },
      button: (primary, disabled) => ({
        font: 'inherit',
        fontSize: '12.5px',
        fontWeight: primary ? 500 : 400,
        padding: '6px 15px',
        borderRadius: T.radiusSm,
        border: primary ? '1px solid transparent' : '1px solid rgba(127,127,127,0.32)',
        background: primary ? 'rgba(52,120,246,0.92)' : 'transparent',
        color: primary ? '#fff' : 'inherit',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        transition: 'opacity 120ms ease',
      }),
      status: { fontSize: '12px', opacity: 0.7 },

      // Agent snippets: one card per protocol.
      agentCard: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '12px 13px',
        borderRadius: T.radius,
        border: '1px solid rgba(127,127,127,0.22)',
        background: 'rgba(127,127,127,0.045)',
      },
      agentHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' },
      agentName: { fontSize: '12px', fontWeight: 600, opacity: 0.8 },
      pre: {
        margin: 0,
        fontFamily: T.mono,
        fontSize: '11.5px',
        lineHeight: 1.65,
        whiteSpace: 'pre',
        overflowX: 'auto',
        opacity: 0.85,
      },
      copyBtn: {
        font: 'inherit',
        fontSize: '11px',
        padding: '2px 9px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.3)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        opacity: 0.7,
      },
    }

    /** A copy-to-clipboard button that reports its own success. */
    function CopyButton({ text: value, t }) {
      const [done, setDone] = React.useState(false)
      return h('button', {
        type: 'button',
        style: css.copyBtn,
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(value)
            setDone(true)
            setTimeout(() => setDone(false), 1500)
          } catch {
            // Clipboard access can be denied; the text is on screen regardless.
          }
        },
      }, done ? t.copied : t.copy)
    }

    /** One text or number field. */
    function TextField({ spec, value, overridden, disabled, t, draft, onDraft, placeholder }) {
      const current = draft === undefined ? value : draft
      return h('div', { style: css.field }, [
        h('div', { key: 'head', style: css.fieldHead }, [
          h('span', { key: 'label', style: css.fieldLabel }, t.pick(spec.label)),
          overridden ? h('span', { key: 'badge', style: css.badge }, t.overridden) : null,
        ]),
        h('input', {
          key: 'input',
          style: css.input,
          // Plain text on purpose: this page is the only place the key can be
          // read back, and masking it there defeats the reason it is shown. The
          // field is a draft until Save, so looking at it changes nothing.
          type: spec.kind === 'number' ? 'number' : 'text',
          value: current === undefined || current === null ? '' : String(current),
          placeholder: placeholder ?? '',
          disabled,
          spellCheck: false,
          autoComplete: 'off',
          onChange: (event) => {
            const raw = event.target.value
            if (spec.kind === 'number') onDraft(raw === '' ? undefined : Number(raw))
            else onDraft(raw)
          },
        }),
        h('div', { key: 'hint', style: css.hint }, t.pick(spec.hint)),
      ])
    }

    /** One boolean field, drawn as a switch row. */
    function SwitchField({ spec, value, overridden, disabled, t, draft, onDraft }) {
      const current = draft === undefined ? value : draft
      const on = current === true
      return h('div', { style: css.switchRow }, [
        h('div', { key: 'text', style: css.switchText }, [
          h('div', { key: 'head', style: css.fieldHead }, [
            h('span', { key: 'label', style: css.fieldLabel }, t.pick(spec.label)),
            overridden ? h('span', { key: 'badge', style: css.badge }, t.overridden) : null,
          ]),
          h('div', { key: 'hint', style: css.hint }, t.pick(spec.hint)),
        ]),
        h('button', {
          key: 'switch',
          type: 'button',
          role: 'switch',
          'aria-checked': on,
          'aria-label': t.pick(spec.label),
          style: css.switch(on),
          disabled,
          onClick: () => onDraft(!on),
        }, h('span', { style: css.knob(on) })),
      ])
    }

    /** The settings page. */
    function GatewaySettingsPage(props) {
      const t = text(props.locale ?? (typeof navigator === 'undefined' ? 'en' : navigator.language))
      const scope = props.settingsScope

      const [snapshot, setSnapshot] = React.useState(() =>
        (scope === undefined ? { status: 'unavailable', writable: false, value: {}, user: {} } : scope.getSnapshot()))
      const [draft, setDraft] = React.useState({})
      const [status, setStatus] = React.useState('')

      // The scope can arrive after mount (the mirror fills asynchronously), so
      // this effect follows it rather than capturing the first one.
      React.useEffect(() => {
        if (scope === undefined) {
          setSnapshot({ status: 'unavailable', writable: false, value: {}, user: {} })
          return undefined
        }
        setSnapshot(scope.getSnapshot())
        return scope.subscribe(() => setSnapshot(scope.getSnapshot()))
      }, [scope])

      const value = snapshot.value ?? {}
      const user = snapshot.user ?? {}
      const disabled = scope === undefined || snapshot.writable !== true || snapshot.status !== 'ready'
      const pending = Object.keys(draft).length > 0
      const overridden = (spec) => Object.prototype.hasOwnProperty.call(user, spec.field)
      const dirty = (spec) => Object.prototype.hasOwnProperty.call(draft, spec.field)

      const save = async () => {
        if (scope === undefined) return
        setStatus('…')
        try {
          let accepted = true
          for (const spec of FIELDS) {
            if (!dirty(spec)) continue
            const next = draft[spec.field]
            // An emptied input clears the override so the field re-inherits the
            // bundled default, which is what emptying it means.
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
        if (scope === undefined) return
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
      const enabled = value.enabled !== false
      const endpoint = `http://${host}:${port}`

      // `apiKey` is declared `role('secret')`, so the Host removes it from every
      // value that crosses the wire — the form never receives it, and reading
      // `value.apiKey` here would always say "unset" even when a key is
      // configured. What the wire does carry is a sidecar recording whether the
      // slot holds a value, which answers "is one set" but not "what is it".
      //
      // Someone who set a key and forgot it had no way to read it back from the
      // one screen that shows everything else about the gateway. The gateway
      // therefore exposes a loopback-only read-back and this page asks it. The
      // request carries no credential on purpose: the key is what the page is
      // trying to learn, so requiring it first would be circular. The endpoint
      // refuses any peer that is not this machine.
      const secretSet = props.secretSet === true
      const [liveKey, setLiveKey] = React.useState(undefined)

      React.useEffect(() => {
        if (!secretSet) {
          setLiveKey('')
          return undefined
        }
        let cancelled = false
        fetch(`http://${host}:${port}/api-gateway/secret`, { headers: { accept: 'application/json' } })
          .then(response => (response.ok ? response.json() : undefined))
          .then((body) => {
            if (!cancelled) setLiveKey(typeof body?.apiKey === 'string' ? body.apiKey : undefined)
          })
          .catch(() => { if (!cancelled) setLiveKey(undefined) })
        return () => { cancelled = true }
      }, [secretSet, host, port])

      // Until the read-back lands — or when it is unavailable, which is what a
      // non-loopback bind produces — say that a key is set without claiming to
      // know it.
      const keyState = !secretSet
        ? t.keyNone
        : liveKey === undefined ? t.keySet : liveKey === '' ? t.keyNone : liveKey
      const keyForSnippet = !secretSet
        ? '<未设置>'
        : liveKey === undefined ? '<你的密钥>' : liveKey

      const anthropicSnippet = [
        `export ANTHROPIC_BASE_URL="${endpoint}"`,
        `export ANTHROPIC_AUTH_TOKEN="${keyForSnippet}"`,
      ].join('\n')
      const openaiSnippet = [
        `export OPENAI_BASE_URL="${endpoint}/v1"`,
        `export OPENAI_API_KEY="${keyForSnippet}"`,
      ].join('\n')

      return h('div', { style: css.root }, [
        // Header
        h('div', { key: 'header', style: css.header }, [
          h('div', { key: 'top', style: css.headerTop }, [
            h('span', { key: 'title', style: css.title }, t.title),
            h('span', { key: 'pill', style: css.pill(enabled) }, [
              h('span', { key: 'dot', style: css.dot(enabled) }),
              enabled ? t.statusOn : t.statusOff,
            ]),
          ]),
          h('p', { key: 'sub', style: css.subtitle }, t.subtitle),
        ]),

        // Endpoint summary
        h('div', { key: 'summary', style: css.summary }, [
          h('div', { key: 'a', style: css.summaryRow(true) }, [
            h('span', { key: 'l', style: css.summaryLabel }, t.anthropic),
            h('span', { key: 'v', style: css.summaryValue }, endpoint),
          ]),
          h('div', { key: 'o', style: css.summaryRow(false) }, [
            h('span', { key: 'l', style: css.summaryLabel }, t.openai),
            h('span', { key: 'v', style: css.summaryValue }, `${endpoint}/v1`),
          ]),
          h('div', { key: 'k', style: css.summaryRow(false) }, [
            h('span', { key: 'l', style: css.summaryLabel }, t.keyLabel),
            h('span', { key: 'v', style: css.summaryValue }, keyState),
          ]),
        ]),

        // Settings
        h('div', { key: 'settings', style: css.section }, [
          h('h3', { key: 'h', style: css.sectionTitle }, t.sectionSettings),
          ...FIELDS.map(spec => (spec.kind === 'boolean'
            ? h(SwitchField, {
              key: spec.field,
              spec,
              value: value[spec.field],
              draft: draft[spec.field],
              overridden: overridden(spec),
              disabled,
              t,
              onDraft: (next) => setDraft(previous => ({ ...previous, [spec.field]: next })),
            })
            : h(TextField, {
              key: spec.field,
              spec,
              // The read-back value fills the box so the key is visible where
              // every other setting already is. It stays a draft until Save, so
              // nothing is written by looking.
              value: spec.kind === 'secret' && liveKey !== undefined ? liveKey : value[spec.field],
              draft: draft[spec.field],
              overridden: overridden(spec),
              disabled,
              t,
              placeholder: spec.kind === 'secret' && liveKey === undefined
                ? (secretSet ? t.keyKeep : t.keyNone)
                : '',
              onDraft: (next) => setDraft(previous => ({ ...previous, [spec.field]: next })),
            }))),
          h('div', { key: 'actions', style: css.actions }, [
            h('button', {
              key: 'save',
              type: 'button',
              style: css.button(true, !pending || disabled),
              disabled: !pending || disabled,
              onClick: save,
            }, t.save),
            h('button', {
              key: 'reset',
              type: 'button',
              style: css.button(false, disabled),
              disabled,
              onClick: reset,
            }, t.reset),
            status === '' ? null : h('span', { key: 'status', style: css.status }, status),
          ]),
          snapshot.status === 'loading' ? h('div', { key: 'loading', style: css.hint }, t.loading) : null,
          snapshot.writable !== true && scope !== undefined
            ? h('div', { key: 'ro', style: css.hint }, t.readOnly)
            : null,
          scope === undefined ? h('div', { key: 'noform', style: css.hint }, t.noForm) : null,
        ]),

        // Agent snippets
        h('div', { key: 'agents', style: css.section }, [
          h('h3', { key: 'h', style: css.sectionTitle }, t.sectionAgents),
          h('p', { key: 'hint', style: css.hint }, t.agentsHint),
          h('div', { key: 'a', style: css.agentCard }, [
            h('div', { key: 'head', style: css.agentHead }, [
              h('span', { key: 'n', style: css.agentName }, 'Claude Code'),
              h(CopyButton, { key: 'copy', text: anthropicSnippet, t }),
            ]),
            h('pre', { key: 'pre', style: css.pre }, anthropicSnippet),
          ]),
          h('div', { key: 'o', style: css.agentCard }, [
            h('div', { key: 'head', style: css.agentHead }, [
              h('span', { key: 'n', style: css.agentName }, 'Codex / OpenCode'),
              h(CopyButton, { key: 'copy', text: openaiSnippet, t }),
            ]),
            h('pre', { key: 'pre', style: css.pre }, openaiSnippet),
          ]),
        ]),
      ])
    }

    /** The nav glyph: a two-way arrow, drawn rather than a text character. */
    function NavGlyph({ size = 16, active = true }) {
      const edge = typeof size === 'number' ? size : 16
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block', opacity: active === false ? 0.7 : 1 },
        'aria-hidden': true,
      }, [
        h('path', { key: 'a', d: 'M2 5.5h9M8.5 3l2.5 2.5L8.5 8' }),
        h('path', { key: 'b', d: 'M14 10.5H5M7.5 8L5 10.5 7.5 13' }),
      ])
    }

    /**
     * Register the page and its nav glyph.
     *
     * Both are registered exactly once and never disposed by the namespace
     * watcher. Only the `settingsScope` the page receives changes, because the
     * page reads it through `inject` on every render — a cached inject result
     * would otherwise pin the first (possibly undefined) scope forever.
     */
    function apply(ctx) {
      const slots = ctx.slots
      if (slots === undefined || typeof slots.register !== 'function') return

      const locale = typeof navigator === 'undefined' ? 'en' : navigator.language
      const t = text(locale)

      // Read lazily on every inject call, not once at apply time: the service is
      // provided by another plugin, and a host whose settings shell applies later
      // would otherwise be seen as "no configForms" for the whole session.
      const formsOf = () => (typeof ctx.get === 'function' ? ctx.get('configForms') : undefined)
      let namespace

      const currentScope = () => {
        if (namespace === undefined) return undefined
        return formsOf()?.get?.(namespace)
      }

      /**
       * Whether the `apiKey` slot currently holds a value.
       *
       * The value itself never crosses the wire: `role('secret')` fields are
       * stripped before the Host answers, leaving a sidecar of `{ path, set }`
       * records. Reading `value.apiKey` instead would report "unset" for every
       * installation, which is what the page used to do.
       *
       * @returns true when the Host reports the slot as filled.
       */
      const secretConfigured = () => {
        const forms = formsOf()
        if (namespace === undefined || forms?.describe === undefined) return false
        try {
          const namespaces = forms.describe().getSnapshot()?.view?.namespaces ?? []
          const view = namespaces.find(entry => entry.ns === namespace)
          return (view?.secrets ?? []).some(secret => secret.path.length === 1
            && secret.path[0] === 'apiKey'
            && secret.set === true)
        } catch {
          // A describe read that has not landed yet is not an error: the page
          // simply renders the "unset" wording until it does.
          return false
        }
      }
      // The page and glyph are registered once. `inject` runs per render, so the
      // scope is resolved fresh each time instead of being captured.
      const pageDisposer = slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 40,
        label: () => t.title,
        locale: LOCALE_NS,
        inject: () => {
          const scope = currentScope()
          const secretSet = secretConfigured()
          return scope === undefined
            ? { locale, secretSet }
            : { locale, secretSet, settingsScope: scope, surface: 'settings' }
        },
      }, GatewaySettingsPage)

      let glyphDisposer
      try {
        const off = slots.inject('settings.section.icon', () => slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
          locale: LOCALE_NS,
        }, NavGlyph))
        if (typeof off === 'function') glyphDisposer = off
      } catch (error) {
        // A missing glyph is the shell's default icon — a degraded look, not a
        // missing page — so its failure must not take the page down with it.
        console.error('[dsh-api-gateway] settings nav glyph failed to register (page unaffected):', error)
      }

      ctx.effect(() => () => {
        try { pageDisposer?.() } catch { /* disposal must not throw */ }
        try { glyphDisposer?.() } catch { /* disposal must not throw */ }
      }, 'api-gateway: settings page disposal')

      // Follow the namespace so `currentScope()` has an answer. The callback only
      // records which namespace is served — it never registers or disposes a
      // slot, so a mirror that briefly drops the namespace cannot remove the
      // page. That churn was the "settings page loads only sometimes" defect.
      const forms = formsOf()
      if (forms === undefined || typeof forms.whileServed !== 'function') {
        namespace = NAMESPACE_CANDIDATES[0]
        return
      }

      ctx.effect(() => forms.whileServed(NAMESPACE_CANDIDATES, (served) => {
        const found = NAMESPACE_CANDIDATES.find(candidate => served.has(candidate))
          ?? [...served].find(entry => /api-gateway/u.test(entry))
        namespace = found
        return () => { namespace = undefined }
      }), 'api-gateway: settings namespace binding')
    }

    return { name: 'api-gateway-ui', inject: ['slots', 'locale'], apply }
  },
})
