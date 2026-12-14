#!/bin/bash
# Install the persistent nehanda-vllm SSH tunnel (issue #70).
#
# Copies the canonical wrapper (scripts/nehanda-vllm-tunnel.sh) to
# ~/.local/bin/nehanda-vllm-tunnel, installs the per-OS service unit
# (systemd --user on Linux/Ubuntu, launchd LaunchAgent on macOS), and —
# unless --dry-run or --no-restart — reloads/enables the service.
#
# Usage:
#   scripts/install-vllm-tunnel.sh [--os linux|macos] [--dry-run]
#                                  [--no-restart] [--uninstall]
#                                  [--port-start N] [--port-end N]
#                                  [--ssh-config FILE]
#
# --os          Force the target OS (default: auto-detect via uname).
# --dry-run     Install files only; never call systemctl/launchctl.
# --no-restart  Install files, skip service reload/enable.
# --uninstall   Remove the unit + wrapper and disable the service.
# --port-start/--port-end
#               Local bind range baked into the systemd unit as
#               TUNNEL_PORT_START/END (default: wrapper defaults 8000-8010).
#               Use when 8000-8010 is occupied (e.g. asobacorp-1 WSL).
# --ssh-config  SSH config file baked in as TUNNEL_SSH_CONFIG (ssh -F);
#               use when the host only resolves via a provider config
#               file that ~/.ssh/config does not include.
#
# Env overrides (used by tests/unit/vllm_tunnel_ubuntu_behavioral.mjs):
#   TUNNEL_SYSTEMCTL_BIN  TUNNEL_LAUNCHCTL_BIN  TUNNEL_SKIP_PLUTIL
#   TEST_UID              (launchctl gui domain uid; default: id -u)

set -euo pipefail

OS=""
DRY_RUN=0
NO_RESTART=0
UNINSTALL=0
PORT_START=""
PORT_END=""
SSH_CONFIG=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --os)
      [ "$#" -ge 2 ] || { printf 'ERROR: --os requires a value\n' >&2; exit 2; }
      OS="$2"
      shift 2
      ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-restart) NO_RESTART=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --port-start)
      [ "$#" -ge 2 ] || { printf 'ERROR: --port-start requires a value\n' >&2; exit 2; }
      PORT_START="$2"
      shift 2
      ;;
    --port-end)
      [ "$#" -ge 2 ] || { printf 'ERROR: --port-end requires a value\n' >&2; exit 2; }
      PORT_END="$2"
      shift 2
      ;;
    --ssh-config)
      [ "$#" -ge 2 ] || { printf 'ERROR: --ssh-config requires a value\n' >&2; exit 2; }
      SSH_CONFIG="$2"
      shift 2
      ;;
    -h|--help)
      printf 'Usage: %s [--os linux|macos] [--dry-run] [--no-restart] [--uninstall]\n' "$0"
      exit 0
      ;;
    *)
      printf 'ERROR: unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

if [ -z "$OS" ]; then
  case "$(uname -s)" in
    Linux*) OS="linux" ;;
    Darwin*) OS="macos" ;;
    *)
      printf 'ERROR: unsupported OS: %s (expected Linux or Darwin)\n' "$(uname -s)" >&2
      exit 1
      ;;
  esac
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WRAPPER_SRC="$SCRIPT_DIR/nehanda-vllm-tunnel.sh"
WRAPPER_DST="$HOME/.local/bin/nehanda-vllm-tunnel"
SYSTEMCTL_BIN="${TUNNEL_SYSTEMCTL_BIN:-systemctl}"
LAUNCHCTL_BIN="${TUNNEL_LAUNCHCTL_BIN:-launchctl}"

log() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

install_wrapper() {
  [ -f "$WRAPPER_SRC" ] || die "wrapper source not found: $WRAPPER_SRC"
  mkdir -p "$(dirname "$WRAPPER_DST")"
  cp "$WRAPPER_SRC" "$WRAPPER_DST"
  chmod 755 "$WRAPPER_DST"
  log "installed wrapper: $WRAPPER_DST"
}

if [ "$OS" = "linux" ]; then
  UNIT_DST="$HOME/.config/systemd/user/nehanda-vllm-tunnel.service"
  UNIT_SRC="$SCRIPT_DIR/systemd/nehanda-vllm-tunnel.service.template"

  if [ "$UNINSTALL" = "1" ]; then
    if [ "$DRY_RUN" != "1" ]; then
      "$SYSTEMCTL_BIN" --user disable --now nehanda-vllm-tunnel.service 2>/dev/null || true
    fi
    rm -f "$UNIT_DST" "$WRAPPER_DST"
    log "uninstalled: $UNIT_DST $WRAPPER_DST"
    exit 0
  fi

  install_wrapper
  [ -f "$UNIT_SRC" ] || die "unit template not found: $UNIT_SRC"
  mkdir -p "$(dirname "$UNIT_DST")"
  # Render optional Environment= overrides (blank when unset). Temp file
  # keeps this BSD/GNU sed -i compatible.
  TMP_UNIT="$(mktemp)"
  trap 'rm -f "$TMP_UNIT"' EXIT
  if [ -n "$PORT_START" ]; then
    START_LINE="Environment=TUNNEL_PORT_START=$PORT_START"
  else
    START_LINE=""
  fi
  if [ -n "$PORT_END" ]; then
    END_LINE="Environment=TUNNEL_PORT_END=$PORT_END"
  else
    END_LINE=""
  fi
  if [ -n "$SSH_CONFIG" ]; then
    CONFIG_LINE="Environment=TUNNEL_SSH_CONFIG=$SSH_CONFIG"
  else
    CONFIG_LINE=""
  fi
  sed -e "s|# __TUNNEL_PORT_START__|$START_LINE|" \
      -e "s|# __TUNNEL_PORT_END__|$END_LINE|" \
      -e "s|# __TUNNEL_SSH_CONFIG__|$CONFIG_LINE|" \
      "$UNIT_SRC" > "$TMP_UNIT"
  mv "$TMP_UNIT" "$UNIT_DST"
  trap - EXIT
  log "installed unit: $UNIT_DST"

  if [ "$DRY_RUN" = "1" ] || [ "$NO_RESTART" = "1" ]; then
    log "skip service activation (dry-run/no-restart)"
    exit 0
  fi
  "$SYSTEMCTL_BIN" --user daemon-reload
  "$SYSTEMCTL_BIN" --user enable --now nehanda-vllm-tunnel.service
  log "enabled: nehanda-vllm-tunnel.service (systemctl --user)"

elif [ "$OS" = "macos" ]; then
  PLIST_DST="$HOME/Library/LaunchAgents/com.nehanda.vllm-tunnel.plist"
  PLIST_SRC="$SCRIPT_DIR/launchd/com.nehanda.vllm-tunnel.plist.template"
  LABEL="com.nehanda.vllm-tunnel"
  GUI_UID="${TEST_UID:-$(id -u)}"

  if [ "$UNINSTALL" = "1" ]; then
    if [ "$DRY_RUN" != "1" ]; then
      "$LAUNCHCTL_BIN" bootout "gui/$GUI_UID/$LABEL" 2>/dev/null || true
    fi
    rm -f "$PLIST_DST" "$WRAPPER_DST"
    log "uninstalled: $PLIST_DST $WRAPPER_DST"
    exit 0
  fi

  install_wrapper
  [ -f "$PLIST_SRC" ] || die "plist template not found: $PLIST_SRC"
  mkdir -p "$(dirname "$PLIST_DST")"
  # Render __HOME__ -> $HOME (BSD/GNU sed -i compatible via temp file).
  TMP_PLIST="$(mktemp)"
  trap 'rm -f "$TMP_PLIST"' EXIT
  sed "s|__HOME__|$HOME|g" "$PLIST_SRC" > "$TMP_PLIST"
  mv "$TMP_PLIST" "$PLIST_DST"
  trap - EXIT
  log "installed LaunchAgent: $PLIST_DST"

  if [ "$TUNNEL_SKIP_PLUTIL" != "1" ] && command -v plutil >/dev/null 2>&1; then
    plutil -lint "$PLIST_DST" >/dev/null || die "plutil -lint failed: $PLIST_DST"
  fi

  if [ "$DRY_RUN" = "1" ] || [ "$NO_RESTART" = "1" ]; then
    log "skip service activation (dry-run/no-restart)"
    exit 0
  fi
  "$LAUNCHCTL_BIN" bootout "gui/$GUI_UID/$LABEL" 2>/dev/null || true
  "$LAUNCHCTL_BIN" bootstrap "gui/$GUI_UID" "$PLIST_DST"
  log "bootstrapped: $LABEL (gui/$GUI_UID)"

else
  die "unsupported --os: $OS (expected linux|macos)"
fi
