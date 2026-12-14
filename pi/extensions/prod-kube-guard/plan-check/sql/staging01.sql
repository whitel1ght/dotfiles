\set ON_ERROR_STOP on
\if :{?confirm_staging_prebuild}
\else
\echo 'STOP: supply -v confirm_staging_prebuild=on after verifying staging01 and prebuild.'
SELECT 1 / 0;
\endif
\if :confirm_staging_prebuild
\else
\echo 'STOP: explicit staging prebuild confirmation required.'
SELECT 1 / 0;
\endif
\set ON_ERROR_STOP on
\pset pager off
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL TIME ZONE 'UTC';
SELECT count(*) = 2 AND bool_and(i.indisvalid AND i.indisready AND
 CASE c.relname
 WHEN 'idx_court_envelope_firm_id_id' THEN pg_get_indexdef(i.indexrelid) ~* '\(firm_id, id\) INCLUDE \(case_id, via_ecfx_track, via_ecfx_retrieve\)'
 WHEN 'idx_court_envelope_firm_id_created_at' THEN pg_get_indexdef(i.indexrelid) ~* '\(firm_id, created_at\) INCLUDE \(ecfx_jurisdiction_id, name, notice_date, via_ecfx_track, via_ecfx_retrieve\)'
 ELSE false END) AS prebuilt
FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'private' AND c.relname IN ('idx_court_envelope_firm_id_id', 'idx_court_envelope_firm_id_created_at')
AND i.indrelid = 'private.court_envelope'::regclass \gset
\if :prebuilt
\else
\echo 'STOP: V1100 indexes not both valid, ready and swapped to canonical definitions.'
SELECT 1 / 0;
\endif
\set explain 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)'
\set firm :large_firm
\set start_at :from_30
\set days 30
\ir documents.sql
\set start_at :from_year
\set days 365
\ir documents.sql
\ir hourly.sql
\ir saved.sql
\set firm :small_firm
\set start_at :from_30
\set days 30
\ir documents.sql
\set start_at :from_year
\set days 365
\ir documents.sql
\ir hourly.sql
\ir saved.sql
ROLLBACK;
