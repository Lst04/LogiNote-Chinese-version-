-- Runs once on an empty database as the bootstrap admin role (`postgres`).
-- Required extensions are installed here by the admin; the application role
-- (POSTGRES_USER from deploy/.env, created by 02-app-role.sh) cannot create
-- extensions itself.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
