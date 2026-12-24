-- 001_baseline.sql
-- Phase 1 baseline: no business tables yet (domain tables arrive with Phase 2+).
-- Verify the database was initialized with required extensions by deploy/db/init.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    RAISE EXCEPTION 'required extension vector is not installed (run deploy/db/init as superuser)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    RAISE EXCEPTION 'required extension pg_trgm is not installed (run deploy/db/init as superuser)';
  END IF;
END $$;

-- The app role must own (or be able to create objects in) the public schema.
-- No tables are created here intentionally.
COMMENT ON SCHEMA public IS 'LogiNote Web application schema (Phase 1 baseline)';
