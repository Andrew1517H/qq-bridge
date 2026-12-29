#!/usr/bin/env bash
# Deploy the TS-built DSH plugin from this repository to the local plugin directory.
# CD is pull-based: CI (GitHub Actions) only verifies; production needs an explicit deploy.
# Usage: bash scripts/deploy-plugin.sh
# Configuration: values come from an explicit environment or an external deploy.env file.
#   - DEPLOY_ENV=/path/to/deploy.env selects the file. If unset, the script checks
#     $DSH_HOME/qq-bridge/deploy.env (DSH_HOME defaults to ~/.dsh) and then $REPO_DIR/deploy.env.
#   - Explicit environment variables override values from deploy.env.
#   - Required: PLUGIN_DIR. Supported keys: REPO_DIR, PLUGIN_DIR, PACKAGE_NAME, DSH_HOME,
#     DSH_SERVICE, BACKUP_DIR, STAGE_ROOT, RUN_TESTS, RESTART, PULL.
#   - The repository only ships deploy.env.example (placeholders); never commit real server config.
set -euo pipefail

SCRIPT_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Remember explicitly exported configuration before sourcing deploy.env so env always wins.
declare -A __PRE_ENV=()
for __key in DEPLOY_ENV REPO_DIR PLUGIN_DIR PACKAGE_NAME DSH_HOME DSH_SERVICE BACKUP_DIR STAGE_ROOT RUN_TESTS RESTART PULL; do
  if [[ -v $__key ]]; then __PRE_ENV[$__key]="${!__key}"; fi
done

# Resolve the deploy config path using only the pre-source environment.
__CONFIG_DIR="${DSH_HOME:-$HOME/.dsh}/qq-bridge"
__CONFIG_FILE=""
if [ -n "${DEPLOY_ENV:-}" ]; then
  __CONFIG_FILE="$DEPLOY_ENV"
elif [ -f "$__CONFIG_DIR/deploy.env" ]; then
  __CONFIG_FILE="$__CONFIG_DIR/deploy.env"
elif [ -f "$SCRIPT_REPO_DIR/deploy.env" ]; then
  __CONFIG_FILE="$SCRIPT_REPO_DIR/deploy.env"
fi
if [ -n "$__CONFIG_FILE" ]; then
  if [ ! -f "$__CONFIG_FILE" ]; then
    echo "[deploy] deploy env file not found: $__CONFIG_FILE" >&2
    exit 2
  fi
  set -a
  # shellcheck disable=SC1090
  . "$__CONFIG_FILE"
  set +a
  echo "[deploy] loaded config: $__CONFIG_FILE"
fi
for __key in "${!__PRE_ENV[@]}"; do
  export "$__key=${__PRE_ENV[$__key]}"
done
unset __key __CONFIG_FILE __CONFIG_DIR

REPO_DIR="${REPO_DIR:-$SCRIPT_REPO_DIR}"
if [ ! -d "$REPO_DIR" ]; then
  echo "[deploy] repo dir not found: $REPO_DIR" >&2
  exit 2
fi
REPO_DIR="$(cd "$REPO_DIR" && pwd)"
PACKAGE_NAME="${PACKAGE_NAME:-@local/dsh-qq-bridge}"
DSH_SERVICE="${DSH_SERVICE:-dsh-qq}"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/dsh-backups}"
RUN_TESTS="${RUN_TESTS:-1}"
RESTART="${RESTART:-1}"
if [ -z "${PLUGIN_DIR:-}" ]; then
  echo "[deploy] PLUGIN_DIR is required: set it in deploy.env or the environment (see deploy.env.example)" >&2
  exit 2
fi
if [[ "$PLUGIN_DIR" != /* ]]; then
  echo "[deploy] PLUGIN_DIR must be an absolute path: $PLUGIN_DIR" >&2
  exit 2
fi
STAGE_ROOT="${STAGE_ROOT:-$(dirname "$PLUGIN_DIR")}"
TS="$(date +%Y%m%d-%H%M%S)-$$"
STAGE_ROOT="${STAGE_ROOT%/}"
STAGE="$STAGE_ROOT/qq-bridge-stage-$TS"
OLD="${PLUGIN_DIR%/}.pre-$TS"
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

mkdir -p "$STAGE" "$BACKUP_DIR" "$STAGE_ROOT"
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
