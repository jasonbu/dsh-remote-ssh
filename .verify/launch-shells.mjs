/**
 * Functional shell-matrix test for the remote launch command.
 *
 * remoteLaunchCommand() produces one POSIX sh script that sshd hands to the
 * remote login shell with -c. This test executes the exact same string under
 * every shell it can find (sh, bash, zsh) against fake HOME trees and asserts
 * the RS_* markers, that no shell ever trips over a glob it cannot expand,
 * and that discovery picks the real executables.
 *
 * The fake nvm trees are faithful on purpose: a real `~/.nvm/versions/node`
 * layout contains the versions root (a directory literally named `node`),
 * `include/node` (headers), and `lib/node_modules` besides `bin/node` — all
 * bait for a naive `-name node` find, which sorts `include/node` ahead of
 * the binary and picks a directory that cannot execute. That exact bug
 * shipped once and was caught by a dry-run probe on a real host, not by the
 * first version of this test; the trees here keep it from coming back.
 *
 * No host is contacted and no real dsh web is started: the fake dsh is either
 * a JS file that just logs its argv and its own path (the npm/nvm shape) or a
 * #!/bin/sh stub that echoes its argv (the pnpm shim shape).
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
  // It logs its own path so tests can tell WHICH dsh copy was launched.
  writeFileSync(path, '#!/usr/bin/env node\nconsole.log("FAKE_DSH_OK", process.argv.slice(2).join(" "), "from", process.argv[1])\n')
  chmodSync(path, 0o755)
}

const writeFakeShimDsh = (path) => {
  // Mirrors the real pnpm global bin: a #!/bin/sh shim, NOT a JS entry. The
  // launch line must exec it directly; feeding it to node is a syntax error.
  writeFileSync(path, '#!/bin/sh\necho "FAKE_SHIM_DSH_OK" "$@"\n')
  chmodSync(path, 0o755)
}

const writeFakeNode = (path, prints) => {
  if (prints === undefined) {
    symlinkSync(process.execPath, path)
    return
  }
  writeFileSync(path, `#!/bin/sh\necho "v${prints}"\n`)
  chmodSync(path, 0o755)
}

const makeNvmTree = (home, version, { withDsh = true, nodePrints } = {}) => {
  const base = join(home, `.nvm/versions/node/${version}`)
  mkdirSync(join(base, 'bin'), { recursive: true })
  mkdirSync(join(base, 'include/node'), { recursive: true })
  mkdirSync(join(base, 'lib/node_modules'), { recursive: true })
  writeFakeNode(join(base, 'bin/node'), nodePrints)
  if (withDsh) writeFakeDsh(join(base, 'bin/dsh'))
  return base
}

const shells = ['sh', 'bash', 'zsh'].filter(name =>
  spawnSync('sh', ['-c', `command -v ${name} >/dev/null 2>&1`]).status === 0)

const run = (shell, script, home, extraEnv = {}) => {
  const result = spawnSync(shell, ['-c', script], {
    env: { HOME: home, PATH: BARE_PATH, ...extraEnv },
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
    makeNvmTree(home, 'v24.21.0')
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
    makeNvmTree(home, 'v18.20.4', { nodePrints: '18.20.4' })
    const result = run(shell, launch, home)
    check('refuses to launch under node 18 (RS_ERR_NODE_TOO_OLD)',
      result.stdout.includes('RS_ERR_NODE_TOO_OLD'), `${result.stdout} / ${result.stderr}`)
    rmSync(home, { recursive: true, force: true })
  }

  // 4. the ~/.npm-global fallback
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-d-'))
    makeNvmTree(home, 'v24.21.0', { withDsh: false })
    const globalBin = join(home, '.npm-global/bin')
    mkdirSync(globalBin, { recursive: true })
    writeFakeDsh(join(globalBin, 'dsh'))
    const result = run(shell, launch, home)
    check('falls back to ~/.npm-global/bin/dsh (RS_LAUNCHED)',
      result.stdout.includes('RS_LAUNCHED'), `${result.stdout} / ${result.stderr}`)
    const log = join(home, '.dsh/remote-web.log')
    check('the fallback dsh is the one launched',
      waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes('FAKE_DSH_OK web')),
      log)
    rmSync(home, { recursive: true, force: true })
  }

  // 5. two nvm versions: the newest one wins
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-e-'))
    makeNvmTree(home, 'v18.20.4', { nodePrints: '18.20.4' })
    const newest = makeNvmTree(home, 'v24.21.0')
    const result = run(shell, launch, home)
    check('launches when any version is current (RS_LAUNCHED)',
      result.stdout.includes('RS_LAUNCHED'), `${result.stdout} / ${result.stderr}`)
    const log = join(home, '.dsh/remote-web.log')
    check('the v24 dsh is the one launched, not the v18 one',
      waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes(`from ${join(newest, 'bin/dsh')}`)),
      log)
    rmSync(home, { recursive: true, force: true })
  }

  // 6. the pnpm shape: global bin invisible to the ssh PATH, dsh is a sh
  //    shim carrying its own node next to it (the idc_h20_33 layout)
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-f-'))
    const pnpmBin = join(home, '.local/share/pnpm/bin')
    mkdirSync(pnpmBin, { recursive: true })
    writeFakeNode(join(pnpmBin, 'node'), '24.21.0')
    writeFakeShimDsh(join(pnpmBin, 'dsh'))
    const result = run(shell, launch, home)
    check('finds the pnpm shim and launches (RS_LAUNCHED)',
      result.stdout.includes('RS_LAUNCHED'), `${result.stdout} / ${result.stderr}`)
    const log = join(home, '.dsh/remote-web.log')
    check('the shim is exec\'d directly (its sh body runs, node never parses it)',
      waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes(`FAKE_SHIM_DSH_OK web --port ${PORT} --no-open`)),
      log)
    check('no glob-no-match noise from this shell',
      !result.stderr.includes('no matches found'), result.stderr)
    rmSync(home, { recursive: true, force: true })
  }

  // 7. a pnpm shim whose managed node is older than 20 is refused before launch
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-g-'))
    const pnpmBin = join(home, '.local/share/pnpm/bin')
    mkdirSync(pnpmBin, { recursive: true })
    writeFakeNode(join(pnpmBin, 'node'), '18.20.4')
    writeFakeShimDsh(join(pnpmBin, 'dsh'))
    const result = run(shell, launch, home)
    check('refuses a pnpm shim under node 18 (RS_ERR_NODE_TOO_OLD)',
      result.stdout.includes('RS_ERR_NODE_TOO_OLD'), `${result.stdout} / ${result.stderr}`)
    check('nothing was launched',
      !existsSync(join(home, '.dsh/remote-web.log')), 'log exists but should not')
    rmSync(home, { recursive: true, force: true })
  }

  // 8. a relocated pnpm home is honored through $PNPM_HOME
  {
    const home = mkdtempSync(join(tmpdir(), 'rs-launch-h-'))
    const pnpmHome = join(home, 'relocated-pnpm')
    const pnpmBin = join(pnpmHome, 'bin')
    mkdirSync(pnpmBin, { recursive: true })
    writeFakeNode(join(pnpmBin, 'node'), '24.21.0')
    writeFakeShimDsh(join(pnpmBin, 'dsh'))
    const result = run(shell, launch, home, { PNPM_HOME: pnpmHome })
    check('honors $PNPM_HOME when the default dirs are empty (RS_LAUNCHED)',
      result.stdout.includes('RS_LAUNCHED'), `${result.stdout} / ${result.stderr}`)
    const log = join(home, '.dsh/remote-web.log')
    check('the relocated shim is the one launched',
      waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes('FAKE_SHIM_DSH_OK web')),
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