#!/usr/bin/env bash
# Install/reinstall the dsh-remote-ssh peer plugin on the current remote host.
# Run as the DSH user from this checkout: bash scripts/install-remote.sh
# The DSH profile, sessions, credentials, attachments and storages are preserved.
set -euo pipefail

PORT=3080
PROFILE=web
UNIT_NAME=dsh-web.service

usage() {
  cat <<'EOF'
Usage: scripts/install-remote.sh [--port 3080] [--profile web] [--unit dsh-web.service]

Installs this checkout as the remote peer plugin for a DSH 0.3.0-rc.2 host:
  * links the plugin into the profile's node_modules
  * merges the peer/systemd patch entries into profiles/<profile>/cordis.patch.yml
  * installs and starts the systemd --user unit (stdout/stderr go to the journal)
  * repairs the pnpm zod resolution path used by DSH's web/file-reference typert modules
  * stops a legacy nohup dsh web instance on the same port and removes its old logs

Must be run as the normal DSH user (not root), with systemd --user available.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:?missing value for --port}"; shift 2 ;;
    --profile) PROFILE="${2:?missing value for --profile}"; shift 2 ;;
    --unit) UNIT_NAME="${2:?missing value for --unit}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$PORT" in ''|*[!0-9]*) echo "--port must be an integer" >&2; exit 2 ;; esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then echo "--port is out of range" >&2; exit 2; fi
case "$PROFILE" in ''|*[!A-Za-z0-9._-]*) echo "--profile has unsupported characters" >&2; exit 2 ;; esac
case "$UNIT_NAME" in ''|*[!A-Za-z0-9_.@-]*) echo "--unit has unsupported characters" >&2; exit 2 ;; esac
case "$UNIT_NAME" in *.service) ;; *) echo "--unit must end in .service" >&2; exit 2 ;; esac

if [ "$(id -u)" -eq 0 ]; then
  echo "refusing to install a user systemd unit as root; run as the DSH user" >&2
  exit 1
fi

has_bad_path() {
  printf '%s' "$1" | grep -q '[[:space:]]' && return 0
  printf '%s' "$1" | grep -q "['\"]" && return 0
  return 1
}

for cmd in flock curl ss systemctl python3 pgrep journalctl loginctl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "missing required command: $cmd" >&2; exit 1; }
done
python3 -c 'import yaml' >/dev/null 2>&1 || { echo "python3 with PyYAML is required for profile patch merging" >&2; exit 1; }

[ -n "${XDG_RUNTIME_DIR:-}" ] || XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
systemctl --user show-environment >/dev/null 2>&1 || { echo "systemd --user is not available for $(id -un)" >&2; exit 1; }

DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME_DIR/profiles/$PROFILE"
PROFILE_PATCH="$PROFILE_DIR/cordis.patch.yml"
PROFILE_PACKAGE="$PROFILE_DIR/package.json"
PLUGIN_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PLUGIN_LINK="$PROFILE_DIR/node_modules/dsh-remote-ssh"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="$UNIT_DIR/$UNIT_NAME"
LOCK="$DSH_HOME_DIR/remote-web-${PORT}.lock"

[ -d "$PROFILE_DIR" ] || { echo "profile directory does not exist: $PROFILE_DIR" >&2; exit 1; }
[ -f "$PROFILE_PACKAGE" ] || { echo "profile package.json does not exist: $PROFILE_PACKAGE" >&2; exit 1; }
[ -f "$PLUGIN_SRC/package.json" ] && [ -f "$PLUGIN_SRC/lib/index.js" ] || {
  echo "not a dsh-remote-ssh checkout: $PLUGIN_SRC" >&2; exit 1;
}

LOGIN_SHELL="${SHELL:-}"
if [ -z "$LOGIN_SHELL" ] || [ ! -x "$LOGIN_SHELL" ]; then
  LOGIN_SHELL="$(getent passwd "$(id -un)" 2>/dev/null | awk -F: '{print $7}')"
fi
[ -n "$LOGIN_SHELL" ] && [ -x "$LOGIN_SHELL" ] || { echo "cannot determine an executable login shell" >&2; exit 1; }
case "$(basename "$LOGIN_SHELL")" in
  zsh) SHELL_FLAGS=-lic ;;
  bash) SHELL_FLAGS=-ic ;;
  sh|dash) SHELL_FLAGS=-lc ;;
  *) echo "unsupported login shell for the service: $LOGIN_SHELL" >&2; exit 1 ;;
esac
has_bad_path "$LOGIN_SHELL" && { echo "login shell path has unsupported characters" >&2; exit 1; }

login_query() {
  "$LOGIN_SHELL" "$SHELL_FLAGS" "$1" 2>/dev/null
}
DSH_BIN="$(login_query "printf '%s\n' '__DSH_INSTALL_BIN__'; command -v dsh" | awk '/^__DSH_INSTALL_BIN__$/{getline; print; exit}')"
case "$DSH_BIN" in /*) ;; *) echo "dsh was not found on the login-shell PATH" >&2; exit 1 ;; esac
[ -x "$DSH_BIN" ] || { echo "dsh is not an executable file: $DSH_BIN" >&2; exit 1; }
has_bad_path "$HOME" && { echo "HOME path has unsupported characters" >&2; exit 1; }
has_bad_path "$DSH_HOME_DIR" && { echo "DSH_HOME path has unsupported characters" >&2; exit 1; }
has_bad_path "$DSH_BIN" && { echo "dsh path has unsupported characters: $DSH_BIN" >&2; exit 1; }

mkdir -p "$DSH_HOME_DIR" "$PROFILE_DIR/node_modules" "$UNIT_DIR"

# Coordinate with the local controller's fallback remote launcher while the
# service is being replaced; it uses this same lock path.
exec 9>"$LOCK"
if ! flock -n 9; then
  echo "another remote-web launcher holds $LOCK; retry once it is idle" >&2
  exit 1
fi

listener_pid() {
  ss -ltnp 2>/dev/null | grep -E "127\\.0\\.0\\.1:${PORT}([[:space:]]|$)" | grep -o 'pid=[0-9][0-9]*' | head -n 1 | cut -d= -f2
}

stop_existing() {
  systemctl --user stop "$UNIT_NAME" >/dev/null 2>&1 || true
  systemctl --user reset-failed "$UNIT_NAME" >/dev/null 2>&1 || true

  local pid cmd
  for _ in $(seq 1 25); do
    [ -z "$(listener_pid || true)" ] && return 0
    sleep 0.2
  done
  pid="$(listener_pid || true)"
  if [ -n "$pid" ]; then
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    case "$cmd" in
      *"@deepseek-ai/dsh/lib/bin.js"*"web"*) ;;
      *) echo "port ${PORT} is held by an unrelated process (pid=$pid): $cmd" >&2; exit 1 ;;
    esac
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 25); do
      [ -z "$(listener_pid || true)" ] && return 0
      sleep 0.2
    done
    kill -KILL "$pid" 2>/dev/null || true
  fi
  sleep 0.3
  [ -z "$(listener_pid || true)" ] || { echo "port ${PORT} is still busy" >&2; exit 1; }
}

stop_existing

# Stop an old plugin tee, if one survived its dsh child, and clean the legacy
# nohup bootstrap files. The session/credential stores are not touched.
for pid in $(pgrep -x tee 2>/dev/null || true); do
  if tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qF "tee -a ${DSH_HOME_DIR}/remote-web.log"; then
    kill -TERM "$pid" 2>/dev/null || true
  fi
done
sleep 0.2
rm -f "$DSH_HOME_DIR/remote-web.log"
rm -f "$DSH_HOME_DIR"/remote-web-*.log "$DSH_HOME_DIR"/remote-web-*.pid \
      "$DSH_HOME_DIR"/remote-web-*.code "$DSH_HOME_DIR"/remote-web-*.exit

# Install the checkout as the profile's source package.
if [ -e "$PLUGIN_LINK" ] || [ -L "$PLUGIN_LINK" ]; then
  if [ ! -L "$PLUGIN_LINK" ]; then
    echo "$PLUGIN_LINK exists and is not a symlink; remove the packaged install before using this source installer" >&2
    exit 1
  fi
fi
ln -sfn "$PLUGIN_SRC" "$PLUGIN_LINK"

# Merge only the entries this plugin owns into the profile patch layer. Other
# profile entries and comments are left alone when no change is needed.
python3 - "$PROFILE_PATCH" "$PROFILE_PACKAGE" <<'PY'
import copy
import json
import os
import shutil
import sys
import time

try:
    import yaml
except Exception:
    print("PyYAML is required for profile patch merging", file=sys.stderr)
    raise SystemExit(1)

patch_path, package_path = sys.argv[1], sys.argv[2]
try:
    with open(package_path, encoding="utf-8") as handle:
        package = json.load(handle)
except Exception as exc:
    print(f"cannot read profile package.json: {exc}", file=sys.stderr)
    raise SystemExit(1)
bundles = (((package.get("dsh") or {}).get("profile") or {}).get("bundles") or [])
if "dsh-remote-ssh" in bundles:
    print("dsh-remote-ssh is listed as a profile bundle; remove it from dsh.profile.bundles before using the source installer", file=sys.stderr)
    raise SystemExit(1)

try:
    with open(patch_path, encoding="utf-8") as handle:
        text = handle.read()
    before = yaml.safe_load(text) if text.strip() else []
    if before is None:
        before = []
    if not isinstance(before, list):
        raise ValueError("profile patch must be a top-level YAML array")
except FileNotFoundError:
    text, before = "", []
except Exception as exc:
    print(f"cannot parse profile patch: {exc}", file=sys.stderr)
    raise SystemExit(1)

data = copy.deepcopy(before)

def ensure_disabled(entry_id):
    found = False
    for entry in data:
        if isinstance(entry, dict) and entry.get("id") == entry_id:
            entry["disabled"] = True
            found = True
    if not found:
        data.append({"id": entry_id, "disabled": True})

def ensure_workspace_files():
    found = False
    for entry in data:
        if isinstance(entry, dict) and entry.get("id") == "workspace-files":
            config = entry.get("config")
            if not isinstance(config, dict):
                config = {}
                entry["config"] = config
            config["nativeOpen"] = False
            found = True
    if not found:
        data.append({"id": "workspace-files", "config": {"nativeOpen": False}})

def ensure_remote_ssh():
    first = None
    for entry in data:
        if not isinstance(entry, dict) or not isinstance(entry.get("insert"), list):
            continue
        kept = []
        for item in entry["insert"]:
            if isinstance(item, dict) and item.get("id") == "remote-ssh":
                if first is None:
                    first = item
                    kept.append(item)
                continue
            kept.append(item)
        entry["insert"] = kept
    # Drop insert-only rows that became empty when duplicate plugin rows were
    # removed. The row holding the first occurrence stays in place.
    data[:] = [
        entry for entry in data
        if not (
            isinstance(entry, dict)
            and set(entry) == {"insert"}
            and isinstance(entry.get("insert"), list)
            and len(entry["insert"]) == 0
        )
    ]
    if first is None:
        first = {"id": "remote-ssh"}
        data.append({"insert": [first]})
    first["name"] = "dsh-remote-ssh"
    role = first.get("config")
    if not isinstance(role, dict):
        role = {}
    role["role"] = "peer"
    first["config"] = role
    for entry in data:
        if isinstance(entry, dict) and entry.get("id") == "remote-ssh":
            role = entry.get("config")
            if not isinstance(role, dict):
                role = {}
            role["role"] = "peer"
            entry["config"] = role

ensure_disabled("open-in-app")
ensure_disabled("ui-open-in-app")
ensure_workspace_files()
ensure_remote_ssh()

if data == before:
    print("PROFILE_PATCH_CHANGED=no")
    raise SystemExit(0)

header = "# Partly managed by dsh-remote-ssh scripts/install-remote.sh (peer role and systemd desktop guards).\n"
new_text = header + yaml.safe_dump(data, sort_keys=False, allow_unicode=True, default_flow_style=False)
if not new_text.endswith("\n"):
    new_text += "\n"
mode = None
if os.path.exists(patch_path):
    mode = os.stat(patch_path).st_mode & 0o777
    if text.strip():
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = f"{patch_path}.bak.{stamp}"
        if os.path.exists(backup):
            backup = f"{patch_path}.bak.{stamp}.{os.getpid()}"
        shutil.copy2(patch_path, backup)
        print(f"PROFILE_PATCH_BACKUP={backup}")
else:
    mode = 0o644
tmp = f"{patch_path}.tmp.{os.getpid()}"
with open(tmp, "w", encoding="utf-8") as handle:
    handle.write(new_text)
os.chmod(tmp, mode)
os.replace(tmp, patch_path)
print("PROFILE_PATCH_CHANGED=yes")
PY

# DSH 0.3.0-rc.2's pnpm-global web/file-reference packages import zod without
# declaring it. The package is already in the pnpm store; expose it from the
# store-link root so the typert loader can resolve it.
ZOD_PKG="$(find "$HOME/.local/share/pnpm/store" -maxdepth 10 -path '*/links/@/zod/4.6.6/*/node_modules/zod/package.json' -print -quit 2>/dev/null || true)"
if [ -n "$ZOD_PKG" ]; then
  ZOD_DIR="${ZOD_PKG%/package.json}"
  LINKS_ROOT="${ZOD_PKG%%/@/zod/*}"
  mkdir -p "$LINKS_ROOT/node_modules"
  ZOD_LINK="$LINKS_ROOT/node_modules/zod"
  if [ -L "$ZOD_LINK" ] || [ ! -e "$ZOD_LINK" ]; then
    ln -sfn "$ZOD_DIR" "$ZOD_LINK"
    echo "ZOD_LINK=$ZOD_LINK"
  else
    echo "NOTE: $ZOD_LINK exists and is not a symlink; leaving it unchanged" >&2
  fi
else
  echo "NOTE: zod 4.6.6 was not found in the pnpm store; skipping the DSH dependency workaround" >&2
fi

# The service loads the login shell's environment (rc PATHs, VIRTUAL_ENV, HF_*),
# while the explicit PATH is only a fallback for the shell invocation itself.
UNIT_TMP="$UNIT.tmp.$$"
cat > "$UNIT_TMP" <<UNIT
[Unit]
Description=DeepSeek Harness web (${PROFILE}, port ${PORT})
After=network.target

[Service]
Type=simple
Environment=HOME=${HOME}
Environment=DSH_HOME=${DSH_HOME_DIR}
Environment=PATH=${HOME}/.local/share/pnpm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WorkingDirectory=${HOME}
ExecStart=${LOGIN_SHELL} ${SHELL_FLAGS} 'exec ${DSH_BIN} --profile ${PROFILE} --port ${PORT} --no-open'
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
if [ -f "$UNIT" ] && cmp -s "$UNIT_TMP" "$UNIT"; then
  rm -f "$UNIT_TMP"
  echo "UNIT_CHANGED=no"
else
  if [ -f "$UNIT" ]; then
    cp -f "$UNIT" "$UNIT.bak.$(date +%Y%m%d-%H%M%S)"
  fi
  mv -f "$UNIT_TMP" "$UNIT"
  echo "UNIT_CHANGED=yes"
fi

# Validate the composed profile before starting it.
if ! login_query "DSH_HOME='${DSH_HOME_DIR}' exec '${DSH_BIN}' --profile '${PROFILE}' --dump-config" >/dev/null 2>&1; then
  echo "composed profile validation failed" >&2
  login_query "DSH_HOME='${DSH_HOME_DIR}' exec '${DSH_BIN}' --profile '${PROFILE}' --dump-config" >&2 || true
  exit 1
fi

START_TIME="$(date -d '2 seconds ago' '+%Y-%m-%d %H:%M:%S')"
systemctl --user daemon-reload
systemctl --user enable "$UNIT_NAME" >/dev/null
systemctl --user restart "$UNIT_NAME"

HTTP=000
for _ in $(seq 1 120); do
  HTTP="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${PORT}/api/remote-ssh/self-status" 2>/dev/null || true)"
  [ "$HTTP" = 200 ] && break
  sleep 0.5
done
if [ "$HTTP" != 200 ]; then
  echo "service did not answer remote-ssh self-status (last HTTP ${HTTP})" >&2
  systemctl --user status "$UNIT_NAME" --no-pager -l 2>&1 | head -n 60 >&2 || true
  journalctl --user -u "$UNIT_NAME" -n 80 --no-pager 2>&1 | tail -n 80 >&2 || true
  exit 1
fi

TOKEN_LINES=0
for _ in $(seq 1 40); do
  TOKEN_LINES="$(journalctl --user -u "$UNIT_NAME" --since "$START_TIME" --no-pager 2>/dev/null | grep -ac "dsh web: http://127.0.0.1:${PORT}/?token=" || true)"
  [ "$TOKEN_LINES" != 0 ] && break
  sleep 0.5
done
if [ "$TOKEN_LINES" = 0 ]; then
  echo "service is up but no startup login URL was found in its journal" >&2
  exit 1
fi

# Let the last plugin rows finish activating before looking for startup warnings.
sleep 2
TYPERT_WARNINGS="$(journalctl --user -u "$UNIT_NAME" --since "$START_TIME" --no-pager 2>/dev/null | grep -ac 'typert-loader' || true)"
if [ "$TYPERT_WARNINGS" != 0 ]; then
  echo "WARNING: typert-loader warnings remain; check the DSH install/dependency workaround" >&2
fi

LINGER="$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)"
if [ "$LINGER" != yes ]; then
  echo "NOTE: user lingering is not enabled; the service may stop after logout (loginctl enable-linger $(id -un))" >&2
fi

echo "SERVICE=${UNIT_NAME} state=$(systemctl --user is-active "$UNIT_NAME") enabled=$(systemctl --user is-enabled "$UNIT_NAME")"
echo "SELF_STATUS=200"
echo "PROFILE=${PROFILE} PROFILE_PATCH=${PROFILE_PATCH}"$'\n'"PLUGIN_LINK=${PLUGIN_LINK}"
echo "LOGIN_SHELL=${LOGIN_SHELL} DSH_BIN=${DSH_BIN}"
echo "STARTUP_TOKEN_LINES=${TOKEN_LINES}"
