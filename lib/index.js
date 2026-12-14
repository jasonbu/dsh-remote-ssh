/**
 * dsh-remote-ssh — Node half.
 *
 * Fork of hutao562/dsh-remote-dsh (upstream:
 * https://github.com/hutao562/dsh-remote-dsh), extended into a single-package
 * fleet bridge: the LOCAL role owns the host registry, the SSH tunnel
 * lifecycle, the remote `dsh web` bootstrap (ssh + nohup), and the
 * `/api/remote-ssh` route family; the PEER role publishes this host's session,
 * workspace, and pending-interaction state on a loopback route for the local
 * controller's browser to read.
 *
 * Which half runs depends on the row's `role` config:
 *
 *  - `local` (default): the remote-host registry (`$DSH_HOME/remote-ssh.json`,
 *    schema v2 — each host may carry an `ssh` block with the `~/.ssh/config`
 *    alias and the two ports) plus:
 *
 *      - `/hosts` CRUD (rows now carry the ssh block and live tunnel state),
 *      - `/probe` liveness probe (unchanged from upstream),
 *      - `/tunnels/<id>/start` and `/tunnels/<id>/stop`, plus `GET /tunnels`.
 *
 *    A host with an `ssh` block gets a managed tunnel: `ssh -N -L` bound to
 *    loopback, restarted with capped backoff while the user wants it up (the
 *    ONLY automatic resurrection — see {@link TunnelManager}), and a one-shot
 *    remote bootstrap: when the forwarded port answers nothing, the remote
 *    `dsh web` is started through the same ssh alias with `nohup` (official
 *    `dsh web --port <n> --no-open`, no remote-side service manager, and the
 *    inherited `SSH_CONNECTION` makes DSH's own SSH detection disable the
 *    remote's desktop-facing features for free).
 *
 *  - `peer`: this host publishes its own state on
 *    `/api/remote-ssh/self-status`. Payload v6 keeps the anonymous v5 badge
 *    rows and adds `detail` — workspaces (from `ctx.workspaceRegistry`) with
 *    their sessions (id, title, cwd, running, pending) — which the local
 *    controller renders as the fused `code-repo-all @ GPU01` sidebar rows.
 *    `reportDetail: false` on the peer row turns the detail block off for
 *    operators who do not want titles to leave the machine. The browser half
 *    is suppressed through an index injection, except for the `?rs-open=`
 *    deep-link listener.
 *
 * Peer mode exists because DSH sends no CORS headers, so a local page can never
 * read a remote `/api`, and a remote `/api` cookie is HttpOnly, so the page
 * could not hand it to its own Host half either. The only ways to learn a remote
 * instance's state are therefore "hold a credential" or "let the remote report
 * it" — this is the second, and it needs no credential on either side.
 *
 * Why a peer route is reachable at all: a local port forward (ssh -L, frpc
 * visitor) terminates the connection on the REMOTE's loopback, so the peer's
 * loopback fence passes exactly as it does for a local browser.
 *
 * This file is hand-authored and dependency-free — no build step, and no bare
 * specifier that would need resolution my own package directory cannot provide.
 *
 * @module dsh-remote-ssh
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

/** Prefix claimed on the web server. Longer than `/api`, so it wins the longest-prefix match. */
const ROUTE_PREFIX = '/api/remote-ssh'

/** Path a peer serves its own session state on. */
const SELF_STATUS_PATH = '/api/remote-ssh/self-status'

/** Registry file schema version. v2 adds the per-host `ssh` block. */
const CONFIG_VERSION = 2

/**
 * State-payload contract version. A reader ignores a peer reporting one it does
 * not know.
 *
 * 3 — `{ running, ageMs }` rows.
 * 4 — a row may additionally carry `pending`.
 * 5 — a row may additionally carry `completedAgeMs`.
 * 6 — the payload may additionally carry `detail` (workspaces with titled
 *     sessions) for the fused sidebar; the anonymous rows are unchanged.
 *
 * Every field is additive, so older readers still read a newer peer (they
 * ignore what they do not know) and a v6 reader still reads a v3 peer.
 */
const STATUS_VERSION = 6

/** Upper bound on session rows one peer report carries. */
const STATUS_SESSION_CAP = 500

/** Bound on a request body this plugin will read. */
const MAX_BODY_BYTES = 64 * 1024

/** Bound on one probe round-trip. */
const PROBE_TIMEOUT_MS = 3000

/** Bound on one session-list read inside the peer route. */
const STATUS_TIMEOUT_MS = 3000

/** Bound on one peer self-status read the Host performs for the browser half. */
const PEER_STATUS_TIMEOUT_MS = 5000

/** Most of one peer self-status body this plugin will buffer (v6 `detail` included). */
const PEER_STATUS_BODY_BYTES = 2 * 1024 * 1024

/** How much of a probed response body is kept for DSH fingerprinting. */
const PROBE_BODY_BYTES = 64 * 1024

/** Local port range the registry auto-assigns from when a host row omits one. */
const LOCAL_PORT_RANGE = Object.freeze({ first: 3100, last: 3199 })

/** Default remote `dsh web` port (the official default the remote itself uses). */
const DEFAULT_REMOTE_PORT = 3080

/** Reconnect backoff ladder for a tunnel the user wants up, in milliseconds. */
const TUNNEL_BACKOFF_MS = Object.freeze([1000, 2000, 4000, 8000, 15000, 30000])

/** Grace before the first probe after a tunnel child appears, in milliseconds. */
const TUNNEL_FIRST_PROBE_DELAY_MS = 800

/** How long the remote bootstrap waits for the remote port to answer, in milliseconds. */
const REMOTE_BOOTSTRAP_TIMEOUT_MS = 90_000

/** Cadence of the remote-ready probe while a tunnel is up, in milliseconds. */
const TUNNEL_PROBE_INTERVAL_MS = 10_000

/**
 * Required services. `connection.authentication` admits the pairing route's
 * owner re-check on DSH 0.3 (without it, accessing the Connection service's
 * authentication property fails the inject guard). `sessionController` /
 * `workspaceRegistry` are read optionally at request time.
 */
export const inject = ['webServer', 'connection.authentication']

/**
 * Resolve the harness home the same way the rest of DSH does: an explicit
 * `DSH_HOME`, else `~/.dsh`.
 * @returns absolute harness home path.
 */
function dshHome() {
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim() !== '') {
    return env.trim().replace(/^~(?=\/|$)/u, homedir())
  }
  return join(homedir(), '.dsh')
}

/**
 * Whether a hostname is loopback.
 * @param name - hostname from a parsed URL.
 * @returns true for the loopback spellings.
 */
export function isLoopbackHostname(name) {
  return name === '127.0.0.1' || name === 'localhost' || name === '::1' || name === '[::1]'
}

/**
 * Normalize a user-supplied remote address to a bare origin.
 *
 * Only `http:`/`https:` survive, and the result is `scheme://host:port` with no
 * path, query, or fragment — the panel always embeds the remote root.
 * @param value - raw address from the request body.
 * @returns the normalized origin.
 * @throws when the value is not a usable http(s) URL.
 */
function normalizeOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('url is required')
  }
  let parsed
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new Error(`url is not a valid URL: ${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`url must use http or https, got ${parsed.protocol}`)
  }
  return parsed.origin
}

/**
 * Whether an origin's hostname is loopback.
 *
 * This is not a security check — it is the design premise. The remote DSH's
 * browser-session cookie is `HttpOnly; SameSite=Strict`, so a remote reachable
 * only at a public domain cannot be embedded: the iframe is cross-site, the
 * cookie is withheld, and even the remote's index.html answers 401. A loopback
 * address is same-site with the GUI page (SameSite ignores the port), which is
 * what makes the cookie flow.
 * @param origin - normalized origin.
 * @returns true when the hostname is loopback.
 */
export function isLoopbackOrigin(origin) {
  try {
    return isLoopbackHostname(new URL(origin).hostname)
  } catch {
    return false
  }
}

/**
 * Loopback fence for the plugin's own routes.
 *
 * `/api/remote-ssh` is matched by the web server's longest-prefix rule, so the
 * Connection plugin's fence never runs for these requests and this handler owns
 * the decision. The posture mirrors `isTrustedApiRequest`: bind on the socket
 * peer and the Host header, refuse an explicit cross-site marker, and require
 * any attached Origin to equal the Host.
 *
 * `allowLoopbackOrigin` is the one deliberate widening, used only by the
 * read-only peer status route: a page on ANOTHER loopback port (the local DSH
 * GUI at 127.0.0.1:3080 reading a peer at 127.0.0.1:3081) is same-site but
 * cross-origin, so its Origin cannot equal the Host. Accepting a loopback
 * Origin there lets the local GUI read peer state directly instead of routing
 * it through a Host half — and the payload carries nothing the fence needs to
 * protect beyond loopback reachability itself.
 * @param request - incoming Node request.
 * @param allowLoopbackOrigin - accept any loopback Origin (never a remote one).
 * @returns true when the request may reach the route family.
 */
function isLoopbackRequest(request, allowLoopbackOrigin) {
  const address = request.socket?.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const host = request.headers.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  let originUrl
  try {
    originUrl = new URL(origin)
  } catch {
    return false
  }
  if (originUrl.host === hostUrl.host) return true
  return allowLoopbackOrigin === true && isLoopbackHostname(originUrl.hostname)
}

/**
 * Write one JSON response, optionally as a CORS-readable loopback response.
 * @param response - Node response.
 * @param status - HTTP status code.
 * @param body - JSON-serializable payload.
 * @param origin - the request Origin to allow, when the caller widened the fence.
 */
function writeJson(response, status, body, origin) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  }
  if (origin !== undefined) {
    headers['access-control-allow-origin'] = origin
    headers['vary'] = 'Origin'
  }
  response.writeHead(status, headers)
  response.end(JSON.stringify(body))
}

/**
 * Read and parse a bounded JSON request body.
 * @param request - incoming Node request.
 * @returns the parsed body (an empty object when the body is empty).
 * @throws when the body is oversized or not valid JSON.
 */
async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object')
  }
  return parsed
}

/**
 * Normalize one port value from a request body.
 * @param value - raw value.
 * @param fallback - value used when the raw value is absent.
 * @returns a legal TCP port number.
 * @throws when the raw value is present but not a legal port.
 */
function portOr(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`port must be an integer in [1, 65535], got ${JSON.stringify(value)}`)
  }
  return port
}

/**
 * Normalize the optional per-host ssh block.
 *
 * An absent, null, or alias-less block means "manual host": the URL is used as
 * given and no tunnel is managed. A block with an alias enables management, and
 * the URL is then DERIVED from the local port — the tunnel owns the address.
 * @param value - raw `ssh` value from the request body.
 * @returns `{ alias, remotePort, localPort }` or undefined.
 * @throws when the block is present but malformed.
 */
function normalizeSsh(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ssh must be an object')
  }
  const alias = typeof value.alias === 'string' ? value.alias.trim() : ''
  if (alias === '') return undefined
  if (/[\s'"\u0000-\u001f\u007f]/.test(alias)) throw new Error(`ssh alias must not contain whitespace or quotes: ${alias}`)
  if (alias.startsWith('-')) throw new Error('ssh alias must not start with an option prefix')
  return {
    alias,
    remotePort: portOr(value.remotePort, DEFAULT_REMOTE_PORT),
    // 0 = "assign the next free local port" — resolved by the registry.
    localPort: portOr(value.localPort, 0),
  }
}

/**
 * The remote-host registry: one JSON file, read on demand, written atomically.
 *
 * Reads are deliberately uncached so an external edit to the file is picked up
 * without a host restart; the file is small and this is not a hot path.
 *
 * Schema v2 rows carry an optional `ssh` block (see {@link normalizeSsh}); v1
 * files (upstream dsh-remote-dsh) read back as plain manual hosts.
 */
export class Registry {
  /**
   * @param file - absolute path of the registry JSON file.
   */
  constructor(file) {
    this.file = file
  }

  /**
   * Read the stored hosts, tolerating an absent or unreadable file.
   * @returns the host rows in stored order.
   */
  read() {
    let raw
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`remote-ssh: ${this.file} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.hosts)) return []
    return parsed.hosts
      .filter(host => host !== null && typeof host === 'object')
      .map(host => {
        const row = {
          id: typeof host.id === 'string' && host.id !== '' ? host.id : randomUUID(),
          name: typeof host.name === 'string' && host.name !== '' ? host.name : 'remote',
          url: typeof host.url === 'string' ? host.url : '',
        }
        const ssh = host.ssh === null || host.ssh === undefined ? undefined : normalizeSsh(host.ssh)
        if (ssh !== undefined) row.ssh = ssh
        return row
      })
      .filter(host => host.url !== '' || host.ssh !== undefined)
  }

  /**
   * Replace the stored host list.
   * @param hosts - the complete list to persist.
   */
  write(hosts) {
    mkdirSync(dirname(this.file), { recursive: true })
    const payload = `${JSON.stringify({ version: CONFIG_VERSION, hosts }, null, 2)}\n`
    const temporary = `${this.file}.tmp`
    writeFileSync(temporary, payload, { mode: 0o600 })
    renameSync(temporary, this.file)
  }

  /**
   * The lowest local port in {@link LOCAL_PORT_RANGE} no stored row claims.
   * @param hosts - the rows about to be persisted.
   * @param keep - a local port that must stay owned by the edited row.
   * @returns a free port number.
   */
  static freeLocalPort(hosts, keep) {
    const taken = new Set()
    for (const host of hosts) {
      if (host.ssh !== undefined && host.ssh.localPort !== keep) taken.add(host.ssh.localPort)
    }
    for (let port = LOCAL_PORT_RANGE.first; port <= LOCAL_PORT_RANGE.last; port += 1) {
      if (!taken.has(port)) return port
    }
    throw new Error(`no free local port in ${LOCAL_PORT_RANGE.first}-${LOCAL_PORT_RANGE.last}`)
  }

  /**
   * Insert or update one host.
   *
   * A row with an `ssh` block has its URL derived from the assigned local port,
   * so the registry stays the single source of truth for the loopback address
   * the tunnel will own.
   * @param input - `{ id?, name?, url?, ssh? }` from the request body.
   * @returns the resulting host list.
   */
  upsert(input) {
    const ssh = normalizeSsh(input.ssh)
    const hosts = this.read()
    const id = typeof input.id === 'string' && input.id !== '' ? input.id : randomUUID()
    const at = hosts.findIndex(host => host.id === id)

    if (ssh !== undefined) {
      if (ssh.localPort === 0) ssh.localPort = Registry.freeLocalPort(hosts, at === -1 ? 0 : hosts[at]?.ssh?.localPort ?? 0)
      for (const host of hosts) {
        if (host.id !== id && host.ssh?.localPort === ssh.localPort) {
          throw new Error(`local port ${ssh.localPort} is already used by host ${JSON.stringify(host.name)}`)
        }
      }
    }

    const url = ssh !== undefined
      ? `http://127.0.0.1:${ssh.localPort}`
      : normalizeOrigin(input.url)
    const name = typeof input.name === 'string' && input.name.trim() !== ''
      ? input.name.trim()
      : (ssh !== undefined ? ssh.alias : new URL(url).hostname)
    const row = { id, name, url }
    if (ssh !== undefined) row.ssh = ssh
    if (at === -1) hosts.push(row)
    else hosts[at] = row
    this.write(hosts)
    return hosts
  }

  /**
   * Remove one host by id. Removing an unknown id is a no-op.
   * @param id - host id.
   * @returns the resulting host list.
   */
  remove(id) {
    const hosts = this.read().filter(host => host.id !== id)
    this.write(hosts)
    return hosts
  }
}

/**
 * Probe a remote origin from Node.
 *
 * The remote DSH answers an unauthenticated `GET /` with 401 and the body
 * `dsh web authentication required; reopen the URL printed by dsh web.`, which
 * fingerprints a live DSH authentication gate. This credential-free Node probe
 * cannot observe the browser/guest Cookie jar and does NOT prove that view is
 * unpaired; only that view's own navigation can establish its login state.
 * @param origin - normalized origin to probe.
 * @returns a status record; never throws for a network failure.
 */
export function probeOrigin(origin) {
  return new Promise(resolve => {
    const started = Date.now()
    let settled = false
    let deadline
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      resolve({ ...result, elapsedMs: Date.now() - started })
    }

    let target
    try {
      target = new URL(origin)
    } catch {
      finish({ reachable: false, error: 'invalid-url' })
      return
    }

    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    const request = send({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : target.port,
      path: '/',
      method: 'GET',
      headers: { accept: 'text/html', 'user-agent': 'dsh-remote-ssh/0.2' },
      timeout: PROBE_TIMEOUT_MS,
    }, response => {
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        if (size >= PROBE_BODY_BYTES) return
        const kept = chunk.subarray(0, PROBE_BODY_BYTES - size)
        size += kept.length
        chunks.push(kept)
      })
      response.on('end', () => {
        const body = Buffer.concat(chunks).subarray(0, PROBE_BODY_BYTES).toString('utf8')
        finish({
          reachable: true,
          status: response.statusCode,
          dshAuthRequired: response.statusCode === 401
            && (/dsh web authentication required/iu.test(body)
              || /<dsh-device-pairing\b/iu.test(body)
              || /pairing\/client\.js/iu.test(body)),
          dshFingerprint: /window\.__DSH_BOOT__\s*=/u.test(body),
        })
      })
      response.on('error', error => finish({ reachable: false, error: String(error?.code ?? error?.message ?? error) }))
    })
    deadline = setTimeout(() => request.destroy(new Error('probe timed out')), PROBE_TIMEOUT_MS)
    request.on('timeout', () => {
      request.destroy(new Error('probe timed out'))
    })
    request.on('error', error => {
      finish({ reachable: false, error: String(error?.code ?? error?.message ?? error) })
    })
    request.end()
  })
}

/**
 * Read one peer's self-status on behalf of the browser half.
 *
 * The page cannot always do this itself: the Desktop GUI is served from
 * `dsh-app://app`, so a page-side cross-origin GET to `http://127.0.0.1:<port>`
 * is blocked as mixed content and would also be refused by the peer's
 * `sec-fetch-site: cross-site` fence. Reading it here keeps the browser shell
 * and the Desktop shell on one same-origin path (the peer's own fence is
 * satisfied: the socket peer is loopback and a Node request carries neither
 * `Origin` nor `Sec-Fetch-Site`).
 * @param origin - normalized peer origin.
 * @returns `{ ok: true, status, body }`, or `{ ok: false, reachable, status?, error? }` when the
 *   peer answered a non-2xx, could not be reached, or sent an unparseable body. Never rejects.
 */
export function fetchPeerStatus(origin) {
  return new Promise(resolve => {
    let settled = false
    let deadline
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      resolve(result)
    }

    let target
    try {
      target = new URL(SELF_STATUS_PATH, origin)
    } catch (error) {
      finish({ ok: false, reachable: false, error: 'invalid-url' })
      return
    }

    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    const request = send({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : target.port,
      path: target.pathname,
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'dsh-remote-ssh/0.2' },
      timeout: PEER_STATUS_TIMEOUT_MS,
    }, response => {
      const status = response.statusCode ?? 0
      if (status < 200 || status >= 300) {
        response.resume()
        finish({ ok: false, reachable: true, status })
        return
      }
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        if (size >= PEER_STATUS_BODY_BYTES) return
        if (size + chunk.length > PEER_STATUS_BODY_BYTES) {
          finish({ ok: false, reachable: false, status, error: 'body-too-large' })
          response.destroy()
          return
        }
        size += chunk.length
        chunks.push(chunk)
      })
      response.on('end', () => {
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).subarray(0, PEER_STATUS_BODY_BYTES).toString('utf8'))
        } catch (error) {
          // The page-side reader has always treated an unparseable body as unreachable.
          finish({ ok: false, reachable: false, status, error: 'invalid-json' })
          return
        }
        finish({ ok: true, status, body })
      })
      response.on('error', error => finish({ ok: false, reachable: false, error: String(error?.code ?? error?.message ?? error) }))
    })
    deadline = setTimeout(() => request.destroy(new Error('peer status timed out')), PEER_STATUS_TIMEOUT_MS)
    request.on('timeout', () => {
      request.destroy(new Error('peer status timed out'))
    })
    request.on('error', error => {
      finish({ ok: false, reachable: false, error: String(error?.code ?? error?.message ?? error) })
    })
    request.end()
  })
}

/** Outcome of a session blocked on a human, ranked most-specific first. */
const PENDING_RANK = Object.freeze({ approval: 1, question: 2, 'plan-review': 3 })

/**
 * What a peer has to remember between two reads.
 *
 * Two facts cannot be read off a single `sessionController.list()` snapshot, and
 * both are needed to report this host's state honestly:
 *
 *  - **A pending interaction.** The browser assembles the amber sidebar dot from
 *    pending-interaction domains that `ui-approval` and `ui-user-questions`
 *    register, so no Host service exposes the state as data. What the Host DOES
 *    have is the request itself: both packages dispatch a scope-filtered
 *    waterfall and only settle when an answerer returns. Holding those two
 *    waterfalls open is therefore an exact reading of "this session is waiting
 *    for a human". A session may hold more than one open request (a nested ask),
 *    so each entry is keyed by an opaque token and the reported kind is the
 *    highest-ranked one still open — the same precedence the client's pending
 *    domains use.
 *
 *  - **A finished run.** `updatedAt` is the age of the last HUMAN prompt
 *    (`max(createdAt, lastPromptAt)`), which does not move when a run ends, so
 *    "finished a second ago" and "idle, never ran" are the same snapshot. Only
 *    the running→idle EDGE says it — and an edge needs a previous observation.
 *    It is kept HERE rather than in the reader because the register is keyed by
 *    the real session id, which lets each completion land on the session that
 *    produced it.
 *
 * Neither map is ever serialized beyond this file's own detail block, which the
 * deployment owns end to end.
 *
 * @returns the register: `track`/`kindOf`/`entries` for pending requests,
 *   `observeRunning`/`completedAgeMs` for finishes, and `retain` to forget
 *   sessions that are gone.
 */
export function createPeerTracker() {
  const bySession = new Map()
  const prevRunning = new Map()
  const completedAt = new Map()

  const kindOf = (sessionId) => {
    const open = bySession.get(sessionId)
    if (open === undefined) return undefined
    let best
    for (const kind of open.values()) {
      if (best === undefined || PENDING_RANK[kind] > PENDING_RANK[best]) best = kind
    }
    return best
  }

  return {
    /**
     * Record one open request.
     * @param sessionId - the session that is now waiting.
     * @param kind - `approval`, `question`, or `plan-review`.
     * @returns an idempotent release function.
     */
    track(sessionId, kind) {
      let open = bySession.get(sessionId)
      if (open === undefined) {
        open = new Map()
        bySession.set(sessionId, open)
      }
      const token = Symbol(kind)
      open.set(token, kind)
      return () => {
        const current = bySession.get(sessionId)
        if (current === undefined) return
        current.delete(token)
        if (current.size === 0) bySession.delete(sessionId)
      }
    },
    /**
     * The kind currently shown for one session.
     * @param sessionId - session to read.
     * @returns the highest-ranked open kind, or undefined when none is open.
     */
    kindOf,
    /**
     * Note one session's liveness and stamp a finish on the falling edge.
     *
     * `live` counts a session that is running as live EVEN IF it is blocked on
     * the operator: moving from busy to waiting is not a finish, and that state
     * already lights the amber dot. A session observed for the first time only
     * records its bit — sessions that are already idle at load get no reminder,
     * which is also what the remote's own sidebar does.
     * @param sessionId - the session just listed.
     * @param live - whether it is running right now.
     * @param now - the read's clock.
     */
    observeRunning(sessionId, live, now) {
      const previous = prevRunning.get(sessionId)
      prevRunning.set(sessionId, live)
      if (live) {
        // Running again supersedes the reminder, exactly as it does in the
        // browser-side session manager.
        completedAt.delete(sessionId)
        return
      }
      if (previous === true) completedAt.set(sessionId, now)
    },
    /**
     * How long ago one session finished a run.
     * @param sessionId - session to read.
     * @param now - the read's clock.
     * @returns milliseconds since the finish, or undefined when none is pending.
     */
    completedAgeMs(sessionId, now) {
      const at = completedAt.get(sessionId)
      return at === undefined ? undefined : Math.max(0, now - at)
    },
    /**
     * Forget sessions that are gone.
     *
     * The two sets differ on purpose, and swapping them loses a real signal:
     *
     *  - Liveness is only ever observed for the rows this read REPORTS, so its
     *    two maps must be pruned to exactly that set — otherwise a session that
     *    stopped being reported keeps a baseline it can never fall from.
     *  - A request can be raised by ANY listed session, a subagent included (it
     *    is then attributed to its root). Pruning those to the reported set would
     *    delete a blocked subagent's request on the very read that reported it,
     *    so the amber dot would survive one poll and then vanish while the
     *    subagent was still blocked.
     * @param sets - `reported` ids (rows emitted) and `listed` ids (every
     *   session the controller returned, subagents and blanks included).
     */
    retain({ reported, listed }) {
      const keepReported = new Set(reported)
      for (const key of Array.from(prevRunning.keys())) {
        if (!keepReported.has(key)) prevRunning.delete(key)
      }
      for (const key of Array.from(completedAt.keys())) {
        if (!keepReported.has(key)) completedAt.delete(key)
      }
      const keepListed = new Set(listed)
      for (const key of Array.from(bySession.keys())) {
        if (!keepListed.has(key)) bySession.delete(key)
      }
    },
    /**
     * Every session with something open, already collapsed per session.
     * @returns `[sessionId, kind]` pairs.
     */
    entries() {
      const rows = []
      for (const sessionId of Array.from(bySession.keys())) {
        const kind = kindOf(sessionId)
        if (kind !== undefined) rows.push([sessionId, kind])
      }
      return rows
    },
  }
}

/**
 * Read the session an interaction request belongs to.
 * @param request - an approval or user-questions request event.
 * @returns the session id, or undefined when the request carries no agent.
 */
function requestSessionId(request) {
  const agent = request === null || typeof request !== 'object' ? undefined : request.agent
  const session = agent === null || typeof agent !== 'object' ? undefined : agent.session
  const id = session === null || typeof session !== 'object' ? undefined : session.id
  return typeof id === 'string' ? id : undefined
}

/**
 * Classify a user-questions request the way the Workspace row does.
 *
 * A plan submitted for review is a `question` tagged with the `plan-review`
 * presentation intent, so the tag — not the option labels — decides the row.
 * @param request - a user-questions request event.
 * @returns `plan-review` or `question`.
 */
function questionKind(request) {
  const questions = request === null || typeof request !== 'object' ? undefined : request.questions
  if (!Array.isArray(questions)) return 'question'
  return questions.some(question => question?.intent?.kind === 'plan-review') ? 'plan-review' : 'question'
}

/**
 * Run one waterfall step while holding the tracker open for its lifetime.
 *
 * This is a transparent chain link: it records the request, delegates with
 * `next()`, and releases on whichever way the downstream chain settles. It never
 * answers, never swallows, and never changes the outcome — the only observable
 * difference is that a synchronous throw from a later listener still propagates.
 * @param tracker - the peer's register.
 * @param sessionId - session the request belongs to, or undefined.
 * @param kind - kind to record.
 * @param next - the waterfall's continuation.
 * @returns the downstream outcome.
 */
function holdPending(tracker, sessionId, kind, next) {
  if (sessionId === undefined) return next()
  const release = tracker.track(sessionId, kind)
  let outcome
  try {
    outcome = next()
  } catch (error) {
    release()
    throw error
  }
  return Promise.resolve(outcome).then(
    (value) => {
      release()
      return value
    },
    (error) => {
      release()
      throw error
    },
  )
}

/**
 * Registration options that put the observer AHEAD of every answerer.
 *
 * This is load-bearing, not a preference. Cordis runs waterfall listeners
 * outermost-first and a listener that does not call `next()` vetoes the rest of
 * the chain. The Remote Events bridge (`api-remotes`) is exactly such a
 * listener: it hands the request to the browser and holds the chain open until
 * the human answers, and it registers EAGERLY when the gateway installs the
 * forwarded-event source — at boot, before any patch-layer plugin mounts. An
 * observer registered after it is therefore never called while a request is
 * pending, which is the only moment its state matters: the session shows amber
 * on the remote and nothing at all here.
 */
const OBSERVE_FIRST = Object.freeze({ prepend: true });

/**
 * Track every request that leaves a session waiting for a human.
 *
 * Both events are scope-filtered waterfalls that the Host dispatches at the root
 * context, exactly as the Remote-event bridge does, so a plain root listener
 * sees them. Registering is therefore a read, not a takeover: the request still
 * reaches the browser that will answer it. The one thing the registration does
 * insist on is its POSITION in the chain — see {@link OBSERVE_FIRST}.
 * @param ctx - host context.
 * @param tracker - the peer's register.
 * @returns the disposer removing both listeners.
 */
export function observePendingInteractions(ctx, tracker) {
  const offApproval = ctx.on('approval/request', function (request, next) {
    return holdPending(tracker, requestSessionId(request), 'approval', next)
  }, OBSERVE_FIRST)
  const offQuestions = ctx.on('user-questions/request', function (request, next) {
    return holdPending(tracker, requestSessionId(request), questionKind(request), next)
  }, OBSERVE_FIRST)
  return () => {
    offApproval()
    offQuestions()
  }
}

/**
 * Read one session's projected title off a controller row, tolerating every
 * shape the projections hint may take.
 * @param item - one `SessionSummary` row from the controller.
 * @returns the title, or null when the session has none projected yet.
 */
function readTitle(item) {
  const values = item?.projections?.values
  const title = values === null || typeof values !== 'object' ? undefined : values.title
  return typeof title === 'string' && title.trim() !== '' ? title : null
}

/**
 * Group one peer's top-level sessions under its workspaces.
 *
 * Membership mirrors what the remote's own sidebar enforces: a session belongs
 * to the workspace whose canonical path equals the session's `cwd`, and the
 * display order inside a workspace is the registry's durable `sessionIds` order
 * (new sessions are prepended there on attach). Sessions outside every
 * workspace are reported grouped by `cwd` so the local sidebar can still render
 * them under a directory label.
 *
 * Empty workspaces are omitted: a fused row exists to be clicked into, and a
 * workspace with no sessions has nothing to open.
 * @param ctx - host context (`workspaceRegistry` read optionally).
 * @param rows - `Map<sessionId, row>` built by {@link collectSelfStatus}.
 * @returns `{ workspaces, ungrouped }` for the payload's `detail` block.
 */
export async function collectFleetDetail(ctx, rows) {
  let entities = []
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined && typeof registry.list === 'function') {
    try {
      entities = await registry.list()
    } catch {
      entities = []
    }
  }
  if (!Array.isArray(entities)) entities = []

  const grouped = new Set()
  const workspaces = []
  for (const entity of entities) {
    if (entity === null || typeof entity !== 'object') continue
    const path = typeof entity.path === 'string' ? entity.path : null
    const id = typeof entity.id === 'string' ? entity.id : randomUUID()
    const ordered = []
    const seen = new Set()
    if (Array.isArray(entity.sessionIds)) {
      for (const sessionId of entity.sessionIds) {
        const row = rows.get(sessionId)
        if (row === undefined || row.cwd !== path) continue
        ordered.push(row)
        seen.add(sessionId)
      }
    }
    // Sessions whose cwd matches but that the registry has not accounted for
    // (created before the workspace existed) ride along after the accounted
    // ones, in the controller's newest-first order.
    if (path !== null) {
      for (const row of rows.values()) {
        if (!seen.has(row.id) && row.cwd === path) ordered.push(row)
      }
    }
    if (ordered.length === 0) continue
    for (const row of ordered) grouped.add(row.id)
    const fallbackTitle = path === null ? id : path.split('/').filter(Boolean).pop() ?? path
    workspaces.push({
      id,
      title: typeof entity.title === 'string' && entity.title.trim() !== '' ? entity.title : fallbackTitle,
      path,
      sessions: ordered,
    })
  }

  const byCwd = new Map()
  for (const row of rows.values()) {
    if (grouped.has(row.id)) continue
    const key = row.cwd ?? ''
    if (!byCwd.has(key)) byCwd.set(key, [])
    byCwd.get(key).push(row)
  }
  const ungrouped = Array.from(byCwd, ([cwd, sessions]) => ({ cwd, sessions }))
  return { workspaces, ungrouped }
}

/**
 * Report this host's sessions in the shape the badge and the fused sidebar
 * need.
 *
 * The top-level `sessions` array stays the anonymous v5 shape — `{ running,
 * ageMs, pending?, completedAgeMs? }` rows with no session ids — because a
 * controller running older upstream code still reads exactly that. The v6
 * addition is `detail`, carrying workspaces with titled sessions for this
 * fork's fused sidebar; `reportDetail: false` on the peer row omits it.
 *
 * Why durations (`ageMs`, `completedAgeMs`) instead of absolute timestamps: the
 * reader compares "how long ago this happened" against "how long ago I last
 * looked", and both are durations, so the result never depends on the two
 * machines' clocks agreeing.
 *
 * Subagent sessions are excluded from the rows: the sidebar shows them as
 * descendants of their parent, not as rows of their own.
 *
 * `pending` (the amber "waiting for you" state) rides an optional field read
 * from the tracker that {@link observePendingInteractions} fills. It is
 * attributed to the session whose OWN request is open, plus — because a blocked
 * subagent blocks its parent's task — to that session's root ancestor, which is
 * the row a reader actually sees.
 * @param ctx - host context.
 * @param tracker - the peer's live register, or undefined for a bare read.
 * @param options - `{ reportDetail?: boolean }` from the peer row config.
 * @returns a status payload; never throws.
 */
export async function collectSelfStatus(ctx, tracker, options = {}) {
  const controller = ctx.get('sessionController')
  if (controller === undefined || typeof controller.list !== 'function') {
    return { version: STATUS_VERSION, available: false, reason: 'no-session-controller' }
  }
  let listed
  try {
    listed = await controller.list({}, AbortSignal.timeout(STATUS_TIMEOUT_MS))
  } catch (error) {
    return {
      version: STATUS_VERSION, available: false,
      reason: String(error?.message ?? error).slice(0, 200),
    }
  }
  const items = Array.isArray(listed?.items) ? listed.items : []

  // A pending request can be raised from a subagent, whose session is not a row
  // of its own, so the register is projected onto the top-level ancestor first.
  //
  // `sessionId` is the field `SessionSummary` actually carries (not `id`) — see
  // `packages/api/session-controller/src/types.ts`. It is the join key between
  // this list and the agent's `session.id` that the waterfalls hand us.
  const parentOf = new Map()
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.sessionId !== 'string') continue
    if (typeof item.parentSessionId === 'string' && item.parentSessionId !== '') {
      parentOf.set(item.sessionId, item.parentSessionId)
    }
  }
  const rootOf = (sessionId) => {
    let current = sessionId
    for (let hop = 0; hop < 64; hop += 1) {
      const parent = parentOf.get(current)
      if (parent === undefined) return current
      current = parent
    }
    return current
  }
  const pendingOf = new Map()
  if (tracker !== undefined && typeof tracker.entries === 'function') {
    for (const [sessionId, kind] of tracker.entries()) {
      const root = rootOf(sessionId)
      const shown = pendingOf.get(root)
      if (shown === undefined || PENDING_RANK[kind] > PENDING_RANK[shown]) pendingOf.set(root, kind)
    }
  }

  const now = Date.now()
  const sessions = []
  const reportedIds = []
  const listedIds = []
  const detailRows = new Map()
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    // Every session the controller returned, before any row filtering: a request
    // can be raised by a session that is not a row of its own.
    if (typeof item.sessionId === 'string') listedIds.push(item.sessionId)
    if (item.blank === true) continue
    if (item.origin === 'subagent' || typeof item.parentSessionId === 'string') continue
    const updatedAt = Number(item.updatedAt) || 0
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : undefined
    const running = item.running === true
    const pending = sessionId === undefined ? undefined : pendingOf.get(sessionId)
    const ageMs = updatedAt === 0 ? Number.MAX_SAFE_INTEGER : Math.max(0, now - updatedAt)
    // Liveness is observed only for the rows this read reports, so a subagent's
    // own runs do not surface as a completion on its parent.
    let completedAgeMs
    if (sessionId !== undefined && tracker !== undefined && typeof tracker.observeRunning === 'function') {
      tracker.observeRunning(sessionId, running, now)
      completedAgeMs = tracker.completedAgeMs(sessionId, now)
      reportedIds.push(sessionId)
    }
    sessions.push({
      running,
      ageMs,
      ...(pending === undefined ? {} : { pending }),
      ...(completedAgeMs === undefined ? {} : { completedAgeMs }),
    })
    if (sessionId !== undefined) {
      detailRows.set(sessionId, {
        id: sessionId,
        title: readTitle(item),
        cwd: typeof item.cwd === 'string' ? item.cwd : null,
        running,
        blank: false,
        ...(pending === undefined ? {} : { pending }),
        ageMs,
        ...(completedAgeMs === undefined ? {} : { completedAgeMs }),
      })
    }
    if (sessions.length >= STATUS_SESSION_CAP) break
  }
  if (tracker !== undefined && typeof tracker.retain === 'function') {
    tracker.retain({ reported: reportedIds, listed: listedIds })
  }
  if (options.reportDetail === false) {
    return { version: STATUS_VERSION, available: true, sessions }
  }
  const detail = await collectFleetDetail(ctx, detailRows)
  return { version: STATUS_VERSION, available: true, sessions, detail }
}

/**
 * Run one short-lived ssh command and capture its output.
 *
 * `BatchMode=yes` keeps a missing key from hanging on a password prompt. The
 * command string is passed as a single argv element, so the LOCAL shell never
 * re-interprets it — the remote login shell parses it verbatim, which is where
 * the `$` expansions are meant to happen.
 * @param alias - `~/.ssh/config` Host alias (ProxyJump/ProxyCommand chains just
 *   work, because the native ssh binary reads the user's config).
 * @param command - remote shell command line.
 * @param timeoutMs - how long to wait for the command to finish.
 * @param maxBytes - combined stdout/stderr limit; excess output kills capture.
 * @returns `{ code, stdout, stderr }`; never rejects.
 */
export function sshCapture(alias, command, timeoutMs = 20_000, maxBytes = 256 * 1024) {
  return new Promise(resolve => {
    if (typeof alias !== 'string' || alias === '' || /^-|[\s'"\u0000-\u001f\u007f]/u.test(alias)
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      resolve({ code: -1, stdout: '', stderr: 'invalid SSH capture input' })
      return
    }
    let child
    try {
      child = spawn('ssh', ['-o', 'BatchMode=yes', '--', alias, command], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      resolve({ code: -1, stdout: '', stderr: 'could not start SSH' })
      return
    }
    const stdout = []
    const stderr = []
    let bytes = 0
    let settled = false
    let timer
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') })
    }
    const stop = () => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish(-1)
    }
    const collect = (chunks, value) => {
      if (settled) return
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
      const left = maxBytes - bytes
      if (left > 0) chunks.push(chunk.subarray(0, left))
      bytes += Math.min(left, chunk.length)
      if (chunk.length > left) stop()
    }
    timer = setTimeout(stop, timeoutMs)
    child.stdout.on('data', chunk => collect(stdout, chunk))
    child.stderr.on('data', chunk => collect(stderr, chunk))
    child.stdout.on('error', stop)
    child.stderr.on('error', stop)
    child.on('error', error => {
      collect(stderr, error?.message ?? 'SSH failed')
      finish(-1)
    })
    child.on('close', code => finish(code ?? -1))
  })
}

/**
 * Fixed, read-only remote command used for pairing.
 *
 * Prefer the journal of a systemd --user unit that owns the process listening
 * on the registered remote port, then fall back to the plugin-launched log.
 * Only token-bearing URL lines are returned, bounded to 64 KiB.
 * @param remotePort - the registered remote DSH port.
 * @returns the POSIX shell command.
 */
export function remoteTokenCommand(remotePort = DEFAULT_REMOTE_PORT) {
  const port = portOr(remotePort, DEFAULT_REMOTE_PORT)
  return [
    'export LC_ALL=C;',
    `RS_PORT=${port};`,
    'RS_PID=$(ss -ltnp 2>/dev/null | grep -F "127.0.0.1:$RS_PORT" | grep -o "pid=[0-9][0-9]*" | head -n 1 | cut -d= -f2);',
    'RS_UNIT=;',
    'if [ -n "$RS_PID" ] && [ -r "/proc/$RS_PID/cgroup" ]; then',
    'RS_UNIT=$(tail -n 1 "/proc/$RS_PID/cgroup" 2>/dev/null | sed "s#.*/##");',
    'case "$RS_UNIT" in *.service) ;; *) RS_UNIT= ;; esac;',
    'fi;',
    'RS_OUT=;',
    'if [ -n "$RS_UNIT" ]; then',
    'RS_OUT=$(journalctl --user -u "$RS_UNIT" --no-pager --grep="token=" 2>/dev/null | grep -aE "https?://.*[?&]token=" | tail -c 65536);',
    'fi;',
    'if [ -z "$RS_OUT" ]; then',
    'RS_OUT=$(grep -aE "https?://.*[?&]token=" "$HOME/.dsh/remote-web.log" 2>/dev/null | tail -c 65536);',
    'fi;',
    'printf \'%s\\n\' "$RS_OUT"',
  ].join(' ')
}

/**
 * Extract the last matching official launch URL's token, never its address.
 * Ignore other ports, non-loopback hosts and non-root URLs in the shared log.
 * @param log - bounded stdout from the fixed remote log read.
 * @param remotePort - the registered DSH port, not the local forwarded port.
 * @returns latest matching token, or undefined.
 */
export function parseSshPairingToken(log, remotePort) {
  if (typeof log !== 'string' || Buffer.byteLength(log) > 128 * 1024
    || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return undefined
  const clean = log
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/\u001b[@-_]/gu, '')
  let latest
  for (const match of clean.matchAll(/https?:\/\/[^\s<>"'\u0000-\u001f\u007f]+/giu)) {
    let url
    try {
      if (/%(?![\da-f]{2})/iu.test(match[0]) || /^https?:\/\/[^/?#]*@/iu.test(match[0])) continue
      url = new URL(match[0])
    } catch { continue }
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    if (!isLoopbackHostname(url.hostname) || url.username !== '' || url.password !== ''
      || url.pathname !== '/' || port !== remotePort) continue
    const values = url.searchParams.getAll('token')
    if (values.length !== 1) continue
    const token = values[0]
    if (token.length < 1 || token.length > 4096 || /[\s\p{Cc}\p{Cf}]/u.test(token)) continue
    latest = token
  }
  return latest
}

/**
 * Read a registered SSH host's current launch token without saving credentials.
 * Capture is injectable so regressions never need an actual SSH connection.
 * @param host - registered host snapshot.
 * @param capture - bounded SSH capture implementation.
 * @returns token only; failures contain no remote output or credential.
 */
export async function readSshPairingToken(host, capture = sshCapture) {
  let ssh
  try { ssh = normalizeSsh(host?.ssh) } catch { /* invalid stored identity */ }
  if (ssh === undefined) throw new Error('SSH pairing is unavailable for this host')
  let result
  try { result = await capture(ssh.alias, remoteTokenCommand(ssh.remotePort), 10_000, 128 * 1024) } catch { /* sanitized below */ }
  if (result?.code !== 0) throw new Error('could not read the remote pairing token')
  const token = parseSshPairingToken(result.stdout, ssh.remotePort)
  if (token === undefined) throw new Error('no recent pairing token found for this host')
  return token
}

/** Quote a literal for every supported remote shell. */
function shellQuote(value) { return "'" + String(value).replaceAll("'", "'\\''") + "'" }

/**
 * Load the configured shell once, then hand a portable payload to /bin/sh.
 * bash -ic intentionally uses bashrc, not login profiles that can replace PATH.
 * zsh needs -lic for its normal login + interactive environment. POSIX shells
 * use their login profile. No startup file is sourced manually or guessed.
 * All rc output is discarded; only our private protocol descriptor survives.
 */
export function remoteLaunchCommand(remotePort, attempt = randomUUID()) {
  const port = portOr(remotePort, DEFAULT_REMOTE_PORT)
  if (!/^[a-zA-Z0-9-]{1,80}$/u.test(attempt)) throw new Error('invalid launch attempt')
  const base = `"$HOME/.dsh/remote-web-${attempt}`
  const runner = `"$RS_DSH" web --port ${port} --no-open; RS_CODE=$?; printf '%s\\n' "$RS_CODE" > ${base}.code"; exit "$RS_CODE"`
  const wrapper = [
    'if command -v flock >/dev/null 2>&1; then',
    `exec 9>"$HOME/.dsh/remote-web-${port}.lock" || exit 1;`,
    'flock -n 9 || exit 0;',
    'fi;',
    `printf '%s\\n' "$$" > ${base}.pid";`,
    `/bin/sh -c ${shellQuote(runner)} 2>&1 | tee -a "$HOME/.dsh/remote-web.log" > ${base}.log";`,
    `mv ${base}.code" ${base}.exit"`,
  ].join(' ')
  const payload = [
    'export PATH RS_DSH RS_NODE',
    'RS_MAJOR=$("$RS_NODE" -p "process.versions.node.split(\'.\')[0]" 2>/dev/null)',
    'case "$RS_MAJOR" in ""|*[!0-9]*) printf "RS_ERR_NODE_RUNTIME\\n" >&3; exit 0;; esac',
    'if [ "$RS_MAJOR" -lt 20 ]; then printf "RS_ERR_NODE_TOO_OLD\\n" >&3; exit 0; fi',
    'umask 077',
    'mkdir -p "$HOME/.dsh" || { printf "RS_ERR_LAUNCH\\n" >&3; exit 0; }',
    `{ nohup /bin/sh -c ${shellQuote(wrapper)} </dev/null >/dev/null 2>&1 3>&- & }`,
    'printf "RS_LAUNCHED\\n" >&3',
  ].join('; ')
  // command -v must run IN the rc-loaded shell: aliases/functions do not cross
  // exec boundaries and must never silently fall back to a different executable.
  const configured = [
    'RS_DSH=$(command -v dsh 2>/dev/null)',
    'RS_NODE=$(command -v node 2>/dev/null)',
    'if [ -z "$RS_DSH" ]; then printf "RS_ERR_DSH_NOT_FOUND\\n" >&3; exit 0; fi',
    'if [ -z "$RS_NODE" ]; then printf "RS_ERR_NODE_NOT_FOUND\\n" >&3; exit 0; fi',
    'case "$RS_DSH" in /*) [ -f "$RS_DSH" ] && [ -x "$RS_DSH" ] || { printf "RS_ERR_COMMAND_UNSUPPORTED\\n" >&3; exit 0; };; *) printf "RS_ERR_COMMAND_UNSUPPORTED\\n" >&3; exit 0;; esac',
    'case "$RS_NODE" in /*) [ -f "$RS_NODE" ] && [ -x "$RS_NODE" ] || { printf "RS_ERR_COMMAND_UNSUPPORTED\\n" >&3; exit 0; };; *) printf "RS_ERR_COMMAND_UNSUPPORTED\\n" >&3; exit 0;; esac',
    `export PATH RS_DSH RS_NODE; exec /bin/sh -c ${shellQuote(payload)}`,
  ].join('; ')
  // A remote timeout is opportunistic, never an installation-path guess. The
  // local sshCapture deadline still bounds hosts without the timeout utility.
  return `printf 'RS_SSH_CONNECTED\\n'; RS_TIMEOUT=$(command -v timeout 2>/dev/null); case "$RS_TIMEOUT" in /*) [ -f "$RS_TIMEOUT" ] && [ -x "$RS_TIMEOUT" ] || RS_TIMEOUT=;; *) RS_TIMEOUT=;; esac; __rs_run_shell() { if [ -n "$RS_TIMEOUT" ]; then "$RS_TIMEOUT" 18 "$@"; else "$@"; fi; }; case "${'$'}{SHELL##*/}" in zsh) __rs_run_shell "$SHELL" -lic ${shellQuote(configured)};; bash) __rs_run_shell "$SHELL" -ic ${shellQuote(configured)};; sh|dash) __rs_run_shell "$SHELL" -lc ${shellQuote(configured)};; *) printf 'RS_ERR_SHELL_UNSUPPORTED\\n' >&3;; esac 3>&1 >/dev/null 2>&1`
}

/** Fixed read-only classifier. No remote text, paths or credentials are returned. */
export function remoteProcessCommand(attempt) {
  if (!/^[a-zA-Z0-9-]{1,80}$/u.test(attempt)) throw new Error('invalid launch attempt')
  const b = `"$HOME/.dsh/remote-web-${attempt}`
  const script = `if [ -f ${b}.exit" ]; then `
    + `RS_LOG=$(tail -c 65536 ${b}.log" 2>/dev/null); `
    + `if printf '%s' "$RS_LOG" | LC_ALL=C grep -qiE 'cannot find module|module_not_found|err_module_not_found'; then echo RS_EXIT_MODULE; `
    + `elif printf '%s' "$RS_LOG" | LC_ALL=C grep -qiE 'node_module_version|dlopen|invalid elf|mach-o|bindings file'; then echo RS_EXIT_NATIVE; `
    + `elif printf '%s' "$RS_LOG" | LC_ALL=C grep -qiE 'eaddrinuse|address already in use'; then echo RS_EXIT_PORT; `
    + `else echo RS_EXIT_RUNTIME; fi; `
    + `elif [ -f ${b}.pid" ]; then RS_PID=$(cat ${b}.pid"); case "$RS_PID" in ''|*[!0-9]*) echo RS_PROCESS_UNKNOWN;; *) if kill -0 "$RS_PID" 2>/dev/null; then echo RS_PROCESS_RUNNING; else echo RS_EXIT_RUNTIME; fi;; esac; else echo RS_PROCESS_UNKNOWN; fi`
  return `/bin/sh -c ${shellQuote(script)}`
}

const STARTUP_DIAGNOSTICS = Object.freeze({
  RS_ERR_DSH_NOT_FOUND: 'DSH executable is missing from the configured shell PATH.',
  RS_ERR_NODE_NOT_FOUND: 'Node executable is missing from the configured shell PATH.',
  RS_ERR_NODE_TOO_OLD: 'The configured shell Node runtime must be version 20 or newer.',
  RS_ERR_NODE_RUNTIME: 'The configured Node runtime could not execute.',
  RS_ERR_COMMAND_UNSUPPORTED: 'DSH and Node must resolve to executable files, not aliases or functions.',
  RS_ERR_SHELL_UNSUPPORTED: 'The configured shell is unsupported; use bash, zsh, sh or dash.',
  RS_ERR_LAUNCH: 'The remote startup directory could not be prepared.',
  RS_EXIT_MODULE: 'DSH exited: a required runtime module is missing.',
  RS_EXIT_NATIVE: 'DSH exited: a native runtime module could not load.',
  RS_EXIT_PORT: 'DSH exited: the remote port is already in use.',
  RS_EXIT_RUNTIME: 'DSH exited before readiness; inspect the attempt log on the remote host.',
})

/** Exact protocol lines only; never include untrusted log/rc output in state. */
export function startupDiagnostic(stdout) {
  const marker = String(stdout ?? '').split(/\r?\n/u).find(line => Object.hasOwn(STARTUP_DIAGNOSTICS, line))
  return marker === undefined ? undefined : STARTUP_DIAGNOSTICS[marker]
}

/** A responding HTTP server is not necessarily DSH. */
export async function probeDshOrigin(origin) {
  const root = await probeOrigin(origin)
  if (root.dshAuthRequired || root.dshFingerprint) return { ...root, ready: true }
  if (!root.reachable) return { ...root, ready: false }
  const peer = await fetchPeerStatus(origin)
  return { ...root, ready: peer.ok === true && Number.isInteger(peer.body?.version)
    && peer.body.version >= 3 && typeof peer.body.available === 'boolean' }
}

/** Endpoint identity, independent of editable host display labels. */
function tunnelIdentity(host) {
  return JSON.stringify([host.url, host.ssh?.alias, host.ssh?.remotePort, host.ssh?.localPort])
}

/**
 * Lifecycle owner for one host's `ssh -N -L` child.
 *
 * The ONLY things this class resurrects on its own are the ssh process itself
 * and, across a connection era change, the remote service: while the user
 * wants a tunnel up (`start` without a later `stop`), a dead child is
 * respawned on the capped backoff ladder forever, and each new child re-arms
 * the one-shot remote bootstrap — a reboot is the usual reason a tunnel child
 * dies, and the service dying with it is not a surprise to undo. A `dsh web`
 * the operator stopped on purpose while the machine (and the tunnel) stayed
 * up is still never auto-resurrected: that child never changes, the bootstrap
 * latch holds, and the service comes back only on the next explicit `start`.
 *
 * `start()` also bootstraps the remote once the tunnel is up and the forwarded
 * port answers nothing (see {@link remoteLaunchCommand}).
 */
export class TunnelManager {
  /**
   * @param registry - host registry, read on every operation so external edits
   *   to the registry file are honored without a restart.
   */
  constructor(registry, options = {}) {
    this.capture = options.capture ?? sshCapture
    this.probe = options.probe ?? probeDshOrigin
    this.spawn = options.spawn ?? spawn
    this.registry = registry
    /** @type {Map<string, object>} host id -> live tunnel record. */
    this.tunnels = new Map()
    this.disposed = false
  }

  /**
   * Resolve one host row by id.
   * @param hostId - registry row id.
   * @returns the host row.
   * @throws when the row is missing or carries no ssh block.
   */
  host(hostId) {
    const host = this.registry.read().find(row => row.id === hostId)
    if (host === undefined) throw new Error(`unknown host id: ${hostId}`)
    if (host.ssh === undefined) throw new Error(`host ${JSON.stringify(host.name)} has no ssh configuration`)
    return host
  }

  /**
   * The public state of one tunnel, safe to embed in an API response.
   * @param hostId - registry row id.
   * @returns the state record, or undefined for an unknown host.
   */
  state(hostId) {
    const record = this.tunnels.get(hostId)
    if (record === undefined) {
      const known = this.registry.read().some(row => row.id === hostId)
      return known ? { desired: false, alive: false, ready: false, connecting: false,
        stages: { ssh: 'stopped', process: 'unknown', dsh: 'unknown' } } : undefined
    }
    return {
      desired: record.desired,
      stages: { ...record.stages },
      ...(record.diagnostic === undefined ? {} : { diagnostic: record.diagnostic }),
      alive: record.child !== null && record.child.exitCode === null,
      ready: record.remoteReady === true,
      connecting: record.connecting === true,
      startedAt: record.startedAt,
      readyAt: record.readyAt,
      pid: record.child?.pid ?? null,
      attempts: record.attempts,
      ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
    }
  }

  /**
   * Ensure a record exists for one host.
   * @param host - host row with an ssh block.
   * @returns the live record.
   */
  ensure(host) {
    let record = this.tunnels.get(host.id)
    if (record === undefined) {
      record = {
        host,
        generation: 0,
        stages: { ssh: 'stopped', process: 'unknown', dsh: 'unknown' },
        diagnostic: undefined,
        child: null,
        desired: false,
        remoteReady: false,
        connecting: false,
        startedAt: undefined,
        readyAt: undefined,
        attempts: 0,
        lastError: undefined,
        timer: null,
        poller: null,
        stopped: false,
      }
      this.tunnels.set(host.id, record)
    } else {
      // Never reuse a forward for a different endpoint, including external
      // registry edits. Pairing credentials and the forwarded host must agree.
      if (tunnelIdentity(record.host) !== tunnelIdentity(host)) this.stop(host.id)
      record.host = host
    }
    return record
  }

  /**
   * Start (or ensure) one host's tunnel and remote service.
   *
   * Idempotent: a tunnel already desired-and-alive only re-runs the readiness
   * probe, and a remote that answers is never relaunched.
   * @param hostId - registry row id.
   * @returns the tunnel state right after the call (the bootstrap continues in
   *   the background and later state reads reflect it).
   */
  start(hostId) {
    const host = this.host(hostId)
    const record = this.ensure(host)
    this.clearTimer(record)
    if (record.desired && !record.stopped && record.connecting
      && record.child !== null && record.child.exitCode === null) return this.state(hostId)
    record.desired = true
    record.stopped = false
    // An explicit start re-arms the one-shot bootstrap window even when the
    // ssh child is still alive: after a remote reboot the tunnel reconnects
    // on its own (new child, same record) while the service stays down, and
    // a start() that kept the latch would probe once, see `bootstrapped`,
    // and never launch again — "the remote service comes back on the next
    // explicit start" is the documented contract.
    record.bootstrapped = false
    record.generation += 1
    record.connecting = false
    record.diagnostic = undefined
    record.lastError = undefined
    record.stages.process = 'unknown'
    record.attempt = undefined
    if (record.child !== null && record.child.exitCode === null) {
      // Already up: refresh readiness without touching the process.
      void this.probeRemote(record)
      return this.state(hostId)
    }
    this.spawnChild(record)
    return this.state(hostId)
  }

  /**
   * Stop one host's tunnel. The remote service is left exactly as it is.
   * @param hostId - registry row id.
   * @returns the tunnel state right after the call.
   */
  stop(hostId) {
    const record = this.tunnels.get(hostId)
    if (record === undefined) return this.state(hostId)
    record.generation += 1
    record.desired = false
    record.stopped = true
    record.connecting = false
    record.remoteReady = false
    record.stages = { ssh: 'stopped', process: 'unknown', dsh: 'offline' }
    // An explicit stop closes the one-shot bootstrap window, so the next
    // explicit start retries the remote launch — the documented contract ("the
    // remote service comes back only on the next explicit start"). Without this
    // reset, a bootstrap that failed while dsh was not yet installed on the
    // remote would stay failed forever: the record remembers `bootstrapped`
    // across the stop/start cycle and never launches again.
    record.bootstrapped = false
    this.clearTimer(record)
    if (record.poller !== null) { clearInterval(record.poller); record.poller = null }
    const retiring = record.child
    record.child = null
    if (retiring !== null && retiring.exitCode === null) {
      if (typeof retiring.once === 'function') {
        record.retiringChild = retiring
        retiring.once('close', () => {
          if (record.retiringChild !== retiring) return
          record.retiringChild = null
          if (record.desired && !record.stopped && !this.disposed) this.spawnChild(record)
        })
      }
      try { retiring.kill('SIGTERM') } catch { /* wait for close, never reuse its port */ }
    }
    return this.state(hostId)
  }

  /**
   * Spawn the ssh child for one record and wire its exit to the reconnect
   * ladder while the tunnel is still desired.
   * @param record - live tunnel record.
   */
  spawnChild(record) {
    if (record.child !== null && record.child.exitCode === null) return
    if (record.retiringChild) {
      record.stages.ssh = 'connecting'
      return
    }
    record.generation += 1
    record.connecting = false
    record.stages = { ssh: 'connecting', process: 'unknown', dsh: 'unknown' }
    record.attempt = undefined
    record.readyAt = undefined
    record.diagnostic = undefined
    record.lastError = undefined
    const { alias, remotePort, localPort } = record.host.ssh
    const args = [
      '-N',
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=20',
      alias,
    ]
    let child
    try {
      child = this.spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      record.lastError = record.diagnostic = 'SSH could not be started.'
      record.stages.ssh = 'error'
      this.scheduleReconnect(record)
      return
    }
    record.child = child
    record.startedAt = Date.now()
    record.remoteReady = false
    // Each ssh child is a new connection era and re-arms the one-shot remote
    // bootstrap: a reboot is the usual reason a tunnel child dies, and the
    // service dies with it — the reconnect that follows must be allowed to
    // relaunch the remote. The "explicit start only" rule still holds for a
    // service the operator stopped on purpose while the machine (and the
    // tunnel) stayed up: that child never changes, so the latch keeps.
    record.bootstrapped = false
    record.attempts += 1
    let stderrTail = ''
    child.stderr.on('data', chunk => {
      stderrTail = (stderrTail + String(chunk)).slice(-500)
    })
    child.on('error', error => {
      if (record.child !== child || record.stopped) return
      record.generation += 1
      record.connecting = false
      record.remoteReady = false
      record.stages.process = 'unknown'
      record.stages.dsh = 'offline'
      record.lastError = record.diagnostic = 'SSH connection failed.'
      record.stages.ssh = 'error'
      if (record.desired && !record.stopped) this.scheduleReconnect(record)
    })
    child.on('close', code => {
      if (record.child !== child || record.stopped) return
      record.generation += 1
      record.connecting = false
      record.stages.ssh = 'error'
      record.stages.dsh = 'offline'
      record.stages.process = 'unknown'
      record.lastError = record.diagnostic = /permission denied/iu.test(stderrTail)
        ? 'SSH authentication failed.' : /could not resolve hostname/iu.test(stderrTail)
          ? 'SSH host could not be resolved.' : 'SSH connection closed.'
      if (record.poller !== null) { clearInterval(record.poller); record.poller = null }
      record.remoteReady = false
      // A local port conflict cannot heal by retrying: the holder is usually a
      // stale ssh child orphaned by a previous dsh web process (node does not
      // kill its children on exit). Say so and stand the ladder down instead of
      // reconnecting forever against an address that will never free itself.
      if (/address already in use/iu.test(stderrTail)) {
        record.lastError = record.diagnostic = 'SSH local forwarding port is already in use.'
        record.desired = false
        return
      }
      if (record.desired && !record.stopped) this.scheduleReconnect(record)
    })
    // First readiness pass once the forward has had a moment to bind, then the
    // bootstrap decision, then the slow readiness poller.
    setTimeout(() => { if (record.child === child) void this.probeRemote(record) }, TUNNEL_FIRST_PROBE_DELAY_MS)
    if (record.poller !== null) clearInterval(record.poller)
    record.poller = setInterval(() => { void this.probeRemote(record) }, TUNNEL_PROBE_INTERVAL_MS)
  }

  /**
   * Schedule a reconnect on the capped backoff ladder.
   * @param record - live tunnel record.
   */
  scheduleReconnect(record) {
    if (record.stopped || this.disposed) return
    this.clearTimer(record)
    const delay = TUNNEL_BACKOFF_MS[Math.max(1, Math.min(record.attempts, TUNNEL_BACKOFF_MS.length)) - 1]
    record.timer = setTimeout(() => {
      record.timer = null
      if (!record.desired || record.stopped || this.disposed) return
      this.spawnChild(record)
    }, delay)
    if (typeof record.timer.unref === 'function') record.timer.unref()
  }

  /**
   * Clear a pending reconnect timer.
   * @param record - live tunnel record.
   */
  clearTimer(record) {
    if (record.timer !== null) {
      clearTimeout(record.timer)
      record.timer = null
    }
  }

  /**
   * Probe the forwarded port and, when it answers nothing while the ssh child
   * is alive, bootstrap the remote `dsh web` once.
   * @param record - live tunnel record.
   */
  async probeRemote(record) {
    if (this.disposed || record.stopped || !record.desired) return
    if (record.child === null || record.child.exitCode !== null || record.connecting) return
    const generation = record.generation
    const child = record.child
    const current = () => !this.disposed && !record.stopped && record.desired
      && record.generation === generation && record.child === child && child.exitCode === null
    const fail = (message, process = 'error') => {
      record.lastError = record.diagnostic = message
      record.stages.process = process
      record.stages.dsh = 'error'
      record.connecting = false
    }
    const markReady = async () => {
      let process = 'external'
      if (record.attempt) {
        const status = await this.capture(record.host.ssh.alias, remoteProcessCommand(record.attempt), 10_000, 4096)
        if (!current()) return
        process = String(status.stdout).split(/\r?\n/u).includes('RS_PROCESS_RUNNING')
          ? 'running' : startupDiagnostic(status.stdout) ? 'external' : 'unknown'
      }
      if (!current()) return
      record.remoteReady = true
      record.readyAt = Date.now()
      record.stages = { ssh: 'connected', process, dsh: 'ready' }
      record.connecting = false
      record.lastError = record.diagnostic = undefined
    }
    record.connecting = true
    try {
      const result = await this.probe(record.host.url)
      if (!current()) return
      if (result.ready) {
        await markReady()
        return
      }
      const wasReady = record.remoteReady
      record.remoteReady = false
      if (record.stages.dsh !== 'error') record.stages.dsh = wasReady ? 'offline' : 'waiting'
      if (record.bootstrapped) {
        // Track the launched process even after readiness was reached and lost.
        if (record.attempt) {
          const status = await this.capture(record.host.ssh.alias, remoteProcessCommand(record.attempt), 10_000, 4096)
          if (!current()) return
          const diagnostic = startupDiagnostic(status.stdout)
          if (diagnostic) { fail(diagnostic, 'exited'); return }
        }
        record.connecting = false
        return
      }
      if (result.reachable) {
        record.stages.ssh = 'connected'
        fail('The forwarded port responds, but it is not a verified DSH server.', 'external')
        record.bootstrapped = true
        return
      }
      record.bootstrapped = true
      record.attempt = randomUUID()
      record.stages.process = 'resolving'
      const { alias, remotePort } = record.host.ssh
      const launched = await this.capture(alias, remoteLaunchCommand(remotePort, record.attempt), 20_000, 64 * 1024)
      if (!current()) return
      if (launched.code !== 0) {
        const connected = String(launched.stdout).split(/\r?\n/u).includes('RS_SSH_CONNECTED')
        record.stages.ssh = connected ? 'connected' : 'error'
        fail(connected ? 'The configured shell environment failed or timed out.' : 'SSH connection failed or timed out.')
        return
      }
      record.stages.ssh = 'connected'
      const diagnostic = startupDiagnostic(launched.stdout)
      if (diagnostic) { fail(diagnostic); return }
      if (!String(launched.stdout).split(/\r?\n/u).includes('RS_LAUNCHED')) {
        fail('The configured shell did not complete remote startup.')
        return
      }
      record.stages.process = 'starting'
      record.stages.dsh = 'waiting'
      const deadline = Date.now() + REMOTE_BOOTSTRAP_TIMEOUT_MS
      const poll = async () => {
        if (!current()) return
        try {
          const again = await this.probe(record.host.url)
          if (!current()) return
          if (again.ready) {
            await markReady()
            return
          }
          const status = await this.capture(alias, remoteProcessCommand(record.attempt), 10_000, 4096)
          if (!current()) return
          const exited = startupDiagnostic(status.stdout)
          if (exited) { fail(exited, 'exited'); return }
          if (String(status.stdout).split(/\r?\n/u).includes('RS_PROCESS_RUNNING')) record.stages.process = 'running'
          if (Date.now() >= deadline) {
            fail('DSH did not become ready within the startup deadline.', record.stages.process)
            return
          }
          const timer = setTimeout(() => { void poll() }, 1500)
          timer.unref?.()
        } catch { if (current()) fail('Remote startup status could not be checked.') }
      }
      await poll()
    } catch {
      if (current()) fail('Remote startup could not be checked.')
    }
  }

  /**
   * Stop every tunnel (host dispose).
   */
  dispose() {
    this.disposed = true
    for (const record of this.tunnels.values()) {
      this.stop(record.host.id)
    }
  }
}

/**
 * Dispatch one local `/api/remote-ssh` request.
 * @param registry - the host registry.
 * @param tunnels - the tunnel manager.
 * @param request - incoming Node request.
 * @param response - Node response.
 * @param pathname - the request pathname.
 */
async function dispatch(registry, tunnels, request, response, pathname) {
  const method = request.method ?? 'GET'
  const rest = pathname.slice(ROUTE_PREFIX.length)

  if (rest === '/hosts' && method === 'GET') {
    const hosts = registry.read().map(host => ({
      ...host,
      ...(host.ssh === undefined ? {} : { tunnel: tunnels.state(host.id) }),
    }))
    writeJson(response, 200, { hosts })
    return
  }

  if (rest === '/hosts' && method === 'POST') {
    const body = await readJsonBody(request)
    const previous = registry.read()
    const hosts = registry.upsert(body)
    for (const before of previous) {
      const after = hosts.find(host => host.id === before.id)
      if (after && tunnelIdentity(before) !== tunnelIdentity(after)) tunnels.stop(before.id)
    }
    writeJson(response, 200, { hosts })
    return
  }

  if (rest.startsWith('/hosts/') && method === 'DELETE') {
    const id = decodeURIComponent(rest.slice('/hosts/'.length))
    tunnels.stop(id)
    const hosts = registry.remove(id)
    writeJson(response, 200, { hosts })
    return
  }

  if (rest === '/tunnels' && method === 'GET') {
    const states = {}
    for (const host of registry.read()) states[host.id] = tunnels.state(host.id)
    writeJson(response, 200, { tunnels: states })
    return
  }

  const tunnelAction = /^\/tunnels\/([^/]+)\/(start|stop)$/.exec(rest)
  if (tunnelAction !== null && method === 'POST') {
    const id = decodeURIComponent(tunnelAction[1])
    const state = tunnelAction[2] === 'start' ? tunnels.start(id) : tunnels.stop(id)
    if (state === undefined) {
      writeJson(response, 404, { error: `unknown host id: ${id}` })
      return
    }
    writeJson(response, 200, { id, tunnel: state })
    return
  }

  if (rest === '/probe' && method === 'POST') {
    const body = await readJsonBody(request)
    const origin = normalizeOrigin(body.url)
    const result = await probeOrigin(origin)
    writeJson(response, 200, { url: origin, loopback: isLoopbackOrigin(origin), ...result })
    return
  }

  // Every peer's self-status, read by this Host so the browser never has to make
  // a cross-origin request to a tunnel port (impossible from the Desktop shell).
  if (rest === '/peers/status' && method === 'GET') {
    const peers = {}
    await Promise.all(registry.read().map(async host => {
      peers[host.id] = await fetchPeerStatus(host.url)
    }))
    writeJson(response, 200, { peers })
    return
  }

  writeJson(response, 404, { error: `unknown route: ${method} ${pathname}` })
}

/**
 * Read the request pathname, or undefined when it cannot be parsed.
 * @param request - incoming Node request.
 * @returns the pathname.
 */
function requestPathname(request) {
  try {
    return new URL(request.url ?? '/', 'http://dsh.invalid').pathname
  } catch {
    return undefined
  }
}

/** Authenticate the sensitive operation with the live official Connection. */
function pairingRejection(request, getConnection) {
  try {
    const connection = typeof getConnection === 'function' ? getConnection() : undefined
    if (typeof connection?.admit !== 'function') return 503
    const admission = connection.admit(request)
    if (admission !== null && typeof admission === 'object' && typeof admission.then === 'function') {
      Promise.resolve(admission).catch(() => {})
      return 503
    }
    if (admission === null || typeof admission !== 'object') return 503
    if (Object.hasOwn(admission, 'rejection')) {
      return admission.rejection === 401 || admission.rejection === 403 ? admission.rejection : 503
    }
    if (!Object.hasOwn(admission, 'peer') || typeof admission.peer?.principal?.kind !== 'string') return 503
    return admission.peer.principal.kind === 'owner' ? undefined : 403
  } catch { return 503 }
}

/** Identity only: never place a token in the registry or cooldown table. */
function pairingIdentity(host) {
  return JSON.stringify([host?.id, host?.url, host?.ssh?.alias, host?.ssh?.remotePort])
}

/**
 * Build the local route this plugin claims on the web server.
 * @param registry - the host registry.
 * @param tunnels - the tunnel manager.
 * @param options - lazy Connection getter and injectable capture/clock for tests.
 * @returns one prefix route.
 */
export function makeRoute(registry, tunnels, options = {}) {
  const inFlight = new Map()
  const retryAfter = new Map()
  const now = typeof options.now === 'function' ? options.now : Date.now
  const pairToken = async (request, response, encodedId) => {
    let id
    let body
    try {
      id = decodeURIComponent(encodedId)
      body = await readJsonBody(request)
    } catch {
      writeJson(response, 400, { error: 'invalid pairing request' })
      return
    }
    if (Object.keys(body).some(key => key !== 'url') || typeof body.url !== 'string') {
      writeJson(response, 400, { error: 'pairing accepts only the registered host URL' })
      return
    }
    const registered = registry.read().find(host => host.id === id)
    if (registered === undefined) {
      writeJson(response, 404, { error: 'host not found' })
      return
    }
    if (body.url !== registered.url) {
      writeJson(response, 409, { error: 'host changed; reopen its settings before pairing' })
      return
    }
    const host = { ...registered, ssh: registered.ssh === undefined ? undefined : { ...registered.ssh } }
    let ssh
    try { ssh = normalizeSsh(host.ssh) } catch { /* fail closed for invalid stored aliases */ }
    if (ssh === undefined || !isLoopbackOrigin(host.url)) {
      writeJson(response, 400, { error: 'automatic pairing requires a registered loopback SSH host' })
      return
    }
    const identity = pairingIdentity(host)
    let work = inFlight.get(id)
    if (work !== undefined && work.identity !== identity) {
      writeJson(response, 409, { error: 'host changed while pairing' })
      return
    }
    if (work === undefined) {
      if ((retryAfter.get(id) ?? 0) > now()) {
        writeJson(response, 429, { error: 'pairing was attempted recently; use manual pairing or try again shortly' })
        return
      }
      // Bound cooldown bookkeeping to currently registered hosts.
      const live = new Set(registry.read().map(item => item.id))
      for (const known of retryAfter.keys()) if (!live.has(known)) retryAfter.delete(known)
      work = { identity, promise: undefined }
      work.promise = readSshPairingToken(host, options.capture ?? sshCapture).finally(() => {
        if (inFlight.get(id) === work) inFlight.delete(id)
        retryAfter.set(id, now() + 10_000)
      })
      inFlight.set(id, work)
    }
    let token
    try { token = await work.promise } catch {
      writeJson(response, 502, { error: 'could not recover a recent pairing token; use manual pairing' })
      return
    }
    const current = registry.read().find(item => item.id === id)
    if (current === undefined || pairingIdentity(current) !== identity) {
      writeJson(response, 409, { error: 'host changed while pairing' })
      return
    }
    writeJson(response, 200, { id: host.id, url: host.url, ssh: { alias: ssh.alias, remotePort: ssh.remotePort }, token })
  }
  return {
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (request, response) => {
      if (!isLoopbackRequest(request, false)) {
        writeJson(response, 403, { error: 'loopback only' })
        return
      }
      const pathname = requestPathname(request)
      if (pathname === undefined) {
        writeJson(response, 400, { error: 'malformed request URL' })
        return
      }
      const pairing = /^\/api\/remote-ssh\/hosts\/([^/]+)\/pair-token$/u.exec(pathname)
      if (pairing !== null) {
        const rejection = pairingRejection(request, options.getConnection)
        if (rejection !== undefined) {
          writeJson(response, rejection, { error: rejection === 401 ? 'unauthorized' : rejection === 403 ? 'forbidden' : 'authenticated pairing is unavailable' })
          return
        }
        if (request.method !== 'POST') {
          writeJson(response, 405, { error: 'pairing requires POST' })
          return
        }
        const contentType = request.headers['content-type']
        if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          writeJson(response, 415, { error: 'pairing requires application/json' })
          return
        }
        return pairToken(request, response, pairing[1]).catch(() => {
          writeJson(response, 500, { error: 'could not complete automatic pairing' })
        })
      }
      return dispatch(registry, tunnels, request, response, pathname).catch(error => {
        writeJson(response, 400, { error: String(error?.message ?? error) })
      })
    },
  }
}

/**
 * Build the peer route: this host's own session state, nothing else.
 *
 * This is the one route that accepts a loopback Origin, so the local GUI can
 * read it cross-origin without CORS help from a Host proxy. See
 * {@link isLoopbackRequest}.
 * @param ctx - host context.
 * @param tracker - the peer's live register, or undefined.
 * @param options - `{ reportDetail?: boolean }` from the peer row config.
 * @returns one prefix route.
 */
export function makeSelfStatusRoute(ctx, tracker, options = {}) {
  return {
    kind: 'prefix',
    path: ROUTE_PREFIX,
    // DSH 0.3 defaults unannotated routes to authenticated; the controller's
    // Host reads this read-only route without a browser cookie. The handler's
    // own loopback fence is the access boundary for this peer status.
    auth: 'anonymous',
    handler: (request, response) => {
      if (!isLoopbackRequest(request, true)) {
        writeJson(response, 403, { error: 'loopback only' })
        return
      }
      const pathname = requestPathname(request)
      if (pathname === undefined) {
        writeJson(response, 400, { error: 'malformed request URL' })
        return
      }
      const origin = request.headers.origin
      if (pathname !== SELF_STATUS_PATH) {
        writeJson(response, 404, { error: `unknown route: ${request.method ?? 'GET'} ${pathname}` }, origin)
        return
      }
      collectSelfStatus(ctx, tracker, options)
        .then(body => writeJson(response, 200, body, origin))
        .catch(error => writeJson(response, 500, { error: String(error?.message ?? error) }, origin))
    },
  }
}

/** Index marker that tells the browser half to run as a peer on this host. */
const PEER_ROLE_MARKER = '<script>window.__DSH_REMOTE_SSH_ROLE__="peer"</script>'

/**
 * Inject the peer-role marker into every index render.
 *
 * Peer mode must not add a rail row: the peer's GUI is what a local instance
 * embeds, so a row there would nest the feature inside itself. Doing it through
 * an index injection keeps the browser half's decision synchronous — an async
 * role probe would flash the row before hiding it. The deep-link listener is
 * the one peer-side behavior that stays on, and it registers independently of
 * the slot surface.
 * @param html - raw index body.
 * @returns the body carrying the marker.
 */
export function markPeerRole(html) {
  if (html.includes(PEER_ROLE_MARKER)) return html
  return html.includes('</head>')
    ? html.replace('</head>', `${PEER_ROLE_MARKER}</head>`)
    : `${PEER_ROLE_MARKER}${html}`
}

/**
 * Plugin body. `role: 'peer'` publishes this host's state; anything else runs
 * the full local surface (registry, tunnels, routes).
 * @param ctx - host context.
 * @param config - row config (`{ role?: 'local' | 'peer', reportDetail?: boolean }`).
 */
export function apply(ctx, config) {
  const role = config !== null && typeof config === 'object' && config.role === 'peer' ? 'peer' : 'local'

  if (role === 'peer') {
    const pending = createPeerTracker()
    const options = {
      reportDetail: config?.reportDetail === false ? false : true,
    }
    ctx.effect(
      () => observePendingInteractions(ctx, pending),
      'dsh-remote-ssh: pending-interaction observer',
    )
    ctx.effect(
      () => ctx.webServer.register(makeSelfStatusRoute(ctx, pending, options)),
      'dsh-remote-ssh: peer status route',
    )
    ctx.effect(() => ctx.webServer.tapIndex(markPeerRole), 'dsh-remote-ssh: peer role marker')
    return
  }

  const registry = new Registry(join(dshHome(), 'remote-ssh.json'))
  const tunnels = new TunnelManager(registry)
  ctx.effect(() => {
    const route = ctx.webServer.register(makeRoute(registry, tunnels, {
      getConnection: () => ctx.get('connection'),
    }))
    return () => {
      route()
      tunnels.dispose()
    }
  }, 'dsh-remote-ssh: routes')
}

export {
  ROUTE_PREFIX, SELF_STATUS_PATH, STATUS_VERSION, DEFAULT_REMOTE_PORT,
  LOCAL_PORT_RANGE, TUNNEL_BACKOFF_MS,
  normalizeOrigin, normalizeSsh, portOr, dshHome, PEER_ROLE_MARKER,
}
