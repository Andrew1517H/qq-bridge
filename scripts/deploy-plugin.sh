#!/usr/bin/env bash
# Deploy the TS-built DSH plugin from this repository to the local plugin directory.
# CD is pull-based: CI (GitHub Actions) only verifies; production needs an explicit deploy.
# Usage: bash scripts/deploy-plugin.sh
# Env: PULL=1 (git pull --ff-only first), RUN_TESTS=0, RESTART=0, PLUGIN_DIR=..., PACKAGE_NAME=..., DSH_SERVICE=..., BACKUP_DIR=...
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="${PLUGIN_DIR:-/opt/dsh/plugins/dsh-qq-bridge-r30}"
PACKAGE_NAME="${PACKAGE_NAME:-@local/dsh-qq-bridge-r30}"
DSH_SERVICE="${DSH_SERVICE:-dsh-qq}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/dsh-backups}"
RUN_TESTS="${RUN_TESTS:-1}"
RESTART="${RESTART:-1}"
TS="$(date +%Y%m%d-%H%M%S)"
STAGE="/opt/qq-bridge-stage-$TS"
OLD="${PLUGIN_DIR}.pre-$TS"
SWAPPED=0

cleanup() { if [ "$SWAPPED" = "0" ]; then rm -rf "$STAGE" 2>/dev/null || true; fi; }
trap cleanup EXIT

cd "$REPO_DIR"
echo "[deploy] repo $(git rev-parse --short HEAD 2>/dev/null || echo unknown) on $(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
if [ "${PULL:-0}" = "1" ]; then git pull --ff-only; fi
if [ "$RUN_TESTS" = "1" ]; then
  npm ci --no-audit --no-fund
  npm test
fi
[ -f dist/plugin/index.js ] || { echo "[deploy] dist/plugin/index.js missing; run npm test/build first" >&2; exit 1; }
[ -d "$PLUGIN_DIR" ] || { echo "[deploy] plugin dir not found: $PLUGIN_DIR" >&2; exit 1; }

mkdir -p "$STAGE" "$BACKUP_DIR"
tar -C "$REPO_DIR" --exclude=.git --exclude=node_modules --exclude=src --exclude=tests --exclude=.github --exclude=scripts --exclude=AGENTS.md -cf - dist cordis.patch.yml icon.svg locale package.json README.md README.zh.md | tar -C "$STAGE" -xf -
python3 - "$STAGE/package.json" "$PACKAGE_NAME" <<'PY'
import json, sys
path, name = sys.argv[1], sys.argv[2]
with open(path, encoding='utf-8') as fh:
    pkg = json.load(fh)
pkg['name'] = name
pkg['private'] = True
with open(path, 'w', encoding='utf-8') as fh:
    json.dump(pkg, fh, ensure_ascii=False, indent=2)
    fh.write('\n')
PY
sed -i "s|name: 'qq-bridge'|name: '$PACKAGE_NAME'|" "$STAGE/cordis.patch.yml"
sed -i "s|id: 'qq-bridge'|id: '$PACKAGE_NAME'|" "$STAGE/dist/plugin/client.js"
grep -q "name: '$PACKAGE_NAME'" "$STAGE/cordis.patch.yml" || { echo "[deploy] cordis patch identity patch failed" >&2; exit 1; }
grep -q "id: '$PACKAGE_NAME'" "$STAGE/dist/plugin/client.js" || { echo "[deploy] client id identity patch failed" >&2; exit 1; }

BACKUP_FILE="$BACKUP_DIR/$(basename "$PLUGIN_DIR")-bak-$TS.tar.gz"
tar czf "$BACKUP_FILE" -C "$(dirname "$PLUGIN_DIR")" "$(basename "$PLUGIN_DIR")"
echo "[deploy] backup: $BACKUP_FILE"

mv "$PLUGIN_DIR" "$OLD"
if ! mv "$STAGE" "$PLUGIN_DIR"; then mv "$OLD" "$PLUGIN_DIR"; echo "[deploy] swap failed; restored old plugin" >&2; exit 1; fi
SWAPPED=1
echo "[deploy] deployed to $PLUGIN_DIR (old dir: $OLD)"

if [ "$RESTART" = "1" ]; then
  OLD_PID="$(systemctl show -p MainPID --value "$DSH_SERVICE" 2>/dev/null || echo 0)"
  systemctl restart "$DSH_SERVICE"
  sleep 8
  NEW_PID="$(systemctl show -p MainPID --value "$DSH_SERVICE" 2>/dev/null || echo 0)"
  if ! systemctl is-active --quiet "$DSH_SERVICE" || [ "$NEW_PID" = "0" ] || [ "$NEW_PID" = "$OLD_PID" ]; then
    echo "[deploy] $DSH_SERVICE did not come back (old pid $OLD_PID, new pid $NEW_PID); rolling back plugin" >&2
    rm -rf "$PLUGIN_DIR"
    mv "$OLD" "$PLUGIN_DIR"
    systemctl restart "$DSH_SERVICE" || true
    exit 1
  fi
  echo "[deploy] $DSH_SERVICE active pid $NEW_PID (was $OLD_PID)"
  ERRORS="$(journalctl -u "$DSH_SERVICE" --since "-30 sec" --no-pager -o cat 2>/dev/null | grep -ciE 'error|exception|unhandled|cannot find|fatal' || true)"
  echo "[deploy] journal error lines since restart: $ERRORS"
fi
echo "[deploy] done. Rollback: rm -rf '$PLUGIN_DIR' && mv '$OLD' '$PLUGIN_DIR' && systemctl restart '$DSH_SERVICE'"
