import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const part = readFileSync(new URL('../src/client/11-settlement-markdown.js', import.meta.url), 'utf8')
const { settlementReport, mountSettlementMarkdown, settlementCss } = runInNewContext(`${part}\n;({settlementReport, mountSettlementMarkdown, settlementCss})`, { NS: 'orchestrator' })

test('settlement styles use native Chat surfaces without a second panel around Markdown', () => {
  const css = settlementCss.replace(/\s+/g, ' ')
  const trigger = '[data-orchestrator-settled][data-turn-trigger]'
  const context = '[data-orchestrator-settled]:not([data-turn-trigger])'
  const rule = selector => css.split(`${selector} {`)[1]?.split('}')[0] ?? ''
  assert.ok(rule(trigger).includes('background: var(--dsw-alias-turn-trigger-bg, var(--dsw-alias-markdown-code-block))'))
  assert.ok(rule(`${trigger}:hover`).includes('var(--dsw-alias-turn-trigger-bg-hover,'))
  assert.doesNotMatch(rule(`${trigger} > div`), /background|border:/)
  assert.ok(rule(`${context} > div`).includes('background: var(--dsw-alias-markdown-code-block)'))
  assert.doesNotMatch(part, /panelBorder/)
})
const heading = 'Background subagent audit finished and will do no further work unless you send it more.'
const body = '## Result\n\n- **good**\n- [file](D:/foo)\n\n```txt\nIts closing message:\n```\n\n|a|b|\n|---|---|\n|1|2|'
const blocks = (...texts) => texts.map(text => ({ type: 'text', text }))
function notice(kind = 'context') {
  return { kind, data: {
    source: { kind: 'subagent-settled', form: 'notice', summary: heading, stopReason: 'completed', senderSessionId: 'child' },
    content: blocks(heading, 'Its closing message:', body.slice(0, 20), body.slice(20)),
  } }
}

test('extracts Markdown without touching durable notice blocks or inner protocol examples', () => {
  for (const kind of ['turn-trigger', 'context']) {
    const node = notice(kind)
    const before = JSON.stringify(node)
    const report = settlementReport(node)
    assert.equal(report.text, body)
    assert.equal(report.name, 'audit')
    assert.equal(report.raw, `${heading}\nIts closing message:\n${body}`)
    assert.equal(JSON.stringify(node), before)
  }
})

test('non-completions, forged prose, partial and mixed records retain their original renderer', () => {
  for (const change of [{ stopReason: 'error' }, { stopReason: 'aborted' }, { stopReason: 'max-tokens' },
    { stopReason: undefined }, { kind: 'user' }, { kind: 'agent-message' }, { senderSessionId: '' }]) {
    const node = notice()
    Object.assign(node.data.source, change)
    assert.equal(settlementReport(node), null)
  }
  assert.equal(settlementReport(notice('user')), null)
  for (const content of [blocks(heading, 'It left no closing message.'), blocks(heading, 'It sent you a message just before finishing, so its closing message is omitted.'),
    blocks(heading, 'Its closing message:', '   '), [...notice().data.content, { type: 'image' }], [null], null]) {
    const node = notice()
    node.data.content = content
    assert.equal(settlementReport(node), null)
  }
})

test('registers a removable, localized layer only over supported chat rows; avoids other plugins', () => {
  const registered = new Set()
  const entry = key => ({ options: { key }, locale: 'chat', component() {} })
  const entries = [entry('turn-trigger'), entry('context'), entry('user')]
  const slots = {
    entries: () => entries,
    inject(name, setup) { assert.equal(name, 'conversation.chat.node'); this.effects = setup() },
    register({ name, key, locale, priority }) {
      assert.equal(name, 'conversation.chat.node'); assert.equal(priority, -1); assert.equal(locale, 'chat')
      registered.add(key)
      return () => registered.delete(key)
    },
  }
  const ctx = { slots, locale: { bind: () => key => key } }
  mountSettlementMarkdown(ctx)
  assert.deepEqual([...registered], ['context', 'turn-trigger'])
  for (const dispose of slots.effects) dispose()
  assert.equal(registered.size, 0)
  entries.push(entry('context'))
  entries[0].inject = () => ({})
  mountSettlementMarkdown(ctx)
  assert.equal(registered.size, 0)
})
