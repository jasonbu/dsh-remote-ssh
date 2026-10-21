/**
 * RemoteWorkspace keepalive regression tests (Desktop guest + Web iframe).
 *
 * No real Electron, network, SSH or remote DSH is used. Mount the actual
 * RemoteWorkspace with React/jsdom, drive its real host chips and settings,
 * and observe native-element identity, navigation and lease ownership.
 *
 * All effects are settled with React act; interval callbacks are dispatched
 * explicitly. There are no fixed sleeps or condition-polling loops.
 *
 * Usage: node .verify/keepalive.mjs [optional-dsh-checkout]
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
        try {
          return createRequire(join(store, name, 'node_modules/package.json')).resolve(spec)
        } catch { /* another installed version may provide the dependency */ }
      }
    }
  }
  throw new Error(`Cannot resolve ${spec}; install this repository's devDependencies or provide DSH_CHECKOUT.`)
}

const React = createRequire(resolveDep('react', 'react@'))('react')
const { JSDOM } = createRequire(resolveDep('jsdom', 'jsdom@'))('jsdom')
const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
  url: 'http://127.0.0.1:3080/',
  pretendToBeVisual: true,
  // Do not enable resources or scripts: remote iframe URLs stay inert.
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
savedGlobals.set('fetch', Object.getOwnPropertyDescriptor(globalThis, 'fetch'))
savedGlobals.set('dshDesktop', Object.getOwnPropertyDescriptor(globalThis, 'dshDesktop'))

// Load react-dom only after installing the DOM so event delegation sees a
// browser environment, including the controlled settings inputs.
const reactDomRequire = createRequire(resolveDep('react-dom', 'react-dom@'))
const { createRoot } = reactDomRequire('react-dom/client')
const act = React.act ?? reactDomRequire('react-dom/test-utils').act
const registrations = []
dom.window.__ModuleLoader__ = { load: row => { registrations.push(row) } }
await import(new URL('../lib/client.js', import.meta.url).href)
const registration = registrations.find(row => row.id === 'dsh-remote-ssh')
assert.equal(typeof registration?.factory, 'function', 'client bundle registers its module factory')
const exported = registration.factory(spec => {
  assert.equal(spec, 'react', `unexpected client dependency: ${spec}`)
  return React
})
assert.equal(typeof exported.RemoteWorkspace, 'function')

let checks = 0
function check(label, condition, detail) {
  assert.ok(condition, `${label}${detail === undefined ? '' : ` -- ${detail}`}`)
  checks += 1
  console.log(`  ok   ${label}`)
}

const A = { id: 'keepalive-a', name: 'KEEPALIVE-A', url: 'http://127.0.0.1:3101', reachable: true, peer: false }
const B = { id: 'keepalive-b', name: 'KEEPALIVE-B', url: 'http://127.0.0.1:3102', reachable: true, peer: false }
const C = { id: 'keepalive-c', name: 'KEEPALIVE-C', url: 'http://127.0.0.1:3103', reachable: true, peer: false }
const { document } = dom.window
const nativeCreateElement = document.createElement.bind(document)
const nativeSetInterval = dom.window.setInterval
const nativeClearInterval = dom.window.clearInterval
const intervals = new Map()
let intervalSequence = 0
// RemoteWorkspace owns only probe intervals here: apply() is deliberately not
// called, so no fleet poller or unrelated registered components run.
dom.window.setInterval = callback => {
  const id = ++intervalSequence
  intervals.set(id, callback)
  return id
}
dom.window.clearInterval = id => { intervals.delete(id) }

const acquisitions = []
const releases = []
const navigations = []
const reloads = []
const partitions = new Map()
const readyElements = new WeakSet()
let leaseSequence = 0
const bridge = {
  acquire: async workspaceKey => {
    if (!partitions.has(workspaceKey)) partitions.set(workspaceKey, `partition-${partitions.size + 1}`)
    const row = { workspaceKey, lease: `keepalive-lease-${++leaseSequence}`, partition: partitions.get(workspaceKey) }
    acquisitions.push(row)
    return { lease: row.lease, partition: row.partition }
  },
  release: async lease => { releases.push(lease) },
}

document.createElement = function (tag, options) {
  const element = nativeCreateElement(tag, options)
  if (String(tag).toLowerCase() === 'webview') {
    let currentUrl = null
    // Real Electron navigation does NOT need to mutate the src attribute. A
    // src-only assertion would miss reloads performed through loadURL().
    element.loadURL = url => {
      currentUrl = String(url)
      navigations.push({ element, url: currentUrl })
      return Promise.resolve()
    }
    element.reload = () => { reloads.push({ element, url: currentUrl }) }
    element.getURL = () => currentUrl ?? element.getAttribute('src') ?? ''
  }
  return element
}

let mounted = null
let rows = []
const probeReachability = new Map()
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input), dom.window.location.href)
  let body
  if (url.pathname === '/api/remote-ssh/probe') {
    const target = JSON.parse(init.body).url
    const reachable = probeReachability.get(target) ?? true
    body = { url: target, loopback: true, reachable, status: reachable ? 401 : undefined, dshAuthRequired: reachable, elapsedMs: 1 }
  } else if (url.pathname === '/api/remote-ssh/hosts' && (init.method ?? 'GET') === 'GET') {
    body = { hosts: rows }
  } else if (url.pathname === '/api/remote-ssh/peers/status') {
    body = { peers: {} }
  } else {
    throw new Error(`Unexpected keepalive test request: ${init.method ?? 'GET'} ${url.pathname}`)
  }
  return { ok: true, status: 200, json: async () => body }
}

function wrapper(id) {
  return mounted?.container.querySelector(`[data-dsh-remote-host="${id}"]`) ?? null
}
function frame(id, tag = 'webview') { return wrapper(id)?.querySelector(tag) ?? null }
function shown(element) {
  if (element === null || !element.isConnected) return false
  for (let node = element; node !== null; node = node.parentElement) {
    if (node.hidden || node.style.display === 'none') return false
  }
  return true
}
function navigationCount(element) {
  return navigations.filter(row => row.element === element).length + reloads.filter(row => row.element === element).length
}
function releaseCount(element) {
  return releases.filter(lease => lease === element.getAttribute('name')).length
}
function button(label) {
  const found = Array.from(mounted.container.querySelectorAll('button'))
    .find(element => element.textContent.trim() === label)
  assert.ok(found, `button exists: ${label}`)
  return found
}
async function click(label) {
  await act(async () => { button(label).click() })
}
function tokenInput() {
  return mounted?.container.querySelector('input[placeholder*="token"]') ?? null
}
async function typeToken(value) {
  const input = tokenInput()
  assert.ok(input, 'settings token input is mounted')
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    // Bypass React's own instance setter so its change tracker observes an
    // actual user edit when the bubbling input event arrives.
    setValue.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}
async function guestEvent(element, type, fields = {}) {
  const event = new dom.window.Event(type)
  Object.assign(event, fields)
  await act(async () => { element.dispatchEvent(event) })
}
async function setRows(next) {
  rows = next
  await act(async () => { exported.statusStore.setHosts(next) })
}
async function settleReadyGuests() {
  // One finite pass through the nodes currently mounted, not a wait loop. act
  // flushes the immediate mock acquisition and its resulting React effects.
  await act(async () => {
    for (const element of mounted.container.querySelectorAll('webview')) {
      if (readyElements.has(element)) continue
      readyElements.add(element)
      element.dispatchEvent(new dom.window.Event('dom-ready'))
    }
  })
}
async function fireProbeIntervals() {
  await act(async () => {
    for (const callback of [...intervals.values()]) callback()
  })
}
async function mountWorkspace(desktop, options = {}) {
  dom.window.localStorage.clear()
  dom.window.localStorage.setItem('dsh-remote-ssh:active', A.id)
  probeReachability.clear()
  if (desktop) {
    dom.window.document.documentElement.dataset.platform = 'darwin'
    globalThis.dshDesktop = { protocolVersion: 1, browser: options.bridge ?? bridge }
  } else {
    delete dom.window.document.documentElement.dataset.platform
    delete globalThis.dshDesktop
  }
  for (const workspaceId of options.expandWorkspaces ?? []) {
    exported.setWorkspaceExpanded(workspaceId, true)
  }
  await setRows(options.hosts ?? [A, B, C])
  const container = nativeCreateElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let panel = options.panel ?? 'remote-ssh'
  const usePanelInfo = selector => selector({ activePanelId: panel })
  const layoutSelections = []
  const ctx = {
    get: name => name === 'layout' ? {
      selectPanel: nextPanel => {
        layoutSelections.push(nextPanel)
        panel = nextPanel
        render()
      },
    } : undefined,
  }
  const render = () => root.render(React.createElement(exported.RemoteWorkspace, {
    usePanelInfo,
    ctx,
    onExit: () => { panel = null; render() },
  }))
  mounted = {
    root,
    container,
    layoutSelections,
    show: async nextPanel => {
      await act(async () => { panel = nextPanel; render() })
    },
  }
  await act(async () => { render() })
  await settleReadyGuests()
}
async function unmountWorkspace() {
  if (mounted === null) return
  const current = mounted
  mounted = null
  await act(async () => { current.root.unmount() })
  current.container.remove()
  assert.equal(intervals.size, 0, 'unmount clears all probe intervals')
}

try {
  console.log('1. Desktop RemoteWorkspace: lazy guest keepalive')
  await mountWorkspace(true)
  const a = frame(A.id)
  check('first selected host mounts a guest', a !== null)
  check('unvisited hosts are not eagerly mounted', frame(B.id) === null && frame(C.id) === null)
  check('first host acquires one lease and navigates once after ready', acquisitions.length === 1 && navigationCount(a) === 1)
  check('guest uses its approved about:blank lease bootstrap', a.getAttribute('src') === `about:blank#${a.getAttribute('name')}`)
  a.dataset.draftSentinel = 'draft-A'

  await click(B.name)
  await settleReadyGuests()
  const b = frame(B.id)
  check('first visit to the second host mounts its own guest', b !== null && b !== a)
  check('each visited host has one distinct lease', acquisitions.length === 2 && acquisitions[0].lease !== acquisitions[1].lease)
  check('second host navigates only once; third host remains unopened', navigationCount(b) === 1 && frame(C.id) === null)
  const aLoads = navigationCount(a)
  const bLoads = navigationCount(b)
  b.dataset.draftSentinel = 'draft-B'

  await click(A.name)
  await click(B.name)
  await click(A.name)
  await click(A.name)
  check('A-B-A and repeated selection preserve both native DOM nodes', frame(A.id) === a && frame(B.id) === b && a.isConnected && b.isConnected)
  check('switching hosts does not reacquire or release a lease', acquisitions.length === 2 && releases.length === 0)
  check('switching hosts never re-navigates an existing guest', navigationCount(a) === aLoads && navigationCount(b) === bLoads)
  check('only selected host is visible', shown(wrapper(A.id)) && !shown(wrapper(B.id)))
  check('guest-local draft sentinels survive switching', a.dataset.draftSentinel === 'draft-A' && b.dataset.draftSentinel === 'draft-B')
  await act(async () => { exported.setRemoteGroupCollapsed(true) })
  check('folding the remote sidebar group keeps both guest documents and leases', frame(A.id) === a && frame(B.id) === b && a.isConnected && b.isConnected && acquisitions.length === 2 && releases.length === 0 && navigationCount(a) === aLoads && navigationCount(b) === bLoads)
  await act(async () => { exported.setRemoteGroupCollapsed(false) })
  check('expanding the remote sidebar group preserves drafts without navigation', frame(A.id) === a && frame(B.id) === b && a.dataset.draftSentinel === 'draft-A' && b.dataset.draftSentinel === 'draft-B' && navigationCount(a) === aLoads && navigationCount(b) === bLoads)

  console.log('2. Hide the overlay and open forms without destroying guests')
  await click('← 返回本地 DSH')
  check('returning locally hides but does not detach either guest', !shown(wrapper(A.id)) && !shown(wrapper(B.id)) && a.isConnected && b.isConnected)
  await mounted.show('remote-ssh')
  check('returning to remote retains the same documents without re-navigation', frame(A.id) === a && frame(B.id) === b && navigationCount(a) === aLoads && navigationCount(b) === bLoads)
  await click('＋ 添加')
  check('add form opens while guests remain connected and hidden', mounted.container.querySelector('form') !== null && a.isConnected && b.isConnected && !shown(wrapper(A.id)) && !shown(wrapper(B.id)))
  await click('取消')
  await click('⚙')
  await click('编辑')
  check('edit form also leaves cached guests mounted', mounted.container.querySelector('form') !== null && frame(A.id) === a && frame(B.id) === b && !shown(wrapper(A.id)))
  await click('取消')
  check('closing forms restores the active guest without new leases or loads', shown(wrapper(A.id)) && acquisitions.length === 2 && releases.length === 0 && navigationCount(a) === aLoads && navigationCount(b) === bLoads)

  console.log('3. Explicit reload and probe recovery are host-local')
  await click('重载')
  check('explicit reload reuses the selected native guest and its lease', frame(A.id) === a && acquisitions.length === 2 && releases.length === 0)
  check('explicit reload only navigates the selected host once', navigationCount(a) === aLoads + 1 && navigationCount(b) === bLoads)
  probeReachability.set(A.url, false)
  await fireProbeIntervals()
  check('offline probe does not immediately reload a cached guest', navigationCount(a) === aLoads + 1 && navigationCount(b) === bLoads)
  probeReachability.set(A.url, true)
  await fireProbeIntervals()
  check('real offline-to-online transition retries only its host', navigationCount(a) === aLoads + 2 && navigationCount(b) === bLoads)
  await fireProbeIntervals()
  check('repeated healthy probes never reload again', navigationCount(a) === aLoads + 2 && navigationCount(b) === bLoads)

  console.log('4. Registry changes retain unrelated hosts and reclaim obsolete guests')
  await setRows([B, A, { ...C, name: 'KEEPALIVE-C-renamed' }])
  check('registry reorder and unrelated rename do not recreate visited guests', frame(A.id) === a && frame(B.id) === b && acquisitions.length === 2 && releases.length === 0)
  const changedA = { ...A, url: 'http://127.0.0.1:3111' }
  await setRows([B, changedA, C])
  await settleReadyGuests()
  const a2 = frame(A.id)
  check('changing an origin replaces its obsolete guest', a2 !== null && a2 !== a && !a.isConnected)
  check('obsolete origin releases exactly its own lease', releaseCount(a) === 1 && releaseCount(b) === 0)
  check('replacement navigates to the new origin; other host is untouched', a2.getURL() === `${changedA.url}/` && frame(B.id) === b && navigationCount(b) === bLoads)
  check('unvisited third host is still not preloaded', frame(C.id) === null)
  await click(B.name)
  await setRows([B, C])
  check('deleting a background host removes its guest and releases once', frame(A.id) === null && !a2.isConnected && releaseCount(a2) === 1)
  check('deleting another host does not disturb the selected guest', frame(B.id) === b && shown(wrapper(B.id)) && navigationCount(b) === bLoads && releaseCount(b) === 0)
  await unmountWorkspace()
  check('workspace disposal releases every remaining lease exactly once', acquisitions.every(row => releases.filter(lease => lease === row.lease).length === 1))

  console.log('5. Web RemoteWorkspace: iframe browsing contexts stay alive too')
  const guestAcquisitionsBeforeWeb = acquisitions.length
  await mountWorkspace(false)
  const iframeA = frame(A.id, 'iframe')
  check('Web opens only the selected host iframe', iframeA !== null && frame(B.id, 'iframe') === null && frame(C.id, 'iframe') === null)
  const aWindow = iframeA.contentWindow
  iframeA.dataset.draftSentinel = 'web-draft-A'
  await click(B.name)
  const iframeB = frame(B.id, 'iframe')
  check('Web lazily creates the second host iframe', iframeB !== null && iframeB !== iframeA)
  const bWindow = iframeB.contentWindow
  await act(async () => { exported.setRemoteGroupCollapsed(true) })
  await act(async () => { exported.setRemoteGroupCollapsed(false) })
  check('Web sidebar group folding retains both actual browsing contexts', frame(A.id, 'iframe') === iframeA && frame(B.id, 'iframe') === iframeB && iframeA.contentWindow === aWindow && iframeB.contentWindow === bWindow)
  await click(A.name)
  await click(B.name)
  await click(A.name)
  check('Web A-B-A preserves the exact iframe elements', frame(A.id, 'iframe') === iframeA && frame(B.id, 'iframe') === iframeB)
  check('Web switching preserves browsing contexts, not just outer DOM identity', iframeA.contentWindow === aWindow && iframeB.contentWindow === bWindow && iframeA.dataset.draftSentinel === 'web-draft-A')
  check('Web hides the inactive iframe without detaching it', shown(wrapper(A.id)) && !shown(wrapper(B.id)) && iframeB.isConnected)
  await click('← 返回本地 DSH')
  await mounted.show('remote-ssh')
  await click('＋ 添加')
  check('Web form hides both retained iframes', iframeA.isConnected && iframeB.isConnected && !shown(wrapper(A.id)) && !shown(wrapper(B.id)))
  await click('取消')
  await setRows([B, A, C])
  check('Web overlay/form transitions and registry reorder preserve both contexts', iframeA.contentWindow === aWindow && iframeB.contentWindow === bWindow && frame(A.id, 'iframe') === iframeA && frame(B.id, 'iframe') === iframeB)
  await setRows([B, { ...A, url: 'http://127.0.0.1:3112' }, C])
  const iframeA2 = frame(A.id, 'iframe')
  check('Web origin replacement removes the obsolete iframe only', iframeA2 !== null && iframeA2 !== iframeA && !iframeA.isConnected && frame(B.id, 'iframe') === iframeB && iframeB.contentWindow === bWindow)
  await click(B.name)
  await setRows([B, C])
  check('Web host deletion drops only its cached iframe', frame(A.id, 'iframe') === null && !iframeA2.isConnected && frame(B.id, 'iframe') === iframeB && iframeB.contentWindow === bWindow)
  check('Web never acquires a Desktop guest lease or preloads the third host', acquisitions.length === guestAcquisitionsBeforeWeb && frame(C.id, 'iframe') === null)
  await unmountWorkspace()

  console.log('6. Fused session navigation is explicit; chips only reveal cached pages')
  const sessionAcquisitionStart = acquisitions.length
  const sessionWorkspaceId = `remote-ssh:w:${A.id}:keepalive-workspace`
  const session1Panel = `remote-ssh:s:${A.id}:s1`
  const session2Panel = `remote-ssh:s:${A.id}:s2`
  const fusedA = {
    ...A,
    peer: true,
    detail: {
      workspaces: [{
        id: 'keepalive-workspace',
        title: 'Keepalive workspace',
        sessions: [
          { id: 's1', title: 'Session one', running: false, ageMs: 1 },
          { id: 's2', title: 'Session two', running: false, ageMs: 1 },
        ],
      }],
      ungrouped: [],
    },
  }
  await mountWorkspace(true, {
    hosts: [fusedA, B, C],
    panel: session1Panel,
    expandWorkspaces: [sessionWorkspaceId],
  })
  const sessionA = frame(A.id)
  check('opening a fused session initially targets its host and deep link', sessionA !== null && sessionA.getURL() === `${A.url}/?rs-open=s1`)
  const sessionALoads = navigationCount(sessionA)
  await click(B.name)
  await settleReadyGuests()
  const sessionB = frame(B.id)
  check('a chip can leave a fused session and select the parent panel', sessionB !== null && shown(wrapper(B.id)) && mounted.layoutSelections.includes('remote-ssh'))
  const sessionBLoads = navigationCount(sessionB)
  await click(A.name)
  check('revealing the session host does not navigate back to its root page', frame(A.id) === sessionA && sessionA.getURL() === `${A.url}/?rs-open=s1` && navigationCount(sessionA) === sessionALoads)
  await mounted.show(session2Panel)
  check('explicitly choosing a different fused session navigates only that host', sessionA.getURL() === `${A.url}/?rs-open=s2` && navigationCount(sessionA) === sessionALoads + 1 && navigationCount(sessionB) === sessionBLoads)
  check('explicit session navigation retains the same guest nodes and leases', frame(A.id) === sessionA && frame(B.id) === sessionB && acquisitions.length === sessionAcquisitionStart + 2)
  await mounted.show(session2Panel)
  check('rerendering an unchanged fused session issues no extra navigation', navigationCount(sessionA) === sessionALoads + 1 && navigationCount(sessionB) === sessionBLoads)
  await click(B.name)
  await click(A.name)
  check('chips preserve the last explicit session without replaying it', navigationCount(sessionA) === sessionALoads + 1 && navigationCount(sessionB) === sessionBLoads)
  await mounted.show(session2Panel)
  check('explicitly reselecting the same session is a new navigation command', sessionA.getURL() === `${A.url}/?rs-open=s2` && navigationCount(sessionA) === sessionALoads + 2 && navigationCount(sessionB) === sessionBLoads)
  await unmountWorkspace()
  check('session scenario releases each acquired lease exactly once', acquisitions.slice(sessionAcquisitionStart).every(row => releases.filter(lease => lease === row.lease).length === 1))

  console.log('7. Background guest events cannot finish or disturb another host pairing')
  await mountWorkspace(true)
  const pairA = frame(A.id)
  await click('⚙')
  const draftA = 'keepalive-draft-for-A'
  await typeToken(draftA)
  check('token input reaches React state before a pairing command', tokenInput()?.value === draftA && !button('配对').disabled)
  await click(B.name)
  await settleReadyGuests()
  const pairB = frame(B.id)
  check('switching hosts does not leak a token draft into another host input', tokenInput()?.value === '' && button('配对').disabled)
  const draftB = 'keepalive-token-for-B'
  await typeToken(draftB)
  const pairALoads = navigationCount(pairA)
  await click('配对')
  check('pairing navigates only the selected host with its own token', new URL(pairB.getURL()).searchParams.get('token') === draftB && navigationCount(pairA) === pairALoads)
  const pairBLoads = navigationCount(pairB)
  const pairedKeyA = `dsh-remote-ssh:paired:${A.id}`
  const pairedKeyB = `dsh-remote-ssh:paired:${B.id}`
  await guestEvent(pairA, 'did-finish-load')
  check('background host completion cannot mark the pending host paired', dom.window.localStorage.getItem(pairedKeyB) === null && dom.window.localStorage.getItem(pairedKeyA) === null)
  check('background completion leaves the pending token and settings intact', tokenInput()?.value === draftB && !button('配对').disabled)
  check('background completion does not cause cleanup navigation in the pending guest', navigationCount(pairA) === pairALoads && navigationCount(pairB) === pairBLoads)
  const foregroundError = 'KEEPALIVE-FOREGROUND-B-ERROR'
  const backgroundError = 'KEEPALIVE-BACKGROUND-A-ERROR'
  await guestEvent(pairB, 'did-fail-load', { isMainFrame: true, errorCode: -105, errorDescription: foregroundError })
  await guestEvent(pairA, 'did-fail-load', { isMainFrame: true, errorCode: -105, errorDescription: backgroundError })
  check('background errors cannot overwrite the current host notice or selection', mounted.container.textContent.includes(foregroundError) && !mounted.container.textContent.includes(backgroundError) && shown(wrapper(B.id)))
  // This models a load-completion event, not real cookie authentication; that
  // contract belongs to Electron/remote integration, not this jsdom test.
  await guestEvent(pairB, 'did-finish-load')
  check('only the pending host own completion marks its pairing submitted', dom.window.localStorage.getItem(pairedKeyB) !== null && dom.window.localStorage.getItem(pairedKeyA) === null)
  check('successful pairing completion collapses settings for its own host', tokenInput() === null)
  await click('⚙')
  check('completed pairing clears only the submitted host token draft', tokenInput()?.value === '')
  await click(A.name)
  check('another host token draft survives the background pairing lifecycle', tokenInput()?.value === draftA)
  check('pairing and background events never recreate either guest', frame(A.id) === pairA && frame(B.id) === pairB && navigationCount(pairA) === pairALoads)
  await unmountWorkspace()

  console.log('8. Deleting a host while acquire is pending releases a late reservation')
  const raceAcquisitionStart = acquisitions.length
  let pendingReservation = null
  let deliverReservation
  const reservationGate = new Promise(resolve => { deliverReservation = resolve })
  const deferredBridge = {
    acquire: async workspaceKey => {
      const reservation = await bridge.acquire(workspaceKey)
      if (workspaceKey === `remote-ssh:${A.id}`) {
        pendingReservation = reservation
        await reservationGate
      }
      return reservation
    },
    release: bridge.release,
  }
  await mountWorkspace(true, { bridge: deferredBridge })
  check('deferred acquisition has not appended a native guest yet', pendingReservation !== null && frame(A.id) === null && acquisitions.length === raceAcquisitionStart + 1)
  const lateLease = pendingReservation.lease
  await setRows([B, C])
  await settleReadyGuests()
  const raceB = frame(B.id)
  check('deleting a pending host removes its wrapper before its lease arrives', wrapper(A.id) === null && !releases.includes(lateLease))
  check('fallback host opens normally while the obsolete acquisition is pending', raceB !== null && shown(wrapper(B.id)) && navigationCount(raceB) === 1)
  await act(async () => { deliverReservation() })
  check('late obsolete reservation is released once and never attached', releases.filter(lease => lease === lateLease).length === 1 && wrapper(A.id) === null && frame(B.id) === raceB && navigationCount(raceB) === 1)
  await unmountWorkspace()
  check('workspace disposal does not release an already-returned late lease twice', releases.filter(lease => lease === lateLease).length === 1 && acquisitions.slice(raceAcquisitionStart).every(row => releases.filter(lease => lease === row.lease).length === 1))

  console.log(`all ${checks} keepalive checks passed`)
} catch (error) {
  console.error(error?.stack ?? error)
  process.exitCode = 1
} finally {
  await unmountWorkspace()
  document.createElement = nativeCreateElement
  dom.window.setInterval = nativeSetInterval
  dom.window.clearInterval = nativeClearInterval
  dom.window.close()
  for (const [name, descriptor] of savedGlobals) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, name)
    else Object.defineProperty(globalThis, name, descriptor)
  }
}
