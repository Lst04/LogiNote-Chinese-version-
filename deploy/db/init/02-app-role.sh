#!/bin/sh
# Runs once after 01-extensions.sql as the bootstrap admin role (`postgres`).
# Creates the restricted application role named by POSTGRES_APP_USER (compose
# passes POSTGRES_USER from deploy/.env here), makes it owner of the database
# and public schema so it can run migrations, and removes the admin password
# so the superuser is only reachable over the container's local socket.
set -eu

APP_USER="${POSTGRES_APP_USER:?POSTGRES_APP_USER must be set to the application role name}"
APP_PASSWORD="${POSTGRES_APP_PASSWORD:?POSTGRES_APP_PASSWORD must be set}"
DB_NAME="${POSTGRES_DB:?POSTGRES_DB must be set}"

case "$APP_USER" in
  ""|postgres)
    echo "POSTGRES_APP_USER must be a dedicated non-superuser role name" >&2
    exit 1
    ;;
esac

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$DB_NAME" \
  -v app_user="$APP_USER" -v app_password="$APP_PASSWORD" -v db_name="$DB_NAME" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT', :'app_user', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user') \gexec
SELECT format('ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT', :'app_user', :'app_password') \gexec
SELECT format('ALTER DATABASE %I OWNER TO %I', :'db_name', :'app_user') \gexec
SELECT format('ALTER SCHEMA public OWNER TO %I', :'app_user') \gexec
SELECT format('GRANT ALL ON SCHEMA public TO %I', :'app_user') \gexec
SELECT format('REVOKE CREATE ON SCHEMA public FROM PUBLIC') \gexec
EOSQL

# The bootstrap admin role keeps superuser for maintenance (docker compose exec db
# psql -U postgres) but is not reachable with a password over TCP.
# POSTGRES_KEEP_ADMIN_PASSWORD=1 is only for CI/disposable test instances that need
# a TCP admin connection to create temporary databases.
if [ "${POSTGRES_KEEP_ADMIN_PASSWORD:-0}" != "1" ]; then
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$DB_NAME" -v admin_user="$POSTGRES_USER" <<'EOSQL'
SELECT format('ALTER ROLE %I PASSWORD NULL', :'admin_user') \gexec
EOSQL
fi
