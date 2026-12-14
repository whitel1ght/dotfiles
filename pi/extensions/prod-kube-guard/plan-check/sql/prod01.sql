\set ON_ERROR_STOP on
\pset pager off
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL TIME ZONE 'UTC';
\set explain 'EXPLAIN (COSTS TRUE)'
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
