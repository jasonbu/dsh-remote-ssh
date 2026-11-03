/** Local-only functional rc matrix. Real JS and pnpm-style sh shims; no SSH. */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { remoteLaunchCommand, remoteProcessCommand, startupDiagnostic } from '../lib/index.js'

const root = mkdtempSync(join(tmpdir(), 'rs-rc-'))
const shells = ['sh', 'bash', 'zsh', 'dash'].map(name => ({ name,
  path: spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim(),
})).filter(shell => shell.path)
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const secret = 'RC_SECRET_TOKEN_CREDENTIAL_NEVER_RETURN'
let count = 0

// Observe completion through filesystem events, with one deadline and no polling.
function completion(home, attempt) {
  const path = join(home, `.dsh/remote-web-${attempt}.exit`)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { watcher.close(); reject(new Error('fixture deadline exceeded')) }, 6000)
    const check = () => { if (existsSync(path)) { clearTimeout(timer); watcher.close(); resolve() } }
    const watcher = watch(join(home, '.dsh'), check)
    check()
  })
}
function run(shell, home, command) {
  const result = spawnSync(shell.path, ['-c', command], { encoding: 'utf8', timeout: 8000,
    env: { HOME: home, ZDOTDIR: home, SHELL: shell.path, PATH: '/usr/bin:/bin', TERM: 'dumb' },
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  // sshd's initial shell can itself emit rc noise before our command runs.
  // Manager consumes only exact protocol lines and never publishes raw capture.
  return result.stdout.split(/\r?\n/u).filter(line => /^RS_[A-Z_]+$/u.test(line) && line !== 'RS_SSH_CONNECTED').join('\n')
}
function fixture(shell, kind) {
  const home = join(root, `${shell.name}-${kind}-${count++}`)
  const bin = join(home, 'arbitrary custom tools/bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(home, '.dsh'))
  const tools = join(home, 'portable-tools')
  mkdirSync(tools)
  for (const name of ['nohup', 'mkdir', 'tee', 'mv', 'tail', 'grep', 'cat']) {
    const path = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
    assert.ok(path.startsWith('/'))
    symlinkSync(path, join(tools, name))
  }
  // No system node can accidentally satisfy missing-node on Linux CI.
  const rc = `printf '%s\\n' '${secret}'\nprintf '%s\\n' '${secret}' >&2\nexport PATH=${quote(bin)}:${quote(tools)}\n`
  const file = shell.name === 'bash' ? '.bashrc' : shell.name === 'zsh' ? '.zshrc' : '.profile'
  writeFileSync(join(home, file), rc)
  if (shell.name === 'bash') writeFileSync(join(home, '.bash_profile'), `echo '${secret}'\nexit 77\n`)
  if (kind !== 'missing-node') {
    if (kind === 'old-node') {
      writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf "18\\n"\n')
      chmodSync(join(bin, 'node'), 0o755)
    } else symlinkSync(process.execPath, join(bin, 'node'))
  }
  if (kind !== 'missing-dsh') {
    const js = join(bin, 'entry.js')
    const body = kind === 'exit' ? `console.error('Cannot find module SECRET_TOKEN');process.exit(17)`
      : `console.log('FIXTURE_OK', JSON.stringify(process.argv.slice(2)), process.version);console.log('CHILD_NODE_OK', require('node:child_process').spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim() === process.execPath);console.log('http://127.0.0.1:3199/?token=PAIRING_SECRET')`
    writeFileSync(js, '#!/usr/bin/env node\n' + body + '\n')
    chmodSync(js, 0o755)
    if (kind === 'shim') writeFileSync(join(bin, 'dsh'), '#!/bin/sh\nexec node "${0%/*}/entry.js" "$@"\n')
    else symlinkSync(js, join(bin, 'dsh'))
    chmodSync(join(bin, 'dsh'), 0o755)
  }
  if (kind === 'alias') writeFileSync(join(home, file), rc + "alias dsh='echo alias'\n")
  if (kind === 'function') writeFileSync(join(home, file), rc + 'dsh() { echo function; }\n')
  return home
}
try {
  assert.ok(shells.some(shell => shell.name === 'bash'))
  for (const shell of shells) {
    console.log(`shell: ${shell.name} (${shell.path})`)
    for (const kind of ['js', 'shim', 'missing-dsh', 'missing-node', 'old-node', 'alias', 'function', 'exit']) {
      const home = fixture(shell, kind)
      const attempt = `fixture-${count}`
      const stdout = run(shell, home, remoteLaunchCommand(3199, attempt))
      const expected = { 'missing-dsh': 'RS_ERR_DSH_NOT_FOUND', 'missing-node': 'RS_ERR_NODE_NOT_FOUND',
        'old-node': 'RS_ERR_NODE_TOO_OLD', alias: 'RS_ERR_COMMAND_UNSUPPORTED', function: 'RS_ERR_COMMAND_UNSUPPORTED' }[kind]
      if (expected) {
        assert.equal(stdout, expected, `${shell.name}/${kind}`)
        assert.ok(startupDiagnostic(stdout))
      } else {
        assert.equal(stdout, 'RS_LAUNCHED', `${shell.name}/${kind}`)
        await completion(home, attempt)
        const status = run(shell, home, remoteProcessCommand(attempt))
        if (kind === 'exit') {
          assert.equal(status, 'RS_EXIT_MODULE')
          assert.ok(!startupDiagnostic(status).includes('SECRET_TOKEN'))
        } else {
          const log = readFileSync(join(home, `.dsh/remote-web-${attempt}.log`), 'utf8')
          assert.ok(log.includes('FIXTURE_OK ["web","--port","3199","--no-open"]'), log)
          assert.ok(readFileSync(join(home, '.dsh/remote-web.log'), 'utf8').includes('PAIRING_SECRET'))
          assert.ok(!log.includes(secret))
          assert.ok(log.includes('CHILD_NODE_OK true'))
        }
      }
      console.log(`  ok ${kind}`)
    }
  }
  assert.throws(() => remoteLaunchCommand(3199, '../unsafe'), /attempt/)
  assert.throws(() => remoteLaunchCommand('3199; echo bad'), /port/)
  assert.equal(startupDiagnostic(`token=secret\nRS_ERR_NODE_TOO_OLD with secret`), undefined)
  console.log(`all ${count} rc-shell fixtures passed`)
} finally {
  // root is a direct mkdtemp result with this fixed prefix, not a computed delete target.
  assert.ok(root.startsWith(join(tmpdir(), 'rs-rc-')))
  rmSync(root, { recursive: true, force: true })
}
