#!/usr/bin/env bash
# OWNER17:CMP-08 — keep this computer running its account's Trading Scene
# research as a USER service, with no browser page or Terminal open.
#
#   compute-device-service.sh render    --url URL [--token-file F] [--lanes N]   print the service file
#   compute-device-service.sh install   --url URL [--token-file F] [--lanes N]   write it and start it (at login too)
#   compute-device-service.sh start | stop | status | uninstall
#
#   --dry-run          say what would be written and run; change nothing
#   --platform P       macos | linux (default: this computer)
#
# macOS: a launch agent in ~/Library/LaunchAgents (launchctl, your user only).
# Linux / WSL with systemd: a unit in ~/.config/systemd/user (systemctl --user).
# Windows without WSL: not provided yet (deferred) — run `npm run compute-device`
# under WSL, or in a terminal.
#
# Nothing is installed system-wide and nothing needs sudo. The service file
# holds the PATH of the key file, never the key; the key file must be readable
# by you only (chmod 600). Get the key from Trading Scene → Research → Computers.
#
# Stopping is graceful: the runner takes no new work, gives a run in progress
# 10 s to finish and upload, and otherwise hands it back to the queue at once.
set -euo pipefail

LABEL="com.tradingscene.compute-device"
UNIT="trading-scene-compute-device.service"
CHECKOUT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND="$CHECKOUT/platform/backend"
TEMPLATES="$BACKEND/service"

die() { echo "compute-device-service: $*" >&2; exit 1; }

cmd="${1:-}"
[ -n "$cmd" ] || die "usage: $(basename "$0") render|install|start|stop|status|uninstall [--url URL] [--token-file FILE] [--lanes N] [--dry-run]"
shift
URL="${TRADING_SCENE_URL:-}"
TOKEN_FILE="${TRADING_SCENE_DEVICE_TOKEN_FILE:-$HOME/.trading-scene/device-token}"
LANES="${COMPUTE_DEVICE_LANES:-1}"
DRY=0
PLATFORM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="${2:-}"; shift 2 ;;
    --token-file) TOKEN_FILE="${2:-}"; shift 2 ;;
    --lanes) LANES="${2:-}"; shift 2 ;;
    --platform) PLATFORM="${2:-}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) die "unknown option: $1" ;;
  esac
done

if [ -z "$PLATFORM" ]; then
  case "$(uname -s)" in
    Darwin) PLATFORM=macos ;;
    Linux) PLATFORM=linux ;;
    *) die "this system ($(uname -s)) has no service helper yet (Windows is deferred). Run 'npm run compute-device' in platform/backend under WSL or a terminal." ;;
  esac
fi
case "$PLATFORM" in macos|linux) ;; *) die "--platform must be macos or linux" ;; esac

UID_NUM="$(id -u)"
if [ "$PLATFORM" = macos ]; then
  SERVICE_FILE="$HOME/Library/LaunchAgents/$LABEL.plist"
  LOG_DIR="$HOME/Library/Logs/TradingScene"
  TEMPLATE="$TEMPLATES/$LABEL.plist"
else
  SERVICE_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"
  LOG_DIR=""
  TEMPLATE="$TEMPLATES/$UNIT"
fi

# Run a command, or (dry run) say it.
run() {
  if [ "$DRY" = 1 ]; then echo "would run: $*"; else "$@"; fi
}

# A value placed in the service file: one line, none of the characters the
# file formats give meaning to (so no escaping is needed and none can inject).
safe_value() {
  local bad='["\\<>&%$`|]'
  if [[ "$2" =~ $bad ]] || [[ "$2" == *$'\n'* ]]; then
    die "$1 contains a character a service file cannot hold safely: $2"
  fi
}

check_url() {
  [ -n "$URL" ] || die "--url is required: the Trading Scene address this computer works for (https://…, or http://127.0.0.1:<port> on this computer)"
  case "$URL" in
    https://*) ;;
    http://127.0.0.1:*|http://127.0.0.1|http://localhost:*|http://localhost|http://\[::1\]:*) ;;
    *) die "--url must be https, or http on this computer (127.0.0.1 / localhost): $URL" ;;
  esac
  case "$URL" in *@*) die "--url must not contain credentials" ;; esac
  safe_value "--url" "$URL"
}

# The key file's permission bits. GNU stat (Linux, WSL) first: on GNU, `-f` means
# --file-system and would print file-system details instead. BSD/macOS stat
# refuses `-c` with no output, so the fallback is clean (review M1).
file_mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

check_token_file() {
  case "$TOKEN_FILE" in /*) ;; *) die "--token-file must be an absolute path" ;; esac
  safe_value "--token-file" "$TOKEN_FILE"
  [ -f "$TOKEN_FILE" ] || die "no key file at $TOKEN_FILE. Save the key from Research → Computers there first (chmod 600)."
  local mode; mode="$(file_mode "$TOKEN_FILE")"
  [ "$mode" = 600 ] || [ "$mode" = 400 ] || die "$TOKEN_FILE is readable by others (mode $mode). Run: chmod 600 \"$TOKEN_FILE\""
}

check_lanes() {
  case "$LANES" in ''|*[!0-9]*) die "--lanes must be a whole number from 1" ;; esac
  [ "$LANES" -ge 1 ] || die "--lanes must be a whole number from 1"
}

node_bin() {
  local bin="${NODE_BIN:-$(command -v node || true)}"
  [ -n "$bin" ] && [ -x "$bin" ] || die "no node on PATH — install Node 22/24 LTS, or set NODE_BIN"
  safe_value "NODE_BIN" "$bin"
  echo "$bin"
}

render() {
  check_url; check_lanes
  case "$TOKEN_FILE" in /*) ;; *) die "--token-file must be an absolute path" ;; esac
  safe_value "--token-file" "$TOKEN_FILE"
  safe_value "the checkout path" "$BACKEND"
  local node; node="$(node_bin)"
  sed -e "s|__LABEL__|$LABEL|g" -e "s|__NODE_BIN__|$node|g" -e "s|__BACKEND__|$BACKEND|g" \
      -e "s|__URL__|$URL|g" -e "s|__TOKEN_FILE__|$TOKEN_FILE|g" -e "s|__LANES__|$LANES|g" \
      -e "s|__LOG_DIR__|$LOG_DIR|g" "$TEMPLATE" > "$1"
  if grep -q "__[A-Z_]*__" "$1"; then die "the service file still has an unfilled placeholder"; fi
}

loaded_macos() { launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; }

case "$cmd" in
  render)
    tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
    render "$tmp"
    cat "$tmp"
    ;;
  install)
    check_token_file
    tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
    render "$tmp"
    if [ "$DRY" = 1 ]; then
      echo "would write: $SERVICE_FILE"
      cat "$tmp"
    else
      mkdir -p "$(dirname "$SERVICE_FILE")"
      [ -z "$LOG_DIR" ] || mkdir -p "$LOG_DIR"
      cp "$tmp" "$SERVICE_FILE"
      chmod 644 "$SERVICE_FILE"
      echo "wrote $SERVICE_FILE"
    fi
    if [ "$PLATFORM" = macos ]; then
      if [ "$DRY" = 0 ] && loaded_macos; then run launchctl bootout "gui/$UID_NUM/$LABEL" || true; fi
      run launchctl bootstrap "gui/$UID_NUM" "$SERVICE_FILE"
      started="Started. It starts again at every login. Log: $LOG_DIR/compute-device.log"
    else
      run systemctl --user daemon-reload
      run systemctl --user enable --now "$UNIT"
      started="Started. It starts at every login (to keep it running while logged out: loginctl enable-linger \"\$USER\"). Log: journalctl --user -u $UNIT"
    fi
    if [ "$DRY" = 1 ]; then echo "Dry run: nothing was written or started."
    else echo "$started"; echo "Check it in Trading Scene → Research → Computers: it shows as online within a minute."; fi
    ;;
  start)
    [ -f "$SERVICE_FILE" ] || [ "$DRY" = 1 ] || die "not installed: run install first"
    if [ "$PLATFORM" = macos ]; then
      if [ "$DRY" = 0 ] && loaded_macos; then run launchctl kickstart "gui/$UID_NUM/$LABEL"
      else run launchctl bootstrap "gui/$UID_NUM" "$SERVICE_FILE"; fi
    else
      run systemctl --user start "$UNIT"
    fi
    ;;
  stop)
    # Graceful: SIGTERM, then the runner finishes or hands back what it holds.
    # On macOS this unloads it until the next login or `start`.
    if [ "$PLATFORM" = macos ]; then run launchctl bootout "gui/$UID_NUM/$LABEL"
    else run systemctl --user stop "$UNIT"; fi
    ;;
  status)
    echo "service file: $SERVICE_FILE $([ -f "$SERVICE_FILE" ] && echo "(installed)" || echo "(not installed)")"
    if [ "$PLATFORM" = macos ]; then
      if loaded_macos; then launchctl print "gui/$UID_NUM/$LABEL" | grep -E '^\s*(state|pid|last exit code) =' || true
      else echo "not running"; fi
      [ ! -f "$LOG_DIR/compute-device.log" ] || { echo "last log lines:"; tail -n 5 "$LOG_DIR/compute-device.log"; }
    else
      systemctl --user status "$UNIT" --no-pager --lines 5 || true
    fi
    ;;
  uninstall)
    if [ "$PLATFORM" = macos ]; then
      if [ "$DRY" = 1 ] || loaded_macos; then run launchctl bootout "gui/$UID_NUM/$LABEL" || true; fi
    else
      run systemctl --user disable --now "$UNIT" || true
    fi
    if [ "$DRY" = 1 ]; then echo "would remove: $SERVICE_FILE"
    else rm -f "$SERVICE_FILE"; echo "removed $SERVICE_FILE"; fi
    [ "$PLATFORM" = macos ] || run systemctl --user daemon-reload
    echo "The key file was left where it is. To end the key itself, disconnect this computer in Research → Computers."
    ;;
  *) die "unknown command: $cmd (render|install|start|stop|status|uninstall)" ;;
esac
