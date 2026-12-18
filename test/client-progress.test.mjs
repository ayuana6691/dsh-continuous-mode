import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// Load the actual DSH slots without installing a browser or a React runtime.
function loadSlots(lang, fetch) {
  const slots = {}
  const window = new EventTarget()
  let state, effect, first
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useEffect: fn => { effect = fn },
    useRef: current => ({ current }),
    useState(initial) {
      if (!first) return [initial, () => {}]
      first = false
      return [state, next => { state = typeof next === 'function' ? next(state) : next }]
    },
    useSyncExternalStore: (_, read) => read(),
  }
  window.__ModuleLoader__ = {
    load({ factory }) {
      factory(() => react).apply({
        slots: {
          inject: (_, register) => register(),
          register: ({ name }, component) => { slots[name] = component },
        },
      })
    },
  }
  runInNewContext(client, { window, navigator: { language: lang }, fetch, setTimeout, clearTimeout })
  return {
    menu(snapshot, sessionId = 's1') {
      first = true
      state = { sessionId: 's1', phase: 'work', enabled: true, ...snapshot }
      return slots['conversation.input.model.options']({ sessionId })
    },
    trigger(sessionId = 's1') {
      first = true
      const label = slots['conversation.input.model.label']({ placement: 'trigger', sessionId, model: { name: 'test' } })
      return label.type(label.props).children.at(-1)
    },
    mount: () => effect(),
    broadcast: detail => window.dispatchEvent(Object.assign(new Event('dsh-continuous-mode:status'), { detail })),
  }
}

test('menu distinguishes rework, re-review, timed wait and manual pause', () => {
  const { menu } = loadSlots('zh-CN')
  assert.match(menu({ waiting: true }).props.title, /待命/)
  assert.match(menu({ phase: 'audit', stage: 'reworking', iteration: 2 }).props.title, /^第 2 次整改/)
  assert.match(menu({ iteration: 2, totalRounds: 9, maxTotalRounds: 16 }).props.title, /^第 2 次整改.*\n.*9\/16/)
  assert.match(menu({ phase: 'audit', iteration: 2 }).props.title, /^独立复核 · 第 2 次整改/)
  const restingUntil = new Date(2035, 7, 9, 3, 45, 12).getTime()
  const waiting = menu({ restingUntil, iteration: 2 })
  assert.match(waiting.props.title, /^定时等待.*03:45:12/)
  assert.equal(waiting.children.at(-1).children[0].children[0], '暂停')
  const paused = menu({ restingUntil, paused: true })
  assert.match(paused.props.title, /^已暂停/)
  assert.doesNotMatch(paused.props.title, /03:45:12/)
  assert.equal(paused.children.at(-1).children[0].children[0], '继续')
})

test('last run shows the stop reason even with a stale passing verdict, only in its session', () => {
  const { menu } = loadSlots('en')
  const stopped = reason => ({ enabled: false, lastStop: { reason }, review: { outcome: 'pass' } })
  assert.match(menu(stopped('verified-pass')).props.title, /Review passed/)
  assert.match(menu(stopped('round-budget')).props.title, /Round limit reached/)
  assert.match(menu(stopped('stalled')).props.title, /No further progress/)
  assert.match(menu(stopped('review-unavailable')).props.title, /Review unavailable/)
  assert.doesNotMatch(menu(stopped('verified-pass'), 's2').props.title, /Review passed/)
  assert.doesNotMatch(menu({ ...stopped('stalled'), enabled: true }).props.title, /No further progress/)
})

test('a late trigger poll cannot revert a newer pause or carry it across sessions', async t => {
  let resolve
  const ui = loadSlots('en', () => new Promise(done => { resolve = done }))
  ui.trigger()
  t.after(ui.mount())
  ui.broadcast({ sessionId: 's1', enabled: true, paused: true })
  resolve({ ok: true, json: async () => ({ ok: true, state: { sessionId: 's1', enabled: true, paused: false } }) })
  await new Promise(done => setImmediate(done))
  assert.equal(ui.trigger().children[0], 'Paused')
  assert.equal(ui.trigger('s2'), null)
})

test('the keyboard can exit persistent mode even when the provider lists no efforts', () => {
  const calls = []
  const { menu } = loadSlots('en', async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) })
    return { ok: true, json: async () => ({ ok: true, state: { sessionId: 's1', enabled: false } }) }
  })
  const slider = menu({}).children[1].children[0]
  slider.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(calls, [{ url: '/continuous-mode/api-v2/toggle', body: { sessionId: 's1', enabled: false } }])
})
