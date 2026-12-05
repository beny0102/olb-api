-- Idempotent PostgreSQL role and privilege setup for the canonical deployment.
--
-- Run as a superuser, once at database creation and again after every migration
-- run:
--
--   psql -v ON_ERROR_STOP=1 \
--     -v owner_user=olb_owner -v owner_password=... \
--     -v api_user=olb_api -v api_password=... \
--     -v legacy_owner= -f roles.sql
--
-- `legacy_owner` is the old single role of an existing database (usually
-- `postgres`); the script moves its tables, sequences, functions, the public
-- schema and the database itself to `owner_user`. Leave it empty for a fresh
-- database.
--
-- The owner runs migrations and the purge/backup/restore paths. The API runs as
-- the runtime role and can only mutate the rows its own product needs: `events`
-- and `audit_log` are SELECT + INSERT, so setting olb.event_purge or
-- olb.audit_purge gives it nothing. A custom GUC is not a privilege; table
-- privileges are.
--
-- Re-running the script rotates both role passwords to the supplied values and
-- re-applies every grant. It is safe to run at any point.

\set ON_ERROR_STOP on

-- Roles ---------------------------------------------------------------------
SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'owner_user', :'owner_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner_user')
\gexec

SELECT format(
  'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'owner_user', :'owner_password'
)
\gexec

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'api_user', :'api_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'api_user')
\gexec

SELECT format(
  'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'api_user', :'api_password'
)
\gexec

-- Upgrade from one shared role ----------------------------------------------
-- Move only objects in this database. A blanket REASSIGN OWNED could touch
-- shared catalog objects owned by the same role, so each object class is
-- altered explicitly and the database itself last.
SELECT format('ALTER TABLE %I.%I OWNER TO %I', n.nspname, c.relname, :'owner_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND :'legacy_owner' <> ''
  AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'legacy_owner')
  AND pg_get_userbyid(c.relowner) = :'legacy_owner'
\gexec

SELECT format('ALTER SEQUENCE %I.%I OWNER TO %I', n.nspname, c.relname, :'owner_user')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'S'
  AND :'legacy_owner' <> ''
  AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'legacy_owner')
  AND pg_get_userbyid(c.relowner) = :'legacy_owner'
\gexec

SELECT format('ALTER FUNCTION %s OWNER TO %I', p.oid::regprocedure, :'owner_user')
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND :'legacy_owner' <> ''
  AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'legacy_owner')
  AND pg_get_userbyid(p.proowner) = :'legacy_owner'
\gexec

SELECT format(
  'ALTER %s %I.%I OWNER TO %I',
  CASE c.relkind WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'VIEW' END,
  n.nspname, c.relname, :'owner_user'
)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('v', 'm')
  AND :'legacy_owner' <> ''
  AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'legacy_owner')
  AND pg_get_userbyid(c.relowner) = :'legacy_owner'
\gexec

-- The owner owns the schema and the database so migrations and future DDL work
-- without a superuser.
ALTER SCHEMA public OWNER TO :"owner_user";
SELECT format('ALTER DATABASE %I OWNER TO %I', current_database(), :'owner_user')
\gexec

SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', current_database(), :'api_user')
\gexec
GRANT USAGE ON SCHEMA public TO :"api_user";

-- Existing objects ----------------------------------------------------------
SELECT format(
  'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I',
  n.nspname, c.relname, :'api_user'
)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
\gexec

SELECT format(
  'GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I',
  n.nspname, c.relname, :'api_user'
)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'S'
\gexec

SELECT format('GRANT EXECUTE ON FUNCTION %s TO %I', p.oid::regprocedure, :'api_user')
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
\gexec

-- Append-only tables and the migration ledger are stricter than the default
-- grant. These statements are skipped on a database that has no tables yet;
-- the post-migration roles step runs them again.
SELECT format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.events FROM %I', :'api_user')
WHERE to_regclass('public.events') IS NOT NULL
\gexec

SELECT format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_log FROM %I', :'api_user')
WHERE to_regclass('public.audit_log') IS NOT NULL
\gexec

SELECT format(
  'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.schema_migrations FROM %I',
  :'api_user'
)
WHERE to_regclass('public.schema_migrations') IS NOT NULL
\gexec

-- Future objects ------------------------------------------------------------
-- Migrations run as the owner, so every table, sequence and function it creates
-- is granted to the runtime role automatically. Tables that need the narrower
-- event/audit policy are revoked above after each migration run.
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_user" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"api_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_user" IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"api_user";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner_user" IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO :"api_user";
