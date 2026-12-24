#!/usr/bin/env bash
# Runs the web-api test suite against a disposable PostgreSQL 18 + pgvector
# container, including extracted PG18 pg_dump/pg_restore binaries (LOGINOTE_PG_BIN).
# Usage: bash scripts/test-with-pg.sh [extra env assignments are inherited]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$APP_DIR/../.." && pwd)"

PG_IMAGE="${LOGINOTE_TEST_PG_IMAGE:-pgvector/pgvector:pg18}"
PG_CONTAINER="loginote-web-pg-test-$$"
PG_PORT="${LOGINOTE_TEST_PG_PORT:-55433}"
PG_PASSWORD="${LOGINOTE_TEST_PG_PASSWORD:-loginote_test_pw}"
PG_ADMIN_PASSWORD="loginote_test_admin_pw"
PG_USER="loginote"
PG_DB="loginote"
TMP_TOOLS=""
CID=""

cleanup() {
  if [ -n "$CID" ]; then docker rm -f "$CID" >/dev/null 2>&1 || true; fi
  docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
  if [ -n "$TMP_TOOLS" ] && [ -d "$TMP_TOOLS" ]; then rm -rf "$TMP_TOOLS"; fi
}
trap cleanup EXIT

if ! docker image inspect "$PG_IMAGE" >/dev/null 2>&1; then
  echo "Pulling $PG_IMAGE ..."
  docker pull "$PG_IMAGE"
fi

echo "Starting disposable PostgreSQL container $PG_CONTAINER on port $PG_PORT ..."
docker run -d --name "$PG_CONTAINER" \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD="$PG_ADMIN_PASSWORD" -e POSTGRES_DB="$PG_DB" \
  -e POSTGRES_APP_USER="$PG_USER" -e POSTGRES_APP_PASSWORD="$PG_PASSWORD" \
  -e POSTGRES_KEEP_ADMIN_PASSWORD=1 \
  -p "127.0.0.1:${PG_PORT}:5432" "$PG_IMAGE" >/dev/null

# During first-init the image runs a temporary socket-only server; wait for TCP
# readiness with the final database so psql never hits the temporary instance.
for _ in $(seq 1 120); do
  if docker exec "$PG_CONTAINER" pg_isready -h 127.0.0.1 -U postgres -d "$PG_DB" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
docker exec "$PG_CONTAINER" pg_isready -h 127.0.0.1 -U postgres -d "$PG_DB" >/dev/null

# Run the init scripts as the admin superuser (same as deploy/db/init in compose).
docker exec -i "$PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U postgres -d "$PG_DB" < "$REPO_DIR/deploy/db/init/01-extensions.sql" >/dev/null
docker cp "$REPO_DIR/deploy/db/init/02-app-role.sh" "$PG_CONTAINER:/tmp/02-app-role.sh"
docker exec "$PG_CONTAINER" sh /tmp/02-app-role.sh

# POSTGRES_KEEP_ADMIN_PASSWORD=1 above keeps the admin TCP password for tests to create isolated databases.
APP_URL="postgres://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${PG_DB}"
ADMIN_URL="postgres://postgres:${PG_ADMIN_PASSWORD}@127.0.0.1:${PG_PORT}/${PG_DB}"

# Extract matching PostgreSQL 18 pg_dump/pg_restore with their libraries from the image.
TMP_TOOLS="$(mktemp -d /tmp/loginote-pgtools.XXXXXX)"
CID="$(docker create "$PG_IMAGE")"
docker cp "$CID:/usr/lib/postgresql/18/bin/pg_dump" "$TMP_TOOLS/pg_dump.real"
docker cp "$CID:/usr/lib/postgresql/18/bin/pg_restore" "$TMP_TOOLS/pg_restore.real"
mkdir -p "$TMP_TOOLS/lib"
docker run --rm --entrypoint bash "$PG_IMAGE" -c 'for f in $(ldd /usr/lib/postgresql/18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_restore | grep "=>" | awk "{print \$3}" | sort -u); do echo "$f -> $(readlink -f $f)"; done; echo LOADER; readlink -f /lib64/ld-linux-x86-64.so.2' > "$TMP_TOOLS/libs.txt"
while IFS= read -r line; do
  case "$line" in LOADER) continue;; esac
  src="${line%% -> *}"
  real="${line##* -> }"
  base="$(basename "$src")"
  [ -e "$TMP_TOOLS/lib/$base" ] && continue
  docker cp -L "$CID:$real" "$TMP_TOOLS/lib/$base"
done < "$TMP_TOOLS/libs.txt"
LOADER="$(sed -n '/^LOADER$/{n;p;}' "$TMP_TOOLS/libs.txt")"
docker cp -L "$CID:$LOADER" "$TMP_TOOLS/lib/ld-linux-x86-64.so.2"
docker rm "$CID" >/dev/null
cat > "$TMP_TOOLS/pg_dump" <<EOF
#!/usr/bin/env bash
exec "$TMP_TOOLS/lib/ld-linux-x86-64.so.2" --library-path "$TMP_TOOLS/lib" "$TMP_TOOLS/pg_dump.real" "\$@"
EOF
cat > "$TMP_TOOLS/pg_restore" <<EOF
#!/usr/bin/env bash
exec "$TMP_TOOLS/lib/ld-linux-x86-64.so.2" --library-path "$TMP_TOOLS/lib" "$TMP_TOOLS/pg_restore.real" "\$@"
EOF
chmod +x "$TMP_TOOLS/pg_dump" "$TMP_TOOLS/pg_restore"

echo "Running web-api tests against $APP_URL ..."
cd "$APP_DIR"
TEST_DATABASE_URL="$APP_URL" \
TEST_ADMIN_DATABASE_URL="$ADMIN_URL" \
LOGINOTE_TEST_REQUIRE_DB=1 \
LOGINOTE_PG_BIN="$TMP_TOOLS" \
node --import tsx --test --test-concurrency=1 tests/*.test.ts "$@"
