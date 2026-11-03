/**
 * Client-half smoke test.
 *
 * Runs `lib/client.js` the way the browser's module system does — through a
 * stubbed `window.__ModuleLoader__` — then checks the exposed plugin contract,
 * drives `apply` against a fake `ctx.slots`, renders every registered component
 * with real React, and finally mounts the panel in jsdom to click the ⚙ toggle
 * for real.
 *
 * Not shipped (`files` in package.json omits this directory).
 *
 * Usage:
 *   npm install && npm test
 *
 * Developing inside a DSH checkout instead, pass its root to borrow the React,
 * react-dom, and jsdom already in the workspace store:
 *   node .verify/client-smoke.mjs /path/to/deepseek-harness
 */

const { createRequire } = await import('node:module')
const { pathToFileURL } = await import('node:url')
const { join } = await import('node:path')
const { existsSync, readdirSync } = await import('node:fs')

const checkout = process.argv[2] ?? process.env.DSH_CHECKOUT

/** First entry of a pnpm store directory matching a package prefix. */
function storeEntry(root, prefix) {
  const dir = join(root, 'node_modules/.pnpm')
  if (!existsSync(dir)) return undefined
  const hit = readdirSync(dir).find(name => name.startsWith(prefix))
  return hit === undefined ? undefined : join(dir, hit, 'node_modules')
}

/**
 * Resolve one dependency from either this repo's own install or, when a DSH
 * checkout was named, that checkout's pnpm store (pnpm does not hoist, so the
 * store needs an explicit hop).
 * @param spec - bare package specifier.
 * @param prefix - pnpm store directory prefix to try second.
 * @returns the absolute path of the resolved entry point.
 */
function resolveDep(spec, prefix) {
  try {
    return createRequire(join(process.cwd(), 'package.json')).resolve(spec)
  } catch (error) { /* fall through to the checkout store */ }
  const store = checkout === undefined ? undefined : storeEntry(checkout, prefix)
  if (store !== undefined) {
    try {
      return createRequire(join(store, 'package.json')).resolve(spec)
    } catch (error) { /* fall through to the message below */ }
  }
  console.error(
    `cannot resolve "${spec}".\n`
    + 'Run `npm install` here, or pass a DSH checkout root as the first argument'
    + ' (or via DSH_CHECKOUT) to borrow its pnpm store.',
  )
  process.exit(2)
}

const React = createRequire(resolveDep('react', 'react@'))('react')
const ReactDOMServer = createRequire(resolveDep('react-dom', 'react-dom@'))('react-dom/server')

const failures = []
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failures.push(label)
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -- ${detail}`}`)
  }
}

// ── 1. Load the bundle through a stubbed loader facade ──────────────────────
const registrations = []
const fakeStorage = new Map()
globalThis.window = {
  __ModuleLoader__: { load: registration => registrations.push(registration) },
  // The status poller starts one interval in `apply`; a no-op keeps the module
  // loader stub sufficient. The store persists "last seen" stamps here.
  setInterval: () => 0,
  clearInterval: () => {},
  localStorage: {
    getItem: key => (fakeStorage.has(key) ? fakeStorage.get(key) : null),
    setItem: (key, value) => { fakeStorage.set(key, String(value)) },
    removeItem: key => { fakeStorage.delete(key) },
  },
}

console.log('1. bundle registration')
await import(pathToFileURL(join(process.cwd(), 'lib/client.js')).href)
check('exactly one __ModuleLoader__.load call', registrations.length === 1, `got ${registrations.length}`)
const registration = registrations[0]
check('id is the package name', registration?.id === 'dsh-remote-ssh', String(registration?.id))
check('factory is a function', typeof registration?.factory === 'function')

// ── 2. Materialize exports with the platform-singleton require ──────────────
console.log('2. materialized exports')
const requireFromTable = spec => {
  if (spec === 'react') return React
  throw new Error(`unexpected require from the client bundle: ${spec}`)
}
const exported = registration.factory(requireFromTable)
check('exports.apply is a function', typeof exported.apply === 'function')
check('exports.inject is ["slots"]', JSON.stringify(exported.inject) === '["slots"]', JSON.stringify(exported.inject))
check('exports.RemoteWorkspace is a function', typeof exported.RemoteWorkspace === 'function')

// ── 3. apply() must claim the three official seats ──────────────────────────
console.log('3. slot registrations')
const injected = new Map()
const registered = []
const effects = []
const injectedStyles = []
let layoutSelection

// Minimal DOM: enough for the stylesheet installer, and it records what was
// injected so the selector can be asserted rather than assumed.
globalThis.document = {
  createElement(tag) {
    return {
      tagName: String(tag).toUpperCase(),
      attributes: {},
      textContent: '',
      setAttribute(name, value) { this.attributes[name] = value },
      remove() {
        const at = injectedStyles.indexOf(this)
        if (at !== -1) injectedStyles.splice(at, 1)
      },
    }
  },
  head: { appendChild(element) { injectedStyles.push(element) } },
}

const ctx = {
  slots: {
    inject(name, callback) {
      injected.set(name, callback)
      // The real slots service invokes the callback when the seat is live
      // (official packages inject the same seat repeatedly), and the
      // callback's return value is that injection's disposer.
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(options, component) {
      const entry = { options, component }
      registered.push(entry)
      // The real register's disposer removes the entry from the seat; the
      // diffing assertions below depend on that exact semantics.
      return () => {
        const at = registered.indexOf(entry)
        if (at !== -1) registered.splice(at, 1)
      }
    },
  },
  get(name) {
    if (name !== 'layout') return undefined
    return { selectPanel: panelId => { layoutSelection = panelId } }
  },
  effect(callback, label) {
    const dispose = callback()
    effects.push({ label, dispose })
    return dispose
  },
}
exported.apply(ctx)

check('apply installs exactly two stylesheets (the sidebar seam, the dot chase)',
  injectedStyles.length === 2, String(injectedStyles.length))
const sidebarCss = injectedStyles[0]?.textContent ?? ''
check('stylesheet raises the panel list above New Session',
  sidebarCss.includes('[class*="panelList"]{order:-1}'), sidebarCss)
// The shell's macOS window strip carries the traffic lights; reordering the
// brand above New Session must not sink that strip below the brand, or the
// brand lands under the window buttons.
const seamOrderOf = name => {
  const hit = new RegExp('\\[class\\*="' + name + '"\\]\\{order:(-?\\d+)').exec(sidebarCss)
  return hit === null ? Number.NaN : Number(hit[1])
}
check('the seam keeps the window strip ahead of the brand and the fused rows',
  seamOrderOf('topStrip') < seamOrderOf('logoRow') && seamOrderOf('logoRow') < seamOrderOf('panelList'),
  `${seamOrderOf('topStrip')},${seamOrderOf('logoRow')},${seamOrderOf('panelList')}`)
check('stylesheet is scoped to the sidebar anchor only',
  sidebarCss.split('}').filter(rule => rule !== '').every(rule => rule.startsWith('[data-slot="sidebar"]')), sidebarCss)
check('style tag is tagged for DOM inspection',
  injectedStyles[0]?.attributes['data-dsh-remote-ssh'] === 'sidebar-seam')
// The count cluster only reaches the row's trailing edge if the shell's glyph
// span stops being a box for our row: without this the chip is laid out in front
// of the label. `:has` on our own marker is what keeps other panels untouched.
// The marker is the GLYPH, not the badge: these rules must hold in every state,
// and `data-dsh-remote-badge` only exists while there is something to report.
check('the seam dissolves the shell glyph span for this row only',
  sidebarCss.includes('[class*="panelGlyph"]:has([data-dsh-remote-glyph]){display:contents}'), sidebarCss)
// Dissolving the glyph makes the cluster a flex item of the row, but it is still
// laid out BEFORE the shell's label, so its `margin-left: auto` eats the free
// space and carries the LABEL off to the trailing edge (measured against the
// real stylesheets: label at 188px in a 248px row instead of 32px, cluster 44px
// from the trailing edge). `order` is what restores every other row's shape:
// `[glyph][label] ······ [chips]`.
check('the seam orders the count cluster after the shell label',
  sidebarCss.includes('[data-dsh-remote-cluster]{order:1}'), sidebarCss)
// Insurance for the rail dot: its wrapper is only a box because RemoteIcon
// reads the shell's 16/18 size prop. Without a containing block on the row, a
// dot that ever lost that wrapper would resolve against the viewport and paint
// at the top-right of the page.
check('the row is a containing block for the corner dot',
  sidebarCss.includes('[class*="panelRow"]:has([data-dsh-remote-glyph]){position:relative}'), sidebarCss)
// The one rule here that types text this plugin does not own: the seat has no
// label slot, so the shell renders the row's name as body copy. Family, size and
// weight — named family (not inherited by luck), the sidebar's own row-label
// size, and the weight the seat's siblings use (New Session 500, brand 600).
const labelRule = sidebarCss.split('}').find(rule => rule.includes('panelTitle'))
check('the seam types the shell label it does not own',
  typeof labelRule === 'string'
  && labelRule.includes('font-family:var(--dsw-font-family')
  && labelRule.includes('font-size:14px')
  && labelRule.includes('font-weight:500'), String(labelRule))
check('...and types no other label, and nothing else on that label',
  labelRule !== undefined && !/\bcolor\s*:|\bletter-spacing\s*:|\bline-height\s*:|\bfont-style\s*:/u.test(labelRule),
  String(labelRule))
check('the label rule is scoped to rows that carry our glyph',
  sidebarCss.includes(':has([data-dsh-remote-glyph]) [class*="panelTitle"]'), sidebarCss)
// The panel list does not scroll on its own and the workspace region below it
// is flex:1, so unbounded fused rows would push the workspace list out of the
// column: the cap + internal scroll decouples the region from the row count.
check('the seam caps the panel list with its own scroll',
  sidebarCss.includes('[class*="panelList"]{max-height:min(46vh,440px)')
    && sidebarCss.includes('overscroll-behavior:contain'), sidebarCss)
// In the collapsed rail a fused row is a bare 36px icon — a handful of peers
// would stack a dozen of them. The state already rides the rail badge on the
// parent row, so the fused rows hide there.
check('the seam hides every fused row in the collapsed rail',
  sidebarCss.includes('[class*="collapsed"] [class*="panelRow"]:has([data-rs-row]){display:none}'), sidebarCss)
// Session rows compress below the shell's 36px row: they are second-level
// entries, and 36px each is what starved the workspace region before.
check('session rows compress below the shell row height',
  sidebarCss.includes('[data-rs-row="session"]){min-height:26px'), sidebarCss)
check('the workspace glyph dissolves into the row flex line, like the parent\'s',
  sidebarCss.includes('[class*="panelGlyph"]:has([data-rs-row="workspace"]){display:contents}'), sidebarCss)
check('the effect is labelled', effects.some(entry => String(entry.label).includes('styles')))

// The running dot animates through a keyframe, and React inline styles cannot
// carry one, so the rule has to ship in its own document-wide stylesheet.
const dotCss = injectedStyles[1]?.textContent ?? ''
check('the dot stylesheet is tagged separately from the sidebar rule',
  injectedStyles[1]?.attributes['data-dsh-remote-ssh'] === 'status-dot')
check('the dot stylesheet carries the chase keyframes',
  dotCss.includes('@keyframes dsh-remote-ssh-chase'), dotCss)
check('the chase holds four discrete brightness steps, as the sidebar does',
  dotCss.includes('0%,12.4%{opacity:1}') && dotCss.includes('12.5%,24.9%{opacity:.6}')
  && dotCss.includes('25%,37.4%{opacity:.35}') && dotCss.includes('37.5%,100%{opacity:.15}'), dotCss)
check('the animated class is namespaced, not a bare generic name',
  dotCss.includes('.dsh-remote-ssh-cell{'), dotCss)

check('injects sidebar.panellist', injected.has('sidebar.panellist'))
check('injects main (required for the rail pair check)', injected.has('main'))
check('injects shell.overlay (the takeover layer)', injected.has('shell.overlay'))

const rail = registered.find(row => row.options.name === 'sidebar.panellist')
const main = registered.find(row => row.options.name === 'main')
const overlay = registered.find(row => row.options.name === 'shell.overlay')
check('registered exactly three slots', registered.length === 3, `got ${registered.length}`)
check('rail row id is "remote-ssh"', rail?.options.id === 'remote-ssh', String(rail?.options.id))
check('rail row carries a label', typeof rail?.options.label === 'string' && rail.options.label !== '')
check('main key === rail id', main?.options.key === rail?.options.id,
  `key=${String(main?.options.key)} id=${String(rail?.options.id)}`)
check('overlay id === rail id', overlay?.options.id === rail?.options.id,
  `id=${String(overlay?.options.id)}`)

// ── 4. Render every component with real React ───────────────────────────────
console.log('4. React rendering')
const iconHtml = ReactDOMServer.renderToStaticMarkup(
  React.createElement(rail.component, { size: 16, active: true }),
)
// The wide row now also carries its group-fold action; the globe need not be
// the root node, but must remain the plugin-marked SVG inside that fragment.
check('rail icon renders its marked globe <svg>', /<svg\b[^>]*data-dsh-remote-glyph=""/u.test(iconHtml), iconHtml.slice(0, 160))
check('rail icon renders no text label', !/>[^<]*远程/u.test(iconHtml), iconHtml)
check('no session-state badge while nothing is known', !iconHtml.includes('data-dsh-remote-badge'), iconHtml.slice(0, 80))
// ...but the row marker is on the glyph in EVERY state, which is what lets the
// seam style the row's label whether or not there is anything to report. Without
// the badge the glyph used to be the only thing this seat could key on.
check('the glyph carries the row marker even with no badge',
  iconHtml.includes('data-dsh-remote-glyph'), iconHtml.slice(0, 120))

// ── 4b. Session-state badge ─────────────────────────────────────────────────
console.log('')
console.log('4b. session-state badge')
const render = element => ReactDOMServer.renderToStaticMarkup(element)

check('statusBadge renders nothing for an all-zero aggregate',
  exported.statusBadge({ running: 0, unread: 0, unreachable: 0 }, false) === null)
check('statusBadge omits the unreachable row when the local route failed (-1)',
  exported.statusBadge({ running: 0, unread: 0, unreachable: -1 }, false) === null)

const wide = render(exported.statusBadge({ running: 1, unread: 2, unreachable: 0 }, false))
check('wide badge shows a count per state', wide.includes('>1<') && wide.includes('>2<'), wide)
check('wide badge uses the running token for the blue dot', wide.includes('--dsw-static-deepseek-450'), wide)
check('wide badge uses the success token for the green dot', wide.includes('--dsw-alias-state-success-primary'), wide)
check('the green count is labelled as activity, not as idle sessions',
  wide.includes('上次查看后有活动'), wide)
// The reported defect: the label read `远程` AFTER the count, because the badge
// was laid out inside the glyph box, ahead of the shell's label span. The
// cluster is now a flex item of the row pushed to the trailing edge — the seat
// the session rows give their time stamp — so the label keeps the shell's own
// 8px rhythm and every row's text starts on the same column.
check('the count cluster is pinned to the row trailing edge, not left of the label',
  wide.includes('margin-left:auto'), wide.slice(0, 200))
check('each count is a pill in the state color, tinted from that same color',
  (wide.match(/border-radius:999px/gu) ?? []).length === 2
  && wide.includes('color-mix(in srgb, var(--dsw-static-deepseek-450, #4d6bfe) 16%, transparent)'), wide)
check('the count is readable as a number, not a bare dot',
  wide.includes('font-variant-numeric:tabular-nums'), wide)
// Type is chosen, not inherited: the count is a QUANTITY, so it rides the UI
// stack the way the design system's own numeric pills do (`font: inherit` +
// tabular figures). The code stack is for identifiers and payloads, which in
// this plugin are the host URL and the token — never the count.
check('the count chip names the UI stack, not the code stack',
  wide.includes('--dsw-font-family') && !wide.includes('--ds-font-family-code'), wide.slice(0, 300))
check('the chip geometry is the shipped capsule spec, not invented numbers',
  wide.includes('padding:1px 8px') && wide.includes('font-size:11px')
  && wide.includes('line-height:17px') && wide.includes('font-weight:500'), wide)

const compact = render(exported.statusBadge({ running: 1, unread: 2, unreachable: 0 }, true))
check('rail badge drops the counts',
  !compact.includes('>1<') && !compact.includes('>2<'), compact)
check('rail badge takes the running color when anything is running',
  compact.includes('--dsw-static-deepseek-450'), compact)
// "Running" is the one state that animates, and it must be the sidebar's own
// eight-cell chase rather than a second, lookalike spinner.
check('rail badge animates the running state with the sidebar chase',
  compact.startsWith('<svg') && compact.includes('shape-rendering="crispEdges"'), compact.slice(0, 120))
check('the chase draws the eight outer cells clockwise from the top-left',
  (compact.match(/<rect /gu) ?? []).length === 8
  && compact.includes('x="0" y="0"') && compact.includes('x="8" y="8"'), compact.slice(0, 200))
check('every cell is phased a step apart so the chase runs from mount',
  compact.includes('animation-delay:-1000ms') && compact.includes('animation-delay:-125ms'), compact.slice(-260))
check('every cell carries the namespaced animation class',
  (compact.match(/class="dsh-remote-ssh-cell"/gu) ?? []).length === 8)
const compactUnread = render(exported.statusBadge({ running: 0, unread: 3, unreachable: 0 }, true))
check('rail badge falls back to the done color when there is unread activity',
  compactUnread.includes('--dsw-alias-state-success-primary'), compactUnread)
// The 36px rail cell has no label and no room for one, so the dot must HANG on
// the glyph's corner instead of sitting beside it: in flow it would push the
// glyph off the cell's center, which is what the rail looked like before.
check('the rail dot is hung on the glyph corner, out of flow',
  compactUnread.includes('position:absolute') && compactUnread.includes('top:-4px')
  && compactUnread.includes('right:-4px'), compactUnread)
check('the rail dot carries a ring in the sidebar fill so it reads as a notch',
  compactUnread.includes('box-shadow:0 0 0 2px var(--dsw-specific-sidebar-fill'), compactUnread)
// Only "running" animates: a still dot is a halo plus a 6/10-scale core.
check('a non-running state is a still halo-plus-core dot, not the chase',
  compactUnread.includes('border-radius:50%') && !compactUnread.includes('<svg'), compactUnread)
check('the still dot is layered the way the sidebar draws it',
  // Three, not two: the halo and the 6/10 core, plus the outer box, which needs
  // the radius itself for the rail dot's ring to come out round.
  (compactUnread.match(/border-radius:50%/gu) ?? []).length === 3
  && compactUnread.includes('opacity:0.1'), compactUnread)

// The unread verdict must be a DURATION comparison only. This deployment's peer
// clock runs ~3 s ahead, which an absolute-timestamp comparison would turn into
// "activity arrived after you looked" for updates that landed just before.
check('activity newer than the last look counts as unread',
  exported.isUnreadSession({ running: false, ageMs: 1000 }, 5000) === true)
check('activity older than the last look counts as seen',
  exported.isUnreadSession({ running: false, ageMs: 9000 }, 5000) === false)
check('viewing right now (elapsed 0) makes everything seen',
  exported.isUnreadSession({ running: false, ageMs: 0 }, 0) === false)
check('a running session is never counted as unread',
  exported.isUnreadSession({ running: true, ageMs: 1 }, 5000) === false)
check('the peer payload carries a duration, not a timestamp',
  exported.isUnreadSession({ running: false, ageMs: 1 }, 5000) === true
  && exported.isUnreadSession({ running: false, updatedAt: 1 }, 5000) === false)

// ── 4d. One session, one unread ─────────────────────────────────────────────
// Reported: a remote session finished and the green dot showed **2**. The reader
// used to add its own completion count to the per-session prompt count, so a
// session that was prompted and then finished scored twice — and the clamp that
// was supposed to absorb that only bounded the total by the peer's session
// count, which on a two-session peer is exactly the wrong number.
//
// The fix is structural: `completedAgeMs` rides the SAME row as `ageMs`, and a
// row is unread or not. Two signals on one session cannot add up to two.
console.log('')
console.log('4d. one session, one unread')

check('a finish reported on the row makes it unread',
  exported.isUnreadSession({ running: false, ageMs: 600000, completedAgeMs: 1000 }, 30000) === true)
check('...even though the prompt age alone predates the last look',
  exported.isUnreadSession({ running: false, ageMs: 600000 }, 30000) === false)
check('a prompt and a finish on ONE session is still one session',
  exported.isUnreadSession({ running: false, ageMs: 500, completedAgeMs: 1000 }, 30000) === true
  && exported.activityAgeMs({ running: false, ageMs: 500, completedAgeMs: 1000 }) === 500)
check('the smaller of the two durations is the one reported',
  exported.activityAgeMs({ ageMs: 9000, completedAgeMs: 100 }) === 100
  && exported.activityAgeMs({ ageMs: 100, completedAgeMs: 9000 }) === 100)
check('a row with only the older durations is not unread',
  exported.isUnreadSession({ running: false, ageMs: 900000, completedAgeMs: 800000 }, 30000) === false)
check('a row with no durations at all is not unread',
  exported.isUnreadSession({ running: false }, 30000) === false
  && exported.activityAgeMs({ running: false }) === Infinity)
check('a peer older than v5 still reports prompt activity',
  exported.isUnreadSession({ running: false, ageMs: 1000 }, 30000) === true)

// End to end through readPeer: a v5 peer with one finished session must report
// ONE unread session, not two, no matter how the prompt and finish line up.
// The Host reads the peer (`/api/remote-ssh/peers/status`), so each case feeds
// the aggregate the same shape that route returns.
const peerRow = { id: 'h9', name: 'mengshan', url: 'http://127.0.0.1:3099' }
const hostRead = body => ({ ok: true, status: 200, body })

let peerBody = {
  version: 5, available: true,
  sessions: [{ running: false, ageMs: 400000, completedAgeMs: 2000 }, { running: false, ageMs: 900000 }],
}
const reported = await exported.readPeer(peerRow, 30000, hostRead(peerBody))
check('a host with one finished session reports one unread session',
  reported.unread === 1, JSON.stringify(reported))

peerBody = {
  version: 5, available: true,
  sessions: [{ running: false, ageMs: 400000, completedAgeMs: 2000 }, { running: true, ageMs: 100, completedAgeMs: 5 }],
}
const whileRunning = await exported.readPeer(peerRow, 30000, hostRead(peerBody))
check('a running session is counted as running even after a previous finish',
  whileRunning.running === 1 && whileRunning.unread === 1, JSON.stringify(whileRunning))

peerBody = {
  version: 5, available: true,
  sessions: [{ running: false, ageMs: 1000 }, { running: false, ageMs: 2000 }],
}
const twoIdle = await exported.readPeer(peerRow, 5000, hostRead(peerBody))
check('a session prompted while you were away is unread on its own',
  twoIdle.unread === 2 && twoIdle.running === 0, JSON.stringify(twoIdle))

// A peer that answers but cannot read its own sessions must not be presented as
// an idle one — that would be one more signal quietly lost.
peerBody = { version: 5, available: false, reason: 'no-session-controller' }
const mute = await exported.readPeer(peerRow, 30000, hostRead(peerBody))
check('a peer that cannot read its own state is reported as unreadable, not idle',
  mute.reachable === true && mute.peer === false && mute.unread === undefined,
  JSON.stringify(mute))

// A v4 peer has no completion field; it must not be mistaken for one.
peerBody = { version: 4, available: true, sessions: [{ running: false, ageMs: 400000 }] }
const legacy = await exported.readPeer(peerRow, 30000, hostRead(peerBody))
check('a v4 peer reports no completion it cannot know about',
  legacy.unread === 0 && legacy.peer === true, JSON.stringify(legacy))

// The Host distinguishes the two failures the page used to see: an answer that
// is not a peer payload (reachable, nothing to say) and no answer at all.
const refused = await exported.readPeer(peerRow, 30000, { ok: false, reachable: true, status: 403 })
check('a peer that answers 403 is reachable but no peer',
  refused.reachable === true && refused.peer === false, JSON.stringify(refused))
const dead = await exported.readPeer(peerRow, 30000, { ok: false, reachable: false, error: 'ECONNREFUSED' })
check('a peer that never answered is unreachable',
  dead.reachable === false && dead.peer === false, JSON.stringify(dead))
check('a missing Host result degrades to unreachable',
  (await exported.readPeer(peerRow, 30000, undefined)).reachable === false)

// ── 4e'. One same-origin read feeds every host ──────────────────────────────
// The reader must fold the Host's map back onto the registry order, and must
// survive a Host that reports nothing for a host it knows about.
const peersRouteCalls = []
globalThis.fetch = async (url, init) => {
  peersRouteCalls.push(String(url))
  return {
    ok: true, status: 200,
    json: async () => ({
      peers: {
        h9: hostRead({ version: 6, available: true, sessions: [{ running: true, ageMs: 5 }], detail: { workspaces: [], ungrouped: [] } }),
      },
    }),
  }
}
const foldedRows = await exported.readPeers([
  peerRow,
  { id: 'h10', name: 'silent', url: 'http://127.0.0.1:3098' },
])
check('readPeers reads the Host route once for every host',
  peersRouteCalls.length === 1 && peersRouteCalls[0].endsWith('/api/remote-ssh/peers/status'),
  JSON.stringify(peersRouteCalls))
check('readPeers keeps registry order', foldedRows.length === 2 && foldedRows[0].id === 'h9' && foldedRows[1].id === 'h10')
check('readPeers folds a v6 payload, detail included',
  foldedRows[0].peer === true && foldedRows[0].running === 1 && foldedRows[0].detail !== undefined,
  JSON.stringify(foldedRows[0]))
check('a host the Host omitted degrades to unreachable',
  foldedRows[1].reachable === false && foldedRows[1].peer === false, JSON.stringify(foldedRows[1]))

// ── 4c. The amber "waiting for you" state ───────────────────────────────────
// A peer session blocked on an approval, a question, or a plan review is the
// one state the operator must not miss, so it outranks every other color.
console.log('')
console.log('4c. waiting-for-you state')

check('every pending kind the remote can report is recognised',
  ["approval", "question", "plan-review"].every(kind => exported.isWaitingOnUser({ pending: kind })))
check('a session with no pending field is not waiting (v3 peers never send one)',
  exported.isWaitingOnUser({ running: true, ageMs: 5 }) === false)
check('an unknown pending kind is ignored rather than trusted',
  exported.isWaitingOnUser({ pending: "something-else" }) === false)
check('a malformed session row is not waiting',
  exported.isWaitingOnUser(null) === false && exported.isWaitingOnUser("approval") === false)

const waitingWide = render(exported.statusBadge({ waiting: 1, running: 2, unread: 3, unreachable: 0 }, false))
check('wide badge shows a count for the waiting state', waitingWide.includes('>1<'), waitingWide)
check('wide badge uses the amber token for the waiting dot',
  waitingWide.includes('--dsw-alias-state-warn-primary'), waitingWide)
check('the waiting count is labelled as a request to the operator',
  waitingWide.includes('等待你回答'), waitingWide)
check('waiting is rendered before running in the wide badge',
  waitingWide.indexOf('等待你回答') < waitingWide.indexOf('运行中'), waitingWide)

const waitingCompact = render(exported.statusBadge({ waiting: 1, running: 2, unread: 3, unreachable: 0 }, true))
check('rail badge takes the amber color when a session is waiting for you',
  waitingCompact.includes('--dsw-alias-state-warn-primary'), waitingCompact)
check('...as a still dot: waiting is an alarm, not an ongoing chase',
  !waitingCompact.includes('<svg') && waitingCompact.includes('border-radius:50%'), waitingCompact)
// The wide row pairs each state with its count, so the running one has to keep
// the chase there too.
check('wide badge animates its running dot as well',
  (wide.match(/<svg [^>]*crispEdges/gu) ?? []).length === 1, wide)
check('wide badge animates only its running dot, never the still states',
  (waitingWide.match(/<svg [^>]*crispEdges/gu) ?? []).length === 1, waitingWide.slice(0, 120))
check('...and the amber waiting dot stays a still halo-plus-core dot',
  waitingWide.includes('--dsw-alias-state-warn-primary')
  && (waitingWide.match(/border-radius:50%/gu) ?? []).length === 4, waitingWide)
const amberOverRed = render(exported.statusBadge({ waiting: 1, running: 0, unread: 0, unreachable: 4 }, true))
check('rail badge prefers amber over the unreachable color',
  amberOverRed.includes('--dsw-alias-state-warn-primary') && !amberOverRed.includes('--dsw-alias-state-error-primary'),
  amberOverRed)
check('a waiting count of zero renders no badge at all',
  exported.statusBadge({ waiting: 0, running: 0, unread: 0, unreachable: 0 }, false) === null)

const waitingTip = exported.statusTooltip(
  { waiting: 1, running: 0, unread: 0, unreachable: 0 },
  [{ id: 'h1', name: 'mengshan', reachable: true, peer: true, waiting: 1, running: 0, unread: 0 }],
)
check('the tooltip names the waiting state and its per-host breakdown',
  waitingTip.includes('等待你回答 1') && waitingTip.includes('mengshan：1 等待 / 0 运行 / 0 有活动'), waitingTip)
check('an idle remote still reports no new activity',
  exported.statusTooltip({ waiting: 0, running: 0, unread: 0, unreachable: 0 }, []) === '远程 · 无新活动')

// Driving the real store proves the glyph is wired to it, not just that the
// badge function renders.
exported.statusStore.set({
  totals: { waiting: 1, running: 1, unread: 2, unreachable: 0 },
  hosts: [{
    id: 'h1', name: 'mengshan', reachable: true, peer: true, waiting: 1, running: 1, unread: 2,
  }],
  failed: false,
})
const badgeHtml = render(React.createElement(rail.component, { size: 16, active: true }))
check('the rail glyph subscribes to the store', badgeHtml.includes('data-dsh-remote-badge'), badgeHtml.slice(0, 100))
// The wrapper has to dissolve in the WIDE row or the cluster never leaves the
// glyph box; it has to stay a box in the RAIL, because the corner dot is
// positioned against it. Same component, two layouts, opposite requirements.
check('the wide row dissolves the icon wrapper into the row flex line',
  badgeHtml.includes('display:contents'), badgeHtml.slice(0, 160))
const railHtml = render(React.createElement(rail.component, { size: 18, active: true }))
check('the rail keeps the icon wrapper as the corner dot\'s containing box',
  railHtml.includes('position:relative') && !railHtml.includes('display:contents'), railHtml.slice(0, 160))
// The glyph is the shipped `ic_ds_globe_outline_14` path data, inlined. A filled
// 14-viewBox extract, not the stroked globe that used to sit visibly lighter
// than the shell's own filled 16px glyphs.
check('the glyph is the shipped filled globe, not a hand-drawn stroke',
  badgeHtml.includes('viewBox="0 0 14 14"') && badgeHtml.includes('M7.00018 0.353516')
  && !badgeHtml.includes('stroke='), badgeHtml.slice(0, 200))
check('the glyph tooltip breaks the aggregate down per host',
  badgeHtml.includes('mengshan') && badgeHtml.includes('运行中 1'), badgeHtml)
check('the glyph carries the waiting state into the rail',
  badgeHtml.includes('等待你回答') && badgeHtml.includes('--dsw-alias-state-warn-primary'), badgeHtml)

// The regression the user hit: an "idle session" badge could never clear.
// Opening a host's view must drop its unread count on the spot, and leave the
// running count alone.
exported.statusStore.setViewing('h1')
const seenHtml = render(React.createElement(rail.component, { size: 16, active: true }))
check('opening a host view clears its unread count immediately',
  !seenHtml.includes('上次查看后有活动'), seenHtml)
check('...without disturbing the running count',
  seenHtml.includes('运行中') && seenHtml.includes('>1<'), seenHtml)
// Waiting is a live condition, not a notification: looking at the remote does
// not answer the question, so the amber dot must survive the visit.
check('...and without pretending a waiting session was answered',
  seenHtml.includes('等待你回答'), seenHtml)
check('a host that was just viewed is recorded as seen',
  Number(globalThis.window.localStorage.getItem('dsh-remote-ssh:last-seen:h1')) > 0)

exported.statusStore.setViewing(null)
exported.statusStore.set({ totals: { waiting: 0, running: 0, unread: 0, unreachable: 0 }, hosts: [], failed: false })
const clearedHtml = render(React.createElement(rail.component, { size: 16, active: true }))
check('clearing the store removes the badge again', !clearedHtml.includes('data-dsh-remote-badge'))

const mainHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(main.component, {}))
check('main placeholder renders nothing', mainHtml === '', mainHtml)

const panelInfo = activePanelId => selector => selector({ activePanelId })
let exited = 0
const onExit = () => { exited += 1 }

const inactiveHtml = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, { usePanelInfo: panelInfo(null), onExit }),
)
check('workspace stays MOUNTED while the rail row is not selected',
  inactiveHtml.includes('data-dsh-remote-workspace'), inactiveHtml.slice(0, 120))
check('...but is hidden with display:none (that is what keeps the iframe alive)',
  /data-dsh-remote-workspace="[^"]*"[^>]*display:none/u.test(inactiveHtml))
check('hidden workspace is not marked active', !inactiveHtml.includes('data-active="true"'))

let activeHtml
try {
  activeHtml = ReactDOMServer.renderToStaticMarkup(
    React.createElement(exported.RemoteWorkspace, { usePanelInfo: panelInfo('remote-ssh'), onExit }),
  )
  check('workspace renders when selected', true)
} catch (error) {
  check('workspace renders when selected', false, String(error && error.message))
}
if (activeHtml !== undefined) {
  check('takeover covers the whole frame (absolute inset 0)',
    activeHtml.includes('position:absolute') && activeHtml.includes('inset:0'))
  check('visible workspace switches to display:flex',
    /data-dsh-remote-workspace="[^"]*"[^>]*display:flex/u.test(activeHtml))
  check('visible workspace is marked active', activeHtml.includes('data-active="true"'))
  check('bar keeps the way back', activeHtml.includes('返回本地 DSH'))
  check('bar keeps the add action', activeHtml.includes('＋ 添加'))
  check('bar keeps a settings toggle', activeHtml.includes('⚙'))
  check('bar renders a short status label, not the whole sentence',
    activeHtml.includes('未探测') && !activeHtml.includes('尚未探测该主机。</span>'))
  check('settings stay collapsed (no token field) while nothing needs pairing',
    !activeHtml.includes('粘贴远程 dsh web 打印的 token'))
  check('no iframe is created before a host exists', !activeHtml.includes('<iframe'))
  check('empty state shown with no hosts', activeHtml.includes('还没有配置远程 DSH'))
  check('takeover is flagged for DOM inspection', activeHtml.includes('data-dsh-remote-workspace'))
  // One declaration names the family for everything this plugin draws, so the
  // chrome cannot drift with wherever it happens to be mounted.
  check('the takeover names the UI stack once, for the whole bar',
    activeHtml.includes('--dsw-font-family')
    && /data-dsh-remote-workspace="[^"]*"[^>]*font-family/u.test(activeHtml), activeHtml.slice(0, 200))
}

// ── 4e. The fused sidebar rows (v6 peer detail) ─────────────────────────────
console.log('')
console.log('4e. fused sidebar rows')

const detailHosts = [{
  id: 'g1', name: 'GPU01', url: 'http://127.0.0.1:3100', reachable: true, peer: true,
  waiting: 0, running: 0, unread: 0,
  detail: {
    workspaces: [{
      id: 'w1', title: 'code-repo-all', path: '/home/e0438/code-repo-all',
      sessions: [
        { id: 's1', title: '修复登录', running: true, ageMs: 5000 },
        { id: 's2', title: 'review diff', running: false, ageMs: 999999 },
      ],
    }],
    ungrouped: [{
      cwd: '/tmp/misc',
      sessions: [{ id: 's3', title: '临时会话', running: false, ageMs: 999999 }],
    }],
  },
}]
// Workspaces FOLD their sessions: the sidebar's panel list does not scroll
// and the workspace region below it is flex:1, so row count is the resource
// here — a fold state rides localStorage and expansion lists them all.
const folded = exported.fusedRowsOf(detailHosts)
check('one workspace row per peer workspace, labelled "title @ host"',
  folded.rows.some(row => row.kind === 'workspace' && row.label === 'code-repo-all @ GPU01'),
  JSON.stringify(folded.rows.map(row => row.label)))
check('session rows are folded until their workspace is expanded',
  folded.rows.every(row => row.kind === 'workspace'),
  JSON.stringify(folded.rows.map(row => row.kind)))
check('ungrouped sessions become pseudo workspace rows named by their directory',
  folded.rows.some(row => row.kind === 'workspace' && row.title === 'misc' && row.label === 'misc @ GPU01'))

exported.setWorkspaceExpanded('remote-ssh:w:g1:w1')
const fused = exported.fusedRowsOf(detailHosts)
check('expanding a workspace registers its session rows with stable row ids',
  fused.rows.some(row => row.kind === 'session' && row.rowId === 'remote-ssh:s:g1:s1' && row.label === '修复登录'))
check('every row is addressable by id',
  fused.rowsById['remote-ssh:s:g1:s2'] !== undefined && fused.rowsById['remote-ssh:s:g1:s2'].sessionId === 's2')
check('rows keep their host binding for the takeover target',
  fused.rowsById['remote-ssh:s:g1:s1'].hostId === 'g1' && fused.rowsById['remote-ssh:w:g1:w1'].hostId === 'g1')

// An expanded workspace lists EVERY session — the seam CSS caps the panel list
// with its own scroll, so there is no per-group cap and no "more" row.
const bigWorkspace = {
  id: 'w9', title: 'big', path: '/p',
  sessions: Array.from({ length: 9 }, (_, index) => ({
    id: 'x' + String(index), title: 't' + String(index), running: false, ageMs: 999999,
  })),
}
const bigHosts = [{
  id: 'g2', name: 'H', url: 'http://127.0.0.1:3101', reachable: true, peer: true,
  waiting: 0, running: 0, unread: 0, detail: { workspaces: [bigWorkspace], ungrouped: [] },
}]
exported.setWorkspaceExpanded('remote-ssh:w:g2:w9')
const unfolded = exported.fusedRowsOf(bigHosts)
check('an expanded workspace lists every session, with no "more" row',
  unfolded.rows.filter(row => row.kind === 'session').length === 9
    && unfolded.rows.every(row => row.kind !== 'more'),
  String(unfolded.rows.filter(row => row.kind === 'session').length))
check('the fold state persists in localStorage',
  JSON.parse(globalThis.window.localStorage.getItem('dsh-remote-ssh:expanded'))
    .includes('remote-ssh:w:g2:w9'))
exported.setWorkspaceExpanded('remote-ssh:w:g2:w9', false)
check('collapsing hides the session rows again',
  exported.fusedRowsOf(bigHosts).rows.every(row => row.kind === 'workspace'))

// Unreachable or legacy peers contribute no rows — the fused sidebar is fed
// only by live v6 peer detail.
check('an unreachable peer contributes no fused rows',
  exported.fusedRowsOf([{ id: 'g3', name: 'dead', url: 'u', reachable: false, peer: false }]).rows.length === 0)
check('a reachable peer without detail (v3-v5) contributes no fused rows',
  exported.fusedRowsOf([{ id: 'g4', name: 'legacy', url: 'u', reachable: true, peer: true }]).rows.length === 0)

// A v6 payload through readPeer keeps the anonymous badge rows AND carries the
// detail through, so one read feeds both the badge and the fused sidebar.
const v6row = await exported.readPeer(peerRow, 30000, hostRead({
  version: 6, available: true,
  sessions: [{ running: true, ageMs: 5 }],
  detail: { workspaces: [], ungrouped: [] },
}))
check('a v6 peer keeps the anonymous badge rows', v6row.running === 1 && v6row.peer === true, JSON.stringify(v6row))
check('a v6 peer carries its workspace detail through', v6row.detail !== undefined, JSON.stringify(v6row))

// ── 4f. The peer-side deep link (?rs-open=) ─────────────────────────────────
console.log('')
console.log('4f. peer deep link (?rs-open=)')

// The stubbed window from section 1 has no location/history; the deep link
// reads both, and every case below needs them under control. The retry timer is
// captured instead of fired so a case can drive it by hand.
let replacedPaths = []
let retryCallbacks = []
globalThis.window.location = { search: '', pathname: '/' }
globalThis.window.history = { replaceState: (_a, _b, path) => { replacedPaths.push(String(path)) } }
globalThis.window.setTimeout = callback => { retryCallbacks.push(callback); return retryCallbacks.length }
globalThis.window.clearTimeout = () => {}
// The first scheduled callback is the retry; the one after it is the give-up
// deadline, so a case drives the retry alone unless it means to expire.
const runRetry = () => {
  const next = retryCallbacks.shift()
  if (next !== undefined) next()
}

let openedIds = []
// The peer reveals a session through the workspace service — the same call the
// remote's own sidebar session rows make — and throws while the session is not
// known to its session controller yet.
const workspaceService = (open = id => { openedIds.push(id) }) => ({ openSession: open })

exported.installDeepLink({ get: () => workspaceService() })
check('without ?rs-open the listener opens nothing', openedIds.length === 0)

globalThis.window.location = { search: '?rs-open=s9', pathname: '/x' }
openedIds = []
replacedPaths = []
retryCallbacks = []
exported.installDeepLink({ get: () => workspaceService() })
check('a listed session is revealed immediately',
  openedIds.length === 1 && openedIds[0] === 's9', JSON.stringify(openedIds))
check('...and the parameter is scrubbed from the URL', replacedPaths.length === 1 && replacedPaths[0] === '/x',
  JSON.stringify(replacedPaths))

// A session the remote has not listed yet throws; the listener must wait and
// try again rather than give up or scrub the parameter.
globalThis.window.location = { search: '?rs-open=s-later', pathname: '/' }
openedIds = []
replacedPaths = []
retryCallbacks = []
let ready = false
exported.installDeepLink({
  get: () => workspaceService(id => {
    if (!ready) throw new Error('unknown session')
    openedIds.push(id)
  }),
})
check('a session the remote cannot open yet is retried, not abandoned',
  openedIds.length === 0 && retryCallbacks.length > 0, JSON.stringify(retryCallbacks.length))
ready = true
runRetry()
check('...and is revealed once the remote can open it',
  openedIds.length === 1 && openedIds[0] === 's-later', JSON.stringify(openedIds))
check('...and only then is the parameter scrubbed',
  replacedPaths.length === 1 && replacedPaths[0] === '/', JSON.stringify(replacedPaths))

// A session id that never becomes openable must stop retrying at the window's
// end instead of polling forever.
globalThis.window.location = { search: '?rs-open=ghost', pathname: '/' }
retryCallbacks = []
const stopRetrying = exported.installDeepLink({
  get: () => workspaceService(() => { throw new Error('unknown session') }),
})
check('an unopenable session keeps retrying inside the window', retryCallbacks.length > 0)
stopRetrying()
const staleRetries = retryCallbacks
retryCallbacks = []
staleRetries.forEach(callback => callback())
check('...and a disposed listener schedules nothing more', retryCallbacks.length === 0,
  JSON.stringify(retryCallbacks.length))

globalThis.window.location = { search: '?rs-open=ghost', pathname: '/' }
openedIds = []
replacedPaths = []
exported.installDeepLink({ get: () => undefined })
check('a composition without the workspace service is a no-op', openedIds.length === 0)
check('...and leaves the URL alone', replacedPaths.length === 0)
globalThis.window.location = { search: '', pathname: '/' }

// ── 4g. Peer-role apply registers no slots ──────────────────────────────────
console.log('')
console.log('4g. peer role apply')

// A peer host is EMBEDDED by a controller: a rail row there would nest the
// feature inside itself, so the marker must gate every slot registration —
// and only the deep-link listener may register.
globalThis.window.__DSH_REMOTE_SSH_ROLE__ = 'peer'
const peerInjectedNames = []
const peerCtx = {
  slots: {
    inject(name) { peerInjectedNames.push(name); return () => {} },
    register() { return () => {} },
  },
  get: () => undefined,
  effect(callback) { callback(); return () => {} },
}
exported.apply(peerCtx)
check('peer role registers no sidebar/main/overlay slots', peerInjectedNames.length === 0,
  JSON.stringify(peerInjectedNames))
globalThis.window.__DSH_REMOTE_SSH_ROLE__ = undefined

// ── 4h. Fused-row slot registration (diffing against the store) ─────────────
console.log('')
console.log('4h. fused-row registration')

// The apply() effects from section 3 are still live, so driving the shared
// store exercises the real registration path: rows appear as panellist+main
// pairs, disappear when their peer data goes away, and re-register when a
// label or a position changes (the shell owns the label element and sorts the
// seat by order — never a remount of fully unchanged rows).
//
// The ORDER regression: a fold inserts rows in the MIDDLE of the list, so the
// workspace rows after it shift index. The first cut of the diff only compared
// labels, so those rows kept their stale order and TIED with the inserted
// session row — the reported screenshot: expanding `cima-all` mounted its
// session row BELOW the next workspace. Collapse, then expand, the middle
// group and demand the final seat order match the store's row order.
exported.setWorkspaceExpanded('remote-ssh:w:g1:w1', false)
exported.statusStore.setHosts(detailHosts)
check('a collapsed middle group registers only workspace rows',
  registered.filter(row => row.options.name === 'sidebar.panellist'
    && String(row.options.id).startsWith('remote-ssh:')).length === 2)
exported.setWorkspaceExpanded('remote-ssh:w:g1:w1')
exported.statusStore.setHosts(detailHosts)

const before = registered.length
exported.statusStore.setHosts(detailHosts)
const fusedPanelRows = registered.filter(row => row.options.name === 'sidebar.panellist'
  && String(row.options.id).startsWith('remote-ssh:'))
const fusedMainRows = registered.filter(row => row.options.name === 'main'
  && String(row.options.key).startsWith('remote-ssh:'))
check('every fused row registers a panellist entry with its label',
  fusedPanelRows.length === 4
  && fusedPanelRows.some(row => row.options.label === 'code-repo-all @ GPU01')
  && fusedPanelRows.some(row => row.options.label === '修复登录'),
  JSON.stringify(fusedPanelRows.map(row => row.options.label)))
check('every fused row registers its paired main key',
  fusedMainRows.length === 4
  && fusedPanelRows.every(row => fusedMainRows.some(main => main.options.key === row.options.id)))
check('the fused icons are functions reading their row', fusedPanelRows.every(row => typeof row.component === 'function'))

const expectedOrder = ['code-repo-all @ GPU01', '修复登录', 'review diff', 'misc @ GPU01']
const sortedRows = fusedPanelRows.slice().sort((a, b) => a.options.order - b.options.order)
check('a mid-list fold keeps the seat order in step with the store',
  JSON.stringify(sortedRows.map(row => row.options.label)) === JSON.stringify(expectedOrder)
    && new Set(sortedRows.map(row => row.options.order)).size === sortedRows.length,
  JSON.stringify(sortedRows.map(row => [row.options.label, row.options.order])))
check('a repeated setHosts with identical rows re-registers nothing',
  registered.length === before, `${registered.length} vs ${before}`)

// The workspace row's icon: the fold chevron plus the delegate's row id, with
// the folded session count carried to the row's trailing edge — and, like the
// session rows, no dot while nothing is happening. Marking the host seen first
// is what makes these fixture sessions "nothing happening": with a last-seen
// of 0, an old session legitimately reads as unread activity. (The refresh is
// the fixture's doing too: this hand-built host row already says unread: 0, so
// setViewing's early return skips the row re-derivation a real poll would do.)
exported.statusStore.setViewing('g1')
exported.statusStore.refresh()
const miscEntry = fusedPanelRows.find(row => row.options.label === 'misc @ GPU01')
const miscHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(miscEntry.component, { size: 16 }))
check('the workspace icon carries the fold marker and its row id',
  miscHtml.includes('data-rs-row="workspace"') && miscHtml.includes('data-rs-rowid="remote-ssh:w:g1:cwd-'), miscHtml.slice(0, 200))
check('the folded workspace shows its session count at the row edge',
  miscHtml.includes('1 个会话') && miscHtml.includes('margin-left:auto'), miscHtml.slice(0, 300))
check('an idle workspace renders a chevron but no dot',
  miscHtml.includes('<svg') && !miscHtml.includes('border-radius:50%'), miscHtml)
const idleSession = fusedPanelRows.find(row => row.options.label === 'review diff')
const idleSessionHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(idleSession.component, { size: 16 }))
check('an idle session row renders no dot at all',
  !idleSessionHtml.includes('border-radius:50%'), idleSessionHtml)
exported.statusStore.setViewing(null)

// A label change re-registers exactly that row's LIST entry. Its `main` seat
// stays registered: ui-layout subscribes to the `main` registry and resets
// `activePanelId` to the Conversation the moment a key it holds goes missing
// (`retainMainPanels`), so a dispose+register pair on the ACTIVE row's seat
// threw the operator out of the remote view — the reported "clicking a row
// below jumps back up to the local session".
const renamed = JSON.parse(JSON.stringify(detailHosts))
renamed[0].detail.workspaces[0].title = 'code-repo-all-v2'
const midCount = registered.length
const midMainRows = registered.filter(row => row.options.name === 'main'
  && String(row.options.key).startsWith('remote-ssh:'))
const midPanelRows = registered.filter(row => row.options.name === 'sidebar.panellist'
  && String(row.options.id).startsWith('remote-ssh:'))
exported.statusStore.setHosts(renamed)
const afterRename = registered.filter(row => row.options.name === 'sidebar.panellist'
  && String(row.options.id).startsWith('remote-ssh:'))
check('a renamed workspace re-registers under the new label',
  afterRename.some(row => row.options.label === 'code-repo-all-v2 @ GPU01')
  && !afterRename.some(row => row.options.label === 'code-repo-all @ GPU01'),
  JSON.stringify(afterRename.map(row => row.options.label)))
const afterMainRows = registered.filter(row => row.options.name === 'main'
  && String(row.options.key).startsWith('remote-ssh:'))
check('...without disposing or replacing a single main seat',
  afterMainRows.length === midMainRows.length
  && afterMainRows.every((row, index) => row === midMainRows[index]),
  `${afterMainRows.length} vs ${midMainRows.length}`)
check('...and remounting only the renamed row\'s list entry',
  afterRename.length === midPanelRows.length
  && afterRename.filter(row => !midPanelRows.includes(row)).length === 1
  && midPanelRows.filter(row => !afterRename.includes(row)).length === 1,
  `${afterRename.filter(row => !midPanelRows.includes(row)).length} new / ${midPanelRows.filter(row => !afterRename.includes(row)).length} gone`)

// A failed status read keeps the projections: blanking them would unregister
// every fused seat, and the layout resets the active panel when a seat it holds
// disappears — one failed poll would end a working remote view.
const beforeFailure = exported.statusStore.getSnapshot()
exported.statusStore.setFailed()
const afterFailure = exported.statusStore.getSnapshot()
check('a failed status read keeps the last rows and marks them stale',
  afterFailure.failed === true
  && afterFailure.rows.length === beforeFailure.rows.length
  && afterFailure.hosts === beforeFailure.hosts
  && afterFailure.totals === beforeFailure.totals,
  JSON.stringify({ failed: afterFailure.failed, rows: afterFailure.rows.length }))
check('...so a failure unregisters nothing either',
  registered.filter(row => row.options.name === 'main'
    && String(row.options.key).startsWith('remote-ssh:')).every(row => afterMainRows.includes(row))
  && registered.filter(row => row.options.name === 'sidebar.panellist'
    && String(row.options.id).startsWith('remote-ssh:')).every(row => afterRename.includes(row))
  && registered.length === midCount,
  `${registered.length} vs ${midCount}`)
exported.statusStore.setHosts(detailHosts)

// Rows whose peer data disappears unregister; nothing throws.
exported.statusStore.setHosts([])
const remaining = registered.filter(row => String(row.options.id ?? row.options.key ?? '').startsWith('remote-ssh:'))
check('clearing the store unregisters every fused row', remaining.length === 0,
  JSON.stringify(remaining.map(row => row.options.id ?? row.options.key)))

console.log('')
console.log('5. teardown')
for (const effect of effects) {
  if (typeof effect.dispose === 'function') effect.dispose()
}
check('disposing the fiber removes the injected stylesheet', injectedStyles.length === 0, String(injectedStyles.length))

// ── 6. Real interaction: render into jsdom and click the gear ───────────────
// A structural render cannot catch "a derived condition overrides the toggle",
// which is the bug this section exists to prevent. The host below is UNPAIRED,
// the state that used to force the settings row open and wedge ⚙.
console.log('')
console.log('6. interaction (jsdom): the ⚙ toggle is authoritative')

const { JSDOM } = createRequire(resolveDep('jsdom', 'jsdom@'))('jsdom')
const ReactDOMClient = createRequire(resolveDep('react-dom', 'react-dom@'))('react-dom/client')

const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', {
  url: 'http://127.0.0.1:3080/',
})
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = false
try {
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
} catch (error) { /* Node's own read-only navigator is good enough */ }

const HOST = { id: 'host-1', name: 'mengshan', url: 'http://127.0.0.1:3081' }
globalThis.fetch = async (url, init) => {
  const method = (init && init.method) || 'GET'
  const body = String(url).endsWith('/hosts') && method === 'GET'
    ? { hosts: [HOST] }
    : { url: HOST.url, loopback: true, reachable: true, status: 401, dshAuthRequired: true, elapsedMs: 1 }
  return { ok: true, status: 200, json: async () => body }
}

const tick = async (ms = 40) => { await new Promise(resolve => { dom.window.setTimeout(resolve, ms) }) }

/**
 * Wait for a condition instead of sleeping a fixed number of milliseconds: the
 * mount below walks a fetch promise chain and several effects, and on a loaded
 * machine 40ms was occasionally not enough, which made this check flaky.
 * @param predicate - condition to poll.
 * @param ms - how long to keep trying.
 * @returns whether the condition held.
 */
const until = async (predicate, ms = 4000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await tick(25)
  }
  return predicate()
}

const container = dom.window.document.getElementById('app')
const root = ReactDOMClient.createRoot(container)
root.render(React.createElement(exported.RemoteWorkspace, {
  usePanelInfo: selector => selector({ activePanelId: 'remote-ssh' }),
  onExit: () => {},
}))
await tick()

// The workspace reads hosts from the shared store (one fetch feeds the badge,
// the fused rows, and the takeover), so the section's fetch stub reaches it
// through the store, not through a private load.
exported.statusStore.setHosts([{
  id: HOST.id, name: HOST.name, url: HOST.url, reachable: true, peer: false,
}])
await tick()

const tokenField = () => Array.from(container.querySelectorAll('input'))
  .find(input => String(input.placeholder).includes('token'))
const gear = () => Array.from(container.querySelectorAll('button'))
  .find(button => button.textContent === '⚙')

check('the host list loaded and the remote frame is mounted',
  await until(() => container.querySelector('iframe') !== null))
check('an UNPAIRED host does not force the settings row open', tokenField() === undefined)
check('the ⚙ toggle is present', gear() !== undefined)

gear()?.click()
await tick()
check('clicking ⚙ opens the settings row', tokenField() !== undefined)
check('the ⚙ tooltip reads 收起设置', gear()?.getAttribute('title') === '收起设置')
// Machine strings — the host URL and the token — ride the code stack, so every
// character of them is distinguishable. `<code>` alone would NOT: the UA sheet
// pins it to a bare `monospace`, the stack ui-theme's base.css documents as
// unsafe on a CJK host (Windows falls back to SimSun).
check('the host URL is set in the code stack, not the UA monospace',
  String(container.querySelector('code')?.getAttribute('style')).includes('--ds-font-family-code'),
  String(container.querySelector('code')?.getAttribute('style')))
check('the token field is set in the code stack too',
  String(tokenField()?.getAttribute('style')).includes('--ds-font-family-code'),
  String(tokenField()?.getAttribute('style')))

gear()?.click()
await tick()
check('clicking ⚙ again collapses it (the reported regression)', tokenField() === undefined)
check('the ⚙ tooltip reads 展开设置 again', String(gear()?.getAttribute('title')).startsWith('展开设置'))

root.unmount()

// ── 6b. A workspace row click folds instead of selecting ────────────────────
// The shell owns the row's <button onClick={selectPanel}>; this plugin may not
// touch it. The toggle therefore runs on `document` in the CAPTURE phase, and
// stopping propagation there has to keep ANY row handler — including React's
// root-delegated one — from ever seeing the click. A native listener on the
// button itself is the strictest witness: it is closer to the target than
// React's root delegation, so if it does not fire, neither does the shell's.
console.log('')
console.log('6b. interaction (jsdom): a workspace row click folds')

exported.setWorkspaceExpanded('remote-ssh:w:jsdom:w1', false)
exported.statusStore.setHosts([{
  id: 'jsdom', name: 'H', url: 'http://127.0.0.1:3099', reachable: true, peer: true,
  waiting: 0, running: 0, unread: 0,
  detail: {
    workspaces: [{
      id: 'w1', title: 'ws', path: '/p',
      sessions: [
        { id: 'a1', title: 'one', running: true, ageMs: 5 },
        { id: 'a2', title: 'two', running: false, ageMs: 999999 },
      ],
    }],
    ungrouped: [],
  },
}])
const foldArea = dom.window.document.createElement('div')
foldArea.setAttribute('data-slot', 'sidebar')
foldArea.innerHTML = '<div class="abc_panelList"><button type="button" class="abc_panelRow">'
  + '<span class="abc_panelGlyph"><span data-rs-row="workspace" data-rs-rowid="remote-ssh:w:jsdom:w1"></span></span>'
  + '<span class="abc_panelTitle">ws @ H</span></button></div>'
dom.window.document.body.appendChild(foldArea)
const foldButton = foldArea.querySelector('button')
let reachedShell = 0
foldButton.addEventListener('click', () => { reachedShell += 1 })

const disposeToggle = exported.installRowToggle()
check('the folded group registers no session rows yet',
  exported.fusedRowsOf(exported.statusStore.getSnapshot().hosts).rows.every(row => row.kind === 'workspace'))
foldButton.click()
check('a workspace row click never reaches the shell\'s selection handler', reachedShell === 0)
check('...and unfolds the group', exported.isWorkspaceExpanded('remote-ssh:w:jsdom:w1') === true)
check('...persisted in localStorage',
  JSON.parse(dom.window.localStorage.getItem('dsh-remote-ssh:expanded')).includes('remote-ssh:w:jsdom:w1'))
check('...and the store re-derived the session rows',
  exported.fusedRowsOf(exported.statusStore.getSnapshot().hosts).rows
    .some(row => row.kind === 'session' && row.rowId === 'remote-ssh:s:jsdom:a1'))
foldButton.click()
check('a second click folds the group again', exported.isWorkspaceExpanded('remote-ssh:w:jsdom:w1') === false)
disposeToggle()

let sessionPassedThrough = 0
const sessionArea = dom.window.document.createElement('div')
sessionArea.setAttribute('data-slot', 'sidebar')
sessionArea.innerHTML = '<div class="abc_panelList"><button type="button">'
  + '<span class="abc_panelGlyph"><span data-rs-row="session"></span></span>'
  + '<span class="abc_panelTitle">one @ H</span></button></div>'
dom.window.document.body.appendChild(sessionArea)
const sessionButton = sessionArea.querySelector('button')
const disposeSession = exported.installRowToggle()
sessionButton.addEventListener('click', () => { sessionPassedThrough += 1 })
sessionButton.click()
check('a session row click still reaches the shell (only workspace rows fold)',
  sessionPassedThrough === 1)
disposeSession()

// ── 6c. The macOS Desktop shell's window chrome ─────────────────────────────
// The hiddenInset title bar floats the traffic lights over the page, and the
// layout framework publishes that chrome's band on the root element. Inside the
// band the bar pads down and needs no left floor — the buttons, the sidebar's
// strip and the leading seat all live in it. Outside a published band the bar
// starts at the window's own top edge, where a frameless window still floats
// those buttons over it, so it reserves their width instead.
console.log('')
console.log('6c. macOS Desktop chrome')

const takeoverProps = {
  usePanelInfo: selector => selector({ activePanelId: 'remote-ssh' }),
  onExit: () => {},
}
dom.window.document.documentElement.dataset.platform = 'darwin'
dom.window.document.documentElement.style.setProperty('--dsh-frame-top-clearance', '48px')
const darwinBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, takeoverProps))
check('the takeover bar is a window drag region in the Desktop shell',
  darwinBar.includes('data-window-drag="true"'), darwinBar.slice(0, 160))
check('...pads below the published window band',
  darwinBar.includes('padding-top:var(--dsh-frame-top-clearance, 0px)'), darwinBar.slice(0, 320))
check('...and leaves no empty column beside the buttons',
  darwinBar.includes('padding-left:12px') && !darwinBar.includes('76.667px'),
  darwinBar.slice(0, 320))
dom.window.document.documentElement.style.removeProperty('--dsh-frame-top-clearance')
delete dom.window.document.documentElement.dataset.platform
const plainBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, takeoverProps))
check('a plain browser page keeps its normal spacing',
  plainBar.includes('padding-left:12px') && !plainBar.includes('76.667px'),
  plainBar.slice(0, 160))

// A Chrome app-mode shim floats the same buttons with no band and no marker, so
// the geometry stands in: a frameless macOS window reserves the buttons' width,
// while a tab in an ordinary window (title bar and toolbar between outer and
// inner) and a native fullscreen window do not.
Object.defineProperty(dom.window.navigator, 'platform', { value: 'MacIntel', configurable: true })
Object.defineProperty(dom.window, 'outerHeight', { value: dom.window.innerHeight, configurable: true })
Object.defineProperty(dom.window, 'screenY', { value: 25, configurable: true })
Object.defineProperty(dom.window, 'screen', { value: { width: 1512, height: 982 }, configurable: true })
const shimBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, takeoverProps))
check('a frameless macOS window with no band reserves the buttons\' width',
  shimBar.includes('76.667px'), shimBar.slice(0, 320))
Object.defineProperty(dom.window, 'outerHeight', { value: dom.window.innerHeight + 88, configurable: true })
const tabBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, takeoverProps))
check('a page in an ordinary macOS window keeps its spacing', !tabBar.includes('76.667px'))
Object.defineProperty(dom.window, 'outerHeight', { value: dom.window.innerHeight, configurable: true })
Object.defineProperty(dom.window, 'screenY', { value: 0, configurable: true })
Object.defineProperty(dom.window, 'screen', { value: { width: 1512, height: dom.window.innerHeight }, configurable: true })
const fullscreenBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, takeoverProps))
check('a native fullscreen macOS window keeps its spacing', !fullscreenBar.includes('76.667px'))

// ── 6d. The Desktop shell hands the remote to the app's Browser tab ─────────
// This overlay's own iframe cannot carry the remote's `SameSite=Strict` session
// cookie from `dsh-app://app`, and the remote authenticates every request with
// it. The app's own Browser tab is an Electron `<webview>` in this shell — its
// own top-level context with its own cookie jar — so the overlay hands the URL
// over and becomes that tab's launcher.
console.log('')
console.log('6d. Desktop shell: hand-off to the app Browser tab')

const tabCalls = []
const tabCtx = serviceName => ({
  get: name => name === serviceName
    ? { openTab: (kind, options) => { tabCalls.push({ kind, options }) } }
    : undefined,
})
// A static render runs no effects, so the takeover's persisted host selection is
// what makes it resolve a target at all. Section 6 swapped the global window for
// the jsdom one, so that is the localStorage in play from here on.
dom.window.localStorage.setItem('dsh-remote-ssh:active', 'jsdom')
delete dom.window.document.documentElement.dataset.platform
check('a plain browser page is not the Desktop shell', exported.isDesktopShell() === false)
dom.window.document.documentElement.dataset.platform = 'darwin'
check('the Desktop shell is recognised by its preload marker', exported.isDesktopShell() === true)
check('the tab service is read from sidebarRightTabs',
  exported.sidebarTabService(tabCtx('sidebarRightTabs')) !== null)
check('...and falls back to sidebarRight', exported.sidebarTabService(tabCtx('sidebarRight')) !== null)
check('a composition with no right sidebar has no tab service',
  exported.sidebarTabService({ get: () => undefined }) === null
  && exported.sidebarTabService(undefined) === null)
check('a URL opens as a browser tab with its params',
  exported.openInBrowserTab(tabCtx('sidebarRightTabs'), 'http://127.0.0.1:3101/?token=t') === true
  && tabCalls.length === 1 && tabCalls[0].kind === 'browser'
  && tabCalls[0].options.params.url === 'http://127.0.0.1:3101/?token=t'
  && tabCalls[0].options.revealIfOpened === true,
  JSON.stringify(tabCalls))
check('a service that refuses the tab reports failure instead of throwing',
  exported.openInBrowserTab({ get: () => ({ openTab: () => { throw new Error('no session') } }) }, 'u') === false)
check('no service means nothing was opened',
  exported.openInBrowserTab({ get: () => undefined }, 'u') === false)
const launcherBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace,
    Object.assign({}, takeoverProps, { ctx: tabCtx('sidebarRightTabs') })))
check('the Desktop takeover renders the launcher, not a remote iframe',
  !launcherBar.includes('<iframe') && launcherBar.includes('远端界面在右侧'), launcherBar.slice(0, 240))
const inlineBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, takeoverProps))
check('without the tab service the overlay keeps its own iframe',
  inlineBar.includes('<iframe'), inlineBar.slice(0, 240))
delete dom.window.document.documentElement.dataset.platform

// ── 6e. The Desktop shell's leased guest view ───────────────────────────────
// The preferred Desktop form: a sandboxed Electron <webview> the main process
// approves by lease, carrying the remote session in its own cookie jar and
// filling this overlay, so the remote UI is the only sidebar on screen.
console.log('')
console.log('6e. Desktop shell: leased guest view')

const fakeBridge = { acquire: async () => ({ lease: 'lease-7', partition: 'dsh-sidebar-browser-x' }), release: async () => {} }
delete globalThis.dshDesktop
check('no guest bridge outside the Desktop shell', exported.desktopGuestBridge() === null)
globalThis.dshDesktop = { protocolVersion: 2, browser: fakeBridge }
check('a bridge of another protocol version is refused', exported.desktopGuestBridge() === null)
globalThis.dshDesktop = { protocolVersion: 1, browser: {} }
check('a bridge without acquire/release is refused', exported.desktopGuestBridge() === null)
globalThis.dshDesktop = { protocolVersion: 1, browser: fakeBridge }
check('the preload bridge is recognised', exported.desktopGuestBridge() === fakeBridge)

const leasesTaken = []
const leasesReleased = []
const guestBridge = {
  acquire: async workspaceKey => {
    leasesTaken.push(workspaceKey)
    return { lease: 'lease-7', partition: 'dsh-sidebar-browser-x' }
  },
  release: async lease => { leasesReleased.push(lease) },
}
const guestHost = dom.window.document.createElement('div')
dom.window.document.body.appendChild(guestHost)
let guestReady = 0
const guestProps = url => ({
  bridge: guestBridge,
  workspaceKey: 'remote-ssh:h1',
  url,
  onReady: () => { guestReady += 1 },
})
const guestRoot = ReactDOMClient.createRoot(guestHost)
guestRoot.render(React.createElement(exported.GuestFrame, guestProps('http://127.0.0.1:3101/?token=t')))
check('the guest element attaches', await until(() => guestHost.querySelector('webview') !== null))
const guestElement = guestHost.querySelector('webview')
check('the lease is requested for this host', leasesTaken.join(',') === 'remote-ssh:h1', JSON.stringify(leasesTaken))
check('the guest starts at the lease bootstrap address the main process approves',
  guestElement.getAttribute('src') === 'about:blank#lease-7'
  && guestElement.getAttribute('name') === 'lease-7'
  && guestElement.getAttribute('partition') === 'dsh-sidebar-browser-x'
  && guestElement.getAttribute('data-sidebar-browser-frame') === 'webview',
  guestElement.outerHTML.slice(0, 200))
check('nothing navigates before dom-ready', !String(guestElement.getAttribute('src')).includes('127.0.0.1'))
guestElement.dispatchEvent(new dom.window.Event('dom-ready'))
check('the guest navigates to the target after dom-ready',
  guestElement.getAttribute('src') === 'http://127.0.0.1:3101/?token=t' && guestReady === 1,
  guestElement.getAttribute('src'))
guestRoot.render(React.createElement(exported.GuestFrame, guestProps('http://127.0.0.1:3101/?rs-open=s1')))
check('a new target re-navigates the same guest',
  await until(() => guestElement.getAttribute('src') === 'http://127.0.0.1:3101/?rs-open=s1'),
  guestElement.getAttribute('src'))
guestRoot.unmount()
check('unmounting releases the lease', await until(() => leasesReleased.length === 1), JSON.stringify(leasesReleased))
check('unmounting removes the guest element', guestHost.querySelector('webview') === null)
guestHost.remove()

// With a bridge available the Desktop takeover picks the guest view, so no
// iframe is rendered at all.
dom.window.document.documentElement.dataset.platform = 'darwin'
const guestBar = ReactDOMServer.renderToStaticMarkup(
  React.createElement(exported.RemoteWorkspace, takeoverProps))
check('the Desktop takeover uses the guest view instead of an iframe',
  !guestBar.includes('<iframe'), guestBar.slice(0, 240))
check('the takeover names the live form', guestBar.includes('· 沙箱视图'), guestBar.slice(0, 320))
check('an unpaired handed-off host is told where the token goes',
  guestBar.includes('认证尚未确认') && guestBar.includes('token 粘到设置里'), guestBar.slice(0, 320))
dom.window.document.documentElement.dataset.platform = 'darwin'
delete globalThis.dshDesktop

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('all client-half checks passed')
