/** Offline pairing recovery regressions: fake captures only; no SSH or listeners. */
import assert from 'node:assert/strict'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  makeRoute, normalizeSsh, parseSshPairingToken, readSshPairingToken,
  remoteTokenCommand, sshCapture,
} from '../lib/index.js'

let checks = 0
const check = (label, condition) => {
  checks += 1
  assert.ok(condition, label)
  console.log(`  ok   ${label}`)
}
const reject = async (label, operation, expected) => {
  let caught
  try { await operation() } catch (error) { caught = error }
  check(label, caught instanceof Error && (expected === undefined || expected.test(caught.message)))
  return caught
}
const launched = (token = 'current_token-ABC', port = 3080) => `dsh web: http://127.0.0.1:${port}/?token=${token}\n`
const captured = (token, port = 3080) => ({ code: 0, stdout: launched(token, port), stderr: '' })
const owner = () => ({ peer: { principal: { kind: 'owner' } } })
const turn = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(options = {}) {
  const env = {
    rows: [{ id: 'gpu', name: 'GPU', url: 'http://127.0.0.1:3100', ssh: { alias: 'GPU01', remotePort: 3080, localPort: 3100 } }],
    clock: 100_000,
    captures: 0,
    admissions: 0,
  }
  env.registry = { read: () => env.rows.map(row => ({ ...row, ...(row.ssh === undefined ? {} : { ssh: { ...row.ssh } }) })) }
  env.connection = { admit: () => { env.admissions += 1; return owner() } }
  env.capture = async () => { env.captures += 1; return captured('current_token-ABC') }
  env.route = makeRoute(env.registry, {
    state: () => ({ alive: false }),
    start: () => { throw new Error('pairing must not start a tunnel') },
    stop: () => { throw new Error('pairing must not stop a tunnel') },
  }, {
    getConnection: () => env.connection,
    capture: (...args) => env.capture(...args),
    now: () => env.clock,
    ...options,
  })
  return env
}

function request(body = { url: 'http://127.0.0.1:3100' }, options = {}) {
  const req = {
    method: 'POST',
    url: '/api/remote-ssh/hosts/gpu/pair-token',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:65224', 'content-type': 'application/json', cookie: 'dsh-auth-test=owned' },
    bodyReads: 0,
    async *[Symbol.asyncIterator]() {
      req.bodyReads += 1
      yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
    ...options,
  }
  return req
}

async function invoke(route, req = request()) {
  const result = { status: undefined, headers: undefined, text: undefined, body: undefined }
  const res = {
    writeHead(status, headers) {
      assert.equal(result.status, undefined, 'response headers written twice')
      result.status = status
      result.headers = headers
    },
    end(body) {
      assert.equal(result.text, undefined, 'response ended twice')
      result.text = body ?? ''
      result.body = JSON.parse(result.text)
    },
  }
  await route.handler(req, res)
  assert.notEqual(result.status, undefined, 'route did not respond')
  assert.notEqual(result.text, undefined, 'route did not end')
  return result
}

console.log('1. bounded official launch-URL parsing')
check('a full official root URL yields its token', parseSshPairingToken(launched(), 3080) === 'current_token-ABC')
check('last matching URL wins, not an older process launch', parseSshPairingToken(launched('old') + launched('new'), 3080) === 'new')
check('other services do not shadow the registered remote port', parseSshPairingToken(launched('old') + launched('other', 4000), 3080) === 'old')
check('the local forwarded port is not a substitute for the remote port', parseSshPairingToken(launched('local', 3100), 3080) === undefined)
check('ANSI CSI formatting is removed', parseSshPairingToken('\u001b[32m' + launched('green') + '\u001b[0m', 3080) === 'green')
check('OSC terminal title sequences are removed', parseSshPairingToken('\u001b]0;title\u0007' + launched('title'), 3080) === 'title')
check('localhost is allowed', parseSshPairingToken('http://localhost:3080/?token=local', 3080) === 'local')
check('URL schemes are case-insensitive', parseSshPairingToken('HTTP://localhost:3080/?token=upper', 3080) === 'upper')
check('IPv6 loopback is allowed', parseSshPairingToken('http://[::1]:3080/?token=ipv6', 3080) === 'ipv6')
check('HTTPS and its implicit default port work', parseSshPairingToken('https://localhost/?token=tls', 443) === 'tls')
check('HTTP implicit default port works', parseSshPairingToken('http://localhost/?token=plain', 80) === 'plain')
check('a quoted URL is extracted without its quote', parseSshPairingToken('"http://127.0.0.1:3080/?token=quoted"', 3080) === 'quoted')
check('percent-encoded token characters are decoded exactly once', parseSshPairingToken('http://localhost:3080/?token=abc%2Ddef%5Fghi', 3080) === 'abc-def_ghi')
check('non-token query fields are not returned', parseSshPairingToken('http://localhost:3080/?a=1&token=only&b=2', 3080) === 'only')
for (const [name, log] of [
  ['bare tokens', '?token=bare'],
  ['external hostnames', 'http://example.com:3080/?token=external'],
  ['lookalike loopback domains', 'http://localhost.example.com:3080/?token=spoof'],
  ['non-root paths', 'http://localhost:3080/other/?token=path'],
  ['userinfo', 'http://user:secret@localhost:3080/?token=user'],
  ['empty userinfo syntax', 'http://@localhost:3080/?token=user'],
  ['duplicate token parameters', 'http://localhost:3080/?token=a&token=b'],
  ['empty tokens', 'http://localhost:3080/?token='],
  ['encoded whitespace', 'http://localhost:3080/?token=has%20space'],
  ['encoded newlines', 'http://localhost:3080/?token=has%0aline'],
  ['encoded controls', 'http://localhost:3080/?token=has%00nul'],
  ['encoded DEL', 'http://localhost:3080/?token=has%7fdel'],
  ['encoded C1 controls', 'http://localhost:3080/?token=has%C2%85control'],
  ['invisible format controls', 'http://localhost:3080/?token=has%E2%80%8Bformat'],
  ['plus-as-space', 'http://localhost:3080/?token=has+space'],
  ['malformed percent encoding', 'http://localhost:3080/?token=bad%zz'],
  ['oversized tokens', launched('a'.repeat(4097))],
  ['invalid URLs', 'http://[::1:3080/?token=bad'],
]) check(`parser rejects ${name}`, parseSshPairingToken(log, 3080) === undefined)
check('4096-character tokens remain bounded and supported', parseSshPairingToken(launched('a'.repeat(4096)), 3080)?.length === 4096)
check('oversized captured logs are rejected rather than scanned', parseSshPairingToken('x'.repeat(128 * 1024 + 1), 3080) === undefined)
check('invalid registered ports fail closed', parseSshPairingToken(launched(), '3080') === undefined && parseSshPairingToken(launched(), 0) === undefined)

console.log('2. fixed read-only command and injectable capture')
check('command reads the systemd user journal and falls back to the bounded log',
  remoteTokenCommand().includes('journalctl --user') && remoteTokenCommand().includes('$HOME/.dsh/remote-web.log')
  && remoteTokenCommand().includes('tail -c 65536'))
check('command binds the journal probe to the registered remote port',
  remoteTokenCommand(4000).includes('RS_PORT=4000') && remoteTokenCommand(4000).includes('127.0.0.1:$RS_PORT'))
check('command does not launch or rewrite the remote', !/\bnohup\b|\bdsh\s+web\b|>>|\bcat\b/u.test(remoteTokenCommand()))
// Run only the fixed read command locally, against synthetic logs; never SSH.
// A long-running remote can have megabytes of ordinary output after its URL.
{
  const home = mkdtempSync(join(tmpdir(), 'dsh-ssh-token-log-'))
  try {
    mkdirSync(join(home, '.dsh'))
    const noise = 'ordinary application output without credentials\n'.repeat(4000)
    writeFileSync(join(home, '.dsh/remote-web.log'), launched('old-process-token') + noise
      + launched('current-process-token') + noise + launched('other-port-token', 4000) + noise)
    const output = execFileSync('/bin/sh', ['-c', remoteTokenCommand()], {
      encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 5000, maxBuffer: 128 * 1024,
    })
    check('ordinary output after startup does not hide the current pairing link', parseSshPairingToken(output, 3080) === 'current-process-token')
    check('remote filtering omits unrelated log content', !output.includes('ordinary application output'))
    check('remote filtering still bounds stdout to 64KiB', Buffer.byteLength(output) <= 65536)
  } finally {
    const target = realpathSync(home)
    assert.equal(dirname(target), realpathSync(tmpdir()))
    assert.ok(basename(target).startsWith('dsh-ssh-token-log-'))
    rmSync(target, { recursive: true, force: true })
  }
}
await reject('option-like aliases are rejected at normalization', () => normalizeSsh({ alias: '-oProxyCommand=bad' }), /option/u)
await reject('NUL aliases are rejected at normalization', () => normalizeSsh({ alias: 'gpu\u0000bad' }), /whitespace/u)
const helperHost = fixture().rows[0]
let helperArgs
const helperToken = await readSshPairingToken(helperHost, async (...args) => { helperArgs = args; return captured('helper') })
check('helper returns a token, never a log URL', helperToken === 'helper')
check('helper uses only the registered alias', helperArgs[0] === 'GPU01')
check('helper uses the fixed command', helperArgs[1] === remoteTokenCommand())
check('helper bounds time to ten seconds', helperArgs[2] === 10_000)
check('helper bounds combined SSH capture to 128KiB', helperArgs[3] === 128 * 1024)
let manualCalls = 0
await reject('manual hosts cannot invoke a capture', () => readSshPairingToken({ id: 'manual' }, async () => { manualCalls += 1 }), /unavailable/u)
check('no fallback SSH alias is invented', manualCalls === 0)
const privateOutput = 'PRIVATE-LOG-TOKEN-DO-NOT-ECHO'
for (const [name, capture] of [
  ['nonzero exit', async () => ({ code: 1, stdout: privateOutput, stderr: privateOutput })],
  ['thrown capture', async () => { throw new Error(privateOutput) }],
  ['missing launch URL', async () => ({ code: 0, stdout: privateOutput, stderr: privateOutput })],
  ['other remote port', async () => captured(privateOutput, 4000)],
]) {
  const error = await reject(`helper rejects ${name}`, () => readSshPairingToken(helperHost, capture))
  check(`helper sanitizes ${name}`, !error.message.includes(privateOutput))
}

// Replace the builtin spawn export only inside this standalone test process.
// The production sshCapture runs against fake EventEmitters, never a program.
{
  const childProcess = createRequire(import.meta.url)('node:child_process')
  const originalSpawn = childProcess.spawn
  let plan
  let spawnCount = 0
  let spawnArgs
  let lastChild
  childProcess.spawn = (...args) => {
    spawnCount += 1
    spawnArgs = args
    if (plan === 'throw') throw new Error(privateOutput)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kills = []
    child.kill = signal => {
      child.kills.push(signal)
      queueMicrotask(() => child.emit('close', null))
      return true
    }
    lastChild = child
    const currentPlan = plan
    queueMicrotask(() => currentPlan(child))
    return child
  }
  syncBuiltinESMExports()
  try {
    plan = child => {
      child.stdout.emit('data', Buffer.from('success'))
      child.stderr.emit('data', Buffer.from('warning'))
      child.emit('close', 0)
    }
    let result = await sshCapture('GPU01', remoteTokenCommand())
    check('fake SSH capture preserves separate stdout/stderr', result.code === 0 && result.stdout === 'success' && result.stderr === 'warning')
    check('capture executes the native ssh name, not a shell', spawnArgs[0] === 'ssh' && spawnArgs[2].shell === undefined)
    check('BatchMode and -- protect the registered alias argument', JSON.stringify(spawnArgs[1]) === JSON.stringify(['-o', 'BatchMode=yes', '--', 'GPU01', remoteTokenCommand()]))
    check('capture stdin is noninteractive', spawnArgs[2].stdio[0] === 'ignore')
    plan = child => {
      child.stdout.emit('data', Buffer.alloc(128 * 1024, 'a'))
      child.stderr.emit('data', Buffer.alloc(128 * 1024 + 1, 'b'))
    }
    result = await sshCapture('GPU01', remoteTokenCommand())
    check('default capture kills output beyond 256KiB combined', result.code === -1 && lastChild.kills.includes('SIGKILL'))
    check('default capture retains no more than its byte budget', Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) === 256 * 1024)
    plan = child => {
      child.stdout.emit('data', Buffer.from('abc'))
      child.stderr.emit('data', Buffer.from('def'))
    }
    result = await sshCapture('GPU01', remoteTokenCommand(), 1000, 4)
    check('custom byte limit covers both pipes', result.code === -1 && result.stdout === 'abc' && result.stderr === 'd')
    plan = () => {}
    result = await sshCapture('GPU01', remoteTokenCommand(), 1)
    check('capture deadline kills the fake child and settles', result.code === -1 && lastChild.kills.includes('SIGKILL'))
    plan = child => child.emit('error', new Error('fake spawn error'))
    result = await sshCapture('GPU01', remoteTokenCommand())
    check('asynchronous process errors settle without rejecting', result.code === -1 && result.stderr.includes('fake spawn error'))
    plan = 'throw'
    result = await sshCapture('GPU01', remoteTokenCommand())
    check('synchronous spawn failure is bounded and sanitized', result.code === -1 && !result.stderr.includes(privateOutput))
    const before = spawnCount
    result = await sshCapture('-oProxyCommand=bad', remoteTokenCommand())
    check('option aliases fail before the fake spawn', result.code === -1 && spawnCount === before)
    result = await sshCapture('GPU01', remoteTokenCommand(), 1000, 0)
    check('invalid capture byte limits fail before the fake spawn', result.code === -1 && spawnCount === before)
  } finally {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
}

console.log('3. official Connection admission before body or capture')
for (const [name, connection, expected] of [
  ['missing service', undefined, 503],
  ['legacy-only service', { requestRejection: () => undefined }, 503],
  ['unknown admission object', { admit: () => ({}) }, 503],
  ['boolean admission', { admit: () => true }, 503],
  ['null admission', { admit: () => null }, 503],
  ['empty peer', { admit: () => ({ peer: {} }) }, 503],
  ['unknown principal shape', { admit: () => ({ peer: { principal: { kind: 1 } } }) }, 503],
  ['unauthenticated request', { admit: () => ({ rejection: 401 }) }, 401],
  ['forbidden request', { admit: () => ({ rejection: 403 }) }, 403],
  ['unknown rejection status', { admit: () => ({ rejection: 500 }) }, 503],
  ['rejection overrides a peer', { admit: () => ({ rejection: 401, ...owner() }) }, 401],
  ['non-owner peer', { admit: () => ({ peer: { principal: { kind: 'delegate' } } }) }, 403],
  ['throwing service', { admit: () => { throw new Error(privateOutput) } }, 503],
  ['async unknown API', { admit: () => Promise.resolve(owner()) }, 503],
  ['rejected unknown API', { admit: () => Promise.reject(new Error(privateOutput)) }, 503],
]) {
  const env = fixture()
  env.connection = connection
  const req = request()
  const res = await invoke(env.route, req)
  check(`${name} fails closed with ${expected}`, res.status === expected)
  check(`${name} never reads a body or runs SSH`, req.bodyReads === 0 && env.captures === 0)
  check(`${name} does not expose remote or exception text`, !res.text.includes(privateOutput))
}
{
  const env = fixture({ getConnection: () => { throw new Error(privateOutput) } })
  const res = await invoke(env.route)
  check('throwing lazy service lookup is sanitized', res.status === 503 && !res.text.includes(privateOutput) && env.captures === 0)
}
{
  const env = fixture()
  env.connection = { admit(req) { env.admissions += 1; return req.headers.cookie === 'dsh-auth-test=owned' ? owner() : { rejection: 401 } } }
  const req = request()
  const res = await invoke(env.route, req)
  check('Desktop forwarded request without Origin authenticates through Connection', req.headers.origin === undefined && res.status === 200 && env.admissions === 1)
  check('success response is bound to the registered identity', res.body.id === 'gpu' && res.body.url === helperHost.url && res.body.ssh.alias === 'GPU01' && res.body.ssh.remotePort === 3080)
  check('success returns only metadata and token', Object.keys(res.body).sort().join(',') === 'id,ssh,token,url' && res.body.token === 'current_token-ABC')
  check('credential response is never cached', res.headers['cache-control'] === 'no-store')
  check('credential response suppresses referrers', res.headers['referrer-policy'] === 'no-referrer')
  check('credential response does not widen CORS', res.headers['access-control-allow-origin'] === undefined)
}
{
  const env = fixture()
  env.connection = { admit: () => ({ rejection: 401 }) }
  const req = request(undefined, { headers: { host: '127.0.0.1:65224', 'content-type': 'application/json' } })
  const res = await invoke(env.route, req)
  check('loopback without official authentication cannot obtain a credential', res.status === 401 && env.captures === 0)
}
for (const [name, mutate] of [
  ['external socket', req => { req.socket.remoteAddress = '192.0.2.1' }],
  ['external Host', req => { req.headers.host = 'example.com:65224' }],
  ['cross-site marker', req => { req.headers['sec-fetch-site'] = 'cross-site' }],
  ['different loopback Origin', req => { req.headers.origin = 'http://127.0.0.1:9999' }],
  ['raw unproxied dsh-app Origin', req => { req.headers.origin = 'dsh-app://app' }],
]) {
  const env = fixture()
  const req = request()
  mutate(req)
  const res = await invoke(env.route, req)
  check(`${name} is blocked before admission, body or SSH`, res.status === 403 && env.admissions === 0 && req.bodyReads === 0 && env.captures === 0)
}
{
  const env = fixture()
  let current
  const route = makeRoute(env.registry, {}, { getConnection: () => current, capture: (...args) => env.capture(...args) })
  check('missing Connection initially returns 503', (await invoke(route)).status === 503)
  current = { admit: owner }
  check('lazy lookup notices a later official Connection service', (await invoke(route)).status === 200)
}

console.log('4. narrow POST payload and registered host selection')
for (const [name, body, options, expected] of [
  ['GET', undefined, { method: 'GET' }, 405],
  ['non-JSON content type', undefined, { headers: { host: '127.0.0.1:65224', 'content-type': 'text/plain' } }, 415],
  ['unknown content-type shape', undefined, { headers: { host: '127.0.0.1:65224', 'content-type': ['application/json'] } }, 415],
  ['malformed JSON', '{bad', {}, 400],
  ['array payload', '[]', {}, 400],
  ['missing url', {}, {}, 400],
  ['unregistered requested URL', { url: 'http://example.com' }, {}, 409],
  ['injected SSH command', { url: helperHost.url, command: 'touch /tmp/evil' }, {}, 400],
  ['injected SSH alias', { url: helperHost.url, alias: 'other' }, {}, 400],
  ['injected log path', { url: helperHost.url, logPath: '/secret' }, {}, 400],
  ['unknown host id', undefined, { url: '/api/remote-ssh/hosts/unknown/pair-token' }, 404],
  ['bad encoded id', undefined, { url: '/api/remote-ssh/hosts/%xx/pair-token' }, 400],
  ['oversized body', '{"url":"' + 'x'.repeat(64 * 1024) + '"}', {}, 400],
]) {
  const env = fixture()
  const req = request(body, options)
  const res = await invoke(env.route, req)
  check(`${name} is rejected with ${expected} and no SSH`, res.status === expected && env.captures === 0)
}
{
  const env = fixture()
  delete env.rows[0].ssh
  const res = await invoke(env.route)
  check('manual registered hosts remain manual', res.status === 400 && env.captures === 0)
}
{
  const env = fixture()
  env.rows[0].ssh.alias = '-oProxyCommand=bad'
  const res = await invoke(env.route)
  check('malformed persisted aliases cannot reach SSH', res.status === 400 && env.captures === 0)
}
{
  const env = fixture()
  env.rows[0].url = 'http://example.com:3080'
  const res = await invoke(env.route, request({ url: env.rows[0].url }))
  check('a tampered SSH row cannot target an external origin', res.status === 400 && env.captures === 0)
}
{
  const env = fixture()
  const req = request({}, { method: 'GET', url: '/api/remote-ssh/hosts' })
  env.connection = undefined
  const res = await invoke(env.route, req)
  check('existing nonsensitive host-list behavior is unchanged', res.status === 200 && res.body.hosts.length === 1)
}

console.log('5. concurrency, cooldown, late registry changes and sanitized failures')
{
  const env = fixture()
  const gate = deferred()
  const entered = deferred()
  env.capture = async () => { env.captures += 1; entered.resolve(); return gate.promise }
  const first = invoke(env.route)
  await entered.promise
  const second = invoke(env.route)
  await turn()
  check('concurrent requests share one active SSH read', env.captures === 1)
  gate.resolve(captured('shared'))
  const [a, b] = await Promise.all([first, second])
  check('both concurrent callers get their bound recovery result', a.status === 200 && b.status === 200 && a.body.token === 'shared' && b.body.token === 'shared')
  const cooldown = await invoke(env.route)
  check('completed work is not a token cache and is rate-limited', cooldown.status === 429 && env.captures === 1 && !cooldown.text.includes('shared'))
  env.clock += 10_001
  env.capture = async () => { env.captures += 1; return captured('fresh') }
  const fresh = await invoke(env.route)
  check('after cooldown recovery reads the current log again', fresh.status === 200 && fresh.body.token === 'fresh' && env.captures === 2)
}
for (const [name, change] of [
  ['deletion', env => { env.rows = [] }],
  ['origin edit', env => { env.rows[0].url = 'http://127.0.0.1:3110' }],
  ['alias edit', env => { env.rows[0].ssh.alias = 'GPU02' }],
  ['remote-port edit', env => { env.rows[0].ssh.remotePort = 4000 }],
]) {
  const env = fixture()
  const gate = deferred()
  const entered = deferred()
  env.capture = async () => { env.captures += 1; entered.resolve(); return gate.promise }
  const pending = invoke(env.route)
  await entered.promise
  change(env)
  gate.resolve(captured(privateOutput))
  const res = await pending
  check(`late ${name} discards the old credential`, res.status === 409 && !res.text.includes(privateOutput) && res.body.token === undefined)
}
{
  const env = fixture()
  const gate = deferred()
  const entered = deferred()
  env.capture = async () => { env.captures += 1; entered.resolve(); return gate.promise }
  const first = invoke(env.route)
  await entered.promise
  env.rows[0].ssh.alias = 'GPU02'
  const changed = await invoke(env.route)
  check('a changed identity cannot join another host snapshot in flight', changed.status === 409 && env.captures === 1)
  gate.resolve(captured(privateOutput))
  check('original waiter also rechecks the edited identity', (await first).status === 409)
}
for (const [name, capture] of [
  ['SSH exit error', async () => ({ code: 255, stdout: privateOutput, stderr: privateOutput })],
  ['capture exception', async () => { throw new Error(privateOutput) }],
  ['wrong-port log', async () => captured(privateOutput, 4000)],
  ['missing URL', async () => ({ code: 0, stdout: privateOutput, stderr: privateOutput })],
]) {
  const env = fixture({ capture })
  const res = await invoke(env.route)
  check(`${name} returns a sanitized manual-fallback failure`, res.status === 502 && !res.text.includes(privateOutput) && res.body.token === undefined)
  check(`${name} response remains no-store/no-referrer`, res.headers['cache-control'] === 'no-store' && res.headers['referrer-policy'] === 'no-referrer')
}
{
  const env = fixture()
  env.registry.read = () => { throw new Error(privateOutput) }
  const res = await invoke(env.route)
  check('unexpected registry errors do not expose private diagnostics', res.status === 500 && !res.text.includes(privateOutput))
}
await turn()
console.log(`all ${checks} offline SSH pairing checks passed`)
