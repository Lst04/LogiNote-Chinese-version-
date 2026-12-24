#!/usr/bin/env bash
# Local one-shot E2E stack: disposable PostgreSQL 18 -> web-api (migrate+listen)
# -> tiny static server serving dist-web and proxying /healthz,/readyz,/api to API
# -> a second static-only/offline origin for the unreachable-server page test,
# then runs `node tests/smoke.mjs`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$E2E_DIR/../.." && pwd)"
API_DIR="$REPO_DIR/apps/web-api"

PG_CONTAINER="loginote-web-e2e-pg-$$"
PG_PORT="${LOGINOTE_E2E_PG_PORT:-55436}"
PG_PASSWORD="loginote_e2e_pw"
PG_ADMIN_PASSWORD="loginote_e2e_admin_pw"
API_PORT="${LOGINOTE_E2E_API_PORT:-13000}"
WEB_PORT="${LOGINOTE_E2E_WEB_PORT:-18090}"
OFFLINE_PORT="${LOGINOTE_E2E_OFFLINE_PORT:-18091}"
FAKE_LLM_PORT="${LOGINOTE_E2E_FAKE_LLM_PORT:-14000}"
WORK_DIR="$(mktemp -d /tmp/loginote-e2e.XXXXXX)"
API_PID=""
WORKER_PID=""
SERVER_PID=""
OFFLINE_PID=""
FAKE_LLM_PID=""

cleanup() {
  [ -n "$WORKER_PID" ] && kill "$WORKER_PID" >/dev/null 2>&1 || true
  [ -n "$FAKE_LLM_PID" ] && kill "$FAKE_LLM_PID" >/dev/null 2>&1 || true
  [ -n "$OFFLINE_PID" ] && kill "$OFFLINE_PID" >/dev/null 2>&1 || true
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" >/dev/null 2>&1 || true
  [ -n "$API_PID" ] && kill "$API_PID" >/dev/null 2>&1 || true
  sleep 0.3
  [ -n "$WORKER_PID" ] && kill -9 "$WORKER_PID" >/dev/null 2>&1 || true
  [ -n "$API_PID" ] && kill -9 "$API_PID" >/dev/null 2>&1 || true
  docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
  if [ "${LOGINOTE_E2E_KEEP:-0}" = "1" ]; then
    echo "kept work dir: $WORK_DIR" >&2
  else
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

[ -f "$REPO_DIR/dist-web/index.html" ] || { echo "dist-web missing; run: node scripts/build-web.mjs" >&2; exit 1; }
[ -f "$API_DIR/dist/src/main.js" ] || { echo "apps/web-api/dist missing; run: npm run build in apps/web-api" >&2; exit 1; }

docker run -d --name "$PG_CONTAINER" \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD="$PG_ADMIN_PASSWORD" -e POSTGRES_DB=loginote \
  -e POSTGRES_APP_USER=loginote -e POSTGRES_APP_PASSWORD="$PG_PASSWORD" \
  -p "127.0.0.1:${PG_PORT}:5432" pgvector/pgvector:pg18 >/dev/null
for _ in $(seq 1 120); do
  if docker exec "$PG_CONTAINER" pg_isready -h 127.0.0.1 -U postgres -d loginote >/dev/null 2>&1; then break; fi
  sleep 0.5
done
docker exec -i "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d loginote < "$REPO_DIR/deploy/db/init/01-extensions.sql" >/dev/null
docker cp "$REPO_DIR/deploy/db/init/02-app-role.sh" "$PG_CONTAINER:/tmp/02-app-role.sh"
docker exec "$PG_CONTAINER" sh /tmp/02-app-role.sh >/dev/null

DATABASE_URL="postgres://loginote:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/loginote"
export LOGINOTE_PUBLIC_URL="http://127.0.0.1:${WEB_PORT}"
export LOGINOTE_SESSION_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")"
export LOGINOTE_API_HOST="127.0.0.1"
export LOGINOTE_API_PORT="$API_PORT"
export LOGINOTE_FILES_DIR="$WORK_DIR/files"
export DATABASE_URL
# Local fake LLM upstream (no external network, no real keys): OpenAI-compatible SSE.
node "$SCRIPT_DIR/fake-llm.mjs" "$FAKE_LLM_PORT" > "$WORK_DIR/fake-llm.log" 2>&1 &
FAKE_LLM_PID=$!
for _ in $(seq 1 40); do
  if node -e "fetch('http://127.0.0.1:${FAKE_LLM_PORT}/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then break; fi
  sleep 0.25
done
export LLM_PROVIDERS=fake
export LLM_DEFAULT_PROVIDER=fake
export LLM_FAKE_TYPE=openai-compatible
export LLM_FAKE_NAME="本地假模型"
export LLM_FAKE_BASE_URL="http://127.0.0.1:${FAKE_LLM_PORT}/openai"
export LLM_FAKE_API_KEY="e2e-local-fake-provider-value"
export LLM_FAKE_MODELS=fake-model
export LLM_FAKE_DEFAULT_MODEL=fake-model
export LOGINOTE_EMBEDDER=fake
export LLM_USER_MONTHLY_TOKEN_QUOTA=2000000
export LLM_USER_MAX_CONCURRENT_STREAMS=2
# Phase 8 runs many sequential learning/workflow calls in one browser session; rate-limit behavior is covered by
# apps/web-api tests, so the E2E stack allows a higher per-user request budget (monthly quota still enforced).
export LLM_USER_REQUESTS_PER_MINUTE=200

LOGINOTE_BOOTSTRAP_ADMIN_EMAIL="${LOGINOTE_E2E_ADMIN_EMAIL:-admin@example.test}" \
LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD="${LOGINOTE_E2E_ADMIN_PASSWORD:-Bootstrap admin password 123}" \
  bash -c 'cd "$1" && exec node dist/src/migrate.js' _ "$API_DIR"

# exec so the tracked PID is the node process itself (kill reaches it reliably).
(cd "$API_DIR" && exec node dist/src/main.js > "$WORK_DIR/api.log" 2>&1) &
API_PID=$!
for _ in $(seq 1 60); do
  if node -e "fetch('http://127.0.0.1:${API_PORT}/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then break; fi
  sleep 0.5
done

# Background worker for document.parse jobs (uses the same files volume and database).
(cd "$API_DIR" && DATABASE_URL="$DATABASE_URL" LOGINOTE_FILES_DIR="$LOGINOTE_FILES_DIR" LOGINOTE_PARSE_CONCURRENCY=1 LOGINOTE_EMBEDDER="$LOGINOTE_EMBEDDER" exec node dist/src/worker.js > "$WORK_DIR/worker.log" 2>&1) &
WORKER_PID=$!

cat > "$WORK_DIR/server.mjs" <<'EOF'
import http from 'node:http';
import { Readable } from 'node:stream';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const [distDir, apiBase, port, mode] = process.argv.slice(2);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (mode === 'online' && (url.pathname === '/healthz' || url.pathname === '/readyz' || url.pathname.startsWith('/api/'))) {
    // Forward browser headers the API validates (Origin, Cookie, CSRF, Idempotency-Key, X-Request-Id).
    const forwarded = {};
    for (const name of ['accept', 'content-type', 'origin', 'cookie', 'x-csrf-token', 'idempotency-key', 'x-request-id']) {
      if (req.headers[name] !== undefined) forwarded[name] = req.headers[name];
    }
    const upstream = await fetch(`${apiBase}${url.pathname}${url.search}`, {
      method: req.method, headers: forwarded,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req),
      duplex: 'half',
    }).catch(() => null);
    if (!upstream) { res.statusCode = 502; res.end(JSON.stringify({ ok: false, error: { code: 'upstream_unavailable', message: 'upstream unavailable', retryable: true }, requestId: 'proxy' })); return; }
    res.statusCode = upstream.status;
    upstream.headers.forEach((value, key) => { if (!['content-encoding', 'transfer-encoding', 'connection', 'set-cookie'].includes(key)) res.setHeader(key, value); });
    const cookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
    if (cookies.length) res.setHeader('Set-Cookie', cookies);
    res.end(Buffer.from(await upstream.arrayBuffer()));
    return;
  }
  if (mode === 'offline' && (url.pathname === '/healthz' || url.pathname === '/readyz' || url.pathname.startsWith('/api/'))) {
    res.statusCode = 502;
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":false,"error":{"code":"upstream_unavailable","message":"server offline","retryable":true},"requestId":"offline"}');
    return;
  }
  let file = path.join(distDir, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
  } catch { file = path.join(distDir, 'index.html'); }
  try {
    const data = await readFile(file);
    res.statusCode = 200;
    res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
    res.end(data);
  } catch { res.statusCode = 404; res.end('not found'); }
}).listen(Number(port), '127.0.0.1');
EOF
node "$WORK_DIR/server.mjs" "$REPO_DIR/dist-web" "http://127.0.0.1:${API_PORT}" "$WEB_PORT" online &
SERVER_PID=$!
node "$WORK_DIR/server.mjs" "$REPO_DIR/dist-web" "http://127.0.0.1:${API_PORT}" "$OFFLINE_PORT" offline &
OFFLINE_PID=$!
sleep 1

set +e
(cd "$E2E_DIR" && WEB_E2E_BASE_URL="http://127.0.0.1:${WEB_PORT}" WEB_E2E_OFFLINE_URL="http://127.0.0.1:${OFFLINE_PORT}" node tests/smoke.mjs)
status=$?
set -e
kill "$OFFLINE_PID" >/dev/null 2>&1 || true
exit "$status"
