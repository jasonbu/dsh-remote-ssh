/**
 * SSH-assisted pairing regression tests for the actual RemoteWorkspace.
 *
 * Only jsdom, a mocked Desktop browser bridge and in-memory HTTP responses are
 * used. No Electron, network, services, SSH, fixed sleeps or polling. Native
 * navigation events and probe interval callbacks are dispatched explicitly.
 * A successful load event is not asserted to prove real Cookie authentication.
 *
 * Usage: node .verify/auto-pair.mjs [optional-dsh-checkout]
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const localRequire = createRequire(new URL('../package.json', import.meta.url))
const checkout = process.argv[2] ?? process.env.DSH_CHECKOUT
function resolveDep(spec, prefix) {
  try { return localRequire.resolve(spec) } catch { /* optional checkout below */ }
  if (checkout !== undefined) {
    const store = join(checkout, 'node_modules/.pnpm')
    if (existsSync(store)) {
      for (const name of readdirSync(store).filter(name => name.startsWith(prefix))) {
        try { return createRequire(join(store, name, 'node_modules/package.json')).resolve(spec) } catch { /* another version */ }
      }
    }
  }
  throw new Error(`Cannot resolve ${spec}; install devDependencies or provide DSH_CHECKOUT.`)
}
const React = createRequire(resolveDep('react', 'react@'))('react')
const { JSDOM } = createRequire(resolveDep('jsdom', 'jsdom@'))('jsdom')
const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
  url: 'http://127.0.0.1:3080/',
  pretendToBeVisual: true,
  // Inert remote iframe URLs; never enable resources or scripts.
})
const savedGlobals = new Map()
for (const [name, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
}
for (const name of ['fetch', 'dshDesktop']) savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
const reactDomRequire = createRequire(resolveDep('react-dom', 'react-dom@'))
const { createRoot } = reactDomRequire('react-dom/client')
const act = React.act ?? reactDomRequire('react-dom/test-utils').act
const modules = []
dom.window.__ModuleLoader__ = { load: row => { modules.push(row) } }
await import(new URL('../lib/client.js', import.meta.url).href)
const registration = modules.find(row => row.id === 'dsh-remote-ssh')
assert.equal(typeof registration?.factory, 'function')
const freshFactory = () => registration.factory(spec => {
  assert.equal(spec, 'react', `unexpected client dependency: ${spec}`)
  return React
})

const A = {
  id: 'auto-pair-a', name: 'AUTO-PAIR-A', url: 'http://127.0.0.1:3121', reachable: true,
  peer: true, waiting: 0, running: 0, unread: 0,
  ssh: { alias: 'auto-ssh-a', remotePort: 3080, localPort: 3121 },
  tunnel: { alive: true, ready: true, connecting: false, remoteReady: true },
  detail: {
    workspaces: [{ id: 'w1', title: 'Auto workspace', sessions: [{ id: 's1', title: 'Auto session', running: false, ageMs: 99999 }] }],
    ungrouped: [],
  },
}
const B = {
  id: 'auto-pair-b', name: 'AUTO-PAIR-B', url: 'http://127.0.0.1:3122', reachable: true, peer: false,
  ssh: { alias: 'auto-ssh-b', remotePort: 3081, localPort: 3122 },
  tunnel: { alive: true, ready: true, connecting: false, remoteReady: true },
}
const WORKSPACE = `remote-ssh:w:${A.id}:w1`
const SESSION = `remote-ssh:s:${A.id}:s1`
const PAIRED = id => `dsh-remote-ssh:paired:${id}`
const OLD_PAIRING_MARKER = 'previous-desktop-process'
const FAKE_TOKEN = 'fake-auto-pair-token-not-a-credential'
const { document } = dom.window
const nativeCreateElement = document.createElement.bind(document)
const nativeSetInterval = dom.window.setInterval
const nativeClearInterval = dom.window.clearInterval
const intervals = new Map()
const acquisitions = []
const releases = []
const navigations = []
const readyElements = new WeakSet()
let intervalSequence = 0
let leaseSequence = 0
let api = null
let mounted = null
let rows = []
let requests = []
let checks = 0
let starts = []

dom.window.setInterval = callback => {
  const id = ++intervalSequence
  intervals.set(id, callback)
  return id
}
dom.window.clearInterval = id => { intervals.delete(id) }
const bridge = {
  acquire: async workspaceKey => {
    const row = { workspaceKey, lease: `auto-pair-lease-${++leaseSequence}`, partition: `auto-pair-partition-${workspaceKey}` }
    acquisitions.push(row)
    return { lease: row.lease, partition: row.partition }
  },
  release: async lease => { releases.push(lease) },
}
document.createElement = function (tag, options) {
  const element = nativeCreateElement(tag, options)
  if (String(tag).toLowerCase() === 'webview') {
    let currentUrl = null
    element.loadURL = url => {
      currentUrl = String(url)
      navigations.push({ element, url: currentUrl })
      return Promise.resolve()
    }
    element.reload = () => { navigations.push({ element, url: currentUrl, reload: true }) }
    element.getURL = () => currentUrl ?? element.getAttribute('src') ?? ''
  }
  return element
}
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), dom.window.location.href)
  const method = init.method ?? 'GET'
  const match = /^\/api\/remote-ssh\/hosts\/([^/]+)\/pair-token$/.exec(url.pathname)
  if (match !== null) {
    assert.equal(method, 'POST', 'credential lookup is never a GET')
    const id = decodeURIComponent(match[1])
    const body = JSON.parse(init.body)
    const host = rows.find(row => row.id === id)
    const identity = host === undefined ? { id, url: body.url } : { id: host.id, url: host.url, ssh: { alias: host.ssh?.alias, remotePort: host.ssh?.remotePort } }
    return new Promise(resolve => { requests.push({ id, body, identity, resolve, settled: false }) })
  }
  if (url.pathname === '/api/remote-ssh/probe') {
    const body = JSON.parse(init.body)
    const host = rows.find(row => row.url === body.url)
    // This unauthenticated Host probe cannot see the guest's Cookie jar. A 401
    // here must NOT cause Desktop to pair again after a successful guest load.
    return response({ hostId: body.hostId ?? host?.id, url: body.url, loopback: true, reachable: true, status: 401, dshAuthRequired: true, elapsedMs: 1 })
  }
  if (/^\/api\/remote-ssh\/tunnels\/[^/]+\/start$/.test(url.pathname)) {
    assert.equal(method, 'POST')
    starts.push(url.pathname)
    return response({ ok: true })
  }
  if (url.pathname === '/api/remote-ssh/hosts' && method === 'GET') return response({ hosts: rows })
  if (url.pathname === '/api/remote-ssh/peers/status') return response({ peers: {} })
  throw new Error(`Unexpected auto-pair mock request: ${method} ${url.pathname}`)
}
function check(label, condition) {
  assert.ok(condition, label)
  checks += 1
  console.log(`  ok   ${label}`)
}
function wrapper(id) { return mounted?.container.querySelector(`[data-dsh-remote-host="${id}"]`) ?? null }
function frame(id = A.id, tag = 'webview') { return wrapper(id)?.querySelector(tag) ?? null }
function ownLoads(element) { return navigations.filter(row => row.element === element) }
function button(label) {
  const found = Array.from(mounted.container.querySelectorAll('button')).find(element => element.textContent.trim() === label)
  assert.ok(found, `button exists: ${label}`)
  return found
}
function optionalButton(label) {
  return Array.from(mounted.container.querySelectorAll('button')).find(element => element.textContent.trim() === label) ?? null
}
async function click(label) { await act(async () => { button(label).click() }) }
function tokenInput() { return mounted?.container.querySelector('input[placeholder*="token"]') ?? null }
async function settings() { if (tokenInput() === null) await click('⚙') }
async function typeToken(value) {
  const input = tokenInput()
  assert.ok(input, 'settings input exists')
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}
async function event(element, type, fields = {}) {
  assert.ok(element, `native guest exists for ${type}`)
  const nativeEvent = new dom.window.Event(type)
  Object.assign(nativeEvent, fields)
  await act(async () => { element.dispatchEvent(nativeEvent) })
}
async function navigate(element, status, url = element.getURL(), fields = {}) {
  await event(element, 'did-navigate', { isMainFrame: true, url, httpResponseCode: status, ...fields })
}
async function finish(element) { await event(element, 'did-finish-load') }
async function probes() { await act(async () => { for (const callback of [...intervals.values()]) callback() }) }
async function ready() {
  await act(async () => {
    for (const element of mounted.container.querySelectorAll('webview')) {
      if (readyElements.has(element)) continue
      readyElements.add(element)
      element.dispatchEvent(new dom.window.Event('dom-ready'))
    }
  })
}
async function setRows(next) {
  rows = next
  await act(async () => { api.statusStore.setHosts(next) })
}
async function answer(index = requests.length - 1, options = {}) {
  const request = requests[index]
  assert.ok(request && !request.settled, 'one pending token lookup is answered')
  request.settled = true
  const status = options.status ?? 200
  const body = options.body ?? (status === 200
    ? { ...request.identity, token: options.token ?? FAKE_TOKEN }
    : { error: 'mock SSH token lookup unavailable' })
  await act(async () => { request.resolve(response(body, status)) })
}
function storedValues() {
  return Array.from({ length: dom.window.localStorage.length }, (_, index) => dom.window.localStorage.getItem(dom.window.localStorage.key(index))).join('\n')
}
async function mount(options = {}) {
  await unmount()
  requests = []
  starts = []
  dom.window.localStorage.clear()
  dom.window.localStorage.setItem('dsh-remote-ssh:active', A.id)
  if (options.paired === true) dom.window.localStorage.setItem(PAIRED(A.id), OLD_PAIRING_MARKER)
  if (options.desktop !== false) {
    document.documentElement.dataset.platform = 'darwin'
    globalThis.dshDesktop = { protocolVersion: 1, browser: bridge }
  } else {
    delete document.documentElement.dataset.platform
    delete globalThis.dshDesktop
  }
  api = freshFactory()
  api.setWorkspaceExpanded(WORKSPACE, true)
  await setRows(options.hosts ?? [A, B])
  const container = nativeCreateElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let panel = options.panel ?? 'remote-ssh'
  const render = () => root.render(React.createElement(api.RemoteWorkspace, {
    usePanelInfo: selector => selector({ activePanelId: panel }),
    ctx: { get: name => name === 'layout' ? { selectPanel: next => { panel = next; render() } } : undefined },
    onExit: () => { panel = null; render() },
  }))
  mounted = { root, container, show: async next => { await act(async () => { panel = next; render() }); await ready() } }
  await act(async () => { render() })
  await ready()
}
async function unmount() {
  if (mounted === null) return
  const current = mounted
  mounted = null
  await act(async () => { current.root.unmount() })
  current.container.remove()
  // Settle abandoned in-memory promises without introducing an event timer.
  await act(async () => {
    for (const request of requests) {
      if (request.settled) continue
      request.settled = true
      request.resolve(response({ error: 'mock disposed' }, 503))
    }
  })
  assert.equal(intervals.size, 0, 'unmount clears all probe intervals')
}

try {
  console.log('1. Desktop needs a real main-document 401, not an anonymous probe')
  await mount({ panel: SESSION, paired: true })
  const a = frame()
  const lease = a.getAttribute('name')
  check('an anonymous Node 401 does not pair a fresh Desktop guest', requests.length === 0)
  check('a persisted submission marker is not proof of current view authentication', !mounted.container.querySelector('[data-dsh-remote-pairing]').textContent.includes('认证已确认'))
  await navigate(a, 401, `about:blank#${lease}`)
  await navigate(a, 401, `${A.url}/`, { isMainFrame: false })
  await navigate(a, 401, 'http://127.0.0.1:3999/')
  check('bootstrap, subframe and foreign-origin 401 events are ignored', requests.length === 0)
  await navigate(a, 200)
  await finish(a)
  check('an authenticated 200 document needs no SSH token lookup', requests.length === 0)
  check('only a committed native success confirms this view authentication', mounted.container.querySelector('[data-dsh-remote-pairing]').textContent.includes('认证已确认'))
  await navigate(a, 200, 'http://127.0.0.1:3999/')
  await finish(a)
  check('a foreign-origin navigation revokes prior view auth evidence', !mounted.container.querySelector('[data-dsh-remote-pairing]').textContent.includes('认证已确认'))
  await navigate(a, 401, `${A.url}/?rs-open=s1`)
  check('a real same-origin 401 requests exactly its registered host and origin', requests.length === 1 && requests[0].id === A.id && requests[0].body.url === A.url)
  await navigate(a, 401)
  await probes()
  check('repeated 401 events and anonymous probes share a single pending attempt', requests.length === 1)
  await answer(0)
  check('submitting a token is pending, not authenticated', mounted.container.querySelector('[data-dsh-remote-pairing]').textContent.includes('提交中（未确认）'))
  const automaticUrl = new URL(a.getURL())
  check('the token reaches only the local forwarded origin with the requested session', automaticUrl.origin === A.url && automaticUrl.searchParams.get('token') === FAKE_TOKEN && automaticUrl.searchParams.get('rs-open') === 's1' && a.getAttribute('name') === lease)
  await navigate(a, 200)
  await finish(a)
  await settings()
  check('a successful native document clears the in-memory token without persisting it', ![null, OLD_PAIRING_MARKER].includes(dom.window.localStorage.getItem(PAIRED(A.id))) && tokenInput().value === '' && !storedValues().includes(FAKE_TOKEN))
  await navigate(a, 401)
  await probes()
  check('a new 401 after a confirmed pairing re-arms the automatic lookup', requests.length === 2 && requests[1].id === A.id)
  await answer(1)
  const renewedUrl = new URL(a.getURL())
  check('the renewed token reaches the same forwarded origin', renewedUrl.origin === A.url && renewedUrl.searchParams.get('token') === FAKE_TOKEN)
  await navigate(a, 200)
  await finish(a)

  console.log('2. SSH failure is bounded and leaves an explicit retry and manual entry')
  await mount()
  const failureA = frame()
  await navigate(failureA, 401)
  await answer(0, { status: 502 })
  await settings()
  check('failed lookup leaves a password input and the manual pairing path', tokenInput().type === 'password' && optionalButton('配对') !== null && optionalButton('SSH 配对') !== null)
  await navigate(failureA, 401)
  await probes()
  await click(B.name)
  await ready()
  await click(A.name)
  await navigate(failureA, 401)
  check('failure does not create a retry loop or retry on returning to the host', requests.length === 1)
  await click('SSH 配对')
  check('explicit SSH pairing retries on demand and exposes pending state', requests.length === 2 && optionalButton('读取中…') !== null && optionalButton('读取中…').disabled)
  await answer(1, { token: 'fake-explicit-rejected-token' })
  await navigate(failureA, 401)
  await finish(failureA)
  check('a rejected SSH token is not accepted by did-finish-load or retried in a loop', dom.window.localStorage.getItem(PAIRED(A.id)) === null && requests.length === 2)
  await settings()
  await click('SSH 配对')
  await answer(2, { token: 'fake-explicit-retry-token' })
  await navigate(failureA, 200)
  await finish(failureA)
  check('an explicit retry can finish pairing without a new guest lease', requests.length === 3 && dom.window.localStorage.getItem(PAIRED(A.id)) !== null && frame() === failureA)

  console.log('3. Manual tokens always win over automatic work')
  await mount()
  await settings()
  await typeToken('fake-manual-draft')
  const manualA = frame()
  await navigate(manualA, 401)
  check('a manual token draft suppresses automatic SSH lookup', requests.length === 0 && tokenInput().value === 'fake-manual-draft')
  await click('配对')
  await navigate(manualA, 401)
  await finish(manualA)
  check('manual pairing is neither overwritten nor falsely completed by a 401', requests.length === 0 && tokenInput()?.value === 'fake-manual-draft' && dom.window.localStorage.getItem(PAIRED(A.id)) === null)

  await mount()
  const lateDraftA = frame()
  await navigate(lateDraftA, 401)
  await settings()
  await typeToken('fake-newer-manual-draft')
  await answer(0)
  check('a late SSH result never overwrites a newer manual draft', tokenInput().value === 'fake-newer-manual-draft' && !ownLoads(lateDraftA).some(row => row.url.includes(FAKE_TOKEN)))

  console.log('4. Late results are bound to the active view and host identity')
  await mount()
  const switchA = frame()
  await navigate(switchA, 401)
  await click(B.name)
  await ready()
  const switchB = frame(B.id)
  await answer(0)
  check('switching host before lookup resolves does not send its token to either guest', !ownLoads(switchA).some(row => row.url.includes(FAKE_TOKEN)) && !ownLoads(switchB).some(row => row.url.includes(FAKE_TOKEN)) && new URL(switchB.getURL()).origin === B.url)
  await click(A.name)
  await navigate(switchA, 401)
  check('returning to a host with a fresh 401 retries the ignored lookup', requests.length === 2 && requests[1].id === A.id)

  await mount()
  const bouncedA = frame()
  await navigate(bouncedA, 401)
  await click(B.name)
  await ready()
  await click(A.name)
  await answer(0)
  check('leaving and returning before lookup resolves does not revive a stale attempt', requests.length === 1 && !ownLoads(bouncedA).some(row => row.url.includes(FAKE_TOKEN)))

  await mount()
  const localA = frame()
  await navigate(localA, 401)
  await click('← 返回本地 DSH')
  await answer(0)
  await mounted.show('remote-ssh')
  check('returning locally invalidates a pending result without background pairing', !ownLoads(localA).some(row => row.url.includes(FAKE_TOKEN)) && dom.window.localStorage.getItem(PAIRED(A.id)) === null)

  await mount()
  const deletedA = frame()
  await navigate(deletedA, 401)
  await setRows([B])
  await ready()
  await answer(0)
  check('a deleted host cannot apply its old result to the fallback host', frame(A.id) === null && !deletedA.isConnected && !ownLoads(frame(B.id)).some(row => row.url.includes(FAKE_TOKEN)) && dom.window.localStorage.getItem(PAIRED(B.id)) === null)

  await mount()
  const originA = frame()
  await navigate(originA, 401)
  const changedOrigin = { ...A, url: 'http://127.0.0.1:3131', ssh: { ...A.ssh, localPort: 3131 } }
  await setRows([changedOrigin, B])
  await ready()
  const replacement = frame()
  await answer(0)
  check('an edited origin retires the old document and rejects its late credential', replacement !== originA && !originA.isConnected && !ownLoads(replacement).some(row => row.url.includes(FAKE_TOKEN)))
  await navigate(replacement, 401)
  check('a new registered origin gets its own single bounded attempt', requests.length === 2 && requests[1].body.url === changedOrigin.url)

  await mount()
  const aliasA = frame()
  await navigate(aliasA, 401)
  const changedSsh = { ...A, ssh: { ...A.ssh, alias: 'auto-ssh-a-new', remotePort: 4080 } }
  await setRows([changedSsh, B])
  await answer(0)
  check('changing SSH identity rejects an old lookup even when the local origin is unchanged', !ownLoads(aliasA).some(row => row.url.includes(FAKE_TOKEN)))
  await ready()
  const aliasReplacement = frame()
  check('same-URL SSH identity edit retires the old guest and its lease', aliasReplacement !== aliasA && !aliasA.isConnected && releases.includes(aliasA.getAttribute('name')))
  await navigate(aliasA, 200)
  await finish(aliasA)
  check('late old-identity callbacks cannot confirm the replacement view', !mounted.container.querySelector('[data-dsh-remote-pairing]').textContent.includes('认证已确认') && dom.window.localStorage.getItem(PAIRED(A.id)) === null)
  await navigate(aliasReplacement, 401)
  check('a new alias and remote port receive a separate bounded attempt', requests.length === 2 && requests[1].identity.ssh.alias === changedSsh.ssh.alias && requests[1].identity.ssh.remotePort === changedSsh.ssh.remotePort)

  await mount()
  const submittedOld = frame()
  await settings()
  await typeToken('fake-old-endpoint-draft')
  await click('配对')
  await setRows([changedSsh, B])
  await ready()
  const submittedReplacement = frame()
  check('editing SSH source during submission never transfers an old token to the new frame', submittedReplacement !== submittedOld && !ownLoads(submittedReplacement).some(row => row.url.includes('token=')) && tokenInput().value === '')
  await navigate(submittedOld, 200)
  await finish(submittedOld)
  check('old submitted endpoint cannot create a pairing marker after edit', dom.window.localStorage.getItem(PAIRED(A.id)) === null)

  await mount({ desktop: false, paired: true, hosts: [A] })
  const migratedMarker = dom.window.localStorage.getItem(PAIRED(A.id))
  check('legacy no-credential marker binds to the observed endpoint without proving auth', migratedMarker.startsWith('[') && !mounted.container.textContent.includes('认证已确认'))
  await setRows([changedSsh])
  check('an old endpoint submission marker cannot suppress the new endpoint authentication attempt', requests.length === 1)

  console.log('5. Plain URL hosts stay manual; Web probes have their own limited gate')
  const plain = { ...A }
  delete plain.ssh
  delete plain.tunnel
  await mount({ hosts: [plain] })
  await navigate(frame(), 401)
  await probes()
  await settings()
  check('a plain URL host never attempts SSH and has no SSH pairing action', requests.length === 0 && optionalButton('SSH 配对') === null && tokenInput() !== null)

  await mount({ desktop: false, hosts: [A] })
  check('an unpaired Web SSH host may attempt once after its own authentication probe', requests.length === 1 && requests[0].id === A.id && requests[0].body.url === A.url)
  await answer(0)
  const iframe = frame(A.id, 'iframe')
  const iframeUrl = new URL(iframe.getAttribute('src'))
  await probes()
  check('Web submits to its registered forwarded origin without polling for more tokens', iframeUrl.origin === A.url && iframeUrl.searchParams.get('token') === FAKE_TOKEN && requests.length === 1 && !storedValues().includes(FAKE_TOKEN))

  await event(iframe, 'load')
  check('iframe load cannot confirm cookie authentication after token submission', mounted.container.querySelector('[data-dsh-remote-pairing]').textContent.includes('已提交 token，认证未知') && !mounted.container.textContent.includes('认证已确认'))

  await mount({ desktop: false, paired: true, hosts: [A] })
  await probes()
  check('a previously paired Web host is not re-paired merely because the anonymous probe is 401', requests.length === 0)

  console.log('6. Startup stages, escaped summary and explicit retry')
  const failed = { ...A, tunnel: {
    alive: true, ready: false, connecting: false,
    stages: { ssh: 'connected', process: 'exited', dsh: 'offline' },
    diagnostic: 'remote startup exited: <img src=x onerror=alert(1)>',
  } }
  await mount({ hosts: [failed] })
  await navigate(frame(), 401)
  await settings()
  check('structured offline startup does not read credentials through an unready endpoint', requests.length === 0 && optionalButton('SSH 配对').disabled)
  const stageText = () => mounted.container.querySelector('[data-dsh-remote-stages]').textContent
  check('SSH connection is distinct from startup exit and DSH offline', stageText().includes('SSH：已连接') && stageText().includes('启动进程：已退出') && stageText().includes('DSH：离线'))
  const summary = mounted.container.querySelector('[data-dsh-remote-diagnostic]')
  check('startup diagnostic is visible text, never interpreted markup', summary.textContent.includes('<img src=x onerror=alert(1)>') && summary.querySelector('img') === null)
  await probes()
  await setRows([failed])
  check('a live tunnel with failed startup never automatically retries', starts.length === 0 && optionalButton('重试启动') !== null)
  await click('重试启动')
  check('explicit startup retry invokes the existing start endpoint once', starts.length === 1 && starts[0] === `/api/remote-ssh/tunnels/${A.id}/start`)
  await probes()
  check('probe and render do not repeat explicit startup retry', starts.length === 1)
  await setRows([{ ...A, tunnel: { alive: true, ready: false, connecting: false, stages: { ssh: 'connected', process: 'starting', dsh: 'waiting' } } }])
  check('startup in progress remains distinct from waiting service, without retry action', stageText().includes('启动进程：启动中') && stageText().includes('DSH：等待就绪') && optionalButton('重试启动') === null)
  await setRows([{ ...A, tunnel: { alive: true, ready: true, stages: { ssh: 'connected', process: 'external', dsh: 'ready' } } }])
  check('external DSH readiness is not a claim that our startup process runs', stageText().includes('启动进程：外部进程') && stageText().includes('DSH：已就绪'))
  await setRows([A])
  check('legacy API preserves transport and readiness but leaves process unknown', stageText().includes('SSH：已连接') && stageText().includes('启动进程：未知') && stageText().includes('DSH：已就绪'))

  await setRows([{ ...A, tunnel: { alive: true, ready: false, connecting: false } }])
  check('legacy alive but not-ready tunnel exposes manual startup retry', optionalButton('重试启动') !== null)
  await click('重试启动')
  check('legacy startup retry calls start instead of stopping the live tunnel', starts.length === 2)

  console.log('7. SSH failures retry automatically after their cooldown')
  const originalNow = Date.now
  let clockOffset = 0
  Date.now = () => originalNow() + clockOffset
  try {
    await mount()
    const retryA = frame()
    await navigate(retryA, 401)
    await answer(0, { status: 502 })
    await probes()
    check('a failed lookup waits instead of looping on every probe', requests.length === 1)
    clockOffset += 11000
    await probes()
    check('the failed lookup retries after its first backoff', requests.length === 2 && requests[1].id === A.id)
    await answer(1, { token: 'fake-auto-retry-token' })
    await navigate(retryA, 200)
    await finish(retryA)
    check('the automatic retry can confirm pairing', dom.window.localStorage.getItem(PAIRED(A.id)) !== null)
  } finally {
    Date.now = originalNow
  }

  console.log(`all ${checks} automatic SSH-pairing checks passed`)
} catch (error) {
  console.error(error?.stack ?? error)
  process.exitCode = 1
} finally {
  await unmount()
  document.createElement = nativeCreateElement
  dom.window.setInterval = nativeSetInterval
  dom.window.clearInterval = nativeClearInterval
  dom.window.close()
  for (const [name, descriptor] of savedGlobals) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, name)
    else Object.defineProperty(globalThis, name, descriptor)
  }
}
