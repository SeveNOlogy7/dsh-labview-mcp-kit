/**
 * The LabVIEW MCP settings page — browser half.
 *
 * One `settings.section` registration, one route, no other moving parts.
 *
 * The page exists because the bundle has two kinds of state a human needs to see
 * and change without asking the model to run a tool: whether the runtime, the
 * bridge and the eight role documents are actually in place, and which model each
 * of the eight LabVIEW roles should run on. The first is the doctor's verdict,
 * read only; the second is a per-role pin the Host stores and `labview_agent`
 * reads on the next delegation.
 *
 * Two constraints shape the code:
 *
 * - The loader has no JSX step and exposes no Harness Client package to a
 *   plain-JS module, so every element is `React.createElement` and the only
 *   import is `react`.
 * - The page cannot touch the filesystem. Every read and write goes through the
 *   Host's `POST /api/labview/settings`, which sits behind DSH's already
 *   authenticated `/api` channel, so the page carries no token and names no path.
 *
 * Colours are live `--dsw-alias-*` theme tokens, and every visible string comes
 * from this package's own dictionary registered through the Client locale service,
 * so the page follows a theme or language switch without a reload.
 */
window.__ModuleLoader__.load({
  id: 'dsh-labview-ui',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace and the route this page owns. */
    const NS = 'labview-mcp'
    const ROUTE = '/api/labview/settings'

    const DICTIONARY = {
      en: {
        nav: 'LabVIEW MCP',
        title: 'LabVIEW MCP',
        subtitle: 'Run state and the model each LabVIEW role runs on.',
        status: 'Run state',
        agents: 'Subagent models',
        agentsHint: 'Leave a role on “inherit” and it runs on the session model. A pinned role uses that route for its next child; nothing restarts.',
        role: 'Role',
        purpose: 'Work it does',
        model: 'Model',
        inherit: 'inherit from the session',
        save: 'Save',
        saving: 'Saving…',
        reset: 'Reset',
        saved: 'Saved.',
        cleared: 'Reset to inherit.',
        reload: 'Re-check',
        probing: 'Checking the server…',
        loading: 'Reading the current state…',
        routeMissing: 'The page could not reach api/labview/settings. Check that the LabVIEW bundle is enabled under Settings → Plugins, then reload this page.',
        failed: 'The request failed',
        pinned: 'pinned',
        of: 'of',
        file: 'Stored in',
        probe: 'Also start the server once (slower, proves the handshake)',
        emptyCatalog: 'No LLM provider is registered in this window, so only “inherit” is available.',
        changed: 'Changed',
      },
      zh: {
        nav: 'LabVIEW MCP',
        title: 'LabVIEW MCP',
        subtitle: '运行状态，以及每个 LabVIEW 子代理使用的模型。',
        status: '运行状态',
        agents: '子代理模型',
        agentsHint: '保持“继承会话”即跟随当前会话的模型；钉住的角色在下一次委派时使用该路由，无需重启。',
        role: '角色',
        purpose: '职责',
        model: '模型',
        inherit: '继承会话',
        save: '保存',
        saving: '保存中…',
        reset: '重置',
        saved: '已保存。',
        cleared: '已恢复为继承。',
        reload: '重新检查',
        probing: '正在检查服务器…',
        loading: '正在读取当前状态…',
        routeMissing: '页面无法访问 api/labview/settings。请在「设置 → 插件」确认 LabVIEW bundle 已启用，然后刷新本页。',
        failed: '请求失败',
        pinned: '已钉住',
        of: '/',
        file: '存储位置',
        probe: '同时启动一次服务器（较慢，可验证握手）',
        emptyCatalog: '当前窗口没有注册任何 LLM 提供方，因此只能选择“继承会话”。',
        changed: '有改动',
      },
    }

    /** `{name}` substitution; a missing var stays visible instead of vanishing. */
    function format(template, vars) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) =>
        vars && Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole,
      )
    }

    /**
     * Translate through the Client locale service, falling back to this package's
     * own dictionary: a composition without the service still renders English.
     */
    function boundTranslate(ctx) {
      return function translate(key, vars) {
        let locale
        try {
          locale = ctx.get('locale')
        } catch {
          locale = undefined
        }
        if (locale && typeof locale.bind === 'function') {
          try {
            const value = locale.bind(NS)(key, vars)
            if (typeof value === 'string' && value !== '' && value !== key) return value
          } catch {
            // fall through to the package dictionary
          }
        }
        const fallback = Object.prototype.hasOwnProperty.call(DICTIONARY.en, key) ? DICTIONARY.en[key] : key
        return format(fallback, vars)
      }
    }

    /** One request/response round trip against the Host route. */
    async function requestSettings(body) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const message = payload && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`
        const error = new Error(message)
        error.status = response.status
        throw error
      }
      return payload
    }

    const COLORS = {
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      fail: 'var(--dsw-alias-state-error-primary)',
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '18px', padding: '4px 2px 24px' },
      title: { margin: 0, fontSize: '18px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      subtitle: { margin: '4px 0 0', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '14px 16px',
      },
      cardHead: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' },
      cardTitle: { margin: 0, fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      pill: (level) => ({
        fontSize: '11px',
        fontWeight: 600,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: COLORS[level] ?? 'var(--dsw-alias-label-secondary)',
        border: `1px solid ${COLORS[level] ?? 'var(--dsw-alias-border-l1)'}`,
        borderRadius: '999px',
        padding: '1px 8px',
      }),
      checkRow: {
        display: 'grid',
        gridTemplateColumns: '46px 96px 1fr',
        gap: '8px',
        alignItems: 'baseline',
        padding: '3px 0',
        fontSize: '12px',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      checkMark: (level) => ({ color: COLORS[level] ?? 'var(--dsw-alias-label-secondary)', fontWeight: 600 }),
      checkId: { fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', color: 'var(--dsw-alias-label-primary)' },
      checkDetail: { color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' },
      hint: { margin: '0 0 10px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
      th: {
        textAlign: 'left',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)',
        padding: '6px 8px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        whiteSpace: 'nowrap',
      },
      td: { padding: '7px 8px', borderBottom: '1px solid var(--dsw-alias-border-l1)', verticalAlign: 'middle' },
      role: { fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', color: 'var(--dsw-alias-label-primary)', whiteSpace: 'nowrap' },
      purpose: { color: 'var(--dsw-alias-label-secondary)' },
      select: {
        font: 'inherit',
        fontSize: '12px',
        padding: '3px 6px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        maxWidth: '210px',
      },
      button: {
        font: 'inherit',
        fontSize: '12px',
        padding: '3px 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
      },
      primary: {
        font: 'inherit',
        fontSize: '12px',
        padding: '3px 12px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        cursor: 'pointer',
      },
      actions: { display: 'flex', gap: '6px', whiteSpace: 'nowrap' },
      notice: (level) => ({
        marginTop: '10px',
        fontSize: '12px',
        color: level === 'fail' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
      }),
      footer: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      mono: { fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' },
    }

    /** The verdict word the page shows for a doctor level. */
    function verdictLabel(level, payload, t) {
      if (level === 'fail') return 'BROKEN'
      if (level === 'warn') return 'USABLE'
      if (level === 'ok') return 'HEALTHY'
      return payload?.status?.level ?? '—'
    }

    /**
     * The page.
     *
     * `controller.request` is injected so the component never builds a URL itself
     * and a test can answer without a browser; `fallbackT` is the same translator
     * the registration uses, so a locale switch re-renders with new strings.
     */
    function LabviewSettingsPage(props) {
      const controller = props && props.controller ? props.controller : null
      const t = typeof props?.fallbackT === 'function' ? props.fallbackT : (key) => key
      const [payload, setPayload] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [drafts, setDrafts] = React.useState({})
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [probe, setProbe] = React.useState(false)

      const request = React.useCallback(
        (body) => (controller && typeof controller.request === 'function' ? controller.request(body) : requestSettings(body)),
        [controller],
      )

      /** Store a payload and rebuild the drafts from it, so a draft is never stale. */
      const adopt = React.useCallback((next) => {
        setPayload(next)
        const draftsNext = {}
        for (const agent of Array.isArray(next?.agents) ? next.agents : []) {
          draftsNext[agent.id] = agent.model
            ? { provider: agent.model.provider, model: agent.model.model }
            : { provider: '', model: '' }
        }
        setDrafts(draftsNext)
      }, [])

      const run = React.useCallback(
        async (body, key, successKey) => {
          setBusy(key)
          setNotice(null)
          setError(null)
          try {
            adopt(await request(body))
            if (successKey) setNotice({ level: 'ok', key: successKey })
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure))
          } finally {
            setBusy(null)
            setLoading(false)
          }
        },
        [adopt, request],
      )

      React.useEffect(() => {
        void run({ action: 'get' }, 'load', null)
      }, [run])

      const catalog = Array.isArray(payload?.catalog) ? payload.catalog : []
      const agents = Array.isArray(payload?.agents) ? payload.agents : []
      const checks = Array.isArray(payload?.status?.checks) ? payload.status.checks : []

      const modelsOf = (providerId) => {
        const provider = catalog.find((entry) => entry.id === providerId)
        return provider && Array.isArray(provider.models) ? provider.models : []
      }

      const draftOf = (agentId) => drafts[agentId] ?? { provider: '', model: '' }
      const dirty = (agent) => {
        const draft = draftOf(agent.id)
        const current = agent.model ?? { provider: '', model: '' }
        return draft.provider !== current.provider || draft.model !== current.model
      }

      const setDraft = (agentId, patch) =>
        setDrafts((previous) => ({ ...previous, [agentId]: { ...(previous[agentId] ?? { provider: '', model: '' }), ...patch } }))

      const header = h(
        'div',
        null,
        h('h2', { style: styles.title }, t('title')),
        h('p', { style: styles.subtitle }, t('subtitle')),
      )

      const statusCard = h(
        'section',
        { style: styles.card, key: 'status' },
        h(
          'div',
          { style: styles.cardHead },
          h('h3', { style: styles.cardTitle }, t('status')),
          h('span', { style: styles.pill(payload?.level) }, verdictLabel(payload?.level, payload, t)),
          h('span', { style: { flex: 1 } }),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
            h('input', {
              type: 'checkbox',
              checked: probe,
              onChange: (event) => {
                const next = event.target.checked
                setProbe(next)
                void run({ action: 'get', probe: next }, 'probe', null)
              },
            }),
            t('probe'),
          ),
          h(
            'button',
            { type: 'button', style: styles.button, onClick: () => void run({ action: 'get', probe }, 'reload', null), disabled: busy !== null },
            busy === 'reload' || busy === 'probe' ? t('probing') : t('reload'),
          ),
        ),
        checks.length === 0
          ? h('p', { style: styles.hint }, loading ? t('loading') : t('routeMissing'))
          : h(
              'div',
              null,
              checks.map((entry) =>
                h(
                  'div',
                  { key: entry.id, style: styles.checkRow },
                  h('span', { style: styles.checkMark(entry.level) }, String(entry.level ?? '').toUpperCase()),
                  h('span', { style: styles.checkId }, entry.id),
                  h('span', { style: styles.checkDetail }, entry.detail),
                ),
              ),
            ),
      )

      const agentRows = agents.map((agent) => {
        const draft = draftOf(agent.id)
        const providerModels = modelsOf(draft.provider)
        const currentLabel = agent.model
          ? `${agent.model.provider}/${agent.model.model}`
          : t('inherit')
        return h(
          'tr',
          { key: agent.id },
          h('td', { style: { ...styles.td, ...styles.role } }, agent.id),
          h(
            'td',
            { style: { ...styles.td, ...styles.purpose } },
            agent.purpose,
            h('div', { style: styles.mono }, `${t('model')}: ${currentLabel}`),
          ),
          h(
            'td',
            { style: styles.td },
            h(
              'div',
              { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
              h(
                'select',
                {
                  style: styles.select,
                  value: draft.provider,
                  onChange: (event) => {
                    const providerId = event.target.value
                    const first = modelsOf(providerId)[0]
                    setDraft(agent.id, { provider: providerId, model: providerId === '' ? '' : first ? first.id : '' })
                  },
                },
                h('option', { value: '' }, t('inherit')),
                catalog.map((provider) => h('option', { key: provider.id, value: provider.id }, provider.name)),
              ),
              h(
                'select',
                {
                  style: styles.select,
                  value: draft.model,
                  disabled: draft.provider === '',
                  onChange: (event) => setDraft(agent.id, { model: event.target.value }),
                },
                draft.provider === ''
                  ? h('option', { value: '' }, '—')
                  : providerModels.length === 0
                    ? h('option', { value: draft.model }, draft.model === '' ? '—' : draft.model)
                    : providerModels.map((model) => h('option', { key: model.id, value: model.id }, model.name)),
              ),
            ),
          ),
          h(
            'td',
            { style: styles.td },
            h(
              'div',
              { style: styles.actions },
              h(
                'button',
                {
                  type: 'button',
                  style: styles.primary,
                  disabled: busy !== null || draft.provider === '' || draft.model === '' || !dirty(agent),
                  onClick: () => void run({ action: 'set', agent: agent.id, provider: draft.provider, model: draft.model }, agent.id, 'saved'),
                },
                busy === agent.id ? t('saving') : t('save'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: styles.button,
                  disabled: busy !== null || agent.model === null,
                  onClick: () => void run({ action: 'clear', agent: agent.id }, agent.id, 'cleared'),
                },
                t('reset'),
              ),
            ),
          ),
        )
      })

      const agentsCard = h(
        'section',
        { style: styles.card, key: 'agents' },
        h('div', { style: styles.cardHead }, h('h3', { style: styles.cardTitle }, t('agents'))),
        h('p', { style: styles.hint }, catalog.length === 0 ? t('emptyCatalog') : t('agentsHint')),
        h(
          'table',
          { style: styles.table },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', { style: styles.th }, t('role')),
              h('th', { style: styles.th }, t('purpose')),
              h('th', { style: styles.th }, t('model')),
              h('th', { style: styles.th }, ''),
            ),
          ),
          h('tbody', null, agentRows),
        ),
      )

      const footer = h(
        'div',
        { style: styles.footer, key: 'footer' },
        h('span', { style: styles.mono }, payload?.file ? `${t('file')}: ${payload.file}` : ''),
        h(
          'span',
          { style: styles.mono },
          payload ? `${payload.pinned ?? 0} ${t('of')} ${agents.length} ${t('pinned')}` : '',
        ),
      )

      const notices = []
      if (error !== null) notices.push(h('div', { key: 'error', style: styles.notice('fail') }, `${t('failed')}: ${error}`))
      if (notice !== null) notices.push(h('div', { key: 'notice', style: styles.notice(notice.level) }, t(notice.key)))

      return h('div', { style: styles.root }, header, statusCard, agentsCard, ...notices, footer)
    }

    return {
      // The Client context refuses a property access it was not injected with, so
      // every service this half reaches is declared here. `fetch` is a browser
      // global and needs no declaration.
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.get('locale')
        if (locale && typeof locale.register === 'function') {
          const register = () => locale.register(NS, { en: DICTIONARY.en, zh: DICTIONARY.zh })
          if (typeof ctx.effect === 'function') ctx.effect(register, 'labview-mcp-page:dictionaries')
          else register()
        }
        const t = boundTranslate(ctx)
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'labview-mcp',
              order: 60,
              label: () => t('nav'),
              locale: NS,
              inject: () => ({
                controller: { request: (body) => requestSettings(body) },
                fallbackT: (key, vars) => t(key, vars),
              }),
            },
            LabviewSettingsPage,
          ),
        )
      },
    }
  },
})
