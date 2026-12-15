# Pinned V1100 index builder for staging01 and prod01.
# index-build.ts replaces the GENERATED block below with the requested action, the
# fixed build budget and (prod only) the identity an inspect recorded; nothing here is
# model input. The defaults are inert so this file is valid alone.
#
# This runner writes DDL and exists so the two private.court_envelope covering indexes
# of migration V1100 can be built and swapped BY HAND, exactly as that migration's
# header describes. Every DDL statement below is a literal copy of a statement from
# the V1100 migration header or the pre-V1100 migrations it reverses — no SQL text is
# ever composed at runtime, so no identifier or value can reach a statement.
#
# Safety: autocommit (CREATE INDEX CONCURRENTLY cannot run inside a transaction),
# lock_timeout 5s everywhere, per-phase statement budgets, each new index verified
# (indisvalid, indisready AND canonical INCLUDE shape) before its own old index is
# dropped, a reverse `rollback` action that rebuilds the true pre-V1100 narrow
# indexes and renames them back, an optional expected-identity equality guard and a
# replica replay-lag ceiling before any DDL (a NULL replay_lag refuses rather than
# reading as caught up). Credentials and raw server messages never
# reach stdout: only fixed markers, the identity block and index metadata.
import json
import math
import os
import sys
import time
from contextlib import suppress
from typing import NoReturn, Tuple

import psycopg2  # type: ignore[import-not-found]

# BEGIN GENERATED (index-build.ts replaces this whole block; default is inert)
ACTION = "inspect"
BUILD_TIMEOUT = "1800s"
EXPECTED_IDENTITY = None
# END GENERATED

ACTIONS = ("inspect", "build", "rollback")
ENVELOPE = "private.court_envelope"
NEW_CREATED = "idx_court_envelope_firm_created_20203"
NEW_ID = "idx_court_envelope_firm_id_id_20203"
OLD_CREATED = "idx_court_envelope_firm_id_created_at"
OLD_ID = "idx_court_envelope_firm_id_id"
RB_CREATED = "idx_court_envelope_firm_id_created_at_rollback"
RB_ID = "idx_court_envelope_firm_id_id_rollback"
CANDIDATES = (NEW_CREATED, NEW_ID, OLD_CREATED, OLD_ID, RB_CREATED, RB_ID)

SWAP_TIMEOUT = "300s"
LOCK_TIMEOUT = "5s"
REPLICA_LAG_MAX_SECONDS = 60

# Canonical shapes, copied from the V1100 DO block predicates: (indnatts, definition fragment).
WIDENED = {
    NEW_CREATED: (7, "(firm_id, created_at) INCLUDE (ecfx_jurisdiction_id, name, notice_date, via_ecfx_track, via_ecfx_retrieve)"),
    NEW_ID: (5, "(firm_id, id) INCLUDE (case_id, via_ecfx_track, via_ecfx_retrieve)"),
}
# The true pre-V1100 shape: V1029 and V1042 each added a covering INCLUDE list, so
# rollback must restore exactly those, not a bare two-column key.
NARROW = {
    OLD_CREATED: (5, "(firm_id, created_at) INCLUDE (ecfx_jurisdiction_id, name, notice_date)"),
    OLD_ID: (3, "(firm_id, id) INCLUDE (case_id)"),
}


def stop(marker: str, code: int) -> NoReturn:
    print(marker)
    sys.stdout.flush()
    sys.exit(code)


def print_ok(label: str, started: float) -> None:
    print("== %s ok in %.1fs" % (label, time.time() - started))
    sys.stdout.flush()


def set_budget(cur, timeout: str) -> None:
    cur.execute("SELECT set_config('statement_timeout', %s, false)", (timeout,))
    cur.execute("SELECT set_config('lock_timeout', %s, false)", (LOCK_TIMEOUT,))


def index_state(cur) -> dict:
    """Catalog state for every candidate index name, keyed by name."""
    cur.execute(
        "SELECT c.relname, i.indisvalid, i.indisready, i.indisunique, i.indnkeyatts,"
        " i.indnatts, pg_get_indexdef(i.indexrelid)"
        " FROM pg_index i"
        " JOIN pg_class c ON c.oid = i.indexrelid"
        " JOIN pg_namespace n ON n.oid = c.relnamespace"
        " WHERE n.nspname = 'private' AND c.relname = ANY(%s)",
        (list(CANDIDATES),),
    )
    state = {}
    for row in cur.fetchall():
        state[row[0]] = {
            "valid": row[1],
            "ready": row[2],
            "unique": row[3],
            "nkey": row[4],
            "natt": row[5],
            "def": row[6],
        }
    return state


def report(state: dict) -> None:
    for name in CANDIDATES:
        row = state.get(name)
        if row is None:
            print("index %s: absent" % name)
            continue
        print(
            "index %s: valid=%s ready=%s unique=%s nkey=%d natt=%d"
            % (name, row["valid"], row["ready"], row["unique"], row["nkey"], row["natt"])
        )


def canonical(row, shape) -> bool:
    if row is None:
        return False
    if not row["valid"] or not row["ready"] or row["unique"]:
        return False
    natts, fragment = shape
    return row["natt"] == natts and fragment in row["def"]


CREATE = {
    NEW_CREATED: "CREATE INDEX CONCURRENTLY idx_court_envelope_firm_created_20203 ON private.court_envelope (firm_id, created_at) INCLUDE (ecfx_jurisdiction_id, name, notice_date, via_ecfx_track, via_ecfx_retrieve)",
    NEW_ID: "CREATE INDEX CONCURRENTLY idx_court_envelope_firm_id_id_20203 ON private.court_envelope (firm_id, id) INCLUDE (case_id, via_ecfx_track, via_ecfx_retrieve)",
    RB_CREATED: "CREATE INDEX CONCURRENTLY idx_court_envelope_firm_id_created_at_rollback ON private.court_envelope (firm_id, created_at) INCLUDE (ecfx_jurisdiction_id, name, notice_date)",
    RB_ID: "CREATE INDEX CONCURRENTLY idx_court_envelope_firm_id_id_rollback ON private.court_envelope (firm_id, id) INCLUDE (case_id)",
}
DROP = {
    NEW_CREATED: "DROP INDEX CONCURRENTLY IF EXISTS private.idx_court_envelope_firm_created_20203",
    NEW_ID: "DROP INDEX CONCURRENTLY IF EXISTS private.idx_court_envelope_firm_id_id_20203",
    OLD_CREATED: "DROP INDEX CONCURRENTLY IF EXISTS private.idx_court_envelope_firm_id_created_at",
    OLD_ID: "DROP INDEX CONCURRENTLY IF EXISTS private.idx_court_envelope_firm_id_id",
    RB_CREATED: "DROP INDEX CONCURRENTLY IF EXISTS private.idx_court_envelope_firm_id_created_at_rollback",
    RB_ID: "DROP INDEX CONCURRENTLY IF EXISTS private.idx_court_envelope_firm_id_id_rollback",
}
RENAME = {
    NEW_CREATED: "ALTER INDEX private.idx_court_envelope_firm_created_20203 RENAME TO idx_court_envelope_firm_id_created_at",
    NEW_ID: "ALTER INDEX private.idx_court_envelope_firm_id_id_20203 RENAME TO idx_court_envelope_firm_id_id",
    RB_CREATED: "ALTER INDEX private.idx_court_envelope_firm_id_created_at_rollback RENAME TO idx_court_envelope_firm_id_created_at",
    RB_ID: "ALTER INDEX private.idx_court_envelope_firm_id_id_rollback RENAME TO idx_court_envelope_firm_id_id",
}


def clear(cur, name: str) -> None:
    """Transient build names are never final, so a leftover under one always goes."""
    started = time.time()
    cur.execute(DROP[name])
    print_ok("clear-%s" % name, started)


def drop_quietly(cur, name: str) -> None:
    with suppress(Exception):
        cur.execute(DROP[name])


def swap_in(cur, transient: str, old: str) -> None:
    set_budget(cur, SWAP_TIMEOUT)
    if index_state(cur).get(old) is not None:
        started = time.time()
        cur.execute(DROP[old])
        print_ok("drop-old-%s" % old, started)
    started = time.time()
    cur.execute(RENAME[transient])
    print_ok("rename-%s" % old, started)


def ensure(cur, transient: str, old: str, shape) -> None:
    """Make `old` carry `shape`, resuming from whatever a stopped earlier run left behind.

    A valid transient index with the final shape is renamed into place instead of being
    rebuilt (the V1100 header's own recovery step), so a stopped swap costs one rename.
    """
    state = index_state(cur)
    if canonical(state.get(old), shape):
        return
    if canonical(state.get(transient), shape):
        swap_in(cur, transient, old)
        return
    if transient in state:
        clear(cur, transient)
    set_budget(cur, BUILD_TIMEOUT)
    started = time.time()
    cur.execute(CREATE[transient])
    print_ok("build-%s" % transient, started)
    if not canonical(index_state(cur).get(transient), shape):
        drop_quietly(cur, transient)
        stop("STOP: build-invalid", 4)
    swap_in(cur, transient, old)


def read_identity(cur) -> dict:
    cur.execute(
        "SELECT current_database(), inet_server_addr()::text, inet_server_port(),"
        " version(), current_user"
    )
    ident = cur.fetchone()
    if ident is None:
        stop("STOP: runner-failed", 7)
    identity = {
        "current_database": ident[0],
        "inet_server_addr": ident[1],
        "current_user": ident[4],
        "version": ident[3],
    }
    print("== identity ==")
    print("current_database: %s" % ident[0])
    print("server_addr: %s" % ident[1])
    print("server_port: %s" % ident[2])
    print("version: %s" % ident[3])
    print("current_user: %s" % ident[4])
    print("IDENTITY " + json.dumps(identity, sort_keys=True, ensure_ascii=True))
    sys.stdout.flush()
    return identity


def replica_lag(cur) -> Tuple[int, int]:
    """Worst whole seconds of replay lag and how many replicas report it unknown.

    An empty pg_stat_replication is (0, 0). A row whose replay_lag is NULL has no
    observable lag, so it is counted instead of reading as caught up.
    """
    cur.execute(
        "SELECT COALESCE(MAX(EXTRACT(EPOCH FROM replay_lag)), 0),"
        " COUNT(*) FILTER (WHERE replay_lag IS NULL) FROM pg_stat_replication"
    )
    row = cur.fetchone()
    if row is None:
        return 0, 0
    lag = 0 if row[0] is None else max(0, int(math.ceil(float(row[0]))))
    return lag, int(row[1])


def check_guards(cur, identity: dict) -> None:
    """Refuse a changed server identity or a lagging/unknown replica before any DDL."""
    lag, unknown = replica_lag(cur)
    print("replica_lag_seconds: %d" % lag)
    print("replica_lag_unknown: %d" % unknown)
    sys.stdout.flush()
    if EXPECTED_IDENTITY is not None and identity != EXPECTED_IDENTITY:
        stop("STOP: identity-mismatch", 8)
    if ACTION != "inspect" and unknown > 0:
        stop("STOP: replica-lag-unknown", 10)
    if ACTION != "inspect" and lag > REPLICA_LAG_MAX_SECONDS:
        stop("STOP: replica-lag", 9)


def print_table(cur) -> None:
    cur.execute(
        "SELECT pg_size_pretty(pg_total_relation_size(%s)), pg_size_pretty(pg_relation_size(%s)),"
        " reltuples::bigint FROM pg_class WHERE oid = %s::regclass",
        (ENVELOPE, ENVELOPE, ENVELOPE),
    )
    row = cur.fetchone()
    if row is None:
        stop("STOP: missing-table", 3)
    print("table: %s total=%s heap=%s reltuples=%d" % (ENVELOPE, row[0], row[1], row[2]))
    cur.execute("SELECT pg_size_pretty(pg_database_size(current_database()))")
    size = cur.fetchone()
    if size is not None:
        print("database_size: %s" % size[0])
    sys.stdout.flush()


def do_inspect(cur) -> None:
    print_table(cur)
    report(index_state(cur))
    print("DONE")


def do_build(cur) -> None:
    print_table(cur)
    state = index_state(cur)
    if canonical(state.get(OLD_CREATED), WIDENED[NEW_CREATED]) and canonical(state.get(OLD_ID), WIDENED[NEW_ID]):
        print("already: both widened indexes are in place and canonical")
        report(state)
        print("DONE")
        return
    # Each index is built, verified and swapped on its own, so a failure in the second
    # leaves the first widened and only the missing one to rebuild on the retry.
    ensure(cur, NEW_CREATED, OLD_CREATED, WIDENED[NEW_CREATED])
    ensure(cur, NEW_ID, OLD_ID, WIDENED[NEW_ID])

    state = index_state(cur)
    if not (canonical(state.get(OLD_CREATED), WIDENED[NEW_CREATED]) and canonical(state.get(OLD_ID), WIDENED[NEW_ID])):
        report(state)
        stop("STOP: verify-failed", 4)
    print("== swap verified ==")
    report(state)
    print("DONE")


def do_rollback(cur) -> None:
    print_table(cur)
    state = index_state(cur)
    if canonical(state.get(OLD_CREATED), NARROW[OLD_CREATED]) and canonical(state.get(OLD_ID), NARROW[OLD_ID]):
        print("already: both narrow indexes are in place")
        report(state)
        print("DONE")
        return
    ensure(cur, RB_CREATED, OLD_CREATED, NARROW[OLD_CREATED])
    ensure(cur, RB_ID, OLD_ID, NARROW[OLD_ID])

    state = index_state(cur)
    if not (canonical(state.get(OLD_CREATED), NARROW[OLD_CREATED]) and canonical(state.get(OLD_ID), NARROW[OLD_ID])):
        report(state)
        stop("STOP: verify-failed", 4)
    print("== rollback verified ==")
    report(state)
    print("DONE")


def main() -> None:
    if ACTION not in ACTIONS:
        stop("STOP: bad-action", 5)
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
        set_budget(cur, SWAP_TIMEOUT)
        identity = read_identity(cur)
        print("action: %s" % ACTION)
        sys.stdout.flush()
        check_guards(cur, identity)
        if ACTION == "inspect":
            do_inspect(cur)
        elif ACTION == "build":
            do_build(cur)
        else:
            do_rollback(cur)
    except Exception as exc:
        # Only the SQLSTATE reaches stdout; the server message can carry data.
        sqlstate = getattr(exc, "pgcode", None)
        if sqlstate is None:
            stop("STOP: runner-failed", 7)
        stop("STOP: statement-failed sqlstate=%s" % sqlstate, 6)
    finally:
        with suppress(Exception):
            conn.close()


main()
