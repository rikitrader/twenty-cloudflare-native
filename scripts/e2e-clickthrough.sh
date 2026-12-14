#!/usr/bin/env bash
# Local-only Playwright click-through of the ACME CRM worker.
#   scripts/e2e-clickthrough.sh [playwright args...]   e.g. -g "kanban"
# Boots `wrangler dev --local` (test/e2e/wrangler.e2e.jsonc) over https on 127.0.0.1:8789 with a fresh
# local D1/KV/R2/DO state dir, applies migrations, runs test/e2e specs, writes test/e2e/report.json and
# test/e2e/shots/*.png, then stops the worker. Never touches remote resources: no deploy, no --remote.
set -euo pipefail
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
CONFIG="test/e2e/wrangler.e2e.jsonc"
PORT="${E2E_PORT:-8789}"
export E2E_BASE_URL="https://127.0.0.1:${PORT}"
STATE="$ROOT/test/e2e/.state/wrangler"
LOG="$ROOT/test/e2e/.state/wrangler-dev.log"
WRANGLER="$ROOT/node_modules/.bin/wrangler"
PLAYWRIGHT="$ROOT/node_modules/.bin/playwright"

[ -x "$WRANGLER" ] || { echo "node_modules missing: run npm ci (or symlink a sibling worktree's node_modules)" >&2; exit 2; }
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port $PORT is busy; set E2E_PORT or stop the other process" >&2; exit 2
fi

rm -rf "$ROOT/test/e2e/.state"
mkdir -p "$STATE"
for db in CRM_DB OPS_DB; do
  "$WRANGLER" d1 migrations apply "$db" -c "$CONFIG" --local --persist-to "$STATE" >>"$LOG" 2>&1
done

# Local-only placeholder secrets, passed as --var (wrangler dev does not read secrets from the shell env).
SECRETS=(
  --var INTERNAL_SERVICE_TOKEN:e2e-local-internal
  --var WEBHOOK_TOKEN:e2e-local-webhook
  --var OUTBOUND_WEBHOOK_SECRET:e2e-local-outbound-signing-secret
  --var INTEGRATION_ENCRYPTION_KEY:e2e-local-integration-key-0123456789abcdef
  --var CALENDAR_SYNC_SECRET:e2e-local-calendar
)

"$WRANGLER" dev -c "$CONFIG" --local --persist-to "$STATE" --ip 127.0.0.1 --port "$PORT" \
  --local-protocol https --show-interactive-dev-session=false "${SECRETS[@]}" >>"$LOG" 2>&1 &
WRANGLER_PID=$!
cleanup() { kill "$WRANGLER_PID" 2>/dev/null || true; wait "$WRANGLER_PID" 2>/dev/null || true; }
trap cleanup EXIT INT TERM

for _ in $(seq 1 60); do
  if curl -skf "$E2E_BASE_URL/healthz" >/dev/null 2>&1; then break; fi
  kill -0 "$WRANGLER_PID" 2>/dev/null || { echo "wrangler dev exited; see $LOG" >&2; tail -40 "$LOG" >&2; exit 1; }
  sleep 2
done
curl -skf "$E2E_BASE_URL/healthz" >/dev/null || { echo "worker never became healthy; see $LOG" >&2; exit 1; }

set +e
"$PLAYWRIGHT" test -c test/e2e/playwright.config.ts "$@"
STATUS=$?
set -e
echo "report: $ROOT/test/e2e/report.json"
echo "shots:  $ROOT/test/e2e/shots/"
exit $STATUS
