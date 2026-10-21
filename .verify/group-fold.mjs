/**
 * Parent「远程」group-fold regression tests.
 *
 * Mount the actual apply()/RemoteIcon and fake the shell's native row buttons.
 * Assertions cover event ownership, persistence, CSS selector matching and
 * retained slot identities. jsdom selector matching is NOT a layout/Electron
 * accessibility-tree claim. No network, SSH, services, sleeps or polling.
 *
 * Usage: node .verify/group-fold.mjs [optional-dsh-checkout]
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
const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', {
  url: 'http://127.0.0.1:3080/',
  pretendToBeVisual: true,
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
// apply() starts a fleet read, but this test controls the store directly. Leave
// the read pending (no I/O/handles) instead of allowing it to replace fixtures.
globalThis.fetch = () => new Promise(() => {})
const { document } = dom.window
const nativeSetInterval = dom.window.setInterval
const nativeClearInterval = dom.window.clearInterval
dom.window.setInterval = () => 0
dom.window.clearInterval = () => {}
const reactDomRequire = createRequire(resolveDep('react-dom', 'react-dom@'))
const { createRoot } = reactDomRequire('react-dom/client')
const { renderToStaticMarkup } = reactDomRequire('react-dom/server')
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
const api = freshFactory()
assert.equal(typeof api.isRemoteGroupCollapsed, 'function')
assert.equal(typeof api.setRemoteGroupCollapsed, 'function')
const STORAGE_KEY = 'dsh-remote-ssh:group-collapsed'
const TOGGLE = '[data-dsh-remote-group-toggle]'
const HOST = 'group-fold-host'
const W1 = `remote-ssh:w:${HOST}:w1`
const W2 = `remote-ssh:w:${HOST}:w2`
const SESSION = `remote-ssh:s:${HOST}:s1`
const hosts = [{
  id: HOST, name: 'Group fold host', url: 'http://127.0.0.1:3101',
  reachable: true, peer: true, waiting: 1, running: 1, unread: 0,
  detail: {
    workspaces: [
      { id: 'w1', title: 'Already expanded', path: '/workspace/one', sessions: [
        { id: 's1', title: 'Active remote session', running: false, pending: 'question', ageMs: 1 },
        { id: 's2', title: 'Second session', running: true, ageMs: 1 },
      ] },
      { id: 'w2', title: 'Already folded', path: '/workspace/two', sessions: [
        { id: 's3', title: 'Hidden by workspace', running: false, ageMs: 1 },
      ] },
    ],
    ungrouped: [],
  },
}]
const entries = []
const effects = []
const injections = []
const disposedEntries = []
let selectedPanel = SESSION
let shellClicks = 0
let shellKeys = 0
const context = {
  slots: {
    inject(_name, callback) {
      const dispose = callback()
      const release = typeof dispose === 'function' ? dispose : () => {}
      injections.push(release)
      return release
    },
    register(options, component) {
      const entry = { options, component }
      entries.push(entry)
      return () => {
        const at = entries.indexOf(entry)
        if (at !== -1) {
          entries.splice(at, 1)
          disposedEntries.push(entry)
        }
      }
    },
  },
  get(name) {
    if (name === 'layout') return { selectPanel: value => { selectedPanel = value } }
    return undefined
  },
  effect(callback, label) {
    const dispose = callback()
    effects.push({ label, dispose })
    return dispose
  },
}
let checks = 0
function check(label, condition, detail) {
  assert.ok(condition, `${label}${detail === undefined ? '' : ` -- ${detail}`}`)
  checks += 1
  console.log(`  ok   ${label}`)
}
function trackedSeats() {
  return entries.filter(entry => ['main', 'sidebar.panellist'].includes(entry.options.name))
}
function unchangedSeats(before) {
  const after = trackedSeats()
  return after.length === before.length && before.every((entry, index) => after[index] === entry)
}
function Shell() {
  React.useSyncExternalStore(api.statusStore.subscribe, api.statusStore.getSnapshot, api.statusStore.getSnapshot)
  const panels = entries.filter(entry => entry.options.name === 'sidebar.panellist')
    .slice().sort((a, b) => a.options.order - b.options.order)
  return React.createElement('div', { 'data-slot': 'sidebar' },
    React.createElement('div', { className: 'test_panelList' },
      panels.map(entry => React.createElement('button', {
        key: entry.options.id,
        type: 'button',
        className: 'test_panelRow',
        'data-test-panel': entry.options.id,
        onClick: () => { selectedPanel = entry.options.id },
      },
      // Mirror the Desktop shell: the glyph wrapper starts aria-hidden. The
      // plugin must narrowly expose its focusable action, not every glyph.
      React.createElement('span', { className: 'test_panelGlyph', 'aria-hidden': true },
        React.createElement(entry.component, { size: 16 })),
      React.createElement('span', { className: 'test_panelTitle' }, entry.options.label))),
      React.createElement('button', { type: 'button', className: 'test_panelRow', 'data-other-panel': '' },
        React.createElement('span', { 'data-other-plugin': '' }), 'Other plugin')),
    React.createElement('div', { className: 'test_localWorkspaceList' },
      React.createElement('button', { type: 'button', className: 'test_panelRow', 'data-local-workspace': '' }, 'Local workspace')))
}
const root = createRoot(document.getElementById('app'))
const toggle = () => document.querySelector(TOGGLE)
const parentRow = () => document.querySelector('[data-test-panel="remote-ssh"]')
const fusedRows = () => Array.from(document.querySelectorAll('[data-test-panel]'))
  .filter(row => row.querySelector('[data-rs-row]') !== null)
const foldedSelector = '[data-slot="sidebar"] [class*="panelList"]:has([data-dsh-remote-group-toggle][aria-expanded="false"]) [class*="panelRow"]:has([data-rs-row])'
function matchingFoldedRows() { return Array.from(document.querySelectorAll(foldedSelector)) }
async function clickToggle() { await act(async () => { toggle().click() }) }
async function key(type, key, options = {}) {
  const event = new dom.window.KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...options })
  await act(async () => { toggle().dispatchEvent(event) })
  return event
}
let storageDescriptor
try {
  console.log('1. Default rendering, wide/rail layouts and shell glyph accessibility')
  check('default parent group is expanded', api.isRemoteGroupCollapsed() === false)
  const idle = freshFactory()
  const idleWide = renderToStaticMarkup(React.createElement(idle.RemoteIcon, { size: 16 }))
  const idleRail = renderToStaticMarkup(React.createElement(idle.RemoteIcon, { size: 18 }))
  check('idle wide parent still exposes the fold action', idleWide.includes('data-dsh-remote-group-toggle') && idleWide.includes('折叠') && !idleWide.includes('data-dsh-remote-badge'))
  check('compact rail does not render a trailing group action', !idleRail.includes('data-dsh-remote-group-toggle') && !idleRail.includes('display:contents'))
  await act(async () => {
    api.setWorkspaceExpanded(W1, true)
    api.setWorkspaceExpanded(W2, false)
    api.apply(context)
    api.statusStore.setHosts(hosts)
    root.render(React.createElement(Shell))
  })
  const row = parentRow()
  assert.ok(row)
  row.addEventListener('click', () => { shellClicks += 1 })
  row.addEventListener('keydown', () => { shellKeys += 1 })
  row.addEventListener('keyup', () => { shellKeys += 1 })
  check('real apply registers a parent fold action with keyboard semantics', toggle()?.getAttribute('role') === 'button' && toggle()?.tabIndex === 0 && toggle()?.getAttribute('aria-expanded') === 'true')
  check('badged parent keeps the fold action alongside its status', row.querySelector('[data-dsh-remote-badge]') !== null && toggle().textContent.includes('折叠'))
  check('focusable action is not hidden behind aria-hidden glyph ancestors', toggle().closest('[aria-hidden="true"]') === null)
  check('no invalid nested native button is introduced', row.querySelector('button') === null)
  check('initial workspace/session projections have all expected rows', fusedRows().length === 4 && Object.keys(api.statusStore.getSnapshot().rowsById).length === 4)
  check('expanded parent has no matches for the collapse-only selector', matchingFoldedRows().length === 0)
  const seam = document.querySelector('style[data-dsh-remote-ssh="sidebar-seam"]')?.textContent ?? ''
  check('installed style scopes collapse to plugin-marked fused rows', seam.includes(foldedSelector) && seam.includes('display:none'))

  console.log('2. Mouse group fold retains slots, row targets and workspace preferences')
  const seatsBefore = trackedSeats()
  const disposalsBefore = disposedEntries.length
  const rowIdsBefore = Object.keys(api.statusStore.getSnapshot().rowsById).sort().join(',')
  const groupPrefsBefore = dom.window.localStorage.getItem('dsh-remote-ssh:expanded')
  const nativeParent = row
  await clickToggle()
  check('mouse toggle collapses and changes its caption/aria state', api.isRemoteGroupCollapsed() === true && toggle().getAttribute('aria-expanded') === 'false' && toggle().textContent.includes('展开'))
  check('group preference persists under its own storage key', dom.window.localStorage.getItem(STORAGE_KEY) === '1')
  check('fold click is captured before the shell native selection handler', shellClicks === 0 && selectedPanel === SESSION)
  check('all parent/fused panellist and main seats retain exact identity', unchangedSeats(seatsBefore) && disposedEntries.length === disposalsBefore)
  check('active fused row target remains addressable while folded', Object.keys(api.statusStore.getSnapshot().rowsById).sort().join(',') === rowIdsBefore && api.statusStore.getSnapshot().rowsById[SESSION]?.sessionId === 's1')
  check('per-workspace expansion state and storage remain unchanged', api.isWorkspaceExpanded(W1) && !api.isWorkspaceExpanded(W2) && dom.window.localStorage.getItem('dsh-remote-ssh:expanded') === groupPrefsBefore)
  check('fold selector matches all and only fused row elements', matchingFoldedRows().length === 4 && matchingFoldedRows().every(node => fusedRows().includes(node)))
  check('parent, unrelated plugin and local workspace are never selector matches', !matchingFoldedRows().includes(parentRow()) && !document.querySelector('[data-other-panel]').matches(foldedSelector) && !document.querySelector('[data-local-workspace]').matches(foldedSelector))
  check('folded rows remain mounted rather than being deleted', fusedRows().length === 4 && parentRow() === nativeParent)
  // Re-run a fresh bundle factory to simulate a new client module lifecycle.
  const reloaded = freshFactory()
  check('a fresh module factory restores the group collapse preference', reloaded.isRemoteGroupCollapsed() === true)
  check('restoring group collapse does not reset workspace preferences', reloaded.isWorkspaceExpanded(W1) && !reloaded.isWorkspaceExpanded(W2))

  console.log('3. Status updates keep the list folded and preserve registrations')
  const polled = JSON.parse(JSON.stringify(hosts))
  polled[0].waiting = 2
  await act(async () => { api.statusStore.setHosts(polled) })
  check('new status data cannot implicitly expand the parent group', api.isRemoteGroupCollapsed() && toggle().getAttribute('aria-expanded') === 'false' && matchingFoldedRows().length === 4)
  check('status updates while folded keep all slot identities', unchangedSeats(seatsBefore) && disposedEntries.length === disposalsBefore)
  await act(async () => { api.statusStore.setFailed() })
  check('failed status reads also preserve folded projections and active target', api.isRemoteGroupCollapsed() && matchingFoldedRows().length === 4 && api.statusStore.getSnapshot().rowsById[SESSION]?.sessionId === 's1' && unchangedSeats(seatsBefore))
  await clickToggle()
  check('expanding restores the previous set of workspace/session rows', !api.isRemoteGroupCollapsed() && matchingFoldedRows().length === 0 && fusedRows().length === 4)
  check('expand persists without changing current panel or individual groups', dom.window.localStorage.getItem(STORAGE_KEY) === '0' && selectedPanel === SESSION && api.isWorkspaceExpanded(W1) && !api.isWorkspaceExpanded(W2))
  check('fold/expand never disposes any retained main/panellist entry', unchangedSeats(seatsBefore) && disposedEntries.length === disposalsBefore)

  console.log('4. Keyboard activation belongs only to the trailing action')
  const enter = await key('keydown', 'Enter')
  check('Enter toggles once and suppresses the parent default action', enter.defaultPrevented && api.isRemoteGroupCollapsed() && selectedPanel === SESSION && shellKeys === 0)
  const enterRepeat = await key('keydown', 'Enter', { repeat: true })
  check('held Enter is prevented without repeated toggles', enterRepeat.defaultPrevented && api.isRemoteGroupCollapsed())
  const enterUp = await key('keyup', 'Enter')
  check('Enter keyup is prevented and cannot trigger a second toggle', enterUp.defaultPrevented && api.isRemoteGroupCollapsed() && shellKeys === 0)
  const space = await key('keydown', ' ', { code: 'Space' })
  check('Space toggles once and is consumed before the shell row', space.defaultPrevented && !api.isRemoteGroupCollapsed() && shellKeys === 0 && selectedPanel === SESSION)
  const spaceRepeat = await key('keydown', ' ', { code: 'Space', repeat: true })
  check('held Space does not toggle repeatedly', spaceRepeat.defaultPrevented && !api.isRemoteGroupCollapsed())
  const spaceUp = await key('keyup', ' ', { code: 'Space' })
  check('Space keyup is consumed without toggling or shell activation', spaceUp.defaultPrevented && !api.isRemoteGroupCollapsed() && shellKeys === 0 && shellClicks === 0)
  const unrelated = await key('keydown', 'Escape')
  check('unrelated keys are not hijacked by the group action', !unrelated.defaultPrevented)
  // Capture routing must also recognise an icon/text descendant inside action.
  const inner = document.createElement('span')
  inner.textContent = 'child'
  toggle().appendChild(inner)
  await act(async () => { inner.click() })
  check('a click on a toggle descendant still folds without selecting its parent', api.isRemoteGroupCollapsed() && selectedPanel === SESSION && shellClicks === 0)
  await act(async () => { parentRow().querySelector('[class*="panelTitle"]').click() })
  check('ordinary parent label clicks still open the Remote panel', selectedPanel === 'remote-ssh' && shellClicks === 1)

  console.log('5. Denied localStorage degrades to in-memory group state')
  storageDescriptor = Object.getOwnPropertyDescriptor(dom.window, 'localStorage')
  Object.defineProperty(dom.window, 'localStorage', {
    configurable: true,
    value: { getItem() { throw new Error('storage denied') }, setItem() { throw new Error('storage denied') } },
  })
  const privateApi = freshFactory()
  check('denied storage defaults to expanded without throwing', privateApi.isRemoteGroupCollapsed() === false)
  privateApi.setRemoteGroupCollapsed(true)
  check('denied storage still permits in-memory collapse', privateApi.isRemoteGroupCollapsed() === true)
  privateApi.setRemoteGroupCollapsed(false)
  check('denied storage still permits in-memory expansion', privateApi.isRemoteGroupCollapsed() === false)
  Object.defineProperty(dom.window, 'localStorage', storageDescriptor)
  storageDescriptor = undefined
  const persistedAgain = freshFactory()
  check('private-mode fallback never overwrites the original persisted preference', persistedAgain.isRemoteGroupCollapsed() === true)
  check('keyboard/mouse interactions did not change per-workspace state', api.isWorkspaceExpanded(W1) && !api.isWorkspaceExpanded(W2) && dom.window.localStorage.getItem('dsh-remote-ssh:expanded') === groupPrefsBefore)

  console.log(`all ${checks} parent group-fold checks passed`)
} catch (error) {
  console.error(error?.stack ?? error)
  process.exitCode = 1
} finally {
  if (storageDescriptor !== undefined) Object.defineProperty(dom.window, 'localStorage', storageDescriptor)
  await act(async () => { root.unmount() })
  for (const entry of effects.slice().reverse()) if (typeof entry.dispose === 'function') entry.dispose()
  for (const dispose of injections.slice().reverse()) dispose()
  dom.window.setInterval = nativeSetInterval
  dom.window.clearInterval = nativeClearInterval
  dom.window.close()
  for (const [name, descriptor] of savedGlobals) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, name)
    else Object.defineProperty(globalThis, name, descriptor)
  }
}
