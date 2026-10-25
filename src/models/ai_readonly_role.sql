-- ═══════════════════════════════════════════════════════════════════════════
-- LOW-PRIVILEGE ROLE FOR AI-GENERATED SQL
-- Run once as the database owner, then set in the backend env:
--   POSTGRES_AI_USER=insightpilot_ai
--   POSTGRES_AI_PASSWORD=<the password below>
--
-- This role gets NO access to users, refresh_tokens, datasets, query_history,
-- insights, etc. It can only SELECT from data_* tables: the upload controller
-- grants SELECT on each new table, and the block below backfills old ones.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE ROLE insightpilot_ai
  LOGIN
  PASSWORD 'change-me-to-a-long-random-password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;

GRANT USAGE ON SCHEMA public TO insightpilot_ai;

-- Safety net even if a query slips past the app's checks.
ALTER ROLE insightpilot_ai SET default_transaction_read_only = on;
ALTER ROLE insightpilot_ai SET statement_timeout = '10s';

-- Backfill: existing dataset tables.
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename LIKE 'data\_%'
  LOOP
    EXECUTE format('GRANT SELECT ON %I TO insightpilot_ai', t);
  END LOOP;
END $$;

-- On PostgreSQL < 15, PUBLIC can create objects in "public" by default.
-- If your server is older, also run:
-- REVOKE CREATE ON SCHEMA public FROM PUBLIC;
