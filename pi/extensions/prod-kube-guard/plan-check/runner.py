# Pinned read-only runner for the ECFX-20203 dashboard plan check.
# plan-check.ts replaces the GENERATED block below with values derived from
# the reviewed SQL package (plan-check/sql/); nothing here is model input.
# The defaults are inert placeholders so this file is valid on its own.
#
# Read-only by construction: BEGIN READ ONLY, SET LOCAL budgets, ROLLBACK in
# finally. Every executed statement is pinned extension-generated SQL (bound
# by sha256 on the approval card) run through psycopg2 parameter binding: the
# SQL carries %(name)s placeholders and only validated firm ids / pinned UTC
# windows are bound, so no value is ever composed into SQL text. Credentials
# and raw server errors are never printed: only fixed markers, the identity
# block and plan rows reach stdout. The extension suppresses stderr and every
# failure output.
import os
import sys
from contextlib import suppress
from typing import NoReturn

import psycopg2  # type: ignore[import-not-found]

# BEGIN GENERATED (plan-check.ts replaces this whole block; defaults are inert)
TARGET = "prod01"
LARGE_FIRM = 0
SMALL_FIRM = 0
FROM_30 = "2026-12-02 00:00:00"
FROM_YEAR = "2026-01-01 00:00:00"
END_AT = "2027-01-01 00:00:00"
ALL_FROM = "1970-01-01 00:00:00+00"
EXPLAIN_MODE = "EXPLAIN (COSTS TRUE)"
CATALOG_CHECKS: list[str] = []
STATEMENTS: list[tuple[str, str, dict[str, object]]] = []
# END GENERATED


def stop(marker: str, code: int) -> NoReturn:
    print(marker)
    sys.stdout.flush()
    sys.exit(code)


def main() -> None:
    if TARGET not in ("prod01", "staging01"):
        stop("STOP: bad-target", 5)
    if TARGET == "prod01":
        # prod01 is estimates only; refuse any ANALYZE before connecting.
        for statement in STATEMENTS:
            if "ANALYZE" in statement[1].upper():
                stop("STOP: prod-analyze-refused", 5)
    url = os.environ.get("DATABASE_URL")
    if not url:
        stop("STOP: no-database-url", 2)
    try:
        conn = psycopg2.connect(url)
    except Exception:
        stop("STOP: connect-failed", 2)
    conn.autocommit = True
    cur = conn.cursor()
    try:
        cur.execute("BEGIN READ ONLY")
        cur.execute("SET LOCAL statement_timeout = '30s'")
        cur.execute("SET LOCAL lock_timeout = '2s'")
        cur.execute("SET LOCAL idle_in_transaction_session_timeout = '60s'")
        cur.execute("SET LOCAL TIME ZONE 'UTC'")
        # Identity is reported for the owner to confirm against the target;
        # no expected database name is assumed here.
        cur.execute(
            "SELECT current_database(), inet_server_addr()::text,"
            " inet_server_port(), version(), current_user"
        )
        ident = cur.fetchone()
        if ident is None:
            stop("STOP: runner-failed", 7)
        cur.execute("SHOW transaction_read_only")
        ro_row = cur.fetchone()
        if ro_row is None:
            stop("STOP: runner-failed", 7)
        read_only = ro_row[0]
        print("== identity ==")
        print("current_database: %s" % ident[0])
        print("server_addr: %s" % ident[1])
        print("server_port: %s" % ident[2])
        print("version: %s" % ident[3])
        print("current_user: %s" % ident[4])
        print("transaction_read_only: %s" % read_only)
        # Flush now: stdout is a pipe (not a tty), so without this the identity
        # block would stay buffered until after the long ANALYZE plans ran.
        sys.stdout.flush()
        if read_only != "on":
            stop("STOP: not-read-only", 6)
        if CATALOG_CHECKS:
            # staging01 executes ANALYZE plans only after both private V1100
            # indexes are indisvalid AND indisready with the exact canonical
            # INCLUDE definitions; anything else aborts before any plan.
            cur.execute(CATALOG_CHECKS[0], ())
            row = cur.fetchone()
            if row is None or row[0] is not True:
                stop("STOP: staging-index-guard", 3)
            print("== staging index guard: pass ==")
        print("== plans ==")
        for statement in STATEMENTS:
            print("[%s]" % statement[0])
            cur.execute(statement[1], statement[2])
            for plan_row in cur.fetchall():
                print(plan_row[0])
        print("DONE")
    except Exception as exc:
        # A database error carries a SQLSTATE; print only that code, never the
        # server message (it can carry data). Anything else is a runner fault.
        sqlstate = getattr(exc, "pgcode", None)
        if sqlstate is None:
            stop("STOP: runner-failed", 7)
        stop("STOP: statement-failed sqlstate=%s" % sqlstate, 4)
    finally:
        with suppress(Exception):
            cur.execute("ROLLBACK")
        with suppress(Exception):
            conn.close()


main()