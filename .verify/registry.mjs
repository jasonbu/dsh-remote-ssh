/**
 * Host-half tests for the registry v2 ssh block, the tunnel manager's public
 * surface, the remote launch command, and the peer detail grouping.
 *
 * Not shipped (`files` in package.json omits this directory).
 *
 * Usage:
 *   npm run test:host
 */

const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')

const {
  Registry, TunnelManager, normalizeSsh, portOr, remoteLaunchCommand,
  collectFleetDetail, fetchPeerStatus, makeRoute, DEFAULT_REMOTE_PORT, LOCAL_PORT_RANGE,
} = await import('../lib/index.js')

const failures = []
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failures.push(label)
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -- ${detail}`}`)
  }
}
const throws = async (label, fn, needle) => {
  try {
    await fn()
    check(label, false, 'did not throw')
  } catch (error) {
    check(label, String(error?.message ?? error).includes(needle), String(error?.message ?? error))
  }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-ssh-'))

// ── 1. normalizeSsh / portOr ────────────────────────────────────────────────
console.log('1. ssh block normalization')
check('absent ssh means a manual host', normalizeSsh(undefined) === undefined)
check('null ssh means a manual host', normalizeSsh(null) === undefined)
check('an empty alias means a manual host', normalizeSsh({ alias: '  ' }) === undefined)
check('an alias alone gets the default ports', JSON.stringify(normalizeSsh({ alias: 'GPU01' }))
  === JSON.stringify({ alias: 'GPU01', remotePort: DEFAULT_REMOTE_PORT, localPort: 0 }),
  JSON.stringify(normalizeSsh({ alias: 'GPU01' })))
check('explicit ports survive', normalizeSsh({ alias: 'a', remotePort: 4000, localPort: 3105 })?.localPort === 3105)
await throws('a non-integer port is rejected', () => normalizeSsh({ alias: 'a', remotePort: 'x' }), 'port')
await throws('an out-of-range port is rejected', () => normalizeSsh({ alias: 'a', localPort: 70000 }), 'port')
await throws('an alias with whitespace is rejected', () => normalizeSsh({ alias: 'a b' }), 'whitespace')
check('portOr falls back', portOr(undefined, 3080) === 3080 && portOr('3101', 3080) === 3101)

// ── 2. Registry v2 ─────────────────────────────────────────────────────────
console.log('')
console.log('2. registry v2')
const file = join(dir, 'registry.json')
const registry = new Registry(file)
check('a fresh registry is empty', registry.read().length === 0)

let hosts = registry.upsert({ name: 'Manual', url: 'http://127.0.0.1:3081' })
check('a manual host keeps its url', hosts[0].url === 'http://127.0.0.1:3081' && hosts[0].ssh === undefined)

hosts = registry.upsert({ name: 'GPU01', ssh: { alias: 'GPU01' } })
const gpu = hosts.find(row => row.name === 'GPU01')
check('an ssh host derives its url from the assigned local port',
  gpu.ssh.localPort === LOCAL_PORT_RANGE.first && gpu.url === `http://127.0.0.1:${LOCAL_PORT_RANGE.first}`,
  JSON.stringify(gpu))
check('the assigned port is the first free one in the range', gpu.ssh.remotePort === DEFAULT_REMOTE_PORT)

hosts = registry.upsert({ name: 'GPU02', ssh: { alias: 'GPU02' } })
const gpu2 = hosts.find(row => row.name === 'GPU02')
check('the next ssh host gets the next free local port',
  gpu2.ssh.localPort === LOCAL_PORT_RANGE.first + 1, JSON.stringify(gpu2.ssh))

await throws('a colliding local port is rejected',
  () => registry.upsert({ name: 'Clash', ssh: { alias: 'c', localPort: gpu.ssh.localPort } }),
  'already used')

const edited = registry.upsert({ id: gpu.id, name: 'GPU01-renamed', ssh: { alias: 'GPU01', remotePort: 4001 } })
const stillFirst = edited.find(row => row.id === gpu.id)
check('editing a host keeps its local port',
  stillFirst.ssh.localPort === LOCAL_PORT_RANGE.first && stillFirst.ssh.remotePort === 4001
  && stillFirst.name === 'GPU01-renamed', JSON.stringify(stillFirst))

check('remove deletes the row', registry.remove(gpu2.id).some(row => row.id === gpu2.id) === false)

// A v1 file (upstream dsh-remote-dsh, no ssh blocks) reads back as manual hosts.
const v1File = join(dir, 'v1.json')
writeFileSync(v1File, JSON.stringify({
  version: 1,
  hosts: [{ id: 'legacy', name: 'legacy-host', url: 'http://127.0.0.1:3082' }],
}))
const legacy = new Registry(v1File).read()
check('a v1 registry reads back as manual hosts',
  legacy.length === 1 && legacy[0].ssh === undefined && legacy[0].url === 'http://127.0.0.1:3082')

// ── 3. Tunnel manager public surface ────────────────────────────────────────
console.log('')
console.log('3. tunnel manager')
const tunnels = new TunnelManager(registry)
check('an unknown host has no tunnel state', tunnels.state('nope') === undefined)
await throws('starting an unknown host throws', () => tunnels.start('nope'), 'unknown host')
const manualHost = edited.find(row => row.name === 'Manual')
await throws('starting a manual host throws (nothing to manage)',
  () => tunnels.start(manualHost.id), 'no ssh')
const manualState = tunnels.state(edited.find(row => row.name === 'Manual').id)
check('a manual host reports a resting tunnel state',
  manualState !== undefined && manualState.desired === false && manualState.alive === false)

// An explicit stop closes the one-shot bootstrap window, so the next explicit
// start retries the remote launch — the documented contract. Without the reset,
// a bootstrap that failed while dsh was not yet installed on the remote stays
// failed across every later start ("remote has no dsh on PATH" forever).
const retryRegistry = new Registry(join(dir, 'retry.json'))
retryRegistry.upsert({ name: 'R', ssh: { alias: 'r' } })
const retryTunnels = new TunnelManager(retryRegistry)
const retryHost = retryRegistry.read()[0]
const retryRecord = retryTunnels.ensure(retryHost)
retryRecord.bootstrapped = true
retryTunnels.stop(retryHost.id)
check('an explicit stop resets the one-shot bootstrap window',
  retryRecord.bootstrapped === false && retryRecord.desired === false)

// The same re-arm must happen on an explicit start that arrives while the ssh
// child is still alive: after a remote reboot the tunnel auto-reconnects on
// its own (new child, same record) and the service stays down — a start()
// that kept the latch would probe once, see `bootstrapped`, and never launch
// again. This is the exact "host unreachable after a reboot" failure shape.
const relaunchRegistry = new Registry(join(dir, 'relaunch.json'))
relaunchRegistry.upsert({ name: 'RL', ssh: { alias: 'no-such-host-rl' } })
const relaunchTunnels = new TunnelManager(relaunchRegistry)
const relaunchHost = relaunchRegistry.read()[0]
const relaunchRecord = relaunchTunnels.ensure(relaunchHost)
relaunchRecord.bootstrapped = true
relaunchRecord.child = { exitCode: null, kill() {} }
relaunchTunnels.start(relaunchHost.id)
check('an explicit start re-arms the bootstrap window on a live tunnel',
  relaunchRecord.bootstrapped === false && relaunchRecord.desired === true)

// Each new ssh child re-arms the bootstrap as well: a reboot kills the tunnel
// and the service together, and the reconnect that follows must be allowed to
// relaunch the remote — the "explicit start only" rule is for services the
// operator stopped while the tunnel stayed alive.
const eraRegistry = new Registry(join(dir, 'era.json'))
eraRegistry.upsert({ name: 'ERA', ssh: { alias: 'no-such-host-era' } })
const eraTunnels = new TunnelManager(eraRegistry)
const eraHost = eraRegistry.read()[0]
const eraRecord = eraTunnels.ensure(eraHost)
eraRecord.bootstrapped = true
eraTunnels.spawnChild(eraRecord)
check('a new ssh child re-arms the bootstrap window (reconnect era)',
  eraRecord.bootstrapped === false && eraRecord.child !== null)
eraTunnels.stop(eraHost.id)

// ── 4. The remote launch command ────────────────────────────────────────────
console.log('')
console.log('4. remote launch command')
const launch = remoteLaunchCommand(3085)
check('it launches the official dsh web on the requested port',
  launch.includes('web --port 3085 --no-open'), launch)
check('it detaches with nohup and no service manager',
  launch.includes('nohup') && !launch.includes('systemctl'), launch)
check('dsh discovery covers the ssh PATH, pnpm bins, the nvm tree, and ~/.npm-global',
  launch.includes('command -v dsh') && launch.includes('$PNPM_HOME/bin/dsh')
    && launch.includes('.local/share/pnpm/bin/dsh') && launch.includes('Library/pnpm/bin/dsh')
    && launch.includes('-path "*/bin/dsh"') && launch.includes('.npm-global/bin/dsh'), launch)
check('the nvm dsh lookup only runs when the ssh PATH and pnpm bins have no dsh',
  launch.indexOf('command -v dsh') < launch.indexOf('*/bin/dsh')
    && launch.indexOf('$PNPM_HOME/bin/dsh') < launch.indexOf('*/bin/dsh')
    && launch.indexOf('*/bin/dsh') < launch.indexOf('.npm-global/bin/dsh'), launch)
check('it reports a missing dsh instead of failing silently',
  launch.includes('RS_ERR_DSH_NOT_FOUND') && launch.includes('RS_LAUNCHED'), launch)
check('node discovery is nvm-first, pinned to bin/ executables',
  launch.includes('-path "*/bin/node"') && launch.includes('sort -V | tail -1'), launch)
check('the system node is only the fallback, not the source',
  launch.indexOf('*/bin/node') < launch.indexOf('command -v node'), launch)
check('nvm lookups use quoted find patterns, never a shell glob (zsh-safe)',
  !launch.includes('versions/node/*')
    && launch.includes('-path "*/bin/dsh"') && launch.includes('-path "*/bin/node"'), launch)
check('it refuses to launch under a node older than 20',
  launch.includes('RS_ERR_NODE_TOO_OLD') && launch.includes('-lt 20'), launch)
check('an npm-era dsh (JS entry) launches through the chosen node explicitly',
  launch.includes('nohup "$NODE_BIN" "$DSH_BIN" web'), launch)
check('a pnpm sh shim is detected by its first line and exec\'d directly',
  launch.includes('head -n 1 "$DSH_BIN"') && launch.includes('"#!/bin/sh"')
    && launch.includes('nohup "$DSH_BIN" web')
    && launch.indexOf('nohup "$DSH_BIN" web') !== launch.indexOf('nohup "$NODE_BIN" "$DSH_BIN" web'), launch)

// ── 5. Peer detail grouping ─────────────────────────────────────────────────
console.log('')
console.log('5. peer detail grouping')
const rows = new Map([
  ['s1', { id: 's1', title: 'review diff', cwd: '/w/code-repo-all', running: true, blank: false, ageMs: 5 }],
  ['s2', { id: 's2', title: '修复登录', cwd: '/w/code-repo-all', running: false, blank: false, ageMs: 9 }],
  ['s3', { id: 's3', title: '未登记', cwd: '/tmp/other', running: false, blank: false, ageMs: 7 }],
  ['s4', { id: 's4', title: '另一台', cwd: '/w/empty-ws', running: false, blank: false, ageMs: 3 }],
])
const workspaceRegistry = {
  list: () => [
    { id: 'w1', path: '/w/code-repo-all', title: 'code-repo-all', sessionIds: ['s2', 's1'] },
    { id: 'w2', path: '/w/empty-ws', title: 'never-used', sessionIds: [] },
    { id: 'w3', path: '/w/nothing', title: 'no-sessions-here', sessionIds: ['s-missing'] },
  ],
}
const detail = await collectFleetDetail({ get: name => (name === 'workspaceRegistry' ? workspaceRegistry : undefined) }, rows)
check('sessions group under the workspace whose path equals their cwd',
  detail.workspaces.some(ws => ws.title === 'code-repo-all'
    && ws.sessions.map(s => s.id).join(',') === 's2,s1'), JSON.stringify(detail.workspaces))
check('the workspace order is the registry order, not the controller order',
  detail.workspaces[0]?.id === 'w1', JSON.stringify(detail.workspaces.map(ws => ws.id)))
check('a workspace whose only sessionIds entry is gone is omitted',
  !detail.workspaces.some(ws => ws.title === 'no-sessions-here'), JSON.stringify(detail.workspaces.map(ws => ws.title)))
check('a session matching a workspace by cwd rides along even when unaccounted',
  detail.workspaces.some(ws => ws.title === 'never-used' && ws.sessions.map(x => x.id).join(',') === 's4'),
  JSON.stringify(detail.workspaces))
check('sessions outside every workspace group by cwd',
  detail.ungrouped.length === 1 && detail.ungrouped[0].cwd === '/tmp/other'
  && detail.ungrouped[0].sessions[0].id === 's3', JSON.stringify(detail.ungrouped))
check('titles ride through for the fused sidebar',
  detail.workspaces[0].sessions.some(s => s.title === '修复登录'))

const noRegistry = await collectFleetDetail({ get: () => undefined }, rows)
check('a composition without the workspace registry reports everything ungrouped',
  noRegistry.workspaces.length === 0 && noRegistry.ungrouped.length === 3, JSON.stringify(noRegistry.ungrouped.map(g => g.cwd)))

const brokenRegistry = await collectFleetDetail({ get: () => ({ list: () => { throw new Error('boom') } }) }, rows)
check('a failing registry read degrades to ungrouped, never throws',
  brokenRegistry.workspaces.length === 0 && brokenRegistry.ungrouped.length === 3)

// ── 8. fetchPeerStatus + the peers route ────────────────────────────────────
// The page cannot read a peer itself in every shell: the Desktop GUI is served
// from `dsh-app://app`, where a cross-origin GET to `http://127.0.0.1:<port>` is
// blocked as mixed content and would also fail the peer's cross-site fence. The
// Host reads it instead, and these cases pin the four outcomes the page folds
// into its aggregate row.
console.log('')
console.log('8. peer self-status read by the Host')

const { createServer } = await import('node:http')

/** Start one canned peer on a loopback port; resolves its origin. */
const servePeer = body => new Promise(resolve => {
  const server = createServer((request, response) => {
    response.writeHead(body.status, { 'content-type': 'application/json' })
    response.end(body.text)
  })
  server.listen(0, '127.0.0.1', () => resolve({
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(done => server.close(done)),
  }))
})

const answering = await servePeer({ status: 200, text: JSON.stringify({ version: 6, available: true, sessions: [] }) })
const read1 = await fetchPeerStatus(answering.origin)
check('an answering peer comes back ok with its parsed body',
  read1.ok === true && read1.status === 200 && read1.body.version === 6, JSON.stringify(read1))
await answering.close()

const refusing = await servePeer({ status: 403, text: JSON.stringify({ error: 'loopback only' }) })
const read2 = await fetchPeerStatus(refusing.origin)
check('a peer refusing the read is reachable but not ok',
  read2.ok === false && read2.reachable === true && read2.status === 403, JSON.stringify(read2))
await refusing.close()

const garbage = await servePeer({ status: 200, text: 'not json' })
const read3 = await fetchPeerStatus(garbage.origin)
check('an unparseable body reads as unreachable, as the page always did',
  read3.ok === false && read3.reachable === false && read3.error === 'invalid-json', JSON.stringify(read3))
await garbage.close()

const closed = await servePeer({ status: 200, text: '{}' })
const closedOrigin = closed.origin
await closed.close()
const read4 = await fetchPeerStatus(closedOrigin)
check('a port nothing answers on is unreachable',
  read4.ok === false && read4.reachable === false, JSON.stringify(read4))

const read5 = await fetchPeerStatus('not a url')
check('an unparseable origin never reaches a socket',
  read5.ok === false && read5.reachable === false && read5.error === 'invalid-url', JSON.stringify(read5))

// The route the browser half actually calls: one entry per registered host.
const peerRegistry = new Registry(join(dir, 'peers.json'))
const peerServer = await servePeer({ status: 200, text: JSON.stringify({ version: 6, available: true, sessions: [{ running: true, ageMs: 5 }] }) })
const peerHosts = peerRegistry.upsert({ name: 'Peer', url: peerServer.origin })
const peerRoute = makeRoute(peerRegistry, new TunnelManager(peerRegistry))

/** Collect one route response. */
const collect = async (request) => {
  let settle
  const done = new Promise(resolve => { settle = resolve })
  const response = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = String(body ?? ''); settle() },
  }
  peerRoute.handler(request, response)
  await done
  return response
}
const loopbackRequest = {
  method: 'GET',
  url: '/api/remote-ssh/peers/status',
  headers: { host: '127.0.0.1:3080' },
  socket: { remoteAddress: '127.0.0.1' },
}

const peersResponse = await collect(loopbackRequest)
const peersPayload = JSON.parse(peersResponse.body)
check('the peers route answers 200 with one entry per host',
  peersResponse.status === 200 && Object.keys(peersPayload.peers).join(',') === peerHosts[0].id,
  peersResponse.body.slice(0, 200))
check('the peers route carries the peer body through untouched',
  peersPayload.peers[peerHosts[0].id].ok === true
  && peersPayload.peers[peerHosts[0].id].body.version === 6, peersResponse.body.slice(0, 200))

const remoteResponse = await collect({ ...loopbackRequest, socket: { remoteAddress: '10.1.2.3' } })
check('the peers route keeps the loopback fence', remoteResponse.status === 403
  && !remoteResponse.body.includes('version'), remoteResponse.body.slice(0, 120))
await peerServer.close()

console.log('')
rmSync(dir, { recursive: true, force: true })
if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('all registry checks passed')