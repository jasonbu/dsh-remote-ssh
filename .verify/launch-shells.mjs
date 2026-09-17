/**
 * Functional shell-matrix test for the remote launch command.
 *
 * remoteLaunchCommand() produces one POSIX sh script that sshd hands to the
 * remote login shell with -c. This test executes the exact same string under
 * every shell it can find (sh, bash, zsh) against fake HOME trees — the
 * zjsuan04 shape (dsh only inside nvm), a bare machine, an nvm node that is
 * too old, and the ~/.npm-global fallback — asserting the RS_* markers and
 * that no shell ever trips over a glob it cannot expand. No host is
 * contacted and no real dsh web is started: the fake dsh is a JS file that
 * just logs its argv.
 *
 * Not shipped (`files` in package.json omits this directory).
 *
 * Usage:
 *   node .verify/launch-shells.mjs
 */

const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const { spawnSync } = await import('node:child_process')
const { remoteLaunchCommand } = await import('../lib/index.js')

const failures = []
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failures.push(label)
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -- ${detail}`}`)
  }
}

// Everything the script needs (find, sort, tail, sed, cut, grep, mkdir,
// nohup) lives in /usr/bin or /bin on both macOS and Linux, and neither
// dsh nor node is reachable from there, which is exactly the point.
const BARE_PATH = '/usr/bin:/bin'

const writeFakeDsh = (path) => {
  // Must be JavaScript: the launch line runs it as `"$NODE_BIN" "$DSH_BIN"`.
  writeFileSync(path, '#!/usr/bin/env node\nconsole.log("FAKE_DSH_OK", process.argv.slice(2).join(" "))\n')
  chmodSync(path, 0o755)
}

const writeFakeNode = (path, version) => {
  if (version === undefined) {
    symlinkSync(process.execPath, path)
    return
  }
  writeFileSync(path, `#!/bin/sh\necho "v${version}"\n`)
  chmodSync(path, 0o755)
}

const shells = ['sh', 'bash', 'zsh'].filter(name =>
  spawnSync('sh', ['-c', `command -v ${name} >/dev/null 2>&1`]).status === 0)

const run = (shell, script, home) => {
  const result = spawnSync(shell, ['-c', script], {
    env: { HOME: home, PATH: BARE_PATH },
    encoding: 'utf8',
  })
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const waitFor = (predicate, ms = 2000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    sleep(50)
  }
  return predicate()
}

const PORT = 3199
const launch = remoteLaunchCommand(PORT)

console.log(`shells under test: ${shells.join(', ')}`)

for (const shell of shells) {
  console.log(`\n${shell}`)

  // 1. the zjsuan04 shape: dsh installed with nvm's default prefix only
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-a-'))
    const bin = join(home, '.nvm/versions/node/v24.21.0/bin')
    mkdirSync(bin, { recursive: true })
    writeFakeDsh(join(bin, 'dsh'))
    writeFakeNode(join(bin, 'node'))
    const result = run(shell, launch, home)
    check('finds dsh inside nvm and launches (RS_LAUNCHED)',
      result.stdout.includes('RS_LAUNCHED'), `${result.stdout} / ${result.stderr}`)
    const log = join(home, '.dsh/remote-web.log')
    check('the launched dsh receives the web arguments',
      waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes(`FAKE_DSH_OK web --port ${PORT} --no-open`)),
      log)
    check('no glob-no-match noise from this shell',
      !result.stderr.includes('no matches found'), result.stderr)
    rmSync(home, { recursive: true, force: true })
  }

  // 2. bare machine: nothing on the ssh PATH, no nvm, no ~/.npm-global
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-b-'))
    const result = run(shell, launch, home)
    check('reports RS_ERR_DSH_NOT_FOUND on a bare machine',
      result.stdout.includes('RS_ERR_DSH_NOT_FOUND'), `${result.stdout} / ${result.stderr}`)
    check('no glob-no-match noise from this shell',
      !result.stderr.includes('no matches found'), result.stderr)
    rmSync(home, { recursive: true, force: true })
  }

  // 3. nvm node older than 20 is refused
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-c-'))
    const bin = join(home, '.nvm/versions/node/v18.20.4/bin')
    mkdirSync(bin, { recursive: true })
    writeFakeDsh(join(bin, 'dsh'))
    writeFakeNode(join(bin, 'node'), '18.20.4')
    const result = run(shell, launch, home)
    check('refuses to launch under node 18 (RS_ERR_NODE_TOO_OLD)',
      result.stdout.includes('RS_ERR_NODE_TOO_OLD'), `${result.stdout} / ${result.stderr}`)
    rmSync(home, { recursive: true, force: true })
  }

  // 4. the ~/.npm-global fallback
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-d-'))
    const globalBin = join(home, '.npm-global/bin')
    mkdirSync(globalBin, { recursive: true })
    writeFakeDsh(join(globalBin, 'dsh'))
    const nvmBin = join(home, '.nvm/versions/node/v24.21.0/bin')
    mkdirSync(nvmBin, { recursive: true })
    writeFakeNode(join(nvmBin, 'node'))
    const result = run(shell, launch, home)
    check('falls back to ~/.npm-global/bin/dsh (RS_LAUNCHED)',
      result.stdout.includes('RS_LAUNCHED'), `${result.stdout} / ${result.stderr}`)
    const log = join(home, '.dsh/remote-web.log')
    check('the fallback dsh is the one launched',
      waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes('FAKE_DSH_OK web')),
      log)
    rmSync(home, { recursive: true, force: true })
  }
}

console.log('')
if (failures.length > 0) {
  console.log(`FAILED: ${failures.length}`)
  process.exitCode = 1
} else {
  console.log('all launch-shell checks passed')
}