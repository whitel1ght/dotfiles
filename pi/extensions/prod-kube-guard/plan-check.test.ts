import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { APPROVAL_LINE, createApprovalGate, type ApprovalGate, type Card } from "./approval.ts";
import childGuard, { CHILD_BLOCK_MESSAGE } from "./child-guard.ts";
import type { DecideAdapter } from "./deck.ts";
import { createLoginRunner, LOGIN_VECTORS } from "./duplo-login.ts";
import type { ExtensionApi, ToolDefinition } from "./host.ts";
import { createGuardGate, registerProdKubeGuard } from "./index.ts";
import type { Operations } from "./operations.ts";
import {
  assertOrchestrationShape,
  buildDiscoveryArgv,
  buildExecArgv,
  buildPlanScript,
  createPlanRunner,
  createPlanWorkflow,
  EXEC_DEADLINE_MS,
  fencePlanOutput,
  FIRM_ID_MAX,
  isFirmId,
  loadPlanSources,
  matchPlanVector,
  PINNED_SHA256,
  PLAN_OUTPUT_CAP_BYTES,
  PLAN_TARGETS,
  PLAN_TOOL_NAME,
  PLAN_VECTOR_TAG,
  PLAN_WINDOWS,
  pickAdminPod,
  planDigests,
  planVector,
  PlanError,
  sha256,
  validatePlanInput,
  type PlanChild,
  type PlanInput,
  type PlanRunOutcome,
  type PlanSpawn,
  type PlanSpawnSpec,
  type PlanSources,
} from "./plan-check.ts";
import type { TrustedCommandConfig } from "./operations.ts";

const SOURCES = loadPlanSources();
const CONFIG: TrustedCommandConfig = {
  preflightPath: "/trusted/bin/prod-kube-preflight",
  kubectlPath: "/trusted/bin/kubectl",
  cwd: "/trusted/cwd",
  env: {
    HOME: "/trusted/home",
    PATH: "/trusted/bin:/usr/bin:/bin",
    TMPDIR: "/trusted/tmp",
    KUBECONFIG: "/trusted/home/.kube/config",
    PROD_KUBE_PREFLIGHT_CACHE: "/trusted/home/.duplo/cache",
  },
};
const INPUT: PlanInput = { target: "prod01", largeFirm: 28, smallFirm: 7 };
const GOOD = `${APPROVAL_LINE}\n`;
let nextId = 70000;

function vectorFor(input: PlanInput, sources: PlanSources = SOURCES): readonly string[] {
  const script = buildPlanScript(input, sources);
  return planVector(input, planDigests(script, sources, input.target));
}

function podsJson(pods: { name: string; phase?: string; ready?: boolean }[]): string {
  return JSON.stringify({
    items: pods.map((pod) => ({
      metadata: { name: pod.name },
      status: {
        phase: pod.phase ?? "Running",
        containerStatuses: [{ ready: pod.ready ?? true }],
      },
    })),
  });
}

const ONE_POD = podsJson([{ name: "ecfx-admin-abc123" }]);

function streamOf(text: string): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  return (async function* () {
    if (text.length > 0) yield encoder.encode(text);
  })();
}

type FakeScript = { stdout?: string; stderr?: string; code?: number | null; hang?: boolean };

function fakeTransport(options: {
  discovery?: FakeScript;
  exec?: FakeScript;
  discoveryStdout?: string;
} = {}) {
  const specs: PlanSpawnSpec[] = [];
  const stdin: string[] = [];
  const timers: { ms: number; fn: () => void }[] = [];
  let kills = 0;
  let execCount = 0;
  const spawn: PlanSpawn = (spec) => {
    specs.push(spec);
    const isExec = spec.argv.includes("exec");
    const script = isExec ? (options.exec ?? { code: 0, stdout: "== identity ==\nDONE\n" }) : (options.discovery ?? { code: 0, stdout: options.discoveryStdout ?? ONE_POD });
    if (isExec) execCount += 1;
    let resolveExit!: (exit: { code: number | null; signal: string | null }) => void;
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => { resolveExit = resolve; });
    let done = false;
    const finish = (exit: { code: number | null; signal: string | null }) => {
      if (done) return;
      done = true;
      resolveExit(exit);
    };
    if (!script.hang) queueMicrotask(() => finish({ code: script.code ?? 0, signal: null }));
    const child: PlanChild = {
      pid: 4242,
      stdout: streamOf(script.stdout ?? ""),
      stderr: streamOf(script.stderr ?? ""),
      exited,
      write(chunk) { stdin.push(chunk); },
      end() {},
      kill() { kills += 1; finish({ code: null, signal: "SIGKILL" }); },
    };
    return child;
  };
  const runner = createPlanRunner(CONFIG, {
    spawn,
    sources: SOURCES,
    setTimer(ms, fn) { timers.push({ ms, fn }); return () => {}; },
  });
  return { runner, specs, stdin, timers, kills: () => kills, execCount: () => execCount };
}

function gatedWorkflow(options: {
  line?: string;
  wait?: (id: string, signal: AbortSignal) => Promise<{ cardId: string; code: number; stdout: string }>;
  retireThrows?: boolean;
  transport?: ReturnType<typeof fakeTransport>;
  sources?: PlanSources;
} = {}) {
  const transport = options.transport ?? fakeTransport();
  const cards: Card[] = [];
  const retired: { id: string; reason: string }[] = [];
  const gate = createApprovalGate({
    now: () => 10_000,
    async fileCard(card) { cards.push(card); return { id: `D-${++nextId}` }; },
    wait: options.wait ?? (async (cardId) => ({ cardId, code: 0, stdout: options.line ?? GOOD })),
    async retire(id, reason) { retired.push({ id, reason }); if (options.retireThrows) throw new Error("token=retire-secret"); },
    run: (argv, signal) => transport.runner.runApproved(argv, signal),
  });
  const workflow = createPlanWorkflow(gate, { sources: options.sources ?? SOURCES });
  return { ...transport, cards, retired, gate, workflow };
}

async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("timed out waiting for fake");
}

// ---------------------------------------------------------------------------
// Pinned package and script generation
// ---------------------------------------------------------------------------

test("the pinned repo copies match the reviewed digests and prod01 stays estimates only", () => {
  for (const name of Object.keys(PINNED_SHA256) as (keyof typeof PINNED_SHA256)[]) {
    assert.equal(sha256(SOURCES[name]), PINNED_SHA256[name], name);
  }
  assert.doesNotMatch(SOURCES["prod01.sql"], /analyze/i);
  assert.match(SOURCES["staging01.sql"], /EXPLAIN \(ANALYZE, BUFFERS, TIMING OFF\)/);
  assert.match(SOURCES["staging01.sql"], /indisvalid AND i\.indisready/);
  assert.match(SOURCES["staging01.sql"], /INCLUDE/);
});

test("buildPlanScript renders the reviewed orchestration with bound parameters", () => {
  const prod = buildPlanScript(INPUT, SOURCES);
  assert.match(prod, /TARGET = "prod01"/);
  assert.match(prod, /LARGE_FIRM = 28/);
  assert.match(prod, /SMALL_FIRM = 7/);
  assert.match(prod, /EXPLAIN_MODE = "EXPLAIN \(COSTS TRUE\)"/);
  assert.match(prod, /CATALOG_CHECKS = \[\]/);
  // No plan statement may carry ANALYZE; the runner's refusal guard itself names it.
  const prodSqls = [...prod.matchAll(/, "(EXPLAIN(?:[^"\\]|\\.)*)", /g)].map((m) => m[1]);
  assert.equal(prodSqls.length, 16);
  for (const sql of prodSqls) assert.doesNotMatch(sql, /analyze/i);
  assert.doesNotMatch(prod, /EXPLAIN \(ANALYZE/);
  assert.equal((prod.match(/EXPLAIN \(COSTS TRUE\)\\n/g) ?? []).length, 16);
  // Order: per firm documents(30d) pair, documents(1y) pair, hourly pair, saved pair.
  const labels = [...prod.matchAll(/\("([^"]+)", "EXPLAIN/g)].map((m) => m[1]);
  assert.deepEqual(labels, [
    "documents MR-base firm=28 start=2026-12-02 00:00:00 end=2027-01-01 00:00:00",
    "documents candidate firm=28 start=2026-12-02 00:00:00 end=2027-01-01 00:00:00",
    "documents MR-base firm=28 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "documents candidate firm=28 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "hourly MR-base firm=28 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "hourly candidate firm=28 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "saved MR-base firm=28 start=1970-01-01 00:00:00+00 end=2027-01-01 00:00:00",
    "saved candidate firm=28 start=1970-01-01 00:00:00+00 end=2027-01-01 00:00:00",
  ].concat([
    "documents MR-base firm=7 start=2026-12-02 00:00:00 end=2027-01-01 00:00:00",
    "documents candidate firm=7 start=2026-12-02 00:00:00 end=2027-01-01 00:00:00",
    "documents MR-base firm=7 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "documents candidate firm=7 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "hourly MR-base firm=7 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "hourly candidate firm=7 start=2026-01-01 00:00:00 end=2027-01-01 00:00:00",
    "saved MR-base firm=7 start=1970-01-01 00:00:00+00 end=2027-01-01 00:00:00",
    "saved candidate firm=7 start=1970-01-01 00:00:00+00 end=2027-01-01 00:00:00",
  ]));
  // psql variables became bound placeholders, never composed literals.
  assert.match(prod, /%\(\w+\)s/);
  for (const token of [":firm", ":days", ":start_at", ":end_at", ":all_from", ":'"]) {
    assert.ok(!prod.includes(token), `unsubstituted ${token}`);
  }
  assert.match(prod, /"firm":28/);
  assert.match(prod, /"start_at":"2026-12-02 00:00:00"/);
  assert.match(prod, /"days":30/);
  assert.match(prod, /"days":365/);
  assert.match(prod, /"all_from":"1970-01-01 00:00:00\+00"/);
  // Read-only budgets and rollback are pinned in the runner body.
  assert.match(prod, /BEGIN READ ONLY/);
  assert.match(prod, /SET LOCAL statement_timeout = '30s'/);
  assert.match(prod, /SET LOCAL lock_timeout = '2s'/);
  assert.match(prod, /SET LOCAL TIME ZONE 'UTC'/);
  assert.match(prod, /ROLLBACK/);

  const staging = buildPlanScript({ ...INPUT, target: "staging01" }, SOURCES);
  assert.match(staging, /TARGET = "staging01"/);
  assert.match(staging, /EXPLAIN_MODE = "EXPLAIN \(ANALYZE, BUFFERS, TIMING OFF\)"/);
  assert.equal((staging.match(/EXPLAIN \(ANALYZE, BUFFERS, TIMING OFF\)\\n/g) ?? []).length, 16);
  assert.match(staging, /CATALOG_CHECKS = \["SELECT count\(\*\) = 2/);
  for (const needle of [
    "idx_court_envelope_firm_id_id",
    "idx_court_envelope_firm_id_created_at",
    "indisvalid",
    "indisready",
    "INCLUDE",
    "private.court_envelope",
  ]) {
    assert.ok(staging.includes(needle), `catalog guard missing ${needle}`);
  }
  // The guard runs before any plan statement in the runner body.
  assert.ok(staging.indexOf("CATALOG_CHECKS[0]") < staging.indexOf('print("== plans ==")'));

  // Deterministic bytes; different firms produce different digests.
  assert.equal(buildPlanScript(INPUT, SOURCES), prod);
  assert.notEqual(sha256(buildPlanScript({ ...INPUT, smallFirm: 8 }, SOURCES)), sha256(prod));
});

test("tampered pinned sources and bad inputs fail closed before any script exists", () => {
  const tampered: PlanSources = { ...SOURCES, "documents.sql": SOURCES["documents.sql"].replace("count(id)", "count(*)") };
  assert.throws(() => buildPlanScript(INPUT, tampered), /reviewed digest/);
  const analyzed: PlanSources = { ...SOURCES, "prod01.sql": SOURCES["prod01.sql"] + "\n-- ANALYZE" };
  assert.throws(() => buildPlanScript(INPUT, analyzed), /reviewed digest/);
  for (const bad of [
    { target: "dev01", largeFirm: 28, smallFirm: 7 },
    { target: "prod01", largeFirm: 0, smallFirm: 7 },
    { target: "prod01", largeFirm: -1, smallFirm: 7 },
    { target: "prod01", largeFirm: 28.5, smallFirm: 7 },
    { target: "prod01", largeFirm: FIRM_ID_MAX + 1, smallFirm: 7 },
    { target: "prod01", largeFirm: "28", smallFirm: 7 },
    { target: "prod01", largeFirm: 28, smallFirm: Number.NaN },
  ]) {
    assert.throws(() => buildPlanScript(bad as PlanInput, SOURCES));
    assert.throws(() => validatePlanInput(bad.target, bad.largeFirm, bad.smallFirm));
  }
  assert.equal(isFirmId(1), true);
  assert.equal(isFirmId(FIRM_ID_MAX), true);
  assert.equal(isFirmId(0), false);
});

test("tampered orchestration sequences are rejected; the unchanged package passes", () => {
  assert.doesNotThrow(() => assertOrchestrationShape(SOURCES["prod01.sql"], "prod01"));
  assert.doesNotThrow(() => assertOrchestrationShape(SOURCES["staging01.sql"], "staging01"));
  const prod = SOURCES["prod01.sql"];
  const staging = SOURCES["staging01.sql"];
  const tampered: readonly [string, string, PlanInput["target"]][] = [
    ["30d window widened", prod.replace("\\set days 30", "\\set days 31"), "prod01"],
    ["1y window shortened", prod.replace("\\set days 365", "\\set days 364"), "prod01"],
    ["fragments reordered", prod.replace("\\ir hourly.sql\n\\ir saved.sql", "\\ir saved.sql\n\\ir hourly.sql"), "prod01"],
    ["fragment dropped", prod.replace("\\ir saved.sql\n", "", 1), "prod01"],
    ["firm switch removed", prod.replace("\\set firm :small_firm\n", ""), "prod01"],
    ["firms swapped", prod
      .replace(":large_firm", "__TMP__")
      .replace(":small_firm", ":large_firm")
      .replace("__TMP__", ":small_firm"), "prod01"],
    ["explain mode weakened", staging.replace("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)", "EXPLAIN (ANALYZE, TIMING OFF)"), "staging01"],
    ["on-error-stop disabled", prod.replace("\\set ON_ERROR_STOP on", "\\set ON_ERROR_STOP off"), "prod01"],
  ];
  for (const [label, text, target] of tampered) {
    assert.notEqual(text, target === "prod01" ? prod : staging, label);
    assert.throws(
      () => assertOrchestrationShape(text, target),
      (error: unknown) => error instanceof PlanError && error.code === "bad-fragment",
      label,
    );
  }
});

test("the staging card asserts staging identity and prebuild; the prod card does not", async () => {
  const h = gatedWorkflow();
  for (const target of ["staging01", "prod01"] as const) {
    const result = await h.workflow.run({ ...INPUT, target });
    assert.equal(result.kind, "plans");
    const note = h.cards.at(-1)!.context.split("\n").find((line) => /V1100/.test(line));
    assert.ok(note, target);
    assert.ok(note!.length <= 256, `${target} note is ${note!.length} chars`);
  }
  const stagingNote = h.cards[0].context;
  const prodNote = h.cards[1].context;
  assert.match(stagingNote, /Approving asserts the staging01 target identity and the V1100 index prebuild/);
  assert.doesNotMatch(prodNote, /Approving asserts/);
  assert.doesNotMatch(prodNote, /staging01 target identity/);
});

test("every generated script is valid Python and keeps the prod ANALYZE refusal", () => {
  for (const target of ["prod01", "staging01"] as const) {
    const script = buildPlanScript({ ...INPUT, target }, SOURCES);
    const check = spawnSync("python3", ["-c", "import ast,sys; ast.parse(sys.stdin.read())"], {
      input: script, encoding: "utf8", timeout: 15_000,
    });
    assert.equal(check.status, 0, check.stderr);
  }
  const prod = buildPlanScript(INPUT, SOURCES);
  assert.match(prod, /prod-analyze-refused/);
  assert.match(prod, /"ANALYZE" in statement\[1\]\.upper\(\)/);
});

// ---------------------------------------------------------------------------
// Offline python execution against a fake psycopg2 (no DB, no cluster)
// ---------------------------------------------------------------------------

const FAKE_PSYCOPG2 = `
import atexit
import json
import os


class Error(Exception):
    def __init__(self, message, pgcode=None):
        super().__init__(message)
        self.pgcode = pgcode


class Cursor:
    def __init__(self, log):
        self.log = log
        self.rows = []

    def execute(self, sql, params=None):
        self.log.append({"sql": sql, "params": params})
        fail = os.environ.get("FAKE_FAIL_SQLSTATE")
        if fail and sql.startswith("EXPLAIN"):
            raise Error("secret server detail with row data", pgcode=fail)
        if os.environ.get("FAKE_FAIL_GENERIC") and sql.startswith("EXPLAIN"):
            raise ValueError("secret generic detail")
        if sql.startswith("SELECT current_database()"):
            self.rows = [("fake_db", "10.0.0.1", 5432, "PostgreSQL 16.fake", "ecfx_admin_ro")]
        elif sql == "SHOW transaction_read_only":
            self.rows = [(os.environ.get("FAKE_READ_ONLY", "on"),)]
        elif sql.startswith("SELECT count(*) = 2"):
            self.rows = [(os.environ.get("FAKE_GUARD", "true") == "true",)]
        elif sql.startswith("EXPLAIN"):
            self.rows = [("QUERY PLAN",), ("Fake Plan Line",)]
        else:
            self.rows = []

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class Connection:
    def __init__(self, log):
        self.log = log
        self.autocommit = False

    def cursor(self):
        return Cursor(self.log)

    def close(self):
        self.log.append({"closed": True})


def connect(url):
    log = []
    conn = Connection(log)

    def dump():
        with open(os.environ["FAKE_DB_LOG"], "w") as fh:
            json.dump({"log": log}, fh)

    atexit.register(dump)
    return conn
`;

function runScriptOffline(script: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plan-check-test-"));
  try {
    writeFileSync(join(dir, "psycopg2.py"), FAKE_PSYCOPG2);
    const logPath = join(dir, "db.json");
    const result = spawnSync("python3", ["-"], {
      input: script,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        PYTHONPATH: dir,
        DATABASE_URL: "postgresql://fakeuser:fakepass@fake.invalid/db",
        FAKE_DB_LOG: logPath,
        ...env,
      },
    });
    const log = JSON.parse(readFileSync(logPath, "utf8")).log as { sql?: string; params?: Record<string, unknown>; closed?: boolean }[];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("prod01 offline run: read-only txn, estimates only, identity reported, rollback, no credentials", () => {
  const script = buildPlanScript(INPUT, SOURCES);
  const run = runScriptOffline(script);
  assert.equal(run.status, 0, run.stderr);
  const sqls = run.log.filter((entry) => entry.sql).map((entry) => entry.sql!);
  assert.equal(sqls[0], "BEGIN READ ONLY");
  assert.ok(sqls.includes("SET LOCAL statement_timeout = '30s'"));
  assert.ok(sqls.includes("SET LOCAL lock_timeout = '2s'"));
  assert.ok(sqls.includes("SET LOCAL TIME ZONE 'UTC'"));
  assert.equal(sqls.at(-1), "ROLLBACK");
  assert.equal(sqls.filter((sql) => sql.startsWith("EXPLAIN")).length, 16);
  for (const sql of sqls) assert.doesNotMatch(sql, /analyze/i);
  // Every plan statement binds its values; none composes a firm id or date literal.
  const boundFirms = new Set<unknown>();
  for (const entry of run.log.filter((e) => e.sql?.startsWith("EXPLAIN"))) {
    assert.ok(entry.params && typeof entry.params === "object");
    boundFirms.add(entry.params!.firm);
    assert.match(entry.sql!, /%\(\w+\)s/);
  }
  assert.deepEqual([...boundFirms].sort((a, b) => Number(a) - Number(b)), [7, 28]);
  assert.match(run.stdout, /== identity ==/);
  assert.match(run.stdout, /current_database: fake_db/);
  assert.match(run.stdout, /server_addr: 10\.0\.0\.1/);
  assert.match(run.stdout, /transaction_read_only: on/);
  // Identity is emitted (and flushed) before the first EXPLAIN runs or prints.
  const identitySql = sqls.findIndex((sql) => sql.startsWith("SELECT current_database()"));
  const firstExplain = sqls.findIndex((sql) => sql.startsWith("EXPLAIN"));
  assert.ok(identitySql >= 0 && firstExplain > identitySql);
  assert.ok(run.stdout.indexOf("== identity ==") < run.stdout.indexOf("[documents MR-base"));
  assert.match(run.stdout, /\[documents MR-base firm=28 start=2026-12-02 00:00:00 end=2027-01-01 00:00:00\]/);
  assert.match(run.stdout, /DONE\n?$/);
  assert.doesNotMatch(run.stdout, /fakepass|fakeuser|postgresql:/);
  assert.ok(run.log.some((entry) => entry.closed === true));
});

test("staging01 offline run: the index guard gates every ANALYZE plan", () => {
  const script = buildPlanScript({ ...INPUT, target: "staging01" }, SOURCES);
  const pass = runScriptOffline(script, { FAKE_GUARD: "true" });
  assert.equal(pass.status, 0, pass.stderr);
  const passSqls = pass.log.filter((e) => e.sql).map((e) => e.sql!);
  const guardIndex = passSqls.findIndex((sql) => sql.startsWith("SELECT count(*) = 2"));
  assert.ok(guardIndex > 0);
  assert.equal(passSqls.filter((sql) => sql.startsWith("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)")).length, 16);
  assert.ok(passSqls.slice(guardIndex + 1).every((sql) => !sql.startsWith("EXPLAIN") || sql.startsWith("EXPLAIN (ANALYZE")));
  assert.match(pass.stdout, /staging index guard: pass/);

  for (const guard of ["false", ""]) {
    const fail = runScriptOffline(script, { FAKE_GUARD: guard });
    assert.equal(fail.status, 3);
    assert.match(fail.stdout, /STOP: staging-index-guard/);
    const failSqls = fail.log.filter((e) => e.sql).map((e) => e.sql!);
    assert.equal(failSqls.filter((sql) => sql.startsWith("EXPLAIN")).length, 0);
    assert.equal(failSqls.at(-1), "ROLLBACK");
    assert.doesNotMatch(fail.stdout, /fakepass|secret/);
  }
});

test("offline failures print only fixed markers and SQLSTATE, never raw errors or credentials", () => {
  const script = buildPlanScript(INPUT, SOURCES);
  const timedOut = runScriptOffline(script, { FAKE_FAIL_SQLSTATE: "57014" });
  assert.equal(timedOut.status, 4);
  assert.match(timedOut.stdout, /STOP: statement-failed sqlstate=57014/);
  assert.doesNotMatch(timedOut.stdout, /secret|row data|fakepass/);
  assert.equal(timedOut.log.filter((e) => e.sql).map((e) => e.sql!).at(-1), "ROLLBACK");

  const generic = runScriptOffline(script, { FAKE_FAIL_GENERIC: "1" });
  assert.equal(generic.status, 7);
  assert.match(generic.stdout, /STOP: runner-failed/);
  assert.doesNotMatch(generic.stdout, /secret|fakepass/);

  const notReadOnly = runScriptOffline(script, { FAKE_READ_ONLY: "off" });
  assert.equal(notReadOnly.status, 6);
  assert.match(notReadOnly.stdout, /STOP: not-read-only/);
  assert.equal(notReadOnly.log.filter((e) => e.sql?.startsWith("EXPLAIN")).length, 0);
});

// ---------------------------------------------------------------------------
// Runner: approval binding, target isolation, discovery, suppression
// ---------------------------------------------------------------------------

test("the frozen vector binds target, firms, windows and every exact digest", () => {
  const vector = vectorFor(INPUT);
  assert.equal(vector[0], PLAN_VECTOR_TAG);
  assert.equal(matchPlanVector(vector), true);
  assert.equal(matchPlanVector(LOGIN_VECTORS.prod01), false);
  assert.deepEqual([...vector.slice(1, 8)], [
    "prod01", "28", "7",
    PLAN_WINDOWS.from30, PLAN_WINDOWS.fromYear, PLAN_WINDOWS.endAt, PLAN_WINDOWS.allFrom,
  ]);
  const script = buildPlanScript(INPUT, SOURCES);
  const digests = planDigests(script, SOURCES, "prod01");
  assert.deepEqual([...vector.slice(8)], [
    `script-sha256=${digests.script}`,
    `documents-sha256=${digests.documents}`,
    `hourly-sha256=${digests.hourly}`,
    `saved-sha256=${digests.saved}`,
    `orchestration-sha256=${digests.orchestration}`,
    `runner-sha256=${digests.runner}`,
  ]);
  assert.equal(vector.length, 14);
});

test("the approved runner discovers by prefix and execs the exact decision-0028 shape with the script on stdin", async () => {
  for (const target of ["prod01", "staging01"] as const) {
    const h = fakeTransport({
      discoveryStdout: podsJson([
        { name: "ecfx-backend-xyz" },
        { name: "ecfx-admin-zzz", ready: false },
        { name: "ecfx-admin-bbb" },
        { name: "ecfx-admin-aaa" },
        { name: "ecfx-admin-pending", phase: "Pending" },
      ]),
      exec: { code: 0, stdout: "== identity ==\nDONE\n" },
    });
    const input = { ...INPUT, target };
    const result = await h.runner.runApproved(vectorFor(input), new AbortController().signal);
    assert.equal(result.kind, "plan-check");
    if (result.kind !== "plan-check") continue;
    assert.equal(result.target, target);
    assert.equal(result.status, "completed");
    assert.deepEqual(h.specs[0].argv, buildDiscoveryArgv(CONFIG, target));
    assert.deepEqual(h.specs[0].argv, [
      "/trusted/bin/kubectl", "--context", PLAN_TARGETS[target].context,
      "-n", PLAN_TARGETS[target].namespace, "get", "pods",
      "--field-selector=status.phase=Running", "-o", "json",
    ]);
    // First sorted running, ready ecfx-admin pod; never a guessed name.
    assert.deepEqual(h.specs[1].argv, [
      "/trusted/bin/kubectl", "--context", PLAN_TARGETS[target].context,
      "-n", PLAN_TARGETS[target].namespace, "exec", "-i", "ecfx-admin-aaa",
      "--", "env", "PYTHONPATH=/app", "python", "-",
    ]);
    assert.deepEqual(h.specs[1].argv, buildExecArgv(CONFIG, target, "ecfx-admin-aaa"));
    assert.equal(h.specs[1].shell, false);
    assert.equal(h.specs[1].stdin, "pipe");
    assert.equal(h.specs[0].stdin, "ignore");
    assert.equal(h.specs[1].cwd, CONFIG.cwd);
    assert.deepEqual(h.specs[1].env, CONFIG.env);
    assert.equal(h.stdin.join(""), buildPlanScript(input, SOURCES));
    assert.equal(h.timers[1].ms, EXEC_DEADLINE_MS);
  }
});

test("tampered approval vectors refuse before any remote action", async () => {
  const base = vectorFor(INPUT);
  const script = buildPlanScript(INPUT, SOURCES);
  const digests = planDigests(script, SOURCES, "prod01");
  const mutations: readonly string[][] = [
    base.map((v, i) => (i === 2 ? "29" : v)),                    // firm swapped after approval
    base.map((v, i) => (i === 1 ? "staging01" : v)),             // target swapped
    base.map((v, i) => (i === 4 ? "2026-12-03 00:00:00" : v)),   // window swapped
    base.map((v, i) => (i === 8 ? `script-sha256=${"0".repeat(64)}` : v)),
    base.map((v, i) => (i === 9 ? `documents-sha256=${"f".repeat(64)}` : v)),
    base.map((v, i) => (i === 2 ? "028" : v)),                   // non-canonical firm
    [...base, "--extra"],
    base.slice(0, -1),
    ["not-the-tag", ...base.slice(1)],
    base.map((v, i) => (i === 3 ? "28.5" : v)),
  ];
  for (const argv of mutations) {
    const h = fakeTransport();
    const result = await h.runner.runApproved(argv, new AbortController().signal);
    assert.equal(result.kind, "refused", JSON.stringify(argv));
    assert.equal(h.specs.length, 0);
  }
  // A valid vector with a tampered pinned source refuses at rebuild.
  const tamperedSpecs: PlanSpawnSpec[] = [];
  const tamperedRunner = createPlanRunner(CONFIG, {
    spawn: (spec) => { tamperedSpecs.push(spec); throw new Error("must not spawn"); },
    sources: { ...SOURCES, "saved.sql": SOURCES["saved.sql"] + "\n" },
  });
  assert.equal((await tamperedRunner.runApproved(base, new AbortController().signal)).kind, "refused");
  assert.equal(tamperedSpecs.length, 0);
  assert.equal(digests.script, sha256(script));
});

test("no running ready admin pod stops without an exec; discovery failures are sanitized", async () => {
  const empty = fakeTransport({ discoveryStdout: podsJson([{ name: "ecfx-backend-only" }]) });
  const noPod = await empty.runner.runApproved(vectorFor(INPUT), new AbortController().signal);
  assert.equal(noPod.kind, "plan-check");
  if (noPod.kind === "plan-check") assert.equal(noPod.status, "no-pod");
  assert.equal(empty.execCount(), 0);

  const broken = fakeTransport({ discovery: { code: 1, stderr: "token=discovery-secret" } });
  const failed = await broken.runner.runApproved(vectorFor(INPUT), new AbortController().signal);
  assert.equal(failed.kind, "plan-check");
  if (failed.kind === "plan-check") assert.equal(failed.status, "failed");
  assert.doesNotMatch(JSON.stringify(failed), /discovery-secret/);
  assert.equal(broken.execCount(), 0);

  assert.equal(pickAdminPod("not json"), null);
  assert.equal(pickAdminPod(JSON.stringify({ items: [{ metadata: { name: "ecfx-admin-x" }, status: { phase: "Running", containerStatuses: [] } }] })), null);
});

test("cancellation and deadline kill the exec; timeout and abort never return plans", async () => {
  for (const action of ["timeout", "cancelled"] as const) {
    const h = fakeTransport({ exec: { hang: true } });
    const abort = new AbortController();
    const pending = h.runner.runApproved(vectorFor(INPUT), abort.signal);
    await waitFor(() => h.specs.length === 2 && h.timers.length === 2);
    if (action === "timeout") h.timers[1].fn(); else abort.abort();
    const result = await pending;
    assert.equal(result.kind, "plan-check");
    if (result.kind === "plan-check") {
      assert.equal(result.status, action);
      assert.equal(result.stdout, undefined);
    }
    assert.ok(h.kills() >= 1);
  }
  const preAborted = fakeTransport();
  const controller = new AbortController();
  controller.abort();
  const refused = await preAborted.runner.runApproved(vectorFor(INPUT), controller.signal);
  assert.equal(refused.kind, "refused");
  assert.equal(preAborted.specs.length, 0);
});

test("failure output, stderr and control characters are suppressed or escaped", async () => {
  const failed = fakeTransport({ exec: { code: 4, stdout: "STOP: statement-failed sqlstate=57014\nsecret-row-data", stderr: "token=exec-secret" } });
  const result = await failed.runner.runApproved(vectorFor(INPUT), new AbortController().signal);
  assert.equal(result.kind, "plan-check");
  if (result.kind === "plan-check") {
    assert.equal(result.status, "statement-failed");
    assert.equal(result.sqlstate, "57014");
    assert.equal(result.stdout, undefined);
  }
  assert.doesNotMatch(JSON.stringify(result), /secret/);

  const guard = fakeTransport({ exec: { code: 3, stdout: "STOP: staging-index-guard\n" } });
  const guardResult = await guard.runner.runApproved(vectorFor({ ...INPUT, target: "staging01" }), new AbortController().signal);
  assert.equal(guardResult.kind, "plan-check");
  if (guardResult.kind === "plan-check") assert.equal(guardResult.status, "guard-failed");

  const dirty = fakeTransport({ exec: { code: 0, stdout: "plan\x1b[31mred\x07\nDONE\n" } });
  const cleaned = await dirty.runner.runApproved(vectorFor(INPUT), new AbortController().signal);
  assert.equal(cleaned.kind, "plan-check");
  if (cleaned.kind === "plan-check") {
    assert.equal(cleaned.status, "completed");
    assert.ok(!cleaned.stdout!.includes("\x1b"));
    assert.match(cleaned.stdout!, /\\x1b/);
  }

  const huge = fakeTransport({ exec: { code: 0, stdout: "x".repeat(PLAN_OUTPUT_CAP_BYTES + 1) } });
  const limited = await huge.runner.runApproved(vectorFor(INPUT), new AbortController().signal);
  assert.equal(limited.kind, "plan-check");
  if (limited.kind === "plan-check") assert.equal(limited.status, "output-limit");
  assert.ok(huge.kills() >= 1);

  const noDone = fakeTransport({ exec: { code: 0, stdout: "partial output without completion\n" } });
  const partial = await noDone.runner.runApproved(vectorFor(INPUT), new AbortController().signal);
  assert.equal(partial.kind, "plan-check");
  if (partial.kind === "plan-check") {
    assert.equal(partial.status, "failed");
    assert.equal(partial.stdout, undefined);
  }
});

// ---------------------------------------------------------------------------
// Workflow: cards, decisions, cancellation, result binding
// ---------------------------------------------------------------------------

test("each target gets its own card binding firms, windows and digests before any remote action", async () => {
  const h = gatedWorkflow();
  for (const target of ["prod01", "staging01"] as const) {
    const result = await h.workflow.run({ ...INPUT, target });
    assert.equal(result.kind, "plans");
    if (result.kind !== "plans") continue;
    assert.equal(result.target, target);
    const card = h.cards.at(-1)!;
    assert.equal(card.question, `Run the ECFX-20203 ${target} dashboard plan check (firms 28, 7)?`);
    const vector = vectorFor({ ...INPUT, target });
    assert.ok(card.context.includes(JSON.stringify(vector)));
    assert.match(card.context, /estimates only/);
    assert.match(card.context, /V1100 index guard/);
    assert.match(card.context, /not an author/);
    assert.equal(result.content, fencePlanOutput(target, "== identity ==\nDONE\n"));
    // Discovery and exec happened only after the card answer.
    assert.equal(h.specs.length, (target === "prod01" ? 2 : 4));
  }
  assert.equal(h.cards.length, 2);
  assert.equal(h.retired.length, 2);
  assert.notEqual(h.cards[0].question, h.cards[1].question);
});

test("denial, wrong-card, nonexact answers and expiry never reach discovery or exec", async () => {
  const cases = [
    { line: "answered: 2 — The agent does not run it\n", reason: "approval-refused" },
    { wait: async (_id: string) => ({ cardId: "D-999999", code: 0, stdout: GOOD }), reason: "approval-refused" },
    { wait: async (cardId: string) => ({ cardId, code: 3, stdout: GOOD }), reason: "approval-refused" },
    { wait: async (cardId: string) => ({ cardId, code: 0, stdout: `${GOOD}extra\n` }), reason: "approval-refused" },
  ] as const;
  for (const item of cases) {
    const h = gatedWorkflow("wait" in item ? { wait: item.wait } : { line: item.line });
    const result = await h.workflow.run(INPUT);
    assert.equal(result.kind, "blocked");
    if (result.kind === "blocked") assert.equal(result.reason, item.reason);
    assert.equal(h.specs.length, 0);
    assert.equal(h.retired.length, 1);
  }

  const fake = fakeTransport();
  let now = 0;
  const gate = createApprovalGate({
    now: () => now,
    async fileCard() { return { id: `D-${++nextId}` }; },
    async wait(cardId) { now = 240_001; return { cardId, code: 0, stdout: GOOD }; },
    async retire() {},
    run: (argv, signal) => fake.runner.runApproved(argv, signal),
  });
  const expired = await createPlanWorkflow(gate, { sources: SOURCES }).run(INPUT);
  assert.equal(expired.kind, "blocked");
  if (expired.kind === "blocked") assert.equal(expired.reason, "approval-expired");
  assert.equal(fake.specs.length, 0);
});

test("cancellation while waiting retires the card; a retire failure is reported", async () => {
  const h = gatedWorkflow({ wait: () => new Promise(() => {}) });
  const abort = new AbortController();
  const pending = h.workflow.run(INPUT, abort.signal);
  await waitFor(() => h.cards.length === 1);
  abort.abort();
  const result = await pending;
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") assert.equal(result.reason, "cancelled");
  assert.equal(h.specs.length, 0);
  assert.equal(h.retired.length, 1);

  const stuck = gatedWorkflow({ wait: () => new Promise(() => {}), retireThrows: true });
  const pending2 = stuck.workflow.run(INPUT);
  await waitFor(() => stuck.cards.length === 1);
  stuck.workflow.cancel();
  const result2 = await pending2;
  assert.equal(result2.kind, "blocked");
  if (result2.kind === "blocked") assert.equal(result2.reason, "card-not-retired");
  assert.equal(stuck.specs.length, 0);
});

test("bad inputs stop before a card; a second concurrent run is busy", async () => {
  const h = gatedWorkflow();
  for (const bad of [
    { target: "dev01", largeFirm: 28, smallFirm: 7 },
    { target: "prod01", largeFirm: 0, smallFirm: 7 },
    { target: "prod01", largeFirm: 28, smallFirm: 1.5 },
    { target: "prod01", largeFirm: "28", smallFirm: 7 },
  ]) {
    const result = await h.workflow.run(bad as PlanInput);
    assert.equal(result.kind, "blocked");
    if (result.kind === "blocked") assert.equal(result.reason, "bad-input");
  }
  assert.equal(h.cards.length, 0);

  const slow = gatedWorkflow({ wait: () => new Promise(() => {}) });
  const pending = slow.workflow.run(INPUT);
  await waitFor(() => slow.cards.length === 1);
  const busy = await slow.workflow.run(INPUT);
  assert.equal(busy.kind, "blocked");
  if (busy.kind === "blocked") assert.equal(busy.reason, "busy");
  slow.workflow.cancel();
  await pending;
});

test("a mismatched approved vector or runner result is never reported as success", async () => {
  const stagingVector = vectorFor({ ...INPUT, target: "staging01" });
  const fakeGate: ApprovalGate = {
    async request() {
      return {
        kind: "ran", cardId: "D-777", argv: stagingVector, launched: true, retire: "retired",
        result: { kind: "plan-check", target: "staging01", status: "completed", stdout: "DONE\n", token: "dummy-secret" },
      };
    },
    cancel() {}, current: () => null,
  };
  const result = await createPlanWorkflow(fakeGate, { sources: SOURCES }).run(INPUT);
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") assert.equal(result.reason, "unexpected");
  assert.doesNotMatch(JSON.stringify(result), /dummy-secret/);

  const wrongTarget: ApprovalGate = {
    async request(input) {
      return {
        kind: "ran", cardId: "D-778", argv: input.argv, launched: true, retire: "retired",
        result: { kind: "plan-check", target: "staging01", status: "completed", stdout: "DONE\n" },
      };
    },
    cancel() {}, current: () => null,
  };
  const mismatch = await createPlanWorkflow(wrongTarget, { sources: SOURCES }).run(INPUT);
  assert.equal(mismatch.kind, "blocked");
  if (mismatch.kind === "blocked") assert.equal(mismatch.reason, "unexpected");
});

test("runner stops map to fixed sanitized workflow messages", async () => {
  const cases: { exec: FakeScript; reason: string; match?: RegExp }[] = [
    { exec: { code: 3, stdout: "STOP: staging-index-guard\n" }, reason: "guard-failed", match: /index guard failed/ },
    { exec: { code: 5, stdout: "STOP: prod-analyze-refused\n" }, reason: "analyze-refused", match: /estimates only/ },
    { exec: { code: 6, stdout: "STOP: not-read-only\n" }, reason: "not-read-only" },
    { exec: { code: 4, stdout: "STOP: statement-failed sqlstate=57014\n" }, reason: "statement-failed", match: /SQLSTATE 57014/ },
    { exec: { code: 2, stdout: "STOP: connect-failed\n" }, reason: "connect-failed" },
    { exec: { code: 7, stdout: "STOP: runner-failed\n" }, reason: "runner-failed" },
    { exec: { code: 1, stdout: "", stderr: "token=raw-secret" }, reason: "failed" },
  ];
  for (const item of cases) {
    const h = gatedWorkflow({ transport: fakeTransport({ exec: item.exec }) });
    const target = item.reason === "guard-failed" ? "staging01" : "prod01";
    const result = await h.workflow.run({ ...INPUT, target });
    assert.equal(result.kind, "blocked", item.reason);
    if (result.kind !== "blocked") continue;
    assert.equal(result.reason, item.reason);
    if (item.match) assert.match(result.message, item.match);
    assert.doesNotMatch(result.message, /secret/);
  }
});

test("the fence adapts to backtick runs and labels the payload untrusted", () => {
  const fenced = fencePlanOutput("prod01", "plan ``` inner ```` text\nDONE");
  assert.match(fenced, /`````text\n/);
  assert.match(fenced, /untrusted database output/);
  assert.match(fenced, /Confirm the identity block matches prod01/);
  assert.ok(fenced.endsWith("`````"));
});

// ---------------------------------------------------------------------------
// Registration, gate dispatch and guards
// ---------------------------------------------------------------------------

type Handler = (...args: any[]) => any;
function host() {
  const handlers: Record<string, Handler[]> = {};
  const tools: ToolDefinition[] = [];
  const active = new Set<string>();
  const pi = {
    on(event: string, handler: Handler) {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(handler);
      return () => {};
    },
    registerTool(tool: ToolDefinition) { tools.push(tool); active.add(tool.name); },
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active.clear();
      for (const name of names) active.add(name);
    },
  } as ExtensionApi;
  return { pi, tools, active, call: (event: string, ...args: unknown[]) => handlers[event]?.map((handler) => handler(...args)).find((v) => v !== undefined) };
}

const inertOps = {
  vectors: { check: [], login: [], read: { pods: [], deployments: [] } },
  check: async () => { throw new Error("unexpected cluster check"); },
  runApproved: async () => { throw new Error("unexpected cluster command"); },
  classify: () => ({ kind: "not-fixed" }),
} as Operations;

function clearSubagentEnv(): () => void {
  const saved = process.env.PI_SUBAGENT;
  delete process.env.PI_SUBAGENT;
  return () => {
    if (saved === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = saved;
  };
}

test("owner TUI registers the model-only sequential plan tool with the exact schema", async () => {
  const restore = clearSubagentEnv();
  try {
    const h = gatedWorkflow();
    const p = host();
    registerProdKubeGuard(p.pi, { operations: inertOps, gate: h.gate, planSources: SOURCES });
    for (const mode of ["json", "print", "rpc"]) p.call("session_start", {}, { mode, hasUI: true });
    assert.equal(p.tools.length, 0);
    p.call("session_start", {}, { mode: "tui", hasUI: false });
    assert.equal(p.tools.some((t) => t.name === PLAN_TOOL_NAME), false);
    p.call("session_start", {}, { mode: "tui", hasUI: true });
    p.call("session_start", {}, { mode: "tui", hasUI: true });
    const tool = p.tools.find((t) => t.name === PLAN_TOOL_NAME)!;
    assert.ok(tool);
    assert.equal(p.tools.filter((t) => t.name === PLAN_TOOL_NAME).length, 1);
    assert.equal(tool.exposure, "model-only");
    assert.equal(tool.executionMode, "sequential");
    const params = tool.parameters as any;
    assert.equal(params.additionalProperties, false);
    assert.deepEqual(params.required, ["target", "largeFirm", "smallFirm"]);
    assert.deepEqual(params.properties.target.enum, ["prod01", "staging01"]);
    assert.equal(params.properties.largeFirm.type, "integer");
    assert.equal(params.properties.largeFirm.maximum, FIRM_ID_MAX);
    assert.equal(params.properties.smallFirm.minimum, 1);
    assert.ok(tool.promptGuidelines?.every((line) => line.includes("ecfx_plan_check")));

    const invoke = (args: any, ctx = { mode: "tui", hasUI: true }) => tool.execute("id", args, undefined, undefined, ctx);
    for (const bad of [
      {},
      { target: "prod01", largeFirm: 28 },
      { target: "dev01", largeFirm: 28, smallFirm: 7 },
      { target: "prod01", largeFirm: 28, smallFirm: 7, sql: "SELECT 1" },
      { target: "prod01", largeFirm: 28, smallFirm: 7, pod: "ecfx-admin-evil" },
      { target: "prod01", largeFirm: "28", smallFirm: 7 },
      { target: "prod01", largeFirm: 28.5, smallFirm: 7 },
      { target: "prod01", largeFirm: 0, smallFirm: 7 },
      { target: "prod01", largeFirm: FIRM_ID_MAX + 1, smallFirm: 7 },
    ]) {
      assert.equal((await invoke(bad)).isError, true, JSON.stringify(bad));
    }
    for (const ctx of [{ mode: "json", hasUI: true }, { mode: "rpc", hasUI: true }, { mode: "tui", hasUI: false }]) {
      assert.equal((await invoke({ target: "prod01", largeFirm: 28, smallFirm: 7 }, ctx)).isError, true);
    }
    assert.equal(h.cards.length, 0);
    assert.equal(h.specs.length, 0);

    const ok = await invoke({ target: "prod01", largeFirm: 28, smallFirm: 7 });
    assert.equal(ok.isError, undefined);
    assert.equal((ok.details as any).kind, "plans");
    assert.match(ok.content[0].text, /ECFX-20203 prod01 plan check completed/);
    assert.equal(h.specs.length, 2);

    p.call("session_start", {}, { mode: "json", hasUI: false });
    assert.equal(p.active.has(PLAN_TOOL_NAME), false);
    process.env.PI_SUBAGENT = "1";
    assert.equal((await invoke({ target: "prod01", largeFirm: 28, smallFirm: 7 })).isError, true);
  } finally {
    restore();
  }
});

test("tool_call blocks nested and non-owner plan calls; the child guard blocks the tool name", () => {
  const restore = clearSubagentEnv();
  try {
    const h = gatedWorkflow();
    const p = host();
    registerProdKubeGuard(p.pi, { operations: inertOps, gate: h.gate, planSources: SOURCES });
    p.call("session_start", {}, { mode: "tui", hasUI: true });
    const event = { toolName: PLAN_TOOL_NAME, input: { target: "prod01", largeFirm: 28, smallFirm: 7 } };
    assert.equal(p.call("tool_call", event, { mode: "tui", hasUI: true }), undefined);
    assert.equal(p.call("tool_call", { ...event, parentToolCallId: "codemode/1" }, { mode: "tui", hasUI: true }).block, true);
    assert.equal(p.call("tool_call", event, { mode: "json", hasUI: true }).block, true);
    assert.equal(p.call("tool_call", event, { mode: "tui", hasUI: false }).block, true);
    assert.equal(h.cards.length, 0);

    const child = host();
    childGuard(child.pi);
    assert.equal(child.tools.length, 0);
    assert.equal(child.call("tool_call", event, { mode: "json" }).reason, CHILD_BLOCK_MESSAGE);
    // Shell permissions are unchanged: the one permitted exec shape still passes.
    assert.equal(child.call("tool_call", { toolName: "bash", input: { command: "git status" } }, { mode: "json" }), undefined);
    assert.equal(child.call("tool_call", {
      toolName: "bash",
      input: { command: "kubectl --context prod01 -n duploservices-prod01 exec -i ecfx-admin-0 -- env PYTHONPATH=/app python - < ./read.py" },
    }, { mode: "json" }), undefined);
    assert.equal(child.call("tool_call", { toolName: "bash", input: { command: "kubectl --context staging01 get pods" } }, { mode: "json" }).block, true);
  } finally {
    restore();
  }
});

test("session lifecycle aborts a pending plan check and a pending card keeps the deck read-only", async () => {
  for (const event of ["session_shutdown", "session_before_switch", "session_before_fork"]) {
    const h = gatedWorkflow({ wait: () => new Promise(() => {}) });
    const p = host();
    const registration = registerProdKubeGuard(p.pi, { operations: inertOps, gate: h.gate, planSources: SOURCES });
    const pending = registration.planWorkflow.run(INPUT);
    await waitFor(() => h.cards.length === 1);
    p.call(event);
    const result = await pending;
    assert.equal(result.kind, "blocked");
    assert.equal(h.specs.length, 0);
    assert.equal(h.retired.length, 1);
  }

  const restore = clearSubagentEnv();
  try {
    const h = gatedWorkflow({ wait: () => new Promise(() => {}) });
    const p = host();
    const registration = registerProdKubeGuard(p.pi, { operations: inertOps, gate: h.gate, planSources: SOURCES });
    const pending = registration.planWorkflow.run(INPUT);
    await waitFor(() => h.cards.length === 1);
    const call = (command: string) => p.call("tool_call", { toolName: "bash", input: { command } }, { mode: "tui", hasUI: true });
    assert.equal(call("decide answer D-1 1").block, true);
    assert.equal(call("git status"), undefined);
    registration.planWorkflow.cancel();
    await pending;
  } finally {
    restore();
  }
});

test("gate wiring dispatches plan vectors to the plan runner without touching read or login runners", async () => {
  const restore = clearSubagentEnv();
  try {
    const planCalls: string[][] = [];
    const planRunner = {
      async runApproved(argv: readonly string[]): Promise<PlanRunOutcome> {
        planCalls.push([...argv]);
        return { kind: "plan-check", target: "prod01", status: "completed", stdout: "DONE\n" };
      },
    };
    const loginFake = createLoginRunner({ home: "/trusted/home", tmp: "/trusted/tmp" }, {
      spawn: () => ({ exited: Promise.resolve({ code: 0, signal: null }), kill() {} }),
    });
    const oldCalls: string[][] = [];
    const operations: Operations = {
      ...inertOps,
      async runApproved(argv) { oldCalls.push([...argv]); return { kind: "refused", reason: "not-fixed-argv" }; },
    };
    const deck: DecideAdapter = {
      async fileCard() { return { id: `D-${++nextId}` }; },
      async wait(cardId) { return { cardId, code: 0, signal: null, stdout: GOOD }; },
      async retire() {},
    };
    const gate = createGuardGate(operations, loginFake, deck, planRunner);
    const vector = vectorFor(INPUT);
    const outcome = await gate.request({ argv: vector, ttlMs: 1_000 });
    assert.equal(outcome.kind, "ran");
    assert.deepEqual(planCalls, [[...vector]]);
    assert.deepEqual(oldCalls, []);

    const readVector = ["/trusted/bin/prod-kube-preflight", "login", "prod01"];
    await gate.request({ argv: readVector, ttlMs: 1_000 });
    assert.deepEqual(oldCalls, [readVector]);
    assert.equal(planCalls.length, 1);

    // Without a plan runner the shared gate still refuses plan vectors safely.
    const bare = createGuardGate(operations, loginFake, deck);
    const refused = await bare.request({ argv: vector, ttlMs: 1_000 });
    assert.equal(refused.kind, "ran");
    if (refused.kind === "ran") assert.equal(refused.result, null);
  } finally {
    restore();
  }
});

test("the card note stays within the gate's printable-ASCII bound", () => {
  const h = gatedWorkflow();
  return h.workflow.run(INPUT).then((result) => {
    assert.equal(result.kind, "plans");
    const card = h.cards[0];
    const noteLine = card.context.split("\n").find((line) => line.startsWith("Option 1 discovers"));
    assert.ok(noteLine);
    assert.ok(noteLine.length <= 256);
    assert.match(noteLine, /^[\x20-\x7e]+$/);
  });
});