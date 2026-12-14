/**
 * dsh-remote-ssh — browser half.
 *
 * Fork of hutao562/dsh-remote-dsh, extended with the fused sidebar and the
 * managed-tunnel surface. Hand-authored bundle in the client module system's
 * wrapper format (`window.__ModuleLoader__.load({ id, factory })`); the loader
 * materializes the factory and activates the returned exports as an ordinary
 * Cordis plugin. The package deliberately has no build step, so this file is
 * the source.
 *
 * Official extension seats carry the feature — no DOM scraping:
 *
 *  - `sidebar.panellist` (root list) contributes the「远程」parent row AND, when
 *    peers report workspace detail, one row per remote workspace
 *    (`code-repo-all @ GPU01`). Each row is a real shell row: the shell owns
 *    the button, the label element, selection, and the rail collapse, exactly
 *    like a local panel. A workspace row is FOLDED by default — its session
 *    rows only register while it is expanded, so the panel list stays a few
 *    rows tall no matter how many sessions the peers report (the sidebar's
 *    panel list does not scroll and the workspace region below is `flex:1`,
 *    so unbounded rows there would push the workspace list out of the column).
 *    Clicking a workspace row folds/unfolds it — the same interaction as the
 *    local workspace list — via a capture-phase click delegate keyed on this
 *    plugin's own glyph markers; the shell's click-to-select never fires.
 *  - `main` (root keyed) must exist under the SAME id as every panellist row or
 *    ui-layout refuses the selection ("selecting a missing main entry throws").
 *    They render nothing — the overlay below is the visible surface.
 *  - `shell.overlay` (root list) draws the takeover. Its layer is
 *    `position: absolute; inset: 0` inside the app frame, so one element there
 *    covers the entire page. It activates for the parent row and for every
 *    fused row; a session row additionally deep-links the remote SPA with
 *    `?rs-open=<sessionId>`, which the PEER half of this same package (running
 *    inside the remote's page) reads and turns into `ctx.sessions.open(id)`.
 *
 * The overlay stays MOUNTED while another panel is selected and is hidden with
 * `display: none` instead of unmounting. Removing an iframe from the document
 * destroys its browsing context and reloads the remote SPA on the way back;
 * `display: none` keeps the document, its session, and its scroll position
 * alive, so returning to the remote view is instant. The same rule applies to
 * host chips: each visited host retains its own guest/iframe; switching only
 * changes visibility. Unvisited hosts do not allocate a browsing context.
 *
 * The overlay embeds the remote DSH in an iframe. That only works when the
 * remote is same-site with this page: its session cookie is `HttpOnly;
 * SameSite=Strict`, so a remote reached at a public domain is cross-site, its
 * cookie is withheld, and its own index.html answers 401. A loopback port
 * forward (managed by this fork's Node half via `ssh -N -L`, or frpc
 * stcp/xtcp visitor, or a manual `ssh -L`) satisfies this, because SameSite
 * ignores the port.
 *
 * Peer mode (this page IS a remote being embedded): no slots at all — only the
 * `?rs-open=` deep-link listener, so a controller clicking a session row lands
 * the operator directly in that conversation.
 */

window.__ModuleLoader__.load({ id: "dsh-remote-ssh", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
"use strict";

var React = require("react");
var h = React.createElement;

/** Same-origin route family owned by this plugin's Node half. */
var API = "/api/remote-ssh";

/** The parent list id; fused row ids extend it (`remote-ssh:w:…`, `remote-ssh:s:…`). */
var PANEL_ID = "remote-ssh";

/** localStorage key remembering the last selected host. */
var ACTIVE_KEY = "dsh-remote-ssh:active";

/** localStorage key prefix marking a host whose token was already submitted. */
var PAIRED_KEY = "dsh-remote-ssh:paired:";

/** localStorage key prefix recording when a host's peer view was last open. */
var LAST_SEEN_KEY = "dsh-remote-ssh:last-seen:";

/** Probe cadence for the selected host, in milliseconds. */
var PROBE_INTERVAL_MS = 10000;

/** Automatic SSH pairing retry cadence after a failure, with capped doubling. */
var SSH_PAIR_RETRY_MS = 10000;
var SSH_PAIR_MAX_RETRY_MS = 60000;

/** Cadence for reading host rows and each peer's self-status, in milliseconds. */
var STATUS_POLL_MS = 15000;

/** Total fused rows rendered in the sidebar (workspaces + sessions). */
var MAX_FUSED_ROWS = 100;

/** localStorage key holding the expanded workspace-row ids, as a JSON array. */
var EXPANDED_KEY = "dsh-remote-ssh:expanded";

/** Independent whole-group fold; workspace-specific expansion is left intact. */
var GROUP_COLLAPSED_KEY = "dsh-remote-ssh:group-collapsed";

/** Palette entries resolved from the shipped theme tokens, each with a literal fallback. */
var COLOR = {
  text: "var(--dsw-alias-label-primary, #e6e6e6)",
  dim: "var(--dsw-alias-label-caption, rgba(150,150,160,.95))",
  faint: "var(--dsw-alias-label-dimmed, rgba(140,140,150,.75))",
  border: "var(--dsw-alias-border-l2, rgba(128,128,140,.22))",
  panel: "var(--dsw-alias-bg-base, #101014)",
  raised: "var(--dsw-alias-bg-layer-1, rgba(128,128,140,.08))",
  chrome: "var(--dsw-alias-bg-layer-2, rgba(128,128,140,.12))",
  accent: "var(--dsw-alias-button-primary-fill, #4d6bfe)",
  ok: "#3ecf8e",
  warn: "#e0a340",
  bad: "#e07171",
  // Session-state colors, read from the SAME tokens the sidebar's own StateDot
  // uses, so the badge matches the remote's session list exactly.
  running: "var(--dsw-static-deepseek-450, #4d6bfe)",
  done: "var(--dsw-alias-state-success-primary, #3ecf8e)",
  attention: "var(--dsw-alias-state-warn-primary, #e0a340)",
  failure: "var(--dsw-alias-state-error-primary, #e07171)",
};

/**
 * The two font stacks the design system ships, named explicitly instead of
 * inherited — see the upstream implementation notes for the full rationale.
 */
var FONT = {
  ui: "var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC',"
    + " 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif)",
  code: "var(--ds-font-family-code, 'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas,"
    + " 'Liberation Mono', Menlo, Courier, 'PingFang SC', 'Microsoft YaHei')",
};

/** The empty snapshot; also the server snapshot, so SSR does not throw. */
var EMPTY_TOTALS = { waiting: 0, running: 0, unread: 0, unreachable: 0 };

/** Path this Host serves every peer's self-status on: one read for the whole sidebar. */
var PEERS_STATUS_PATH = "/peers/status";

/** State-payload contract versions this reader understands. */
var PEER_STATUS_VERSIONS = [3, 4, 5, 6];

/** Retry cadence while the workspace UI cannot reveal the deep-linked session yet. */
var DEEP_LINK_RETRY_MS = 500;

/** How long the peer-side deep link keeps retrying before giving up, in milliseconds. */
var DEEP_LINK_WINDOW_MS = 60000;

/**
 * The `pending` kinds a Workspace row renders as waiting for the operator.
 *
 * `approval` is a tool asking to escalate, `question` an ask-user-question, and
 * `plan-review` a plan submitted for approval — the same three the remote's own
 * sidebar collapses into one amber dot.
 */
var PENDING_KINDS = ["approval", "question", "plan-review"];

/**
 * Whether one peer session is blocked waiting for the operator.
 * @param session - one peer session row.
 * @returns true when the peer named a pending interaction kind.
 */
function isWaitingOnUser(session) {
  if (session === null || typeof session !== "object") return false;
  return typeof session.pending === "string" && PENDING_KINDS.indexOf(session.pending) !== -1;
}

/**
 * Host whose remote view is open right now, or null. Read by the poller.
 */
var viewingHostId = null;

/**
 * How long ago one peer session last did anything — see the upstream notes: the
 * age of the last human prompt and the age of the last observed finish, and the
 * more recent of the two is what "last did anything" means.
 */
function activityAgeMs(session) {
  var prompt = Number(session.ageMs);
  var finished = Number(session.completedAgeMs);
  var age = Number.isFinite(prompt) ? prompt : Infinity;
  if (Number.isFinite(finished) && finished < age) age = finished;
  return age;
}

/**
 * Whether one peer session did anything after this browser's last look.
 */
function isUnreadSession(session, elapsedMs) {
  if (session === null || typeof session !== "object") return false;
  if (session.running === true) return false;
  return activityAgeMs(session) < elapsedMs;
}

/** Final path segment of a POSIX path, for pseudo workspace labels. */
function baseName(path) {
  if (typeof path !== "string" || path === "") return "workspace";
  var parts = path.split("/").filter(function (piece) { return piece !== "" });
  return parts.length === 0 ? path : parts[parts.length - 1];
}

/** Small stable string hash, for pseudo workspace ids derived from a cwd. */
function hashString(value) {
  var hash = 5381;
  for (var index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
}

/**
 * Shared session-state store.
 *
 * The rail icon, the fused rows, and the overlay are separate slot components,
 * so the data lives in one module-level store that they read through
 * `useSyncExternalStore`, while `apply` owns the polling lifetime.
 *
 * The snapshot carries three projections of the same host rows:
 *  - `totals` — the parent row's badge counts,
 *  - `hosts` — per-host aggregates (badge chips, overlay host list),
 *  - `rows`/`rowsById` — the fused sidebar rows derived from peer `detail`.
 * @returns a minimal external store.
 */
function createStatusStore() {
  var snapshot = { totals: EMPTY_TOTALS, hosts: [], rows: [], rowsById: {}, failed: true };
  var listeners = [];
  var notify = function () { listeners.slice().forEach(function (listener) { listener() }) };
  var totalsOf = function (hosts) {
    var totals = { waiting: 0, running: 0, unread: 0, unreachable: 0 };
    hosts.forEach(function (row) {
      if (row.reachable === true && row.peer === true) {
        totals.waiting += row.waiting || 0;
        totals.running += row.running || 0;
        totals.unread += row.unread || 0;
      } else {
        totals.unreachable += 1;
      }
    });
    return totals;
  };
  var rowsOf = function (hosts) {
    var rows = [];
    var rowsById = {};
    var pushRow = function (row) {
      if (rows.length >= MAX_FUSED_ROWS) return;
      rows.push(row);
      rowsById[row.rowId] = row;
    };
    hosts.forEach(function (host) {
      if (host.reachable !== true || host.peer !== true) return;
      var detail = host.detail;
      if (detail === null || typeof detail !== "object") return;
      var groups = [];
      (Array.isArray(detail.workspaces) ? detail.workspaces : []).forEach(function (ws) {
        if (ws === null || typeof ws !== "object") return;
        groups.push({ id: typeof ws.id === "string" ? ws.id : hashString(String(ws.path)), title: ws.title, sessions: Array.isArray(ws.sessions) ? ws.sessions : [] });
      });
      (Array.isArray(detail.ungrouped) ? detail.ungrouped : []).forEach(function (group) {
        if (group === null || typeof group !== "object") return;
        var cwd = typeof group.cwd === "string" ? group.cwd : "";
        groups.push({ id: "cwd-" + hashString(cwd), title: baseName(cwd), sessions: Array.isArray(group.sessions) ? group.sessions : [] });
      });
      var elapsedMs = Math.max(0, Date.now() - readLastSeen(host.id));
      groups.forEach(function (group) {
        if (group.sessions.length === 0) return;
        var rowId = "remote-ssh:w:" + host.id + ":" + group.id;
        pushRow({
          kind: "workspace",
          rowId: rowId,
          label: String(group.title || "workspace") + " @ " + host.name,
          title: String(group.title || "workspace"),
          hostId: host.id,
          hostName: host.name,
          sessions: group.sessions,
        });
        // Sessions are folded into their workspace row until it is expanded;
        // an expanded row lists them ALL — the seam CSS caps the panel list
        // with its own scroll, so no per-group cap and no "…more" row.
        if (!isWorkspaceExpanded(rowId)) return;
        group.sessions.forEach(function (session) {
          if (session === null || typeof session !== "object") return;
          var id = typeof session.id === "string" ? session.id : undefined;
          if (id === undefined) return;
          pushRow({
            kind: "session",
            rowId: "remote-ssh:s:" + host.id + ":" + id,
            label: typeof session.title === "string" && session.title !== "" ? session.title : id.slice(0, 8),
            hostId: host.id,
            hostName: host.name,
            sessionId: id,
            session: session,
            unread: isUnreadSession(session, elapsedMs),
          });
        });
      });
    });
    return { rows: rows, rowsById: rowsById };
  };
  return {
    getSnapshot: function () { return snapshot },
    subscribe: function (listener) {
      listeners.push(listener);
      return function () {
        var at = listeners.indexOf(listener);
        if (at !== -1) listeners.splice(at, 1);
      };
    },
    set: function (next) {
      snapshot = next;
      notify();
    },
    totalsOf: totalsOf,
    rowsOf: rowsOf,
    /**
     * Recompute every projection from the CURRENT host rows, without a poll.
     * This is what a workspace fold/unfold calls: the expansion set is not
     * part of the snapshot (it is browser-local), so re-deriving the rows is
     * how the toggle becomes visible.
     */
    refresh: function () {
      var hosts = snapshot.hosts || [];
      var fused = rowsOf(hosts);
      snapshot = {
        totals: totalsOf(hosts),
        hosts: hosts,
        rows: fused.rows,
        rowsById: fused.rowsById,
        failed: snapshot.failed,
      };
      notify();
    },
    /** Replace the host rows, recomputing every projection. */
    setHosts: function (hosts) {
      var fused = rowsOf(hosts);
      snapshot = {
        totals: totalsOf(hosts),
        hosts: hosts,
        rows: fused.rows,
        rowsById: fused.rowsById,
        failed: false,
      };
      notify();
    },
    /**
     * Note a failed status read WITHOUT dropping the projections.
     *
     * A row that disappears takes its `main` seat with it, and ui-layout resets
     * the active panel to the Conversation on any `main` registry change that no
     * longer carries that key — so blanking the list on one failed poll threw
     * the operator out of a remote view that was working. Rows go stale until
     * the next successful poll instead; `failed` marks them, and the rail row
     * says so.
     */
    setFailed: function () {
      if (snapshot.failed === true) return;
      snapshot = {
        totals: snapshot.totals,
        hosts: snapshot.hosts,
        rows: snapshot.rows,
        rowsById: snapshot.rowsById,
        failed: true,
      };
      notify();
    },
    /**
     * Declare which host's remote view is open. Opening one marks its current
     * activity as seen immediately, so the dot clears on the spot instead of
     * waiting for the next poll.
     */
    setViewing: function (hostId) {
      viewingHostId = hostId;
      if (hostId === null || hostId === undefined) return;
      writeLastSeen(hostId, Date.now());
      var changed = false;
      var hosts = (snapshot.hosts || []).map(function (row) {
        if (row.id !== hostId || !row.unread) return row;
        changed = true;
        return Object.assign({}, row, { unread: 0 });
      });
      if (!changed) return;
      var fused = rowsOf(hosts);
      snapshot = {
        totals: totalsOf(hosts),
        hosts: hosts,
        rows: fused.rows,
        rowsById: fused.rowsById,
        failed: snapshot.failed,
      };
      notify();
    },
  };
}

/** One module-level store; `apply` starts and stops its polling. */
var statusStore = createStatusStore();

/** Lazily restored once, with an in-memory fallback in private storage modes. */
var remoteGroupCollapsed = null;

function isRemoteGroupCollapsed() {
  if (remoteGroupCollapsed === null) {
    remoteGroupCollapsed = false;
    try { remoteGroupCollapsed = window.localStorage.getItem(GROUP_COLLAPSED_KEY) === "1"; } catch (error) { /* storage unavailable */ }
  }
  return remoteGroupCollapsed;
}

/** Notify the existing subscribers without changing any row, slot or target. */
function setRemoteGroupCollapsed(collapsed) {
  collapsed = collapsed === true;
  if (isRemoteGroupCollapsed() === collapsed) return false;
  remoteGroupCollapsed = collapsed;
  try { window.localStorage.setItem(GROUP_COLLAPSED_KEY, collapsed ? "1" : "0"); } catch (error) { /* keep the in-memory preference */ }
  statusStore.set(Object.assign({}, statusStore.getSnapshot()));
  return true;
}

/** Shared by the shell capture delegate and the standalone icon handlers. */
function handleRemoteGroupToggle(event) {
  if (event.type !== "click" && event.key !== "Enter" && event.key !== " ") return false;
  event.preventDefault();
  event.stopPropagation();
  if (event.type !== "keyup" && !event.repeat) setRemoteGroupCollapsed(!isRemoteGroupCollapsed());
  return true;
}

/** The expanded workspace-row ids, lazily loaded from localStorage. */
var expandedGroups = null;

/** Load the expansion set once; private mode degrades to an in-memory set. */
function ensureExpandedLoaded() {
  if (expandedGroups !== null) return;
  expandedGroups = new Set();
  try {
    var raw = window.localStorage.getItem(EXPANDED_KEY);
    if (typeof raw === "string" && raw !== "") {
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach(function (id) { if (typeof id === "string" && id !== "") expandedGroups.add(id) });
      }
    }
  } catch (error) { /* private mode: the set simply does not persist */ }
}

/**
 * Whether one workspace row's session rows are registered right now.
 * @param rowId - a fused workspace row id (`remote-ssh:w:<host>:<group>`).
 * @returns true when its sessions are unfolded into the panel list.
 */
function isWorkspaceExpanded(rowId) {
  ensureExpandedLoaded();
  return expandedGroups.has(rowId);
}

/**
 * Set one workspace row's expansion and persist it; a no-op when unchanged.
 * `expanded` defaults to true, so the one-argument form means "unfold".
 * @returns whether the set changed (and the rows need re-deriving).
 */
function setWorkspaceExpanded(rowId, expanded) {
  ensureExpandedLoaded();
  if (expanded === undefined) expanded = true;
  if (expanded === expandedGroups.has(rowId)) return false;
  if (expanded) expandedGroups.add(rowId);
  else expandedGroups.delete(rowId);
  try {
    window.localStorage.setItem(EXPANDED_KEY, JSON.stringify(Array.from(expandedGroups)));
  } catch (error) { /* private mode: expansion state stays per page load */ }
  return true;
}

/**
 * Fold or unfold one workspace row's session rows.
 *
 * The whole workspace row toggles (see `installRowToggle`) — the same fold the
 * local workspace list uses — and the store re-derives its rows so the diffing
 * registrar mounts or unmounts exactly that group's session rows.
 * @param rowId - a fused workspace row id.
 */
function toggleWorkspaceExpanded(rowId) {
  if (typeof rowId !== "string" || rowId === "") return;
  if (setWorkspaceExpanded(rowId, !isWorkspaceExpanded(rowId))) statusStore.refresh();
}

/**
 * When this browser last had a host's remote view open.
 * @param hostId - registry row id.
 * @returns epoch milliseconds, or 0 when never seen.
 */
function readLastSeen(hostId) {
  try { return Number(window.localStorage.getItem(LAST_SEEN_KEY + hostId)) || 0; } catch (error) { return 0; }
}

/** Record that a host's remote view is being looked at now. */
function writeLastSeen(hostId, at) {
  try { window.localStorage.setItem(LAST_SEEN_KEY + hostId, String(at)); } catch (error) { /* private mode */ }
}

/**
 * Fold one Host-read peer result into the aggregate row the sidebar renders.
 *
 * The reading itself happens in the Host half (`/api/remote-ssh/peers/status`),
 * not here: this page is served from `dsh-app://app` in the Desktop shell, where
 * a cross-origin GET to `http://127.0.0.1:<port>` is blocked as mixed content
 * and would also fail the peer's `sec-fetch-site: cross-site` fence. A
 * same-origin read keeps the browser shell and the Desktop shell identical.
 *
 * A peer reporting a version this reader does not know is treated exactly like a
 * non-peer: reachable, but with nothing to say. A v6 peer additionally carries
 * `detail` (workspaces with titled sessions), which rides through to the fused
 * rows; older peers simply contribute no rows.
 * @param host - a registry row.
 * @param elapsedMs - how long ago this browser last viewed the host.
 * @param result - the Host's read: `{ ok: true, body }`, `{ ok: false, reachable, … }`, or undefined.
 * @returns a per-host aggregate row; never rejects.
 */
function readPeer(host, elapsedMs, result) {
  var base = { id: host.id, name: host.name, url: host.url };
  if (host.ssh !== undefined && host.ssh !== null) base.ssh = host.ssh;
  if (host.tunnel !== undefined && host.tunnel !== null) base.tunnel = host.tunnel;
  if (result === undefined || result === null || result.ok !== true) {
    return Object.assign(base, {
      reachable: result !== undefined && result !== null && result.reachable === true,
      peer: false,
    });
  }
  var body = result.body;
  if (body === null || typeof body !== "object" || PEER_STATUS_VERSIONS.indexOf(body.version) === -1) {
    return Object.assign(base, { reachable: true, peer: false });
  }
  if (body.available !== true) {
    return Object.assign(base, { reachable: true, peer: false });
  }
  const sessions = Array.isArray(body.sessions) ? body.sessions : [];
  let waiting = 0;
  let running = 0;
  let unread = 0;
  sessions.forEach(function (session) {
    if (session === null || typeof session !== "object") return;
    if (isWaitingOnUser(session)) { waiting += 1; return; }
    if (session.running === true) { running += 1; return; }
    if (isUnreadSession(session, elapsedMs)) unread += 1;
  });
  var row = Object.assign(base, {
    reachable: true, peer: true, waiting: waiting, running: running, unread: unread,
  });
  if (body.detail !== null && typeof body.detail === "object") row.detail = body.detail;
  return row;
}

/**
 * One same-origin read for every configured host.
 *
 * One request feeds the badge, the fused rows, and the takeover, and it also
 * carries the "last seen" advance for the host whose remote view is open.
 * @param hosts - registry rows.
 * @returns the aggregate rows, in the given order.
 */
function readPeers(hosts) {
  return api(PEERS_STATUS_PATH, { method: "GET" }).then(function (body) {
    var peers = body !== null && typeof body === "object"
      && body.peers !== null && typeof body.peers === "object" ? body.peers : {};
    var now = Date.now();
    return hosts.map(function (host) {
      var viewing = viewingHostId === host.id;
      if (viewing) writeLastSeen(host.id, now);
      return readPeer(host, viewing ? 0 : Math.max(0, now - readLastSeen(host.id)), peers[host.id]);
    });
  });
}

/**
 * Poll every configured host and publish the aggregate to the store.
 *
 * A host whose remote view is currently open has its "last seen" stamp advanced
 * on every poll, so anything that happens while the operator is watching counts
 * as seen.
 * @returns the disposer stopping the interval.
 */
function startStatusPolling() {
  var stopped = false;
  var inFlight = false;
  var run = function () {
    if (stopped || inFlight) return;
    inFlight = true;
    api("/hosts", { method: "GET" }).then(function (body) {
      var hosts = Array.isArray(body.hosts) ? body.hosts : [];
      return readPeers(hosts);
    }).then(function (rows) {
      if (stopped) return;
      statusStore.setHosts(rows);
    }).catch(function () {
      if (stopped) return;
      statusStore.setFailed();
    }).finally(function () {
      inFlight = false;
    });
  };
  run();
  var timer = window.setInterval(run, STATUS_POLL_MS);
  return function () { stopped = true; window.clearInterval(timer) };
}

/** Re-run one poll immediately (after a registry mutation). */
function refreshStatus() {
  return api("/hosts", { method: "GET" }).then(function (body) {
    var hosts = Array.isArray(body.hosts) ? body.hosts : [];
    return readPeers(hosts);
  }).then(function (rows) {
    statusStore.setHosts(rows);
    return rows;
  });
}

/**
 * One count chip: the state dot plus its count, on a tint of the state's own
 * color. Geometry and typography follow the shipped capsule spec — see the
 * upstream implementation notes.
 */
function countBadge(state, count, label) {
  var color = DOT_STATES[state].color;
  return h("span", {
    key: label,
    "data-dsh-remote-count": state,
    title: label + " " + String(count),
    style: {
      display: "inline-flex", alignItems: "center", gap: 4, flex: "none",
      padding: "1px 8px", borderRadius: 999, cornerShape: "round",
      background: "color-mix(in srgb, " + color + " 16%, transparent)",
      color: color,
      fontFamily: FONT.ui, fontSize: 11, fontWeight: 500, lineHeight: "17px",
      fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap",
    },
  }, h(StatusDot, { state: state }), h("span", null, String(count)));
}

/**
 * Render the session-state badge that rides the rail glyph.
 */
function statusBadge(totals, compact, tooltip) {
  var waiting = totals.waiting > 0;
  var running = totals.running > 0;
  var unread = totals.unread > 0;
  var unreachable = totals.unreachable > 0;
  if (compact) {
    var state = waiting
      ? "waiting"
      : (running ? "running" : (unread ? "unread" : (unreachable ? "unreachable" : null)));
    if (state === null) return null;
    return h(StatusDot, {
      state: state,
      title: tooltip,
      style: {
        position: "absolute", top: -4, right: -4, borderRadius: "50%",
        boxShadow: "0 0 0 2px var(--dsw-specific-sidebar-fill, #1b1b1c)",
      },
    });
  }
  var parts = [];
  if (waiting) parts.push(countBadge("waiting", totals.waiting, "等待你回答"));
  if (running) parts.push(countBadge("running", totals.running, "运行中"));
  if (unread) parts.push(countBadge("unread", totals.unread, "上次查看后有活动"));
  if (unreachable) parts.push(countBadge("unreachable", totals.unreachable, "状态不可读"));
  if (parts.length === 0) return null;
  return h("span", {
    "data-dsh-remote-cluster": "",
    title: tooltip,
    style: { display: "inline-flex", alignItems: "center", gap: 6, flex: "none", marginLeft: "auto" },
  }, parts);
}

/**
 * Human-readable breakdown for the glyph tooltip.
 */
function statusTooltip(totals, hosts, failed) {
  var lines = [];
  if (failed === true) lines.push("状态接口暂时不可用（下面是上一次读到的内容）");
  if (totals.waiting > 0) lines.push("等待你回答 " + String(totals.waiting) + "（在远程那边回复后消失）");
  if (totals.running > 0) lines.push("运行中 " + String(totals.running));
  if (totals.unread > 0) lines.push("上次查看后有活动 " + String(totals.unread) + "（打开远程即清零）");
  if (totals.unreachable > 0) lines.push("状态不可读 " + String(totals.unreachable));
  if (lines.length === 0) return "远程 · 无新活动";
  var perHost = (hosts || [])
    .filter(function (host) { return host && host.reachable === true && host.peer === true })
    .map(function (host) {
      return host.name + "：" + String(host.waiting || 0) + " 等待 / "
        + String(host.running || 0) + " 运行 / " + String(host.unread || 0) + " 有活动";
    });
  return "远程 · " + lines.join("，") + (perHost.length === 0 ? "" : "\n" + perHost.join("\n"));
}

/**
 * Call the plugin's own JSON route family.
 */
function api(path, options) {
  var init = options || {};
  init.headers = { "content-type": "application/json" };
  return fetch(API + path, init).then(function (response) {
    return response.json().catch(function () { return {}; }).then(function (body) {
      if (!response.ok) throw new Error((body && body.error) || ("HTTP " + response.status));
      return body;
    });
  });
}

/**
 * Whether an origin is loopback — the precondition for iframe embedding.
 */
function isLoopbackUrl(value) {
  try {
    var name = new URL(value).hostname;
    return name === "127.0.0.1" || name === "localhost" || name === "::1" || name === "[::1]";
  } catch (error) {
    return false;
  }
}

/** Credential-free identity of the registered endpoint, including SSH source. */
function endpointKey(host) {
  if (!host) return null;
  var ssh = host.ssh;
  return JSON.stringify([host.id, host.url, ssh ? [ssh.alias, ssh.remotePort, ssh.localPort] : null]);
}

/** Whether this endpoint has a submission marker (never authentication proof). */
function isPaired(host) {
  if (!host) return false;
  try {
    var marker = window.localStorage.getItem(PAIRED_KEY + host.id);
    if (marker === null) return false;
    // Migrate old timestamp/opaque markers to this endpoint on first observation.
    if (marker.charAt(0) !== "[") {
      try { window.localStorage.setItem(PAIRED_KEY + host.id, endpointKey(host)); } catch (error) { /* keep legacy suppression when writes are denied */ }
      return true;
    }
    return marker === endpointKey(host);
  } catch (error) { return false; }
}

/** Keep transport, startup and service readiness separate, including old servers. */
function remoteStages(host) {
  var tunnel = host && host.tunnel || {};
  var stages = tunnel.stages || {};
  var labels = {
    ssh: { stopped: "未连接", connecting: "连接中", connected: "已连接", error: "连接失败" },
    process: { unknown: "未知", resolving: "定位命令中", starting: "启动中", running: "运行中", exited: "已退出", error: "启动失败", external: "外部进程" },
    dsh: { unknown: "未知", waiting: "等待就绪", ready: "已就绪", error: "服务异常", offline: "离线" },
  };
  var ssh = labels.ssh[stages.ssh] ? stages.ssh : tunnel.connecting === true ? "connecting" : tunnel.alive === true ? "connected" : "stopped";
  // A live tunnel proves nothing about the startup process or authenticated view.
  var process = labels.process[stages.process] ? stages.process : "unknown";
  var dsh = labels.dsh[stages.dsh] ? stages.dsh : tunnel.ready === true ? "ready" : tunnel.alive === true || tunnel.connecting === true ? "waiting" : "unknown";
  return {
    ssh: ssh, process: process, dsh: dsh,
    text: "SSH：" + (host && host.ssh ? labels.ssh[ssh] : "非托管") + " · 启动进程：" + labels.process[process] + " · DSH：" + labels.dsh[dsh],
    retry: tunnel.alive === true && tunnel.connecting !== true && (process === "error" || process === "exited" || dsh === "error" || dsh === "offline" || (!tunnel.stages && tunnel.ready === false)),
    diagnostic: typeof tunnel.diagnostic === "string" ? tunnel.diagnostic.slice(0, 1200) : "",
  };
}

/** Never retrieve new credentials through a forwarding endpoint still changing. */
function canReadSshToken(host) {
  var stages = host && host.tunnel && host.tunnel.stages;
  return !stages || (stages.ssh === "connected" && stages.dsh === "ready");
}

/** Bind one lookup to the registered endpoint AND its SSH source, never a chip index. */
function sshPairKey(host) {
  if (host === null || host === undefined || host.ssh === undefined || host.ssh === null) return null;
  return endpointKey(host);
}

/** Remember that a host's token was submitted, so its settings stay collapsed. */
function markPaired(host) {
  try { window.localStorage.setItem(PAIRED_KEY + host.id, endpointKey(host)); } catch (error) { /* private mode */ }
}

/**
 * The sidebar's own status dot, reproduced so the badge reads as the same
 * object as the remote's session rows rather than as a lookalike.
 */
var DOT_SIZE = 10;

/** Outer 3x3 matrix cells (2px pixels on a 10px grid), clockwise from top-left. */
var MATRIX_CELLS = [[0, 0], [4, 0], [8, 0], [8, 4], [8, 8], [4, 8], [0, 8], [0, 4]];

/** Class the injected chase keyframes target. Prefixed: the rule is document-wide. */
var DOT_CELL_CLASS = "dsh-remote-ssh-cell";

/** One solid colored dot: halo plus core, in the given color. */
function Dot(props) {
  var layer = function (inset, extra) {
    return Object.assign({
      position: "absolute", top: inset, left: inset, right: inset, bottom: inset,
      borderRadius: "50%", background: "currentColor",
    }, extra);
  };
  return h("span", {
    title: props.title,
    style: Object.assign({
      position: "relative", display: "inline-block", flexShrink: 0,
      width: DOT_SIZE, height: DOT_SIZE, color: props.color,
    }, props.style),
  }, h("span", { style: layer(0, { opacity: 0.1 }) }), h("span", { style: layer("20%", {}) }));
}

/** The animated "ongoing" dot: eight cells chasing clockwise, forever. */
function MatrixDot(props) {
  return h("svg", {
    viewBox: "0 0 10 10",
    width: DOT_SIZE,
    height: DOT_SIZE,
    shapeRendering: "crispEdges",
    "aria-hidden": "true",
    title: props.title,
    style: Object.assign({ flexShrink: 0, display: "inline-block", color: props.color }, props.style),
  }, MATRIX_CELLS.map(function (cell, index) {
    return h("rect", {
      key: String(cell[0]) + "x" + String(cell[1]),
      x: cell[0],
      y: cell[1],
      width: 2,
      height: 2,
      className: DOT_CELL_CLASS,
      style: { animationDelay: String((index - MATRIX_CELLS.length) * 125) + "ms" },
    });
  }));
}

/** The four badge states, each with its color and whether it animates. */
var DOT_STATES = {
  waiting: { color: COLOR.attention, ongoing: false },
  running: { color: COLOR.running, ongoing: true },
  unread: { color: COLOR.done, ongoing: false },
  unreachable: { color: COLOR.failure, ongoing: false },
};

/**
 * One badge dot: the chase while anything is running, a solid dot otherwise.
 */
function StatusDot(props) {
  var spec = DOT_STATES[props.state];
  var shape = { color: spec.color, style: props.style, title: props.title };
  return spec.ongoing ? h(MatrixDot, shape) : h(Dot, shape);
}

/** A flat button styled from theme tokens. */
function Button(props) {
  var base = {
    appearance: "none", border: "1px solid " + COLOR.border, borderRadius: 6,
    background: props.primary ? COLOR.accent : "transparent",
    color: props.primary ? "#fff" : COLOR.text,
    font: "inherit", fontSize: 12, lineHeight: "16px", padding: "4px 10px",
    cursor: props.disabled ? "default" : "pointer",
    opacity: props.disabled ? 0.4 : 1, whiteSpace: "nowrap",
  };
  return h("button", {
    type: "button",
    style: Object.assign(base, props.style || {}),
    disabled: props.disabled === true,
    title: props.title,
    onClick: props.disabled === true ? undefined : props.onClick,
  }, props.label);
}

/** A muted separator between toolbar groups. */
function Divider() {
  return h("span", { style: { width: 1, height: 18, background: COLOR.border } });
}

/**
 * The rail glyph: `ic_ds_globe_outline_14`, the shipped globe from
 * `@deepseek-ai/dsh-client-ui-primitives`, inlined as path data — copied
 * geometry cannot fail to load.
 */
var GLOBE_PATH = "M7.00018 0.353516C10.6708 0.353535 13.6468 3.32958 13.6469 7.00018C13.6468 10.6708"
  + " 10.6708 13.6468 7.00018 13.6469C3.32957 13.6468 0.353535 10.6708 0.353516 7.00018C0.353535 3.32957"
  + " 3.32957 0.353531 7.00018 0.353516ZM5.44643 7.59661C5.49463 8.97506 5.70762 10.191 6.02136 11.0793C6.20141"
  + " 11.5891 6.40328 11.9585 6.59898 12.1889C6.79501 12.4196 6.93213 12.454 7.00018 12.454C7.06822 12.454"
  + " 7.20533 12.4197 7.40138 12.1889C7.59708 11.9585 7.79895 11.589 7.979 11.0793C8.29274 10.191 8.50574"
  + " 8.97506 8.55394 7.59661H5.44643ZM1.57861 7.59661C1.80785 9.70467 3.2386 11.4509 5.1715 12.1388C5.07135"
  + " 11.9317 4.97972 11.7098 4.89746 11.477C4.53084 10.4391 4.30224 9.0828 4.25357 7.59661H1.57861ZM9.74679"
  + " 7.59661C9.69813 9.0828 9.46952 10.4391 9.1029 11.477C9.0206 11.7099 8.92818 11.9316 8.82797 12.1388C10.7613"
  + " 11.4511 12.1925 9.70496 12.4218 7.59661H9.74679ZM5.1706 1.8616C3.23814 2.54963 1.80876 4.29604 1.5795"
  + " 6.40376H4.25357C4.30224 4.91756 4.53083 3.56129 4.89746 2.5234C4.97968 2.29066 5.07051 2.0686 5.1706"
  + " 1.8616ZM7.00018 1.54637C6.93213 1.54638 6.79503 1.5807 6.59898 1.81145C6.40332 2.04177 6.20139 2.41058"
  + " 6.02136 2.92012C5.70754 3.80851 5.49461 5.02499 5.44643 6.40376H8.55394C8.50575 5.025 8.29282 3.80851"
  + " 7.979 2.92012C7.79898 2.41059 7.59705 2.04177 7.40138 1.81145C7.20531 1.58067 7.06823 1.54637 7.00018"
  + " 1.54637ZM8.82887 1.8616C8.92902 2.0687 9.02064 2.29053 9.1029 2.5234C9.46953 3.56129 9.69812 4.91756"
  + " 9.74679 6.40376H12.4209C12.1916 4.29575 10.7618 2.54943 8.82887 1.8616Z";

/**
 * The rail icon for the parent「远程」row. Icon only: the shell supplies the
 * button, the accessible name, and the label element. See the upstream
 * implementation notes for the `display: contents` dance — it is what lets the
 * count cluster reach the row's trailing edge.
 */
function RemoteIcon(props) {
  var size = props && typeof props.size === "number" ? props.size : 16;
  var compact = size > 16;
  var snapshot = React.useSyncExternalStore(
    statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot,
  );
  var toggleRef = React.useRef(null);
  React.useEffect(function () {
    var toggle = toggleRef.current;
    if (compact || toggle === null) return undefined;
    // The official icon seat is aria-hidden. Expose only our own wide glyph
    // wrapper now that it also contains a keyboard-operable row action; never
    // change other panels' glyphs. The globe remains individually aria-hidden.
    var wrapper = toggle.closest('[class*="panelGlyph"]');
    if (wrapper === null || wrapper.getAttribute("aria-hidden") !== "true") return undefined;
    wrapper.removeAttribute("aria-hidden");
    return function () {
      if (!wrapper.hasAttribute("aria-hidden")) wrapper.setAttribute("aria-hidden", "true");
    };
  }, [compact]);
  var tooltip = statusTooltip(snapshot.totals, snapshot.hosts, snapshot.failed);
  var badge = statusBadge(snapshot.totals, compact, tooltip);
  var glyph = h("svg", {
    viewBox: "0 0 14 14", width: size, height: size, fill: "none",
    "aria-hidden": "true",
    "data-dsh-remote-glyph": "",
  }, h("path", { fillRule: "evenodd", clipRule: "evenodd", fill: "currentColor", d: GLOBE_PATH }));
  if (!compact) {
    var collapsed = isRemoteGroupCollapsed();
    // The shell owns the native row button. A focusable span avoids nesting
    // another native button; its events never activate the remote main panel.
    var toggle = h("span", {
      ref: toggleRef,
      role: "button", tabIndex: 0,
      "data-dsh-remote-group-toggle": "",
      "aria-expanded": !collapsed,
      "aria-label": collapsed ? "展开远程工作区列表" : "折叠远程工作区列表",
      title: collapsed ? "展开远程工作区列表" : "折叠远程工作区列表，为本地工作区腾出空间",
      onClick: handleRemoteGroupToggle,
      onKeyDown: handleRemoteGroupToggle,
      onKeyUp: handleRemoteGroupToggle,
      style: {
        order: 2, flex: "none", marginLeft: badge === null ? "auto" : 0,
        padding: "2px 4px", borderRadius: 4, fontFamily: FONT.ui,
        fontSize: 11, fontWeight: 400, lineHeight: "18px", color: COLOR.dim,
        cursor: "pointer", userSelect: "none", whiteSpace: "nowrap",
      },
    }, collapsed ? "展开" : "折叠");
    return h("span", {
      "data-dsh-remote-badge": badge === null ? undefined : "row",
      title: snapshot.failed === true || badge !== null ? tooltip : undefined,
      style: { display: "contents" },
    }, glyph, badge, toggle);
  }
  if (badge === null) {
    // A failed read carries no counts, but when it left stale rows behind that
    // still has to be visible: the glyph holds the tooltip saying so, instead of
    // the list silently emptying (which used to be the only signal).
    var stale = snapshot.failed === true && (snapshot.hosts || []).length > 0;
    return stale
      ? h("span", { title: tooltip, style: { display: "inline-flex", alignItems: "center" } }, glyph)
      : glyph;
  }
  return h("span", {
    "data-dsh-remote-badge": compact ? "rail" : "row",
    title: tooltip,
    style: compact
      ? { display: "inline-flex", alignItems: "center", position: "relative" }
      : { display: "contents" },
  }, glyph, badge);
}

/**
 * Derive one workspace row's dot state from its sessions: waiting outranks
 * running outranks unread — the same precedence the remote's own rows use.
 */
function workspaceDotState(sessions, elapsedMs) {
  var waiting = false;
  var running = false;
  var unread = false;
  (sessions || []).forEach(function (session) {
    if (isWaitingOnUser(session)) waiting = true;
    else if (session.running === true) running = true;
    else if (isUnreadSession(session, elapsedMs)) unread = true;
  });
  if (waiting) return "waiting";
  if (running) return "running";
  if (unread) return "unread";
  return null;
}

/**
 * The fused workspace row's icon: a fold chevron, plus the row's state dot
 * only when there IS a state, plus — while folded — the session count at the
 * row's trailing edge.
 *
 * The wrapper dissolves (`display:contents`) so the chevron, the dot and the
 * count all become flex items of the shell's own row: the count's
 * `margin-left:auto` is what carries it to the trailing edge, exactly like the
 * parent row's count cluster. The marker (`data-rs-row`) is what the seam CSS
 * keys the indentation, the glyph dissolution, and the click delegate on;
 * `data-rs-rowid` is what tells the delegate which group to toggle.
 */
function WorkspaceIcon(props) {
  var row = props.row;
  var snapshot = React.useSyncExternalStore(
    statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot,
  );
  var live = snapshot.rowsById[row.rowId];
  var sessions = live ? live.sessions : row.sessions;
  var host = null;
  for (var index = 0; index < snapshot.hosts.length; index += 1) {
    if (snapshot.hosts[index].id === row.hostId) { host = snapshot.hosts[index]; break; }
  }
  var elapsedMs = host === null ? Infinity : Math.max(0, Date.now() - readLastSeen(host.id));
  var state = workspaceDotState(sessions, elapsedMs);
  var expanded = isWorkspaceExpanded(row.rowId);
  var count = (sessions || []).length;
  var tooltip = row.title + " @ " + row.hostName + " · " + String(count) + " 个会话"
    + (state === null ? "" : " · " + DOT_LABELS[state]);
  var chevron = h("svg", {
    viewBox: "0 0 10 10", width: 10, height: 10, "aria-hidden": "true",
    title: tooltip,
    style: {
      flex: "none", color: COLOR.faint, marginRight: -3,
      transform: expanded ? "rotate(90deg)" : "none",
      transition: "transform .15s ease",
    },
  }, h("path", {
    d: "M3 2 L7.5 5 L3 8", fill: "none", stroke: "currentColor",
    strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round",
  }));
  var dot = state === null
    // An INVISIBLE placeholder keeps the label column fixed: without it, a
    // row that gained a state dot would sit ~15px right of its idle
    // neighbours, and the label column would wobble as states come and go.
    ? h("span", { "aria-hidden": "true", style: { flex: "none", width: 10, height: 10 } })
    : h(StatusDot, { state: state, title: tooltip });
  var countChip = expanded || count === 0 ? null : h("span", {
    "data-dsh-remote-cluster": "",
    title: String(count) + " 个会话",
    style: {
      display: "inline-flex", flex: "none", marginLeft: "auto", paddingLeft: 8,
      color: COLOR.faint, fontFamily: FONT.ui, fontSize: 11, fontWeight: 500,
      lineHeight: "17px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap",
    },
  }, String(count));
  return h("span", {
    "data-rs-row": "workspace",
    "data-rs-rowid": row.rowId,
    title: tooltip,
    style: { display: "contents" },
  }, chevron, dot, countChip);
}

/** Human labels for the dot states, for tooltips. */
var DOT_LABELS = {
  waiting: "等待你回答", running: "运行中", unread: "有新活动", unreachable: "状态不可读",
};

/**
 * The fused session row's icon: this session's own state dot.
 */
function SessionIcon(props) {
  var row = props.row;
  var snapshot = React.useSyncExternalStore(
    statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot,
  );
  var live = snapshot.rowsById[row.rowId];
  var session = live ? live.session : row.session;
  var state = null;
  if (session !== undefined && session !== null) {
    if (isWaitingOnUser(session)) state = "waiting";
    else if (session.running === true) state = "running";
    else if (live && live.unread) state = "unread";
  }
  var tooltip = row.label + " @ " + row.hostName + (state === null ? "" : " · " + DOT_LABELS[state]);
  if (state === null) {
    // No dot while nothing is happening: with every row carrying a grey dot,
    // "a dot" stopped meaning anything. An empty placeholder keeps the text
    // column aligned with the workspace rows above it.
    return h("span", {
      "data-rs-row": "session",
      title: tooltip,
      style: { display: "inline-flex", alignItems: "center", width: 16, height: 16 },
    });
  }
  return h("span", {
    "data-rs-row": "session",
    title: tooltip,
    style: { display: "inline-flex", alignItems: "center", width: 16, height: 16 },
  }, h(StatusDot, { state: state }));
}

/**
 * Whether this page sits in a macOS window whose buttons float over the content.
 *
 * The Desktop shell marks itself on the root element (`data-platform`, written
 * by its preload). Any other frameless macOS window — a Chrome app-mode shim,
 * say — floats the same traffic lights over the page without any marker of its
 * own, so the geometry is the fallback: a frameless window has nothing between
 * `outerHeight` and `innerHeight`, while a tab in an ordinary window keeps its
 * title bar and toolbar in that gap. Native fullscreen has no buttons at all, so
 * a window filling its screen is excluded.
 * @returns true when the page must clear a floating window-button corner.
 */
function needsMacWindowInset() {
  try {
    if (typeof document !== "undefined" && document.documentElement !== null
      && document.documentElement.dataset !== undefined
      && document.documentElement.dataset.platform === "darwin") return true;
    if (String(navigator.platform) !== "MacIntel") return false;
    if (Math.abs(window.outerHeight - window.innerHeight) > 2) return false;
    const screen = window.screen;
    const fullscreen = screen !== undefined && screen !== null
      && window.screenY <= 0 && window.innerHeight >= screen.height - 2;
    return !fullscreen;
  } catch (error) { return false }
}

/**
 * The window band the layout framework publishes, in pixels.
 *
 * Zero whenever nothing publishes one: a plain browser, or a window the
 * framework does not recognise (a frameless one it has no marker for). The bar
 * uses this to decide whether it already sits below the floating window buttons
 * or has to reserve their width itself.
 * @returns the band height in pixels, 0 when there is none.
 */
function frameTopClearancePx() {
  try {
    const view = typeof window !== "undefined" && window !== null ? window : globalThis;
    if (typeof view.getComputedStyle !== "function") return 0;
    const px = Number.parseFloat(
      view.getComputedStyle(document.documentElement).getPropertyValue("--dsh-frame-top-clearance"),
    );
    return Number.isFinite(px) && px > 0 ? px : 0;
  } catch (error) { return 0 }
}

/**
 * Whether this page runs in the Desktop shell, on any platform.
 *
 * Its preload writes `data-platform` on the root element for every Electron
 * window, so the marker's presence — not its value — is what separates the
 * Desktop shell from a browser tab.
 * @returns true inside the Desktop shell.
 */
function isDesktopShell() {
  try {
    return typeof document !== "undefined" && document.documentElement !== null
      && document.documentElement.dataset !== undefined
      && typeof document.documentElement.dataset.platform === "string"
      && document.documentElement.dataset.platform !== "";
  } catch (error) { return false }
}

/**
 * The app's right-sidebar tab registry, in either shape it publishes.
 *
 * `ui-sidebar-right` provides `sidebarRightTabs` (the registry with `openTab`)
 * and `sidebarRight` (its navigation controller); both hang off the same client
 * context, and a composition without that plugin has neither.
 * @param ctx - client root context, or the undefined a bare render carries.
 * @returns the service exposing `openTab`, or null.
 */
function sidebarTabService(ctx) {
  if (ctx === undefined || ctx === null || typeof ctx.get !== "function") return null;
  const names = ["sidebarRightTabs", "sidebarRight"];
  for (const name of names) {
    let service = null;
    try { service = ctx.get(name) } catch (error) { service = null }
    if (service !== undefined && service !== null && typeof service.openTab === "function") return service;
  }
  return null;
}

/**
 * Open one URL in the app's own Browser tab.
 *
 * The Desktop tab is an Electron `<webview>`: its own top-level browsing context
 * with its own cookie jar, so the remote DSH's `HttpOnly; SameSite=Strict`
 * session cookie travels exactly as it does in a real browser — which is what
 * this overlay's iframe cannot do from `dsh-app://app`. The Web shell's tab is an
 * iframe on 127.0.0.1, i.e. same-site with the controller, for the same result.
 * @param ctx - client root context.
 * @param url - absolute URL to open.
 * @returns true when the tab was handed the URL; false when nothing could take it.
 */
function openInBrowserTab(ctx, url) {
  const service = sidebarTabService(ctx);
  if (service === null || typeof url !== "string" || url === "") return false;
  try {
    // `revealIfOpened` keeps this a launcher: a host already open in the panel
    // comes forward instead of stacking a second identical tab.
    service.openTab("browser", { params: { url }, revealIfOpened: true });
    return true;
  } catch (error) { return false }
}

/**
 * The Desktop shell's guest-webview bridge, or null outside it.
 *
 * The preload exposes `dshDesktop` only on the application's own `dsh-app://app`
 * main frame; its `browser` half hands out a lease the main process accepts in
 * `will-attach-webview` (the element must start at `about:blank#<lease>` carrying
 * the matching partition) and then locks every other preference down to a
 * sandboxed, context-isolated guest. That guest is a real top-level browsing
 * context with its own cookie jar — the one surface inside the Desktop window
 * that can hold the remote DSH's `HttpOnly; SameSite=Strict` session cookie,
 * which every remote request needs.
 * @returns the bridge, or null when this page has none.
 */
function desktopGuestBridge() {
  try {
    const carrier = globalThis.dshDesktop;
    if (carrier === undefined || carrier === null || carrier.protocolVersion !== 1) return null;
    const browser = carrier.browser;
    if (browser === undefined || browser === null) return null;
    if (typeof browser.acquire !== "function" || typeof browser.release !== "function") return null;
    return browser;
  } catch (error) { return null }
}

/** How long a leased guest may take to report `dom-ready` before it is retired. */
var GUEST_READY_TIMEOUT_MS = 5000;

/** Navigate one attached guest: `loadURL` is the WebView API, `src` the stand-in. */
function navigateGuest(element, url) {
  if (element === null || typeof url !== "string" || url === "") return false;
  try {
    if (typeof element.loadURL === "function") {
      var navigation = element.loadURL(url);
      // Electron also reports errors via did-fail-load; consume the promise so
      // cancelled/superseded navigations do not become unhandled rejections.
      if (navigation && typeof navigation.catch === "function") navigation.catch(function () {});
      return true;
    }
    element.setAttribute("src", url);
    return true;
  } catch (error) { return false }
}

/**
 * The remote's page inside a leased Desktop guest view.
 *
 * One lease per host (`workspaceKey`), acquired on mount and released on unmount.
 * The element starts at `about:blank#<lease>` — the only shape the main process
 * approves — and navigates to the real URL once the guest reports `dom-ready`,
 * because the main process closes a guest whose URL has already left that
 * bootstrap address when `dom-ready` arrives.
 * @param props - `{ bridge, workspaceKey, url, reloadKey, requestKey, onReady, onLoad, onAuthRequired, onLoadError, onFailure }`.
 * @returns the box the guest attaches to.
 */
function GuestFrame(props) {
  var hostRef = React.useRef(null);
  var elementRef = React.useRef(null);
  var leaseRef = React.useRef(null);
  var readyRef = React.useRef(false);
  var loadedRef = React.useRef(null);
  var responseStatusRef = React.useRef(null);
  var observedResponseRef = React.useRef(false);
  var reloadRef = React.useRef(props.reloadKey);
  var requestRef = React.useRef(props.requestKey);
  // The listeners below are installed once, so they read the live props instead
  // of the render that acquired the lease.
  var propsRef = React.useRef(props);
  propsRef.current = props;

  React.useEffect(function () {
    var host = hostRef.current;
    var bridge = propsRef.current.bridge;
    if (host === null || bridge === null || bridge === undefined) return undefined;
    var disposed = false;
    var element = null;
    var readyTimer = null;
    var fail = function (message) {
      var onFailure = propsRef.current.onFailure;
      if (!disposed && typeof onFailure === "function") onFailure(message);
    };

    bridge.acquire(propsRef.current.workspaceKey).then(function (reservation) {
      if (disposed) {
        if (reservation !== undefined && reservation !== null) {
          bridge.release(reservation.lease).catch(function () { /* gone with the window */ });
        }
        return;
      }
      if (reservation === undefined || reservation === null || typeof reservation.lease !== "string") {
        fail("桌面壳没有给出可用的访客视图租约。");
        return;
      }
      leaseRef.current = reservation.lease;
      element = document.createElement("webview");
      // The main process approves exactly this shape: the bootstrap source
      // carrying the lease id, the partition it minted, and a `name` equal to
      // the lease (its input wiring looks the element up by that name).
      element.setAttribute("data-sidebar-browser-frame", "webview");
      element.setAttribute("name", reservation.lease);
      element.setAttribute("partition", reservation.partition);
      element.setAttribute("allowpopups", "");
      element.setAttribute("src", "about:blank#" + reservation.lease);
      element.style.flex = "auto";
      element.style.width = "100%";
      element.style.height = "100%";
      element.style.border = "0";
      element.style.background = COLOR.panel;
      element.addEventListener("dom-ready", function () {
        if (disposed) return;
        if (readyTimer !== null) { window.clearTimeout(readyTimer); readyTimer = null; }
        readyRef.current = true;
        var url = propsRef.current.url;
        reloadRef.current = propsRef.current.reloadKey;
        requestRef.current = propsRef.current.requestKey;
        responseStatusRef.current = null;
        if (typeof propsRef.current.onLoading === "function") propsRef.current.onLoading();
        if (navigateGuest(element, url)) loadedRef.current = url;
        if (typeof propsRef.current.onReady === "function") propsRef.current.onReady();
      }, { once: true });
      element.addEventListener("did-navigate", function (event) {
        if (disposed || event === undefined || event === null || event.isMainFrame === false) return;
        responseStatusRef.current = null;
        observedResponseRef.current = true;
        if (typeof propsRef.current.onLoading === "function") propsRef.current.onLoading();
        // Only a committed response from this guest's registered origin can ask
        // for credentials. Blank bootstraps, subframes and other sites cannot.
        try {
          if (new URL(event.url).origin !== new URL(propsRef.current.url).origin) return;
        } catch (error) { return; }
        var status = Number(event.httpResponseCode);
        if (!Number.isInteger(status) || status < 100 || status > 599) return;
        observedResponseRef.current = true;
        responseStatusRef.current = status;
        if (status === 401 && typeof propsRef.current.onAuthRequired === "function") propsRef.current.onAuthRequired();
      });
      element.addEventListener("did-finish-load", function () {
        if (disposed) return;
        // A loaded 401 document is not a successful pairing, either.
        if (typeof element.getURL === "function" && element.getURL().startsWith("about:blank")) return;
        // Ignore an old document's late finish while a newer navigation awaits
        // its commit; native guests always report did-navigate before finish.
        if (observedResponseRef.current && responseStatusRef.current === null) return;
        if (responseStatusRef.current === 401) return;
        if (responseStatusRef.current !== null && responseStatusRef.current >= 400) {
          if (typeof propsRef.current.onLoadError === "function") propsRef.current.onLoadError("HTTP " + responseStatusRef.current);
          return;
        }
        if (typeof propsRef.current.onLoad === "function") propsRef.current.onLoad(responseStatusRef.current >= 200 && responseStatusRef.current < 300);
      });
      element.addEventListener("did-fail-load", function (event) {
        if (disposed) return;
        if (event !== undefined && event !== null && (event.isMainFrame === false || event.errorCode === -3)) return;
        var reason = event === undefined || event === null
          ? "unknown"
          : String(event.errorDescription === undefined || event.errorDescription === ""
            ? event.errorCode
            : event.errorDescription);
        // A page that failed to load keeps the form: the tunnel may simply not
        // be up yet, and the next load retries on the same lease.
        if (typeof propsRef.current.onLoadError === "function") propsRef.current.onLoadError(reason);
        else fail("远端页面加载失败：" + reason);
      });
      host.appendChild(element);
      elementRef.current = element;
      // A refused attachment never reaches dom-ready, and a blank box would say
      // nothing: retire the form with a reason instead of hanging silently.
      readyTimer = window.setTimeout(function () {
        readyTimer = null;
        if (disposed || readyRef.current === true) return;
        fail("沙箱视图没有就绪（宿主可能拒绝了这次挂载）；已退回其它打开方式。");
      }, GUEST_READY_TIMEOUT_MS);
    }).catch(function (error) {
      fail("申请访客视图租约失败：" + String((error !== null && error !== undefined && error.message) || error));
    });

    return function () {
      disposed = true;
      var lease = leaseRef.current;
      leaseRef.current = null;
      elementRef.current = null;
      readyRef.current = false;
      loadedRef.current = null;
      responseStatusRef.current = null;
      if (readyTimer !== null) { window.clearTimeout(readyTimer); readyTimer = null; }
      if (element !== null && element.parentNode !== null) element.parentNode.removeChild(element);
      if (typeof lease === "string") bridge.release(lease).catch(function () { /* gone with the window */ });
    };
  }, []);

  // Re-navigate an attached guest when the target changes (pairing adds the
  // token, a session row adds the deep link); the mount effect covers the first.
  React.useEffect(function () {
    if (readyRef.current !== true || elementRef.current === null) return;
    var reload = reloadRef.current !== props.reloadKey;
    reloadRef.current = props.reloadKey;
    var requested = requestRef.current !== props.requestKey;
    requestRef.current = props.requestKey;
    if (loadedRef.current === props.url && !requested) {
      if (!reload) return;
      // Reload the guest's CURRENT document, not its original landing URL: the
      // user may have navigated to another session inside the remote SPA.
      if (typeof elementRef.current.reload === "function") {
        responseStatusRef.current = null;
        if (typeof propsRef.current.onLoading === "function") propsRef.current.onLoading();
        try { elementRef.current.reload(); return; } catch (error) { /* retry the requested URL */ }
      }
    }
    responseStatusRef.current = null;
    if (typeof propsRef.current.onLoading === "function") propsRef.current.onLoading();
    if (navigateGuest(elementRef.current, props.url)) loadedRef.current = props.url;
  }, [props.url, props.reloadKey, props.requestKey]);

  return h("div", {
    ref: hostRef,
    style: { flex: 1, display: "flex", minHeight: 0, minWidth: 0 },
  });
}

/**
 * Retain only visited hosts, with stable browsing contexts. A plain chip switch
 * is visibility, NOT navigation: keep the last deep-link URL and the document's
 * own navigation/drafts. Explicit session selection, pairing and reload remain
 * commands for that host alone. Deletion / origin changes release old guests.
 */
function reconcileRemoteFrames(frames, hosts, request, guestFailures) {
  var live = new Map(hosts.map(function (host) { return [host.id, endpointKey(host)]; }));
  var next = frames.filter(function (frame) {
    return live.get(frame.hostId) === frame.endpoint
      && !(frame.kind === "guest" && guestFailures[frame.hostId] === frame.endpoint);
  });
  var changed = next.length !== frames.length;
  if (request !== null) {
    var at = next.findIndex(function (frame) { return frame.hostId === request.hostId; });
    var previous = at < 0 ? null : next[at];
    var sessionCommand = previous !== null && request.sessionId !== undefined
      && (request.sessionId !== previous.sessionId || request.command !== previous.command);
    var navigate = previous === null || previous.kind !== request.kind
      || request.pairing || previous.pairing || sessionCommand;
    var frame = Object.assign({}, request, {
      url: navigate ? request.url : previous.url,
      sessionId: request.sessionId === undefined && previous !== null ? previous.sessionId : request.sessionId,
      // Re-selecting the same fused session is an explicit navigation even when
      // its URL equals the old command (the remote may since have navigated).
      navigation: (previous === null ? 0 : previous.navigation || 0) + (sessionCommand ? 1 : 0),
    });
    if (previous === null) { next.push(frame); changed = true; }
    else if (["endpoint", "origin", "kind", "url", "name", "nonce", "pairing", "sessionId", "navigation", "command"].some(function (key) {
      return previous[key] !== frame[key];
    })) { next[at] = frame; changed = true; }
  }
  return changed ? next : frames;
}

/** A stable sibling of the form/launcher, so neither can unmount live pages. */
function RemoteFramePool(props) {
  var framesState = React.useState(function () {
    return props.request === null ? [] : [Object.assign({}, props.request, { navigation: 0 })];
  });
  var frames = framesState[0];
  var setFrames = framesState[1];
  React.useEffect(function () {
    setFrames(function (previous) {
      return reconcileRemoteFrames(previous, props.hosts, props.request, props.guestFailures);
    });
  }, [props.hosts, props.request, props.guestFailures]);

  return h("div", {
    "data-dsh-remote-frames": "",
    style: { display: props.visibleHostId === null ? "none" : "flex", flex: 1, minHeight: 0, minWidth: 0 },
  }, frames.filter(function (frame) {
    // Hide invalidated records immediately, before the pruning effect runs.
    return props.hosts.some(function (host) { return host.id === frame.hostId && endpointKey(host) === frame.endpoint; });
  }).map(function (frame) {
    var visible = frame.hostId === props.visibleHostId;
    var onLoad = function (confirmed) {
      if (props.onLoad(frame, confirmed === true) !== true) return;
      // Finish the token navigation for THIS cached host even while hidden, so
      // revisiting it later is only a reveal, not delayed pairing cleanup.
      setFrames(function (previous) {
        return previous.map(function (entry) {
          if (entry.hostId !== frame.hostId || entry.endpoint !== frame.endpoint || entry.url !== frame.url) return entry;
          return Object.assign({}, entry, {
            pairing: false,
            url: entry.origin + "/" + (entry.sessionId === undefined ? "" : "?rs-open=" + encodeURIComponent(entry.sessionId)),
          });
        });
      });
    };
    return h("div", {
      key: frame.endpoint,
      "data-dsh-remote-host": frame.hostId,
      "aria-hidden": !visible,
      style: { display: visible ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0 },
    }, frame.kind === "guest" ? h(GuestFrame, {
      bridge: props.bridge,
      workspaceKey: "remote-ssh:" + frame.hostId,
      url: frame.url,
      reloadKey: frame.nonce,
      requestKey: frame.navigation,
      onReady: function () { props.onReady(frame); },
      onLoading: function () { if (typeof props.onLoading === "function") props.onLoading(frame); },
      onLoad: onLoad,
      onAuthRequired: function () { if (typeof props.onAuthRequired === "function") props.onAuthRequired(frame); },
      onLoadError: function (reason) { props.onLoadError(frame, reason); },
      onFailure: function (message) { props.onFailure(frame, message); },
    }) : h("iframe", {
      key: String(frame.nonce) + ":" + String(frame.navigation),
      src: frame.url,
      title: frame.name + " 远程 GUI",
      referrerPolicy: "no-referrer",
      allow: "clipboard-write; clipboard-read; fullscreen",
      onLoad: onLoad,
      style: { flex: 1, width: "100%", border: "none", background: COLOR.panel, minHeight: 0 },
    }));
  }));
}

/**
 * The full-page remote workspace (takeover overlay).
 *
 * Rendered into `shell.overlay`, so its own box covers the app frame. It stays
 * mounted for the plugin's whole life and is hidden — never unmounted — while
 * none of this plugin's panels is selected.
 *
 * The overlay activates for the parent panel AND for every fused row. A session
 * row additionally sets the deep-link target: the iframe loads
 * `<url>/?rs-open=<sessionId>` and the remote's peer half opens that session.
 *
 * A host with an `ssh` block gets its tunnel started on the first activation
 * (that click IS the user trigger), and the iframe reloads once the forwarded
 * port comes up.
 *
 * @param props - framework props plus `onExit`.
 */
function RemoteWorkspace(props) {
  var usePanelInfo = props.usePanelInfo;
  var activePanelId = usePanelInfo(function (info) { return info.activePanelId });
  var active = isOurPanel(activePanelId);
  // A new shell selection can explicitly re-open the same deep link. Ordinary
  // chip visibility and fleet polling keep this identity unchanged.
  var selectionCommand = React.useMemo(function () { return {}; }, [activePanelId]);

  var snapshot = React.useSyncExternalStore(
    statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot,
  );
  var hosts = snapshot.hosts;
  var hostsRef = React.useRef(hosts);
  hostsRef.current = hosts;

  var activeIdState = React.useState(function () {
    try { return window.localStorage.getItem(ACTIVE_KEY); } catch (error) { return null; }
  });
  var activeId = activeIdState[0];
  var setActiveId = activeIdState[1];
  // Chips can override a fused session's host until the shell selects a new row.
  var chipPanelState = React.useState(null);
  var chipPanel = chipPanelState[0];
  var setChipPanel = chipPanelState[1];
  React.useEffect(function () { setChipPanel(null); }, [activePanelId]);

  var probeState = React.useState(null);
  var probe = probeState[0];
  var setProbe = probeState[1];

  var formState = React.useState(null);
  var form = formState[0];
  var setForm = formState[1];

  var noticeState = React.useState(null);
  var notice = noticeState[0];
  var setNotice = noticeState[1];

  var tokenState = React.useState({});
  var tokens = tokenState[0];
  var setTokens = tokenState[1];
  var updateToken = React.useCallback(function (id, value) {
    var host = hostsRef.current.find(function (entry) { return entry.id === id; });
    if (!host) return;
    setTokens(function (previous) { return Object.assign({}, previous, { [endpointKey(host)]: value }); });
  }, []);

  var pairState = React.useState(null);
  var pairing = pairState[0];
  var setPairing = pairState[1];
  React.useEffect(function () {
    if (pairing !== null && !hosts.some(function (host) { return endpointKey(host) === pairing; })) setPairing(null);
  }, [hosts, pairing]);

  var nonceState = React.useState({});
  var nonces = nonceState[0];
  var setNonces = nonceState[1];
  var reloadHost = React.useCallback(function (id) {
    setNonces(function (previous) { return Object.assign({}, previous, { [id]: (previous[id] || 0) + 1 }); });
  }, []);

  var settingsState = React.useState(false);
  var settingsOpen = settingsState[0];
  var setSettingsOpen = settingsState[1];

  // The Desktop shell cannot hold the remote in this overlay's own iframe (see
  // the hand-off note below), so the remote goes to a leased guest view — or, if
  // that fails, to the app's Browser tab; `forceInline` is the operator's way
  // back, `guestFailed` retires a form that refused to load.
  var inlineState = React.useState(false);
  var forceInline = inlineState[0];
  var setForceInline = inlineState[1];

  var guestFailState = React.useState({});
  var guestFailures = guestFailState[0];
  var setGuestFailures = guestFailState[1];

  // The guest's load listener is installed once (it belongs to the element), so
  // it reads the live pairing attempt rather than the render that leased it.
  var pairingRef = React.useRef(null);
  pairingRef.current = pairing;
  var tokensRef = React.useRef(tokens);
  tokensRef.current = tokens;
  var viewRef = React.useRef(null);
  viewRef.current = { active: active, form: form };
  var disposedRef = React.useRef(false);
  // These records contain only identities/attempt state, never credentials.
  var sshAttempts = React.useRef(new Map());
  var sshStatusState = React.useState({});
  var sshStatuses = sshStatusState[0];
  var setSshStatuses = sshStatusState[1];
  // View evidence is ephemeral and scoped to origin AND carrying surface; the
  // persisted submission marker only suppresses unsafe automatic re-submission.
  var viewAuthState = React.useState({});
  var viewAuth = viewAuthState[0];
  var setViewAuth = viewAuthState[1];
  var authKey = function (endpoint, kind) { return JSON.stringify([endpoint, kind]); };
  var authNeededState = React.useState({});
  var authNeeded = authNeededState[0];
  var setAuthNeeded = authNeededState[1];
  React.useEffect(function () {
    disposedRef.current = false;
    return function () {
      disposedRef.current = true;
      sshAttempts.current.forEach(function (attempt) {
        if (attempt.controller !== null) attempt.controller.abort();
      });
    };
  }, []);

  // The last target handed to the Browser tab, so a re-render does not open the
  // same tab again (the key changes with the host, the deep link, the pairing
  // attempt and the reload nonce, which is exactly when it should re-open).
  var lastDelegated = React.useRef(null);

  var startAttempts = React.useRef({});

  // Resolve the takeover target: a fused row names its host (and session);
  // the parent panel falls back to the last-selected host.
  var rowTarget = null;
  if (activePanelId !== null && activePanelId !== undefined && activePanelId !== PANEL_ID && chipPanel !== activePanelId) {
    rowTarget = (snapshot.rowsById || {})[activePanelId] || null;
  }
  var targetHostId = rowTarget !== null ? rowTarget.hostId : activeId;
  var targetSessionId = rowTarget !== null && rowTarget.kind === "session" ? rowTarget.sessionId : undefined;

  var selected = null;
  for (var index = 0; index < hosts.length; index += 1) {
    if (hosts[index].id === targetHostId) { selected = hosts[index]; break; }
  }
  var selectedUrl = selected === null ? null : selected.url;
  var selectedHostId = selected === null ? null : selected.id;
  var nonce = nonces[selectedHostId] || 0;
  var token = tokens[endpointKey(selected)] || "";
  var setToken = function (value) {
    tokensRef.current = Object.assign({}, tokensRef.current, { [endpointKey(selected)]: value });
    var attempt = sshAttempts.current.get(sshPairKey(selected));
    if (attempt !== undefined && attempt.phase === "submitted") attempt.phase = "manual";
    updateToken(selectedHostId, value);
  };
  var guestFailed = selected !== null && guestFailures[selectedHostId] === endpointKey(selected);
  var selectedRef = React.useRef(null);
  selectedRef.current = selected;
  var selectedSshKey = sshPairKey(selected);
  var sshStatus = selectedSshKey === null ? null : sshStatuses[selectedSshKey];
  var viewEpoch = React.useRef({ key: null, value: 0 });
  var viewKey = JSON.stringify([active, selectedSshKey, activePanelId, form !== null, forceInline, guestFailed]);
  if (viewEpoch.current.key !== viewKey) {
    viewEpoch.current = { key: viewKey, value: viewEpoch.current.value + 1 };
  }

  var readSshToken = React.useCallback(function (host, explicit) {
    var key = sshPairKey(host);
    if (key === null || !canReadSshToken(host) || disposedRef.current || !viewRef.current.active || viewRef.current.form !== null) return;
    if (sshPairKey(selectedRef.current) !== key || pairingRef.current !== null) return;
    if ((tokensRef.current[endpointKey(host)] || "").trim() !== "") return;
    var previous = sshAttempts.current.get(key);
    if (previous !== undefined && previous.pending) return;
    if (explicit !== true && previous !== undefined
      && typeof previous.nextAutoAt === "number" && Date.now() < previous.nextAutoAt) return;
    var attempt = {
      pending: true, phase: "reading", epoch: viewEpoch.current.value,
      controller: typeof AbortController === "function" ? new AbortController() : null,
      failures: explicit === true ? 0 : (previous !== undefined && previous.failures) || 0,
      nextAutoAt: undefined,
    };
    sshAttempts.current.set(key, attempt);
    var status = function (phase) {
      attempt.phase = phase;
      if (!disposedRef.current) setSshStatuses(function (current) { return Object.assign({}, current, { [key]: phase }); });
    };
    var foreground = function () {
      return !disposedRef.current && viewRef.current.active && viewRef.current.form === null
        && viewEpoch.current.value === attempt.epoch && sshPairKey(selectedRef.current) === key && canReadSshToken(selectedRef.current);
    };
    var fail = function (error) {
      attempt.failures = (attempt.failures || 0) + 1;
      attempt.nextAutoAt = Date.now() + Math.min(
        SSH_PAIR_RETRY_MS * Math.pow(2, attempt.failures - 1), SSH_PAIR_MAX_RETRY_MS);
      status("failed");
      if (foreground()) {
        var detail = error === undefined || error === null ? "" : String(error.message || error);
        detail = detail.replace(/\s+/gu, " ").slice(0, 200);
        setNotice("SSH 自动配对未完成" + (detail === "" ? "" : "：" + detail)
          + "；将在 SSH/远端恢复后自动重试，也可手动点「SSH 配对」或粘贴 token。");
      }
    };
    status("reading");
    setNotice("正在通过 SSH 读取远端配对凭据…");
    return api("/hosts/" + encodeURIComponent(host.id) + "/pair-token", {
      method: "POST", body: JSON.stringify({ url: host.url }),
      signal: attempt.controller === null ? undefined : attempt.controller.signal,
    }).then(function (result) {
      if (disposedRef.current || attempt.phase !== "reading") return;
      // A late reply cannot pair a different chip, edited host, manual attempt,
      // or hidden view. The remote URL from a log is never used for navigation.
      if (!foreground() || pairingRef.current !== null || (tokensRef.current[endpointKey(host)] || "").trim() !== "") {
        status("skipped");
        return;
      }
      if (result === null || result.id !== host.id || result.url !== host.url
        || result.ssh === null || result.ssh === undefined
        || result.ssh.alias !== host.ssh.alias || result.ssh.remotePort !== host.ssh.remotePort
        || typeof result.token !== "string" || result.token.length === 0 || result.token.length > 4096
        || /[\s\x00-\x1f\x7f]/u.test(result.token)) throw new Error("invalid pairing reply");
      updateToken(host.id, result.token);
      attempt.failures = 0;
      status("submitted");
      setPairing(endpointKey(host));
      reloadHost(host.id);
      setNotice("已通过 SSH 取得凭据，正在提交远端配对…");
    }).catch(function (error) {
      if (disposedRef.current || attempt.phase !== "reading") return;
      fail(error);
    }).finally(function () { attempt.pending = false; attempt.controller = null; });
  }, [reloadHost, updateToken]);

  React.useEffect(function () {
    try {
      if (targetHostId === null) window.localStorage.removeItem(ACTIVE_KEY);
      else window.localStorage.setItem(ACTIVE_KEY, targetHostId);
    } catch (error) { /* private mode: selection simply does not persist */ }
  }, [targetHostId]);

  // Keep the fallback selection pointing at a host that still exists.
  React.useEffect(function () {
    if (!active || rowTarget !== null) return;
    if (hosts.length === 0) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!hosts.some(function (host) { return host.id === activeId; })) {
      setActiveId(hosts[0].id);
    }
  }, [active, hosts, activeId, setActiveId, rowTarget]);

  // Start a managed tunnel on the first activation for its target host — the
  // click that selected the row IS the user trigger this design insists on.
  React.useEffect(function () {
    if (!active || selected === null || selected.ssh === undefined) return;
    var tunnel = selected.tunnel;
    if (tunnel !== undefined && tunnel !== null && (tunnel.alive === true || tunnel.connecting === true)) return;
    var key = endpointKey(selected) + ":" + String(targetSessionId === undefined ? "" : targetSessionId);
    if (startAttempts.current[key]) return;
    startAttempts.current[key] = true;
    api("/tunnels/" + encodeURIComponent(selected.id) + "/start", { method: "POST" })
      .catch(function (error) { setNotice("启动隧道失败：" + String(error.message || error)); });
  }, [active, selected === null ? null : selected.id, selected === null ? null : selected.ssh, targetSessionId]);

  // Health belongs to a host+origin, not the selected chip. A first successful
  // probe or returning from the local panel must not reload a healthy document;
  // only an observed offline -> online transition retries that host's page.
  var lastReachable = React.useRef(new Map());
  React.useEffect(function () {
    setProbe(null);
    if (!active || selectedUrl === null) return undefined;
    var cancelled = false;
    var healthKey = endpointKey(selected);
    var run = function () {
      api("/probe", { method: "POST", body: JSON.stringify({ url: selectedUrl }) })
        .then(function (result) {
          if (cancelled) return;
          setProbe(Object.assign({}, result, { hostId: selectedHostId, url: selectedUrl, endpoint: endpointKey(selected) }));
          if (result.reachable === true && lastReachable.current.get(healthKey) === false) reloadHost(selectedHostId);
          lastReachable.current.set(healthKey, result.reachable === true);
        })
        .catch(function (error) {
          if (cancelled) return;
          setProbe({ reachable: false, error: String(error.message || error) });
          lastReachable.current.set(healthKey, false);
        });
    };
    run();
    var timer = window.setInterval(run, PROBE_INTERVAL_MS);
    return function () { cancelled = true; window.clearInterval(timer); };
  }, [active, selectedHostId, selectedUrl, selectedSshKey, reloadHost]);

  // Tell the badge store which host's view is open.
  React.useEffect(function () {
    statusStore.setViewing(active ? targetHostId : null);
    return function () { statusStore.setViewing(null); };
  }, [active, targetHostId]);

  // Escape leaves, as long as focus has not been handed to the remote document.
  var onExit = props.onExit;
  React.useEffect(function () {
    if (!active) return undefined;
    var onKey = function (event) { if (event.key === "Escape") onExit(); };
    window.addEventListener("keydown", onKey);
    return function () { window.removeEventListener("keydown", onKey); };
  }, [active, onExit]);

  var save = React.useCallback(function (input) {
    var isNew = typeof input.id !== "string" || input.id === "";
    return api("/hosts", { method: "POST", body: JSON.stringify(input) }).then(function (body) {
      setForm(null);
      setNotice(null);
      return refreshStatus().then(function (rows) {
        var created = rows.filter(function (host) { return host.url === input.url; }).pop();
        if (isNew && created) {
          setActiveId(created.id);
          setSettingsOpen(true);
        }
        return body;
      });
    }).catch(function (error) {
      setNotice("保存失败：" + String(error.message || error));
    });
  }, []);

  var remove = React.useCallback(function (id) {
    return api("/hosts/" + encodeURIComponent(id), { method: "DELETE" }).then(function () {
      setPairing(null);
      setSettingsOpen(false);
      setNotice(null);
      return refreshStatus();
    }).catch(function (error) {
      setNotice("删除失败：" + String(error.message || error));
    });
  }, []);

  var tunnelAction = React.useCallback(function (id, action) {
    return api("/tunnels/" + encodeURIComponent(id) + "/" + action, { method: "POST" })
      .then(function () { return refreshStatus() })
      .catch(function (error) { setNotice("隧道操作失败：" + String(error.message || error)); });
  }, []);

  // The iframe source. A session target appends `?rs-open=` for the remote's
  // peer half; a pairing token rides the same load and is dropped afterwards.
  var frameSrc = null;
  if (selected !== null) {
    var suffix = targetSessionId === undefined ? "" : "rs-open=" + encodeURIComponent(targetSessionId);
    if (pairing === endpointKey(selected) && token !== "") {
      frameSrc = selected.url + "/?token=" + encodeURIComponent(token)
        + (suffix === "" ? "" : "&" + suffix);
    } else {
      frameSrc = selected.url + "/" + (suffix === "" ? "" : "?" + suffix);
    }
  }

  // The Desktop shell keeps the remote in the app's own Browser tab instead of
  // this overlay's iframe. The page there is served from `dsh-app://app`, so
  // every request the iframe makes to the tunnel port is cross-site: the remote
  // authenticates EVERY request with an authority-bound `HttpOnly;
  // SameSite=Strict` cookie (dsh-client-connection's `requestRejection` asks
  // `browserAuth.isAuthenticated` after the Host fence), and a cross-site
  // request never carries it — not the index, not the API, and pairing cannot
  // change it. The Browser tab is an Electron `<webview>` in this shell: its own
  // top-level context with its own cookie jar, so the cookie travels normally
  // and HTTP/SSE/websockets need no proxy of ours. On the Web shell the tab is
  // an iframe on 127.0.0.1 — same-site with the controller — and the overlay's
  // own iframe works there anyway, so only the Desktop shell hands off.
  var clientCtx = props.ctx === undefined ? null : props.ctx;
  var tabService = sidebarTabService(clientCtx);
  // Preferred form: a leased guest view inside this overlay. It is a real
  // top-level context, so it carries the remote session exactly like a browser
  // tab would, while leaving the remote UI as the only sidebar on screen.
  var guestBridge = desktopGuestBridge();
  var useGuest = guestBridge !== null && !forceInline && !guestFailed;
  // Fallback form: hand the URL to the app's own right-sidebar Browser tab.
  var delegate = !useGuest && isDesktopShell() && tabService !== null && !forceInline;

  // Node's anonymous probe cannot see a guest's cookies. Native guests wait for
  // their OWN committed 401; Web iframes can only auto-pair a first-time host.
  // Automatic lookups are single-flight and retry with backoff while the view
  // still requires authentication, so an SSH outage or remote restart heals.
  React.useEffect(function () {
    if (!active || selectedSshKey === null || form !== null || pairing !== null || token.trim() !== "") return;
    var nativeNeedsAuth = useGuest && authNeeded[selectedSshKey] === true;
    var webNeedsAuth = !useGuest && !delegate && !isDesktopShell() && !isPaired(selected)
      && probe !== null && probe.hostId === selectedHostId && probe.url === selectedUrl && probe.endpoint === endpointKey(selected)
      && probe.reachable === true && probe.dshAuthRequired === true;
    if (nativeNeedsAuth || webNeedsAuth) void readSshToken(selected, false);
  }, [active, selectedSshKey, selectedHostId, selectedUrl, form, pairing, token, useGuest, delegate, authNeeded, probe, readSshToken, canReadSshToken(selected)]);

  var openKey = selected !== null && frameSrc !== null
    ? endpointKey(selected) + ":" + String(targetSessionId === undefined ? "" : targetSessionId)
      + ":" + String(nonce) + ":" + (pairing === endpointKey(selected) ? "pair" : "live")
    : null;

  React.useEffect(function () {
    if (delegate !== true || openKey === null || frameSrc === null) return;
    if (lastDelegated.current === openKey) return;
    lastDelegated.current = openKey;
    if (!openInBrowserTab(clientCtx, frameSrc)) {
      setNotice("右侧「浏览器」面板拒绝了这次打开（openTab 抛错）；用设置里的「新窗口」在系统浏览器打开。");
      return;
    }
    if (pairing === endpointKey(selected)) {
      markPaired(selected);
      setPairing(null);
      setSettingsOpen(false);
      setToken("");
      setViewAuth(function (previous) { return Object.assign({}, previous, { [authKey(endpointKey(selected), "delegate")]: "submitted" }); });
      setNotice("已向右侧「浏览器」面板提交 token；认证结果未知，请在面板中确认。");
      return;
    }
    setNotice("已在右侧「浏览器」面板打开 " + selected.name + "。");
  }, [delegate, openKey]);

  var status = { color: COLOR.faint, text: "未探测", detail: "尚未探测该主机。" };
  if (selected !== null && selected.ssh !== undefined && selected.tunnel !== undefined && selected.tunnel !== null) {
    var t = selected.tunnel;
    if (t.connecting === true) {
      status = { color: COLOR.warn, text: "连接中", detail: "正在建立隧道 / 拉起远端 dsh web。" };
    } else if (t.alive !== true) {
      status = { color: COLOR.bad, text: "隧道未运行", detail: "ssh 隧道未运行。" + (t.lastError ? " · " + t.lastError : "") };
    } else if (t.ready !== true) {
      status = { color: COLOR.warn, text: "隧道已连", detail: "隧道在线，但远端端口未就绪。" + (t.lastError ? " · " + t.lastError : "") };
    }
  }
  if (probe !== null) {
    if (probe.reachable !== true) {
      if (status.text === "未探测") {
        status = { color: COLOR.bad, text: "端口不通", detail: "端口不通" + (probe.error ? " · " + probe.error : "") };
      }
    } else if (probe.dshAuthRequired === true) {
      status = { color: COLOR.ok, text: "已连通", detail: selected !== null && selected.ssh !== undefined
        ? "已连通 · 远程 DSH 存活。沙箱视图需要认证时会自动通过 SSH 配对并重试，也可在设置中重试。"
        : "已连通 · 远程 DSH 存活。若画面提示需要认证，粘贴 token 配对。" };
    } else if (status.text === "未探测" || status.text === "端口不通") {
      status = { color: COLOR.ok, text: "已连通", detail: "已连通 · HTTP " + String(probe.status) };
    }
  }

  // Structured startup evidence takes precedence over an anonymous HTTP probe,
  // which can race a process exit and says nothing about the view's auth.
  if (selected !== null && selected.tunnel && selected.tunnel.stages) {
    var reportedStages = remoteStages(selected);
    var startupFailed = reportedStages.process === "error" || reportedStages.process === "exited"
      || reportedStages.dsh === "error" || reportedStages.dsh === "offline" || reportedStages.ssh === "error";
    status = {
      color: startupFailed ? COLOR.bad : reportedStages.dsh === "ready" ? COLOR.ok : COLOR.warn,
      text: startupFailed ? "远端启动异常" : reportedStages.dsh === "ready" ? "DSH 已就绪" : "等待远端就绪",
      detail: reportedStages.text,
    };
  }

  var chips = hosts.map(function (host) {
    var isSelected = host.id === targetHostId;
    var dotColor = COLOR.faint;
    if (host.tunnel !== undefined && host.tunnel !== null) {
      if (host.tunnel.connecting === true) dotColor = COLOR.warn;
      else if (host.tunnel.alive === true && host.tunnel.ready === true) dotColor = COLOR.ok;
      else if (host.tunnel.alive === true) dotColor = COLOR.warn;
      else dotColor = COLOR.bad;
    } else if (host.reachable === true) dotColor = COLOR.ok;
    return h("button", {
      key: host.id,
      type: "button",
      title: host.url + (host.ssh ? " · ssh " + host.ssh.alias : ""),
      onClick: function () {
        setActiveId(host.id);
        setChipPanel(activePanelId);
        setNotice(null);
        // A fused row otherwise keeps overriding activeId. Leave that row when
        // a chip is explicitly chosen; a later session selection is a new command.
        if (rowTarget !== null && clientCtx !== null && typeof clientCtx.get === "function") {
          try {
            var layout = clientCtx.get("layout");
            if (layout && typeof layout.selectPanel === "function") layout.selectPanel(PANEL_ID);
          } catch (error) { /* chip override works without layout as well */ }
        }
      },
      style: {
        appearance: "none", font: "inherit", fontSize: 12, cursor: "pointer",
        display: "inline-flex", alignItems: "center", gap: 6,
        padding: "4px 10px", borderRadius: 999,
        border: "1px solid " + (isSelected ? COLOR.accent : COLOR.border),
        background: isSelected ? COLOR.raised : "transparent",
        color: COLOR.text,
      },
    },
      h(Dot, { color: isSelected ? status.color : dotColor }),
      h("span", null, host.name),
    );
  });

  var stages = remoteStages(selected);
  var surface = useGuest ? "guest" : delegate ? "delegate" : "iframe";
  var evidence = selected === null ? null : viewAuth[authKey(endpointKey(selected), surface)];
  var pairText = selected !== null && pairing === endpointKey(selected) ? "提交中（未确认）"
    : evidence === "confirmed" ? "认证已确认"
    : evidence === "required" ? "需要认证"
    : evidence === "error" ? "加载失败，认证未知"
    : evidence === "submitted" || (selected !== null && isPaired(selected)) ? "已提交 token，认证未知" : "未知（尚未确认）";
  var unpaired = selected !== null && evidence !== "confirmed";
  var showSettings = settingsOpen === true;

  // The takeover covers the whole frame, window chrome included. The layout
  // framework publishes the chrome's own geometry on the root element
  // (`--dsh-frame-top-clearance`, 48px on macOS), so the bar pads itself down by
  // it and lands below the whole band: the traffic lights, the sidebar's 52px
  // strip and the `shell.leading` seat (which sits at top:11px) all live inside
  // that band, so nothing is left beside the content to dodge.
  //
  // Without a published band — a plain browser, or a frameless window the
  // framework knows nothing about (a Chrome app-mode shim) — the bar starts at
  // the window's own top edge, where those same buttons float over the page, so
  // it reserves their width instead. `data-window-drag` is the framework's own
  // marker: base.css turns it into the darwin drag rule, and every button and
  // input inside stays no-drag.
  var banded = frameTopClearancePx() > 0;
  var bar = h("div", {
    "data-window-drag": true,
    style: {
      flexShrink: 0, background: COLOR.chrome, borderBottom: "1px solid " + COLOR.border,
      paddingTop: "var(--dsh-frame-top-clearance, 0px)",
    },
  },
    h("div", {
      style: {
        display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
        paddingTop: "6px", paddingBottom: "6px", paddingRight: "12px",
        paddingLeft: banded || !needsMacWindowInset()
          ? "12px"
          : "max(76.667px, var(--dsh-frame-leading-clearance, 0px))",
      },
    },
      h(Button, {
        label: "← 返回本地 DSH",
        onClick: onExit,
        title: "回到本地会话（Esc）",
        style: { fontWeight: 600 },
      }),
      h(Divider),
      chips,
      h(Button, {
        label: "＋ 添加",
        title: "添加一台远程 DSH",
        onClick: function () {
          setForm({ id: "", name: "", url: "http://127.0.0.1:3100", alias: "", remotePort: "3080", localPort: "" });
          setNotice(null);
        },
      }),
      h(Button, {
        label: "⚙",
        title: showSettings
          ? "收起设置"
          : (unpaired ? "展开设置（该主机尚未配对过，展开可粘贴 token）" : "展开设置"),
        onClick: function () { setSettingsOpen(!settingsOpen); },
      }),
      h("span", { style: { flex: 1 } }),
      h(Dot, { color: status.color }),
      h("span", { title: status.detail, style: { fontSize: 12, color: COLOR.dim, cursor: "default" } }, status.text),
      // Which surface is carrying the remote right now. Two of the three forms
      // live outside this overlay, so the name has to be readable without
      // opening the settings row.
      h("span", {
        title: "当前承载方式：" + (useGuest ? "桌面壳沙箱访客视图" : delegate ? "应用右侧「浏览器」面板" : "插件内嵌 iframe"),
        style: { fontSize: 11, color: COLOR.faint, cursor: "default" },
      }, "· " + (useGuest ? "沙箱视图" : delegate ? "浏览器面板" : "内嵌视图")),
    ),
    selected !== null ? h("div", {
      "data-dsh-remote-stages": "",
      style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "0 12px 6px", fontSize: 12, color: COLOR.dim },
    },
      h("span", null, stages.text),
      h("span", { "data-dsh-remote-pairing": "" }, "配对：" + pairText),
      selected.ssh !== undefined && stages.retry ? h(Button, {
        label: "重试启动", title: "保留 SSH 隧道，手动重试远端启动；不会自动连续重试",
        onClick: function () { void tunnelAction(selected.id, "start"); },
      }) : null,
    ) : null,
    selected !== null && stages.diagnostic !== "" ? h("div", {
      "data-dsh-remote-diagnostic": "",
      style: { padding: "0 12px 6px", fontSize: 12, color: COLOR.warn, whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
    }, "启动摘要：" + stages.diagnostic) : null,
    showSettings && selected !== null && form === null
      ? h("div", {
          style: {
            display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
            padding: "0 12px 8px", fontSize: 12, color: COLOR.dim,
          },
        },
          h("code", { style: { color: COLOR.faint, fontFamily: FONT.code } }, selected.url),
          selected.ssh !== undefined
            ? h("span", null, " · ssh " + selected.ssh.alias + " → 127.0.0.1:" + String(selected.ssh.localPort))
            : null,
          h("span", { style: { flex: 1 } }),
          selected.ssh !== undefined
            ? h(Button, {
                label: selected.tunnel && selected.tunnel.alive ? "停隧道" : "起隧道",
                title: "启动/停止 ssh -N -L 隧道（远端未运行时会用 nohup 拉起 dsh web）",
                onClick: function () {
                  void tunnelAction(selected.id, selected.tunnel && selected.tunnel.alive ? "stop" : "start");
                },
              })
            : null,
          h("input", {
            type: "password", autoComplete: "off", spellCheck: false,
            disabled: pairing === endpointKey(selected),
            value: token,
            placeholder: "粘贴远程 dsh web 打印的 token",
            onChange: function (event) { setToken(event.target.value); },
            style: {
              font: "inherit", fontFamily: FONT.code, fontSize: 12,
              width: 260, padding: "4px 8px", borderRadius: 6,
              border: "1px solid " + COLOR.border, background: "transparent", color: COLOR.text,
            },
          }),
          selected.ssh !== undefined ? h(Button, {
            label: sshStatus === "reading" ? "读取中…" : "SSH 配对",
            disabled: !canReadSshToken(selected) || sshStatus === "reading" || pairing !== null || token.trim() !== "",
            title: !canReadSshToken(selected) ? "等待 SSH 已连接且 DSH 已就绪后再读取凭据" : "通过此主机的 SSH 别名读取 ~/.dsh/remote-web.log 中最新配对链接；只读、不保存 token",
            onClick: function () { void readSshToken(selected, true); },
          }) : null,
          h(Button, {
            label: "配对",
            disabled: token.trim() === "",
            title: "把 token 交给远程实例换取会话 cookie",
            onClick: function () { setPairing(endpointKey(selected)); setNotice(null); reloadHost(selected.id); },
          }),
          h(Button, { label: "重载", title: "重新加载远程画面", onClick: function () {
            var key = sshPairKey(selected);
            var attempt = sshAttempts.current.get(key);
            if (attempt !== undefined) {
              if (attempt.phase === "submitted") updateToken(selected.id, "");
              attempt.phase = "cancelled";
              if (attempt.controller !== null) attempt.controller.abort();
              setSshStatuses(function (previous) { return Object.assign({}, previous, { [key]: "skipped" }); });
            }
            setPairing(null); reloadHost(selected.id);
          } }),
          h(Button, {
            label: "在面板中打开",
            disabled: tabService === null,
            title: tabService === null
              ? "这个壳里没有右侧「浏览器」面板（Web profile 默认关闭它）"
              : "把远端交给应用右侧的「浏览器」面板（桌面版是 Electron webview，能携带远端会话 cookie）",
            onClick: function () {
              if (frameSrc !== null && openInBrowserTab(clientCtx, frameSrc)) {
                lastDelegated.current = openKey;
                setNotice("已在右侧「浏览器」面板打开 " + selected.name + "。");
                return;
              }
              setNotice("右侧「浏览器」面板不可用；用「新窗口」在系统浏览器打开。");
            },
          }),
          h(Button, {
            label: "新窗口",
            title: "在浏览器新标签页打开",
            onClick: function () { window.open(selected.url + "/", "_blank", "noopener,noreferrer"); },
          }),
          guestBridge !== null
            ? h(Button, {
              label: useGuest ? "改用面板" : "用沙箱视图",
              title: useGuest
                ? "改用应用右侧的「浏览器」面板承载远端"
                : "改用桌面壳的沙箱访客视图（整页承载，能携带远端会话 cookie）",
              onClick: function () {
                setNotice(null);
                if (useGuest) { setForceInline(true); return; }
                setForceInline(false);
                setGuestFailures(function (previous) { return Object.assign({}, previous, { [selected.id]: null }); });
                reloadHost(selected.id);
              },
            })
            : null,
          h(Button, {
            label: "编辑",
            onClick: function () {
              setForm({
                id: selected.id, name: selected.name, url: selected.url,
                alias: selected.ssh ? selected.ssh.alias : "",
                remotePort: selected.ssh ? String(selected.ssh.remotePort) : "3080",
                localPort: selected.ssh ? String(selected.ssh.localPort) : "",
              });
            },
          }),
          h(Button, {
            label: "删除",
            onClick: function () {
              if (window.confirm("删除远程主机「" + selected.name + "」？")) void remove(selected.id);
            },
          }),
        )
      : null,
  );

  var body = null;
  if (form !== null) {
    var formSsh = form.alias !== undefined && String(form.alias).trim() !== "";
    body = h("form", {
      style: { padding: 16, display: "flex", flexDirection: "column", gap: 10, maxWidth: 560 },
      onSubmit: function (event) {
        event.preventDefault();
        void save({
          id: form.id, name: form.name, url: form.url,
          ssh: formSsh ? { alias: form.alias, remotePort: form.remotePort, localPort: form.localPort } : undefined,
        });
      },
    },
      h("label", { style: { fontSize: 12, color: COLOR.dim } }, "名称"),
      h("input", {
        value: form.name, placeholder: "例如 GPU01", autoFocus: true,
        onChange: function (event) { setForm(Object.assign({}, form, { name: event.target.value })); },
        style: inputStyle(),
      }),
      h("label", { style: { fontSize: 12, color: COLOR.dim } },
        "SSH 别名（~/.ssh/config 里的 Host；留空则只登记 URL，自己管隧道）"),
      h("input", {
        value: form.alias, placeholder: "例如 GPU01（支持 ProxyJump / ProxyCommand 链）",
        onChange: function (event) { setForm(Object.assign({}, form, { alias: event.target.value })); },
        style: inputStyle(),
      }),
      formSsh ? h("div", { style: { display: "flex", gap: 8 } },
        h("div", { style: { flex: 1, display: "flex", flexDirection: "column", gap: 6 } },
          h("label", { style: { fontSize: 12, color: COLOR.dim } }, "远端 dsh web 端口"),
          h("input", {
            value: form.remotePort, placeholder: "3080",
            onChange: function (event) { setForm(Object.assign({}, form, { remotePort: event.target.value })); },
            style: inputStyle(),
          }),
        ),
        h("div", { style: { flex: 1, display: "flex", flexDirection: "column", gap: 6 } },
          h("label", { style: { fontSize: 12, color: COLOR.dim } }, "本地端口（留空自动分配）"),
          h("input", {
            value: form.localPort, placeholder: "自动 3100-3199",
            onChange: function (event) { setForm(Object.assign({}, form, { localPort: event.target.value })); },
            style: inputStyle(),
          }),
        ),
      ) : h("label", { style: { fontSize: 12, color: COLOR.dim } }, "地址（必须是本地转发出来的 127.0.0.1 端口）"),
      !formSsh ? h("input", {
        value: form.url, placeholder: "http://127.0.0.1:3100",
        onChange: function (event) { setForm(Object.assign({}, form, { url: event.target.value })); },
        style: Object.assign(inputStyle(), { fontFamily: FONT.code }),
      }) : null,
      !formSsh && !isLoopbackUrl(form.url) && form.url.trim() !== ""
        ? h("div", { style: { fontSize: 12, color: COLOR.warn, lineHeight: 1.6 } },
            "⚠ 该地址不是本地回环地址。远程 DSH 的会话 cookie 是 SameSite=Strict，"
            + "跨站 iframe 不会带上它，嵌入会直接 401。请改用 frpc stcp/xtcp visitor "
            + "或 ssh -L 把它映射成本地 127.0.0.1 端口。")
        : null,
      formSsh ? h("div", { style: { fontSize: 12, color: COLOR.faint, lineHeight: 1.6 } },
          "登记后会由插件管理隧道（ssh -N -L，断线自动重连），首次连接发现远端没跑 dsh web 时会用 nohup 拉起"
          + "（官方 dsh web --port <远端端口> --no-open）。远端只需装好官方 dsh 和本插件的 peer 角色。") : null,
      h("div", { style: { display: "flex", gap: 8, marginTop: 4 } },
        h(Button, {
          label: "保存", primary: true,
          onClick: function () {
            void save({
              id: form.id, name: form.name, url: form.url,
              ssh: formSsh ? { alias: form.alias, remotePort: form.remotePort, localPort: form.localPort } : undefined,
            });
          },
        }),
        h(Button, { label: "取消", onClick: function () { setForm(null); } }),
      ),
    );
  } else if (selected === null) {
    body = h("div", {
      style: { flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 },
    }, h("div", { style: { fontSize: 13, color: COLOR.dim, textAlign: "center", lineHeight: 1.9 } },
      h("div", null, "还没有配置远程 DSH。"),
      h("div", { style: { color: COLOR.faint, fontSize: 12 } },
        "填 SSH 别名让插件管理隧道和远端拉起，或手动用 frpc stcp/xtcp visitor / ssh -L 映射后只登记地址。"),
    ));
  } else if (delegate) {
    // The remote lives in the app's Browser tab; this overlay is its launcher.
    body = h("div", {
      style: { flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 },
    }, h("div", {
      style: { fontSize: 13, color: COLOR.dim, textAlign: "center", lineHeight: 1.9, maxWidth: 560 },
    },
      h("div", null, "远端界面在右侧「浏览器」面板里（桌面版用 Electron webview 承载，能带上远端的会话 cookie）。"),
      h("div", { style: { color: COLOR.faint, fontSize: 12 } },
        "这条内嵌视图在桌面版里拿不到远端 SameSite=Strict 的 cookie —— 远端的每个请求都要它，配对也改不了跨站不发送这件事。"),
      h("div", { style: { display: "flex", gap: 8, justifyContent: "center", marginTop: 12, flexWrap: "wrap" } },
        h(Button, {
          label: "重新在面板中打开",
          onClick: function () { lastDelegated.current = null; reloadHost(selected.id); },
        }),
        h(Button, {
          label: "新窗口",
          title: "在系统浏览器打开（顶层导航会带 cookie）",
          onClick: function () { window.open(frameSrc === null ? selected.url + "/" : frameSrc, "_blank", "noopener,noreferrer"); },
        }),
        h(Button, {
          label: "改用内嵌",
          title: "退回插件自己的 iframe（桌面版会 401，仅用于对照）",
          onClick: function () { setForceInline(true); },
        }),
      ),
    ));
  }

  var visibleHostId = active && body === null && selected !== null ? selected.id : null;
  var frameRequest = visibleHostId === null ? null : {
    hostId: selected.id, origin: selected.url, endpoint: endpointKey(selected), name: selected.name,
    kind: useGuest ? "guest" : "iframe", url: frameSrc,
    sessionId: targetSessionId, command: selectionCommand,
    nonce: nonce, pairing: pairing === endpointKey(selected) && token !== "",
  };
  var liveFrameHost = function (frame) {
    return hostsRef.current.find(function (host) { return endpointKey(host) === frame.endpoint; });
  };
  var isCurrentFrame = function (frame) {
    var current = selectedRef.current;
    return current !== null && endpointKey(current) === frame.endpoint;
  };

  return h("div", {
    "data-dsh-remote-workspace": "",
    "data-active": active ? "true" : undefined,
    style: {
      position: "absolute", inset: 0, zIndex: 1,
      display: active ? "flex" : "none",
      flexDirection: "column", minHeight: 0,
      background: COLOR.panel, color: COLOR.text,
      fontFamily: FONT.ui,
    },
  },
    bar,
    // A handed-off form starts in its own cookie jar: until this host is paired
    // there, the remote answers 401 to every request, which looks like breakage
    // unless the operator is told where the token goes.
    unpaired && (useGuest || delegate)
      ? h("div", {
        style: {
          display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
          padding: "6px 12px", fontSize: 12, color: COLOR.warn,
          borderBottom: "1px solid " + COLOR.border, flexShrink: 0,
        },
      },
        h("span", null, selected.ssh !== undefined
          ? "沙箱视图需要认证时会自动通过 SSH 配对；失败后自动重试，也可在设置中点「SSH 配对」或粘贴 token。"
          : "这个视图的认证尚未确认：若提示认证，把远端 dsh web 打印的 token 粘到设置里 → 配对。"),
        h(Button, {
          label: settingsOpen ? "收起设置" : "展开设置",
          onClick: function () { setSettingsOpen(!settingsOpen); },
        }),
      )
      : null,
    !isLoopbackUrl(selected === null ? "" : selected.url) && selected !== null
      ? h("div", {
          style: {
            padding: "6px 12px", fontSize: 12, color: COLOR.warn,
            borderBottom: "1px solid " + COLOR.border, flexShrink: 0,
          },
        }, "⚠ 非回环地址：SameSite=Strict cookie 不会随跨站 iframe 发送，嵌入会 401。")
      : null,
    notice !== null
      ? h("div", {
          style: {
            padding: "6px 12px", fontSize: 12, color: COLOR.dim,
            borderBottom: "1px solid " + COLOR.border, flexShrink: 0,
          },
        }, notice)
      : null,
    body,
    h(RemoteFramePool, {
      hosts: hosts, request: frameRequest, visibleHostId: visibleHostId,
      bridge: guestBridge, guestFailures: guestFailures,
      onReady: function (frame) { if (isCurrentFrame(frame)) setNotice(null); },
      onLoading: function (frame) {
        if (!liveFrameHost(frame)) return;
        setViewAuth(function (previous) { return Object.assign({}, previous, { [authKey(frame.endpoint, frame.kind)]: "unknown" }); });
      },
      onAuthRequired: function (frame) {
        if (!liveFrameHost(frame)) return;
        setViewAuth(function (previous) { return Object.assign({}, previous, { [authKey(frame.endpoint, frame.kind)]: "required" }); });
        var host = liveFrameHost(frame);
        var key = sshPairKey(host);
        if (key !== null) setAuthNeeded(function (previous) {
          return previous[key] === true ? previous : Object.assign({}, previous, { [key]: true });
        });
        if (pairingRef.current !== frame.endpoint) return;
        setPairing(null);
        var attempt = key === null ? undefined : sshAttempts.current.get(key);
        if (attempt !== undefined && attempt.phase === "submitted") {
          attempt.phase = "failed";
          attempt.failures = (attempt.failures || 0) + 1;
          attempt.nextAutoAt = Date.now() + Math.min(
            SSH_PAIR_RETRY_MS * Math.pow(2, attempt.failures - 1), SSH_PAIR_MAX_RETRY_MS);
          updateToken(frame.hostId, "");
          setSshStatuses(function (previous) { return Object.assign({}, previous, { [key]: "failed" }); });
        }
        if (isCurrentFrame(frame)) setNotice("远端没有接受配对凭据，可能是日志中的 token 已过期。将通过 SSH 自动重试；也可点「SSH 配对」重取，或手动配对。");
      },
      onLoad: function (frame, confirmed) {
        if (!liveFrameHost(frame)) return;
        setViewAuth(function (previous) { return Object.assign({}, previous, {
          [authKey(frame.endpoint, frame.kind)]: confirmed ? "confirmed" : frame.pairing ? "submitted" : "unknown",
        }); });
        var host = liveFrameHost(frame);
        var key = sshPairKey(host);
        if (key !== null) setAuthNeeded(function (previous) {
          return previous[key] !== true ? previous : Object.assign({}, previous, { [key]: false });
        });
        // Background pages keep loading. Only the host that actually received
        // the pending token may finish it; never pair the newly selected host.
        if (!frame.pairing || pairingRef.current !== frame.endpoint) return;
        if (!hosts.some(function (host) { return host.id === frame.hostId && endpointKey(host) === frame.endpoint; })) return;
        markPaired(host);
        setPairing(null);
        updateToken(frame.hostId, "");
        var attempt = key === null ? undefined : sshAttempts.current.get(key);
        var fromSsh = attempt !== undefined && attempt.phase === "submitted";
        if (fromSsh) {
          attempt.phase = "done";
          attempt.failures = 0;
          attempt.nextAutoAt = undefined;
          setSshStatuses(function (previous) { return Object.assign({}, previous, { [key]: "done" }); });
        }
        if (isCurrentFrame(frame)) {
          setSettingsOpen(false);
          setNotice(confirmed ? (fromSsh ? "已通过 SSH 自动配对（桌面壳沙箱视图认证已确认）。" : "已用 token 配对（桌面壳沙箱视图认证已确认）。")
            : "已提交 token。若画面仍提示需要认证，说明 token 已失效——到远程主机重启后的 dsh web 输出里取新的。");
        }
        return true;
      },
      onLoadError: function (frame, reason) {
        if (!liveFrameHost(frame)) return;
        setViewAuth(function (previous) { return Object.assign({}, previous, { [authKey(frame.endpoint, frame.kind)]: "error" }); });
        if (isCurrentFrame(frame)) setNotice("远端页面加载失败：" + reason + "（隧道/远端服务可能还没就绪，点「重载」再试。）");
      },
      onFailure: function (frame, message) {
        if (!liveFrameHost(frame)) return;
        setGuestFailures(function (previous) { return Object.assign({}, previous, { [frame.hostId]: frame.endpoint }); });
        if (isCurrentFrame(frame)) setNotice(message + " 已退回其它打开方式。");
      },
    }),
  );
}

/** Shared text-input styling for the add/edit form. */
function inputStyle() {
  return {
    font: "inherit", padding: "6px 10px", borderRadius: 6,
    border: "1px solid " + COLOR.border, background: "transparent", color: COLOR.text,
  };
}

/**
 * Whether one panel id belongs to this plugin (the parent row or a fused row).
 * @param id - active panel id.
 * @returns true when the overlay should be visible.
 */
function isOurPanel(id) {
  if (id === undefined || id === null) return false;
  return id === PANEL_ID || id.indexOf(PANEL_ID + ":") === 0;
}

/**
 * The row label's type — the one piece of text this plugin does not draw.
 * See the upstream implementation notes for the full rationale; the fused rows
 * reuse the same three declarations (family, 14px, 500) so they read exactly
 * like the parent row and New Session.
 */
var LABEL_TYPE_CSS = 'font-family:' + FONT.ui + ';font-size:14px;font-weight:500';

/**
 * Sidebar seam rules: raise the parent row above New Session, cap the panel
 * list's height with its own scroll (the list is `flex:none` and the workspace
 * region below is `flex:1`, so unbounded rows starve the workspace list — the
 * cap decouples the workspace region's height from the peer-reported row
 * count), dissolve the shell's glyph boxes so badges reach the trailing edge,
 * and — the fork's additions — indent and compress the fused session rows and
 * hide every fused row in the collapsed rail, keyed on this plugin's own
 * `data-rs-row` markers.
 *
 * The three `order` rules move the brand above New Session while keeping the
 * shell's own macOS window strip (the 52px row the traffic lights sit in)
 * FIRST: with only the brand and the list reordered, the strip — the one row
 * never given an order — sank below both, and the brand landed under the window
 * buttons. Any row this file reorders has to keep the strip ahead of it.
 *
 * The session indentation reuses the official `[data-slot]` anchor and the
 * shell's own class substrings, so a shell rename degrades to "no indent"
 * rather than breakage — the same failure mode every other rule here has.
 */
var SIDEBAR_SEAM_CSS = '[data-slot="sidebar"] [class*="topStrip"]{order:-3}'
  + '[data-slot="sidebar"] [class*="logoRow"]{order:-2}'
  + '[data-slot="sidebar"] [class*="panelList"]{order:-1}'
  + '[data-slot="sidebar"] [class*="panelList"]{max-height:min(46vh,440px);overflow-y:auto;overscroll-behavior:contain}'
  + '[data-slot="sidebar"] [class*="panelGlyph"]:has([data-dsh-remote-glyph]){display:contents}'
  + '[data-slot="sidebar"] [class*="panelGlyph"]:has([data-rs-row="workspace"]){display:contents}'
  + '[data-slot="sidebar"] [class*="panelRow"]:has([data-dsh-remote-glyph]){position:relative}'
  + '[data-slot="sidebar"] [class*="panelRow"]:has([data-dsh-remote-glyph])'
  + ' [data-dsh-remote-cluster]{order:1}'
  + '[data-slot="sidebar"] [class*="panelRow"]:has([data-rs-row="workspace"])'
  + ' [data-dsh-remote-cluster]{order:1}'
  + '[data-slot="sidebar"] [class*="panelRow"]:has([data-dsh-remote-glyph])'
  + ' [class*="panelTitle"]{' + LABEL_TYPE_CSS + '}'
  + '[data-slot="sidebar"] [class*="panelRow"]:has([data-rs-row="workspace"]) [class*="panelTitle"]{'
  + LABEL_TYPE_CSS + '}'
  + '[data-slot="sidebar"] [class*="panelRow"]:has([data-rs-row="session"])'
  + '{min-height:26px;padding:2px 8px 2px 20px}'
  + '[data-slot="sidebar"] [class*="panelRow"]:has([data-rs-row="session"]) [class*="panelTitle"]{'
  + 'font-family:' + FONT.ui + ';font-size:13px;font-weight:400}'
  + '[data-slot="sidebar"] [class*="collapsed"] [class*="panelRow"]:has([data-rs-row]){display:none}'
  // Visual folding only: retain the list registrations, main seats, row targets
  // and cached guest documents, even when a fused session is currently active.
  + '[data-slot="sidebar"] [class*="panelList"]:has([data-dsh-remote-group-toggle][aria-expanded="false"])'
  + ' [class*="panelRow"]:has([data-rs-row]){display:none}'
  + '[data-slot="sidebar"] [data-dsh-remote-group-toggle]:hover{background:' + COLOR.raised + '}'
  + '[data-slot="sidebar"] [data-dsh-remote-group-toggle]:focus-visible{outline:2px solid ' + COLOR.accent + ';outline-offset:1px}';

/**
 * The chase keyframes for the running dot, copied verbatim from the sidebar's
 * own `StateDot.module.css`.
 */
var STATUS_DOT_CSS = '.' + DOT_CELL_CLASS + '{fill:currentColor;opacity:.15;'
  + 'animation:dsh-remote-ssh-chase 1s infinite}'
  + '@keyframes dsh-remote-ssh-chase{'
  + '0%,12.4%{opacity:1}12.5%,24.9%{opacity:.6}25%,37.4%{opacity:.35}37.5%,100%{opacity:.15}}';

/** One tagged style element, appended to head. */
function styleElement(tag, css) {
  var style = document.createElement("style");
  style.setAttribute("data-dsh-remote-ssh", tag);
  style.textContent = css;
  document.head.appendChild(style);
  return style;
}

/**
 * Install the two stylesheets this plugin needs and return their disposer.
 */
function installStyles() {
  var seam = styleElement("sidebar-seam", SIDEBAR_SEAM_CSS);
  var dot = styleElement("status-dot", STATUS_DOT_CSS);
  return function () { seam.remove(); dot.remove(); };
}

/**
 * The capture-phase click delegate that makes a workspace row fold.
 *
 * The shell owns the row's `<button onClick={selectPanel}>`, and this plugin
 * owns only the icon slot inside it, so the toggle cannot live on the row
 * itself. The delegate instead listens on `document` in the CAPTURE phase,
 * finds the shell row the click landed in, and — when it carries this
 * plugin's workspace marker — stops the event before React's synthetic
 * handlers ever see it and folds the group instead of selecting the panel.
 * Session rows and the parent「远程」label pass through untouched; the parent's
 * separate group-fold action also captures activation keys before the shell.
 *
 * Capture on `document` also beats the app root where React attaches, so
 * `stopPropagation()` here is enough to keep `selectPanel` from firing.
 * @returns the disposer removing the listener.
 */
function installRowToggle() {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
    return function () {};
  }
  var onCaptureClick = function (event) {
    var target = event.target;
    if (target === null || typeof target.closest !== "function") return;
    var rowElement = target.closest('[data-slot="sidebar"] [class*="panelRow"]');
    if (rowElement === null) return;
    if (target.closest('[data-dsh-remote-group-toggle]') !== null) {
      handleRemoteGroupToggle(event);
      return;
    }
    var marker = rowElement.querySelector('[data-rs-row="workspace"]');
    if (marker === null) return;
    var rowId = marker.getAttribute("data-rs-rowid");
    if (typeof rowId !== "string" || rowId === "") return;
    event.preventDefault();
    event.stopPropagation();
    toggleWorkspaceExpanded(rowId);
  };
  var onCaptureKey = function (event) {
    var target = event.target;
    if (target === null || typeof target.closest !== "function") return;
    var toggle = target.closest('[data-dsh-remote-group-toggle]');
    if (toggle === null || toggle.closest('[data-slot="sidebar"] [class*="panelRow"]') === null) return;
    handleRemoteGroupToggle(event);
  };
  document.addEventListener("click", onCaptureClick, true);
  document.addEventListener("keydown", onCaptureKey, true);
  document.addEventListener("keyup", onCaptureKey, true);
  return function () {
    document.removeEventListener("click", onCaptureClick, true);
    document.removeEventListener("keydown", onCaptureKey, true);
    document.removeEventListener("keyup", onCaptureKey, true);
  };
}

/** Required services. */
var inject = ["slots"];

/**
 * Register the fused sidebar rows, diffed against the store.
 *
 * Rows come and go with peer detail; re-registering EVERY row on every poll
 * would remount the whole list, so the sync keeps a stable registry keyed by
 * row id and only touches slots whose id is new, gone, or whose LABEL or ORDER
 * changed (the shell owns the label element, so a new title needs a new
 * registration, and the shell sorts the seat by order, so a moved row needs
 * one too — folds shift the rows after them). The icons read live state
 * through the store, so an in-place re-render never needs a re-registration.
 * @param ctx - client root context.
 * @returns the disposer removing every registration.
 */
function registerFusedRows(ctx) {
  var registered = new Map(); // rowId -> { label, order, dispose }
  var sync = function () {
    var snapshot = statusStore.getSnapshot();
    var rows = snapshot.rows || [];
    var rowsById = snapshot.rowsById || {};
    var live = new Set();
    // `let` throughout: every registration below closes over `row`, `icon`,
    // `order`, and the two disposers, and a `var` binding would be reassigned
    // by the next iteration — every row's closure would then act on the LAST
    // row's registration instead of its own (measured: rename disposed the
    // wrong row and left the old one mounted).
    for (let index = 0; index < rows.length; index += 1) {
      let row = rows[index];
      live.add(row.rowId);
      let icon = row.kind === "workspace" ? WorkspaceIcon : SessionIcon;
      let order = 90.5 + index;
      let existing = registered.get(row.rowId);
      // A fold inserts or removes rows in the MIDDLE of the list, so a row's
      // position — and with it its `order` — shifts even when its label did
      // not, and the shell sorts the seat by `order`. An unchanged row that
      // kept a stale order would TIE with the row inserted at its old slot
      // and render on the wrong side of it (measured: expanding a workspace
      // mounted its first session row below the NEXT workspace). The diff
      // therefore re-registers on a label OR an order change.
      if (existing !== undefined && existing.label === row.label && existing.order === order) continue;
      // Re-register the LIST entry only. The `main` seat is a static empty box
      // whose key never changes, while ui-layout SUBSCRIBES to the `main`
      // registry and drops `activePanelId` back to the Conversation the moment
      // the active key is missing (`retainMainPanels`). Disposing that seat and
      // re-registering it landed the operator in the local session whenever an
      // active row's label or position changed in the same tick — the reported
      // "clicking a row below jumps back up".
      if (existing !== undefined) existing.disposePanel();
      let disposePanel = ctx.slots.inject("sidebar.panellist", function () {
        return ctx.slots.register({
          name: "sidebar.panellist",
          id: row.rowId,
          order: order,
          label: row.label,
        }, function (props) { return h(icon, Object.assign({}, props, { row: row })) });
      });
      let disposeMain = existing !== undefined ? existing.disposeMain : ctx.slots.inject("main", function () {
        return ctx.slots.register({ name: "main", key: row.rowId }, function () { return null; });
      });
      registered.set(row.rowId, {
        label: row.label,
        order: order,
        disposePanel: disposePanel,
        disposeMain: disposeMain,
      });
    }
    registered.forEach(function (entry, rowId) {
      if (!live.has(rowId)) {
        entry.disposePanel();
        entry.disposeMain();
        registered.delete(rowId);
      }
    });
  };
  var unsubscribe = statusStore.subscribe(sync);
  sync();
  return function () {
    unsubscribe();
    registered.forEach(function (entry) { entry.disposePanel(); entry.disposeMain(); });
    registered.clear();
  };
}

/**
 * The peer-side deep-link listener: open the session named by `?rs-open=`.
 *
 * Runs ONLY on a peer (this page is being embedded by a controller). The
 * controller's takeover iframe loads `<url>/?rs-open=<id>`; this listener asks
 * the workspace UI to reveal that session — `ctx.uiWorkspace.openSession(id)` is
 * the same service call the remote's own sidebar session rows make — then scrubs
 * the parameter so later in-page navigation is never dragged back.
 *
 * The session may not be listed yet when this page boots, so the call is retried
 * on a short timer until it takes or the window runs out. Everything is read
 * defensively: a composition without the workspace service, a session id that
 * never arrives, or a sandboxed history all degrade to "nothing happens", and
 * the listener always gives up (and unregisters whatever it scheduled).
 * @param ctx - client root context.
 * @returns the disposer.
 */
function installDeepLink(ctx) {
  var target = null;
  try {
    target = new URLSearchParams(window.location.search).get("rs-open");
  } catch (error) { return function () {} }
  if (target === null || target === "") return function () {}
  var settled = false;
  var retryTimer = null;
  var deadlineTimer = null;
  var stopTimers = function () {
    if (retryTimer !== null) {
      try { window.clearTimeout(retryTimer) } catch (error) { /* already gone */ }
      retryTimer = null;
    }
    if (deadlineTimer !== null) {
      try { window.clearTimeout(deadlineTimer) } catch (error) { /* already gone */ }
      deadlineTimer = null;
    }
  };
  var dispose = function () {
    if (settled) return;
    settled = true;
    stopTimers();
  };
  var attempt = function () {
    if (settled) return;
    var ui = null;
    try { ui = ctx.get("uiWorkspace") } catch (error) { ui = null }
    var opened = false;
    if (ui !== undefined && ui !== null && typeof ui.openSession === "function") {
      // Throws while the session is still unknown to the remote's session
      // controller; that is the "not listed yet" signal this loop waits out.
      try { ui.openSession(target); opened = true } catch (error) { opened = false }
    }
    if (!opened) {
      retryTimer = window.setTimeout(attempt, DEEP_LINK_RETRY_MS);
      return;
    }
    dispose();
    try { window.history.replaceState(null, "", window.location.pathname) } catch (error) { /* sandboxed */ }
  };
  attempt();
  if (!settled) deadlineTimer = window.setTimeout(dispose, DEEP_LINK_WINDOW_MS);
  return dispose;
}

/**
 * Client plugin body: contribute the parent rail row, the fused workspace and
 * session rows, the selection keys, and the full-page takeover. On a peer, only
 * the deep-link listener registers.
 * @param ctx - client root context.
 */
function apply(ctx) {
  // A host running the peer role publishes its state to somebody else; it must
  // not grow a rail row of its own. The marker is injected into the index by
  // this same package's Node half, so the decision is synchronous.
  if (typeof window !== "undefined" && window.__DSH_REMOTE_SSH_ROLE__ === "peer") {
    ctx.effect(function () { return installDeepLink(ctx) }, "dsh-remote-ssh: deep link");
    return;
  }

  // The rail badge's data. One interval for the whole page, owned by this fiber.
  ctx.effect(function () { return startStatusPolling(); }, "dsh-remote-ssh: status polling");

  ctx.effect(function () { return installStyles(); }, "dsh-remote-ssh: styles");

  // Workspace rows fold like the local workspace list: one document-level
  // capture listener turns a workspace row's click into fold/unfold instead
  // of a panel selection.
  ctx.effect(function () { return installRowToggle() }, "dsh-remote-ssh: workspace row toggle");

  // The fused workspace/session rows, diffed against the store.
  ctx.effect(function () { return registerFusedRows(ctx) }, "dsh-remote-ssh: fused rows");

  // Selection is layout state, so leaving is `selectPanel(null)`: the same
  // call the shell's own rail rows make. Read optionally — a composition
  // without ui-layout simply gets a no-op exit.
  var exit = function () {
    var layout = ctx.get("layout");
    if (layout !== undefined) layout.selectPanel(null);
  };

  function Overlay(props) {
    return h(RemoteWorkspace, Object.assign({}, props, { onExit: exit, ctx: ctx }));
  }

  ctx.slots.inject("sidebar.panellist", function () {
    return ctx.slots.register({
      name: "sidebar.panellist",
      id: PANEL_ID,
      order: 90,
      label: "远程",
    }, RemoteIcon);
  });

  // Exists only to satisfy ui-layout's pair check; renders nothing because the
  // overlay covers the frame the moment this key becomes active.
  ctx.slots.inject("main", function () {
    return ctx.slots.register({ name: "main", key: PANEL_ID }, function () { return null; });
  });

  ctx.slots.inject("shell.overlay", function () {
    return ctx.slots.register({ name: "shell.overlay", id: PANEL_ID, order: 10 }, Overlay);
  });
}

module.exports.apply = apply;
module.exports.inject = inject;
module.exports.RemoteWorkspace = RemoteWorkspace;
module.exports.RemoteIcon = RemoteIcon;
module.exports.PANEL_ID = PANEL_ID;
module.exports.statusBadge = statusBadge;
module.exports.statusTooltip = statusTooltip;
module.exports.isUnreadSession = isUnreadSession;
module.exports.activityAgeMs = activityAgeMs;
module.exports.readPeer = readPeer;
module.exports.isWaitingOnUser = isWaitingOnUser;
module.exports.createStatusStore = createStatusStore;
module.exports.statusStore = statusStore;
module.exports.isOurPanel = isOurPanel;
module.exports.fusedRowsOf = function (hosts) { return statusStore.rowsOf(hosts) };
module.exports.installDeepLink = installDeepLink;
module.exports.readPeers = readPeers;
module.exports.isDesktopShell = isDesktopShell;
module.exports.sidebarTabService = sidebarTabService;
module.exports.openInBrowserTab = openInBrowserTab;
module.exports.desktopGuestBridge = desktopGuestBridge;
module.exports.navigateGuest = navigateGuest;
module.exports.GuestFrame = GuestFrame;
module.exports.isWorkspaceExpanded = isWorkspaceExpanded;
module.exports.setWorkspaceExpanded = setWorkspaceExpanded;
module.exports.toggleWorkspaceExpanded = toggleWorkspaceExpanded;
module.exports.installRowToggle = installRowToggle;
module.exports.isRemoteGroupCollapsed = isRemoteGroupCollapsed;
module.exports.setRemoteGroupCollapsed = setRemoteGroupCollapsed;
return module.exports; } });
