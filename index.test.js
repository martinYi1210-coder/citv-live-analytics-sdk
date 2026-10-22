import assert from 'node:assert/strict'
import test from 'node:test'
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const bundle = readFileSync(new URL('./dist/citv-live-analytics-sdk.iife.js', import.meta.url), 'utf8')
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
function storage() {
  const values = new Map()
  return { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) }
}
function setup({ attrs = { 'data-appid': 'app-1' }, local = storage(), session = storage(), fetcher } = {}) {
  const timers = new Map(), requests = [], listeners = new Map()
  let next = 0
  const target = prefix => ({
    addEventListener(name, fn) { const key = prefix + name; if (!listeners.has(key)) listeners.set(key, new Set()); listeners.get(key).add(fn) },
    removeEventListener(name, fn) { listeners.get(prefix + name)?.delete(fn) },
  })
  const document = { ...target('doc:'), visibilityState: 'visible', currentScript: {
    hasAttribute: k => k in attrs, getAttribute: k => attrs[k] ?? null,
  } }
  const window = {
    ...target('win:'), document, crypto: webcrypto, localStorage: local, sessionStorage: session,
    location: { href: 'https://example.com:8443/watch?room_id=001&source=a%2Fb#player' },
    setTimeout(fn, delay) { timers.set(++next, { fn, delay }); return next },
    clearTimeout(id) { timers.delete(id) },
    async fetch(url, options) {
      requests.push({ url, options, body: JSON.parse(options.body) })
      return fetcher ? fetcher(url, options) : { status: 202, json: async () => ({ accepted: true, duplicate: false, tracked: false }) }
    },
  }
  window.history = Object.fromEntries(['pushState', 'replaceState'].map(method => [method, function (_state, _title, url) {
    assert.equal(this, window.history)
    if (url === 'throw') throw new Error('history error')
    if (url) window.location.href = new URL(url, window.location.href).href
    return 42
  }]))
  class ClockDate extends Date { static now() { return 1800000000000 } }
  const context = vm.createContext({ window, console, TextEncoder, URL, AbortController, Date: ClockDate })
  const load = () => vm.runInContext(bundle, context)
  const emit = (name, doc = false) => { for (const fn of listeners.get((doc ? 'doc:' : 'win:') + name) ?? []) fn() }
  const run = async delay => {
    const entry = [...timers].find(([, t]) => t.delay === delay)
    assert.ok(entry, `timer ${delay} exists`)
    timers.delete(entry[0]); entry[1].fn(); await tick()
  }
  load()
  return { window, document, requests, timers, load, emit, run, sdk: context.CITVLiveAnalytics }
}
const pvs = b => b.requests.filter(r => r.url.endsWith('page-views'))
const hbs = b => b.requests.filter(r => r.url.endsWith('heartbeats'))

test('script starts both channels, preserves URL, uses exact protocol and singleton', async () => {
  const b = setup(); await tick()
  assert.equal(pvs(b).length, 1); assert.equal(hbs(b).length, 1)
  const pv = pvs(b)[0]
  assert.deepEqual(Object.keys(pv.body).sort(), ['appid', 'event_id', 'event_type', 'occurred_at', 'page_url', 'sdk_version', 'visitor_id'])
  assert.equal(pv.body.page_url, b.window.location.href)
  assert.equal(pv.body.sdk_version, '1.1.0'); assert.equal(pv.body.event_type, 'page_view')
  assert.match(pv.body.event_id, uuidPattern); assert.match(pv.body.visitor_id, uuidPattern)
  assert.notEqual(pv.body.visitor_id, pv.body.event_id)
  assert.deepEqual(Object.keys(hbs(b)[0].body).sort(), ['appid', 'page_url', 'visitor_id'])
  assert.equal(hbs(b)[0].body.visitor_id, pv.body.visitor_id)
  assert.equal(pv.options.mode, 'cors'); assert.equal(pv.options.credentials, 'omit'); assert.equal(pv.options.cache, 'no-store')
  b.load(); await tick(); assert.equal(b.requests.length, 2)
  assert.equal([...b.timers.values()].filter(t => t.delay === 30000).length, 1)
  await b.run(30000); assert.equal(hbs(b).length, 2); assert.equal(pvs(b).length, 1)
})

test('SPA deduplicates observations, retains A → B → A, restores history on destroy', async () => {
  const b = setup(); await tick(); const a = b.window.location.href
  assert.equal(b.window.history.pushState({}, '', '/b'), 42); b.emit('popstate'); b.emit('hashchange'); await tick()
  b.window.history.replaceState({}, '', '/b'); await tick(); assert.equal(pvs(b).length, 2)
  b.window.history.pushState({}, '', a); await tick(); assert.equal(pvs(b).length, 3)
  assert.equal(new Set(pvs(b).map(r => r.body.event_id)).size, 3)
  assert.throws(() => b.window.history.pushState({}, '', 'throw'), /history error/)
  assert.equal(pvs(b).length, 3)
  b.sdk.destroy(); assert.equal(b.timers.size, 0)
  b.window.history.pushState({}, '', '/after'); await tick(); assert.equal(pvs(b).length, 3)
})

test('PV retries snapshot 3 times independently of heartbeat; 400 never retries', async () => {
  const b = setup({ fetcher: async url => ({ status: url.endsWith('page-views') ? 500 : 503, json: async () => ({ error: 'failure' }) }) })
  await tick(); const original = pvs(b)[0].options.body
  b.window.history.pushState({}, '', '/new'); await tick()
  for (const delay of [1000, 3000, 10000]) await b.run(delay)
  assert.equal(pvs(b).filter(r => r.options.body === original).length, 4)
  assert.equal(hbs(b).length, 2)
  const bad = setup({ fetcher: async () => ({ status: 400, json: async () => ({ error: 'bad' }) }) }); await tick()
  assert.equal([...bad.timers.values()].some(t => t.delay === 1000), false)
})

test('storage fallback, refresh persistence, byte limits and invalid config', async () => {
  const local = storage(); const first = setup({ local }); await tick()
  const second = setup({ local }); await tick()
  assert.equal(pvs(first)[0].body.visitor_id, pvs(second)[0].body.visitor_id)
  assert.notEqual(pvs(first)[0].body.event_id, pvs(second)[0].body.event_id)
  const blocked = { getItem() { throw Error('blocked') }, setItem() { throw Error('blocked') } }
  const session = storage(); const fallback = setup({ local: blocked, session }); await tick()
  assert.equal(session.getItem('taskhub:visitor_id:v1'), pvs(fallback)[0].body.visitor_id)
  const memory = setup({ local: blocked, session: blocked }); await tick()
  memory.window.history.pushState({}, '', '/b'); await tick()
  assert.equal(pvs(memory)[0].body.visitor_id, pvs(memory)[1].body.visitor_id)
  for (const appid of ['', '中'.repeat(22)]) { const b = setup({ attrs: { 'data-appid': appid } }); await tick(); assert.equal(b.requests.length, 0) }
  const b = setup(); await tick(); b.window.location.href = 'https://example.com/' + '中'.repeat(700); b.emit('popstate'); await tick()
  assert.equal(pvs(b).length, 1); assert.equal(hbs(b).length, 1)
})

test('pagehide, bfcache and visibility resume without extra PV or timers', async () => {
  const b = setup(); await tick(); b.emit('pagehide'); assert.equal(b.timers.size, 0)
  b.emit('pageshow'); await tick(); assert.equal(pvs(b).length, 1); assert.equal(hbs(b).length, 2)
  b.document.visibilityState = 'hidden'; b.emit('visibilitychange', true); await tick(); assert.equal(hbs(b).length, 2)
  b.document.visibilityState = 'visible'; b.emit('visibilitychange', true); await tick(); assert.equal(hbs(b).length, 3)
  assert.equal(b.timers.size, 1)
})

test('in-flight heartbeat coalesces routes to latest URL', async () => {
  let release
  const b = setup({ fetcher: url => url.endsWith('heartbeats') ? new Promise(resolve => { release = () => resolve({ status: 202, json: async () => ({ accepted: true, tracked: true }) }) }) : Promise.resolve({ status: 202, json: async () => ({ accepted: true, duplicate: true }) }) })
  await tick(); b.window.history.pushState({}, '', '/b'); b.window.history.pushState({}, '', '/c'); await tick()
  assert.equal(hbs(b).length, 1); release(); await tick()
  assert.equal(hbs(b).length, 2); assert.equal(hbs(b)[1].body.page_url, b.window.location.href)
  release(); await tick(); assert.equal(b.timers.size, 1)
})

test('network failures and HTML responses are contained; custom base is normalized', async () => {
  const b = setup({ attrs: { 'data-appid': 'app', 'data-api-base': 'https://api.test/v2///' }, fetcher: async url => {
    if (url.endsWith('page-views')) throw Error('offline')
    return { status: 200, json: async () => { throw Error('HTML') } }
  } }); await tick()
  assert.equal(pvs(b)[0].url, 'https://api.test/v2/analytics/page-views')
  assert.ok([...b.timers.values()].some(t => t.delay === 1000))
  assert.ok([...b.timers.values()].some(t => t.delay === 30000))
})

test('timeout aborts PV and heartbeat; heartbeat waits for regular cycle', async () => {
  const b = setup({ fetcher: (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')))
  }) }); await tick()
  await b.run(8000); await b.run(8000)
  assert.equal(b.requests.length, 2)
  assert.ok([...b.timers.values()].some(t => t.delay === 1000))
  assert.ok([...b.timers.values()].some(t => t.delay > 29000 && t.delay <= 30000))
  b.sdk.destroy(); assert.equal(b.timers.size, 0)
})

test('SSR import is safe and missing appid leaves manual init available', async () => {
  const context = vm.createContext({ console, TextEncoder, URL, AbortController })
  vm.runInContext(bundle, context)
  assert.doesNotThrow(() => context.CITVLiveAnalytics.init({ appid: 'app' }))
  const b = setup({ attrs: {} }); await tick(); assert.equal(b.requests.length, 0)
  b.sdk.init({ appid: 'manual' }); await tick(); assert.equal(b.requests.length, 2)
})

test('non-202 and malformed 202 are protocol failures without automatic PV retry', async () => {
  for (const [status, data] of [[200, { accepted: true, duplicate: false }], [202, { accepted: false }], [202, { accepted: true }]]) {
    const b = setup({ fetcher: async () => ({ status, json: async () => data }) }); await tick()
    assert.equal([...b.timers.values()].some(t => t.delay === 1000), false)
    assert.equal(b.timers.size, 1)
  }
})
