// Chat projects the same durable subagent notice into either of two rows,
// depending on whether it woke the parent. Never infer the source from prose.
const settlementSeat = 'conversation.chat.node'
const settlementFactory = 'conversation.chat.reasoning.content'

// Match Chat's two native surfaces: a whole TurnTrigger card, or just the
// expanded ContextInjection body. Both Markdown and source share that surface.
const settlementCss = `
  [data-orchestrator-settled] > button {
    display: flex;
    align-items: center;
    box-sizing: border-box;
    width: 100%;
    min-height: 24px;
    padding: 0;
    gap: 6px;
    font: inherit;
    text-align: start;
    color: inherit;
  }
  [data-orchestrator-settled] > button > [aria-hidden] {
    flex: 0 0 calc(16px + var(--dsh-content-font-delta, 0px));
    text-align: center;
  }
  [data-orchestrator-settled][data-turn-trigger] {
    border: 0.5px solid var(--dsw-alias-border-l1);
    border-radius: var(--dsw-radius-xl);
    background: var(--dsw-alias-turn-trigger-bg, var(--dsw-alias-markdown-code-block));
  }
  [data-orchestrator-settled][data-turn-trigger] > button {
    padding: 12px 16px;
    gap: 10px;
    color: var(--dsw-alias-label-tertiary);
    font-size: var(--dsh-content-font-size, 14px);
  }
  [data-orchestrator-settled][data-turn-trigger] > button > [aria-hidden] { flex-basis: 14px; }
  [data-orchestrator-settled][data-turn-trigger] > button > time { margin-inline-start: auto; }
  [data-orchestrator-settled][data-turn-trigger] > div { padding: 0 16px 12px 40px; }
  [data-orchestrator-settled]:not([data-turn-trigger]) > div {
    margin: 4px 0 4px calc(22px + var(--dsh-content-font-delta, 0px));
    padding: 10px 16px 12px 12px;
    border-radius: var(--dsw-radius-md);
    background: var(--dsw-alias-markdown-code-block);
  }
  @media (hover: hover) {
    [data-orchestrator-settled][data-turn-trigger]:hover {
      background: var(--dsw-alias-turn-trigger-bg-hover, var(--dsw-alias-interactive-bg-hover));
    }
    [data-orchestrator-settled][data-turn-trigger] > button:hover { color: var(--dsw-alias-label-secondary); }
  }
`

function styleSettlement(node) {
  if (node) injectStyleSheet('dsh-orchestrator-settlement', settlementCss, node)
}

function settlementReport(node) {
  if (node?.kind !== 'context' && node?.kind !== 'turn-trigger') return null
  const { source, content, time } = node.data ?? {}
  if (source?.kind !== 'subagent-settled' || source.stopReason !== 'completed' ||
      source.form !== 'notice' || typeof source.senderSessionId !== 'string' || !source.senderSessionId ||
      !Array.isArray(content) || content.length < 3 ||
      !content.every(part => part?.type === 'text' && typeof part.text === 'string')) return null
  // Use the block boundary, not a global replace: a result can itself show
  // examples of the protocol. Omitted/empty answers keep their native notice.
  if (content[1].text !== 'Its closing message:') return null
  const heading = content[0].text
  const name = /^Background subagent (.+?) finished(?:\.| and )/.exec(heading)?.[1]
  const text = content.slice(2).map(part => part.text).join('')
  if (!text.trim()) return null
  return { name, heading, text, raw: [heading, content[1].text, text].join('\n'), time }
}

function SettlementBubble({ report, translate, renderFactorySlot, trigger }) {
  const [open, setOpen] = React.useState(false)
  const [raw, setRaw] = React.useState(false)
  const bodyId = React.useId()
  const time = Number.isFinite(report.time) ? new Date(report.time) : null
  const button = { background: 'transparent', border: 0, cursor: 'pointer' }
  const plain = text => h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, text)
  const label = report.name ? `${translate('settled.done')} · ${report.name}` : report.heading || translate('settled.done')
  // Delay Markdown work until expansion. The public factory owns parsing,
  // link safety, code controls and theme; third-party text never becomes HTML.
  const markdown = () => {
    const fallback = h('div', null,
      h('p', { role: 'status', style: { color: 'var(--dsw-alias-label-secondary, inherit)', margin: '0 0 6px' } }, translate('settled.plain')),
      plain(report.text))
    if (typeof renderFactorySlot !== 'function') return fallback
    try {
      return renderFactorySlot(settlementFactory, { text: report.text, running: false }, { fallback }) ?? fallback
    } catch { return fallback }
  }
  return h('section', {
    ref: styleSettlement, 'data-orchestrator-settled': '', 'data-turn-trigger': trigger || undefined,
    style: { minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, inherit)' },
  },
  h('button', {
    type: 'button', 'aria-expanded': open, 'aria-controls': bodyId,
    title: `${translate(open ? 'settled.collapse' : 'settled.expand')} · ${label}`,
    onClick: () => setOpen(previous => !previous),
    style: button,
  },
  h('span', { 'aria-hidden': true }, open ? '▾' : '▸'),
  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
  time && Number.isFinite(time.getTime()) ? h('time', { dateTime: time.toISOString(), style: { flexShrink: 0, fontSize: '12px' } },
    time.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })) : null),
  h('div', {
    id: bodyId, hidden: !open, style: { minWidth: 0 },
  }, open ? [
    h('div', { key: 'actions', style: { display: 'flex', justifyContent: 'flex-end', marginBottom: '4px' } },
      h('button', { type: 'button', onClick: () => setRaw(previous => !previous), style: { ...button, padding: 0, color: 'inherit', fontFamily: 'inherit', fontSize: '12px', minHeight: '24px' } },
        translate(raw ? 'settled.render' : 'settled.source'))),
    h('div', { key: 'report', style: { overflow: 'auto', maxHeight: 'min(55vh, 560px)', overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-primary, inherit)' } },
      raw ? plain(report.raw) : markdown()),
  ] : null))
}

function mountSettlementMarkdown(ctx) {
  const { slots, locale } = ctx
  if (typeof slots.entries !== 'function' || typeof locale.bind !== 'function') return
  const translate = locale.bind(NS)
  slots.inject(settlementSeat, () => {
    // inject follows declaration lifetime, not the arrival of individual
    // renderers. At cold start the seat may still have no Chat entries.
    const layers = new Map()
    let stopped = false
    let syncing = false
    function reconcile(key) {
      const current = layers.get(key)
      const entries = slots.entries(settlementSeat).filter(row => row.options.key === key)
      const matches = current ? entries.filter(row => row.component !== current.component) : entries
      const native = matches[0]
      if (current) {
        if (matches.length === 1 && native === current.native && entries.length === 2) return
        layers.delete(key)
        current.dispose()
      }
      // Both supported native entries are stateless registrations with only
      // a Chat locale. Do not take over another plugin's slot or child seats.
      if (matches.length !== 1 || native.locale !== 'chat' || (native.options.priority ?? 0) !== 0 ||
          native.children || native.store || native.inject || !native.component) return
      const Original = native.component
      function SettlementOrNative(props) {
        const report = settlementReport(props.node)
        if (!report) return h(Original, props)
        return h(SettlementBubble, {
          key: props.node.key ?? props.node.data.seq, report, translate, trigger: key === 'turn-trigger',
          renderFactorySlot: props.renderFactorySlot,
        })
      }
      const dispose = slots.register({ name: settlementSeat, key, locale: native.locale, priority: -1 }, SettlementOrNative)
      layers.set(key, { native, component: SettlementOrNative, dispose })
    }
    function sync() {
      if (stopped || syncing) return
      syncing = true
      try {
        reconcile('context')
        reconcile('turn-trigger')
      } finally { syncing = false }
    }
    const unsubscribe = slots.subscribe?.(settlementSeat, sync)
    function cleanup() {
      stopped = true
      unsubscribe?.()
      for (const layer of layers.values()) layer.dispose()
      layers.clear()
    }
    try { sync() } catch (error) { cleanup(); throw error }
    return cleanup
  })
}
