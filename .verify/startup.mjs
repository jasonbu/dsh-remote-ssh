/** Deterministic backend startup regressions: injected SSH only, real local HTTP. */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { TunnelManager, probeOrigin, probeDshOrigin, startupDiagnostic } from '../lib/index.js'

const host = { id: 'fixture', name: 'fixture', url: 'http://127.0.0.1:3199', ssh: { alias: 'not-contacted', remotePort: 3080, localPort: 3199 } }
const registry = { read: () => [host] }
const offline = { reachable: false, ready: false }
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
function child() {
  const value = new EventEmitter()
  value.stderr = new EventEmitter()
  value.exitCode = null
  value.kill = () => { value.exitCode = 0; value.emit('close', 0) }
  return value
}
function manager(options = {}) {
  const manager = new TunnelManager(registry, { probe: async () => offline,
    capture: async () => ({ code: 0, stdout: 'RS_ERR_DSH_NOT_FOUND\n', stderr: '' }), spawn: child, ...options })
  const record = manager.ensure(host)
  record.child = child()
  record.desired = true
  return { manager, record }
}
const check = (label, fn) => Promise.resolve().then(fn).then(() => console.log(`ok ${label}`))

await check('classified launch errors never expose rc output or secrets', async () => {
  for (const marker of ['RS_ERR_DSH_NOT_FOUND', 'RS_ERR_NODE_NOT_FOUND', 'RS_ERR_NODE_TOO_OLD', 'RS_ERR_COMMAND_UNSUPPORTED', 'RS_ERR_NODE_RUNTIME']) {
    const { manager: m, record: r } = manager({ capture: async () => ({ code: 0, stdout: `rc token=SECRET\n${marker}\n`, stderr: 'credential=SECRET' }) })
    await m.probeRemote(r)
    assert.equal(m.state(host.id).stages.ssh, 'connected')
    assert.equal(m.state(host.id).stages.process, 'error')
    assert.equal(m.state(host.id).stages.dsh, 'error')
    assert.equal(m.state(host.id).connecting, false)
    assert.ok(!JSON.stringify(m.state(host.id)).includes('SECRET'))
    const diagnostic = m.state(host.id).diagnostic
    await m.probeRemote(r)
    assert.equal(m.state(host.id).stages.dsh, 'error')
    assert.equal(m.state(host.id).diagnostic, diagnostic)
    m.dispose()
  }
  assert.equal(startupDiagnostic('RS_ERR_DSH_NOT_FOUND token=secret'), undefined)
})
await check('SSH transport failure differs from a timed-out shell rc', async () => {
  for (const connected of [false, true]) {
    const { manager: m, record: r } = manager({ capture: async () => ({ code: -1, stdout: connected ? 'RS_SSH_CONNECTED\n' : '', stderr: 'PASSWORD=SECRET' }) })
    await m.probeRemote(r)
    assert.equal(m.state(host.id).stages.ssh, connected ? 'connected' : 'error')
    assert.ok(!JSON.stringify(m.state(host.id)).includes('SECRET'))
    m.dispose()
  }
})
await check('runtime exits are diagnosed immediately, not after the 90s deadline', async () => {
  let captures = 0
  const { manager: m, record: r } = manager({ capture: async () => ({ code: 0,
    stdout: ++captures === 1 ? 'RS_LAUNCHED\n' : 'RS_EXIT_NATIVE\n', stderr: '' }) })
  await m.probeRemote(r)
  assert.equal(captures, 2)
  assert.equal(m.state(host.id).stages.process, 'exited')
  assert.match(m.state(host.id).diagnostic, /native/)
  assert.equal(m.state(host.id).connecting, false)
  m.dispose()
})
await check('launch readiness confirms attempt liveness; unrelated DSH is external', async () => {
  for (const status of ['RS_PROCESS_RUNNING\n', 'RS_EXIT_RUNTIME\n']) {
    let probes = 0, captures = 0
    const { manager: m, record: r } = manager({ probe: async () => ++probes === 1 ? offline : { reachable: true, ready: true },
      capture: async () => ({ code: 0, stdout: ++captures === 1 ? 'RS_LAUNCHED\n' : status, stderr: '' }) })
    await m.probeRemote(r)
    assert.equal(m.state(host.id).ready, true)
    assert.equal(m.state(host.id).stages.dsh, 'ready')
    assert.equal(m.state(host.id).stages.process, status.includes('RUNNING') ? 'running' : 'external')
    m.dispose()
  }
})
await check('an arbitrary responding HTTP service is never launched over or marked ready', async () => {
  let captures = 0
  const { manager: m, record: r } = manager({ probe: async () => ({ reachable: true, ready: false }), capture: async () => { captures++; throw Error('must not launch') } })
  await m.probeRemote(r)
  assert.equal(captures, 0)
  assert.equal(m.state(host.id).ready, false)
  assert.equal(m.state(host.id).stages.process, 'external')
  m.dispose()
})
await check('stop invalidates a pending HTTP probe', async () => {
  const pending = deferred()
  const { manager: m, record: r } = manager({ probe: () => pending.promise })
  const work = m.probeRemote(r)
  m.stop(host.id)
  pending.resolve({ reachable: true, ready: true })
  await work
  assert.deepEqual(m.state(host.id).stages, { ssh: 'stopped', process: 'unknown', dsh: 'offline' })
  assert.equal(m.state(host.id).ready, false)
})
await check('stop/restart invalidates launch capture and repeated starts are idempotent', async () => {
  const pending = deferred(), entered = deferred()
  let captures = 0
  const { manager: m, record: r } = manager({ capture: () => { captures++; entered.resolve(); return pending.promise } })
  const work = m.probeRemote(r)
  await entered.promise
  const generation = r.generation
  m.start(host.id)
  assert.equal(r.generation, generation)
  assert.equal(captures, 1)
  m.stop(host.id)
  r.child = child(); r.desired = true; r.stopped = false; r.generation++
  r.stages = { ssh: 'connecting', process: 'unknown', dsh: 'unknown' }
  pending.resolve({ code: 0, stdout: 'RS_ERR_NODE_TOO_OLD\n', stderr: 'SECRET' })
  await work
  assert.equal(m.state(host.id).stages.process, 'unknown')
  assert.equal(m.state(host.id).diagnostic, undefined)
  m.dispose()
})
await check('old SSH close callbacks cannot affect replacement children', () => {
  const m = new TunnelManager(registry, { spawn: child, probe: async () => offline })
  const r = m.ensure(host)
  r.desired = true
  m.spawnChild(r)
  const old = r.child
  m.stop(host.id)
  m.start(host.id)
  const next = r.child
  old.stderr.emit('data', 'SECRET address already in use')
  old.emit('close', 255)
  assert.equal(r.child, next)
  assert.equal(r.desired, true)
  assert.equal(r.stages.ssh, 'connecting')
  m.dispose()
})
await check('explicit start clears pending reconnect; spawning a live child is a no-op', () => {
  let spawns = 0
  const m = new TunnelManager(registry, { spawn: () => { spawns++; return child() }, probe: async () => offline })
  const r = m.ensure(host)
  r.desired = true
  m.scheduleReconnect(r)
  assert.notEqual(r.timer, null)
  m.start(host.id)
  assert.equal(r.timer, null)
  const current = r.child
  m.spawnChild(r)
  assert.equal(r.child, current)
  assert.equal(spawns, 1)
  m.dispose()
})

await check('stop/start waits for actual SSH close before reusing the forwarding port', () => {
  let spawns = 0
  const m = new TunnelManager(registry, { spawn: () => {
    spawns++
    const ssh = child()
    ssh.kill = () => {} // SIGTERM delivery does not imply the port is released.
    return ssh
  }, probe: async () => offline })
  m.start(host.id)
  const old = m.ensure(host).child
  m.stop(host.id)
  m.start(host.id)
  m.start(host.id)
  assert.equal(spawns, 1)
  assert.equal(m.state(host.id).stages.ssh, 'connecting')
  old.exitCode = 0
  old.emit('close', 0)
  assert.equal(spawns, 2)
  assert.notEqual(m.ensure(host).child, old)
  m.dispose()
})
await check('endpoint edits invalidate the old forward before starting the new host', () => {
  let currentHost = host
  let spawns = 0
  const m = new TunnelManager({ read: () => [currentHost] }, { spawn: () => {
    spawns++
    const ssh = child(); ssh.kill = () => {}; return ssh
  }, probe: async () => offline })
  m.start(host.id)
  const old = m.ensure(host).child
  currentHost = { ...host, ssh: { ...host.ssh, alias: 'different-host' } }
  m.start(host.id)
  assert.equal(spawns, 1)
  assert.equal(m.state(host.id).ready, false)
  assert.equal(m.tunnels.get(host.id).child, null)
  old.exitCode = 0
  old.emit('close', 0)
  assert.equal(spawns, 2)
  assert.equal(m.tunnels.get(host.id).host.ssh.alias, 'different-host')
  m.dispose()
})

async function httpCase(rootStatus, rootBody, peer) {
  const server = createServer((request, response) => {
    if (request.url === '/api/remote-ssh/self-status') {
      response.writeHead(peer ? 200 : 404, { 'content-type': 'application/json' })
      response.end(JSON.stringify(peer ?? {}))
    } else { response.writeHead(rootStatus); response.end(rootBody) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try { return { general: await probeOrigin(origin), dsh: await probeDshOrigin(origin) } }
  finally { await new Promise(resolve => server.close(resolve)) }
}
await check('HTTP root fingerprint, auth gate and versioned peer status are validated', async () => {
  assert.equal((await httpCase(200, '<html>other service</html>')).dsh.ready, false)
  const auth = await httpCase(401, 'dsh web authentication required; reopen the URL printed by dsh web.')
  assert.equal(auth.general.reachable, true)
  assert.equal(auth.dsh.ready, true)
  assert.equal(auth.dsh.dshAuthRequired, true)
  assert.equal((await httpCase(401, 'Authentication required')).dsh.ready, false)
  assert.equal((await httpCase(200, '<script>window.__DSH_BOOT__ = {};</script>')).dsh.ready, true)
  assert.equal((await httpCase(200, 'root', { version: 6, available: false })).dsh.ready, true)
  assert.equal((await httpCase(200, 'root', { version: '6', available: true })).dsh.ready, false)
  assert.equal((await httpCase(200, 'root', { version: 6 })).dsh.ready, false)
})
console.log('all backend startup regressions passed')
