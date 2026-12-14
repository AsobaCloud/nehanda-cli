#!/bin/bash
# nehanda-vllm persistent tunnel wrapper (issue #70).
#
# Canonical copy lives in this repo (scripts/nehanda-vllm-tunnel.sh);
# install-vllm-tunnel.sh copies it to ~/.local/bin/nehanda-vllm-tunnel.
# Portable across macOS (launchd) and Ubuntu (systemd --user): only
# absolute-path defaults (/usr/bin/ssh, /usr/bin/python3) and POSIX-ish
# shell utilities are used, so the same file runs on both OSes.
#
# Probe-binds local ports PORT_START..PORT_END on BIND_ADDR, picks the first
# free port P, then runs:
#   ssh -N -T -L BIND_ADDR:P:BIND_ADDR:REMOTE_PORT TUNNEL_HOST
# The remote port never changes; only the local bind falls back.
#
# On each (re)connect, the chosen port is published atomically to:
#   - STATE_FILE (default: ~/.config/nehanda/vllm-tunnel.port)
#   - AGENTS_JSON loopback endpoints only (default:
#     ~/.config/nehanda/agents.json, http://127.0.0.1|localhost:<port> ->
#     http://BIND_ADDR:P/v1). Cloud endpoints are never rewritten, and
#     agents.json is left byte-identical when nothing loopback matches.
#
# Env overrides (used by tests/unit/vllm_tunnel_behavioral.mjs):
#   TUNNEL_SSH_BIN TUNNEL_SSH_CONFIG TUNNEL_HOST TUNNEL_REMOTE_PORT TUNNEL_BIND_ADDR
#   TUNNEL_PORT_START TUNNEL_PORT_END TUNNEL_AGENTS_JSON TUNNEL_STATE_FILE
#   TUNNEL_PYTHON_BIN TUNNEL_DRY_RUN
# TUNNEL_SSH_CONFIG, when non-empty, is passed as `ssh -F <file>` (e.g. a
# provider-generated config that is not included from ~/.ssh/config).
#
# Exit codes: 1 = no free port in range / ssh died before listen confirmed;
# otherwise ssh's exit code. Designed to run under launchd KeepAlive
# (macOS) or systemd Restart=on-failure (Ubuntu).

set -euo pipefail

SSH_BIN="${TUNNEL_SSH_BIN:-/usr/bin/ssh}"
SSH_CONFIG="${TUNNEL_SSH_CONFIG:-}"
SSH_HOST="${TUNNEL_HOST:-nehanda-vllm}"
REMOTE_PORT="${TUNNEL_REMOTE_PORT:-8000}"
BIND_ADDR="${TUNNEL_BIND_ADDR:-127.0.0.1}"
PORT_START="${TUNNEL_PORT_START:-8000}"
PORT_END="${TUNNEL_PORT_END:-8010}"
AGENTS_JSON="${TUNNEL_AGENTS_JSON:-$HOME/.config/nehanda/agents.json}"
STATE_FILE="${TUNNEL_STATE_FILE:-$HOME/.config/nehanda/vllm-tunnel.port}"
PYTHON_BIN="${TUNNEL_PYTHON_BIN:-/usr/bin/python3}"
DRY_RUN="${TUNNEL_DRY_RUN:-0}"

log() {
  printf '%s [vllm-tunnel] %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >&2
}

# True iff BIND_ADDR:$1 can be bound right now (real bind, not just a
# process-table presence check).
can_bind() {
  "$PYTHON_BIN" -c 'import socket, sys
s = socket.socket()
s.bind((sys.argv[1], int(sys.argv[2])))
s.close()' "$BIND_ADDR" "$1" 2>/dev/null
}

# True iff something accepts a TCP connection on BIND_ADDR:$1.
is_listening() {
  "$PYTHON_BIN" -c 'import socket, sys
s = socket.socket()
s.settimeout(0.5)
try:
    s.connect((sys.argv[1], int(sys.argv[2])))
except OSError:
    sys.exit(1)' "$BIND_ADDR" "$1" 2>/dev/null
}

publish() {
  local port="$1"
  local port_dir agents_dir tmp_state tmp_agents
  port_dir="$(dirname "$STATE_FILE")"
  agents_dir="$(dirname "$AGENTS_JSON")"
  mkdir -p "$port_dir" "$agents_dir"

  tmp_state="$(mktemp "$port_dir/.vllm-tunnel.port.XXXXXX")"
  printf '%s\n' "$port" > "$tmp_state"
  mv "$tmp_state" "$STATE_FILE"

  if [ ! -f "$AGENTS_JSON" ]; then
    log "agents.json not found at $AGENTS_JSON; state file only"
    return 0
  fi

  tmp_agents="$(mktemp "$agents_dir/.agents.XXXXXX")"
  # Rewrites only loopback endpoints; writes $tmp_agents only when a
  # loopback endpoint actually changes (empty file = no change).
  if "$PYTHON_BIN" - "$AGENTS_JSON" "$tmp_agents" "$port" "$BIND_ADDR" <<'PYEOF'
import json
import os
import stat
import sys

src, dst, port, bind = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
with open(src) as fh:
    doc = json.load(fh)
changed = False
for agent in doc.get("agents", []):
    endpoint = agent.get("endpoint") or ""
    if endpoint.startswith("http://127.0.0.1:") or endpoint.startswith("http://localhost:"):
        new_endpoint = "http://%s:%s/v1" % (bind, port)
        if endpoint != new_endpoint:
            agent["endpoint"] = new_endpoint
            changed = True
if changed:
    with open(dst, "w") as fh:
        json.dump(doc, fh, indent=2)
        fh.write("\n")
    os.chmod(dst, stat.S_IMODE(os.stat(src).st_mode))
PYEOF
  then
    if [ -s "$tmp_agents" ]; then
      mv "$tmp_agents" "$AGENTS_JSON"
      log "published port $port to loopback endpoint(s) in $AGENTS_JSON"
    else
      rm -f "$tmp_agents"
      log "no loopback endpoint in $AGENTS_JSON; left untouched"
    fi
  else
    rm -f "$tmp_agents"
    log "WARN: failed to update $AGENTS_JSON; previous file kept"
  fi
}

CHOSEN=""
candidate="$PORT_START"
while [ "$candidate" -le "$PORT_END" ]; do
  if can_bind "$candidate"; then
    CHOSEN="$candidate"
    break
  fi
  candidate=$((candidate + 1))
done

if [ -z "$CHOSEN" ]; then
  log "ERROR: no free local port in $BIND_ADDR:$PORT_START-$PORT_END; nothing published"
  exit 1
fi

log "selected local port $CHOSEN (range $PORT_START-$PORT_END, remote $BIND_ADDR:$REMOTE_PORT via $SSH_HOST)"

SSH_CONFIG_ARGS=()
SSH_CONFIG_DISPLAY=""
if [ -n "$SSH_CONFIG" ]; then
  SSH_CONFIG_ARGS=(-F "$SSH_CONFIG")
  SSH_CONFIG_DISPLAY="-F $SSH_CONFIG "
fi

if [ "$DRY_RUN" = "1" ]; then
  publish "$CHOSEN"
  log "dry-run: would exec: $SSH_BIN $SSH_CONFIG_DISPLAY-N -T -L $BIND_ADDR:$CHOSEN:$BIND_ADDR:$REMOTE_PORT $SSH_HOST"
  printf '%s\n' "$CHOSEN"
  exit 0
fi

SSH_PID=""
cleanup() {
  if [ -n "$SSH_PID" ]; then
    kill "$SSH_PID" 2>/dev/null || true
    wait "$SSH_PID" 2>/dev/null || true
    SSH_PID=""
  fi
  rm -f "$STATE_FILE"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

"$SSH_BIN" ${SSH_CONFIG_ARGS[@]+"${SSH_CONFIG_ARGS[@]}"} -N -T \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -o BatchMode=yes \
  -o ControlMaster=no \
  -o ControlPath=none \
  -o StrictHostKeyChecking=no \
  -L "$BIND_ADDR:$CHOSEN:$BIND_ADDR:$REMOTE_PORT" \
  "$SSH_HOST" </dev/null &
SSH_PID=$!

deadline=$(( $(date +%s) + 10 ))
confirmed=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  if ! kill -0 "$SSH_PID" 2>/dev/null; then
    wait "$SSH_PID"
    rc=$?
    log "ERROR: ssh exited early (rc=$rc) before listen on $BIND_ADDR:$CHOSEN was confirmed"
    exit 1
  fi
  if is_listening "$CHOSEN"; then
    confirmed=1
    break
  fi
  sleep 0.2
done

if [ "$confirmed" != "1" ]; then
  log "ERROR: tunnel did not confirm listen on $BIND_ADDR:$CHOSEN within 10s"
  exit 1
fi

# Publish only after the forward is confirmed live, so clients never see
# a port that ssh failed to establish.
publish "$CHOSEN"

log "tunnel listening on $BIND_ADDR:$CHOSEN -> $SSH_HOST:$BIND_ADDR:$REMOTE_PORT (ssh pid $SSH_PID)"

wait "$SSH_PID"
rc=$?
log "ssh exited rc=$rc"
exit "$rc"
