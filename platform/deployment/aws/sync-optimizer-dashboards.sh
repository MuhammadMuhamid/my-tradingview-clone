#!/usr/bin/env bash
# DEPRECATED (R25 maintainability review, 2026-12-21) — kept, not deleted.
#
# `push` mode runs backend/scripts/export_optimizer_dashboards.py, which no
# longer exists in this repository: it was removed when the backtesting
# systems were split into their own repository (commits 4c003ede, d9418508).
# `push` therefore exits with an explicit error instead of a bare python
# "No such file" failure. `pull` mode (aws s3 sync of an already-published
# dashboard) does not depend on the exporter and is unchanged.
# install-dashboard-sync.sh still installs systemd units that call this script;
# do not install them for `push` unless the exporter is restored or re-pointed
# at its new home.
set -euo pipefail

: "${BACKUP_BUCKET:?Set BACKUP_BUCKET to the private bucket created by the stack}"
MODE="${1:-push}"
PREFIX="s3://${BACKUP_BUCKET}/optimizer-dashboard"

case "$MODE" in
  push)
    ROOT="${OPTIMIZER_ROOT:-/opt/srtrend/optimizers}"
    OUT="${DASHBOARD_DIR:-/opt/srtrend/dashboard}"
    EXPORTER="${OPTIMIZER_EXPORTER:-/opt/srtrend/source/platform/backend/scripts/export_optimizer_dashboards.py}"
    if [ ! -f "$EXPORTER" ]; then
      echo "sync-optimizer-dashboards: exporter not found at $EXPORTER (removed with the backtesting split; set OPTIMIZER_EXPORTER to its new location)" >&2
      exit 3
    fi
    python3 "$EXPORTER" "$ROOT" "$OUT"
    aws s3 sync "$OUT/" "$PREFIX/" --sse AES256 --delete
    ;;
  pull)
    OUT="${DASHBOARD_DIR:-/opt/srtrend/optimizer-dashboard}"
    mkdir -p "$OUT"
    aws s3 sync "$PREFIX/" "$OUT/" --delete
    ;;
  *)
    echo "usage: $0 push|pull" >&2
    exit 2
    ;;
esac
