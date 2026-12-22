// Owner-side D-1712 production read and separate standalone Duplo sign-in tools.
// Each is registered only in the owner TUI and rechecks context at execution. The
// read workflow and its permissions remain independent of standalone sign-in.
//
// The tool_call guard only recognizes the known `bash`/`bg_start` command forms that
// guard.ts classifies, plus a defensive block of this tool outside the owner TUI. It is
// not a shell parser and not a sandbox; nested shells, other tools, MCP servers, and
// codemode are outside what this hook can promise.

import {
  ApprovalError,
  createApprovalGate,
  isReviewScript,
  MAX_REVIEW_SCRIPT_BYTES,
  type ApprovalGate,
  type Card,
  type CardRef,
  type WaitResult,
} from "./approval.ts";
import { resolveProdKubeConfig } from "./config.ts";
import { createDecideAdapter, type DecideAdapter } from "./deck.ts";
import {
  createDevRunner, createDevWorkflow, createNodeDevSpawn, DEV_EXEC_TOOL_NAME, DEV_SCRIPT_INDEX, isReadonlyApprovalVector,
  matchDevVector, type DevRunnerResult,
} from "./dev-exec.ts";
import {
  createLoginRunner,
  createLoginWorkflow,
  DUPLO_LOGIN_TOOL_NAME,
  isDuploTarget,
  matchLoginVector,
  nodeLoginSpawn,
} from "./duplo-login.ts";
import { blockReason } from "./guard.ts";
import type { ExtensionApi, HostContext, ToolDefinition, ToolResult } from "./host.ts";
import {
  createIndexRunner,
  createIndexWorkflow,
  INDEX_ACTIONS,
  INDEX_BUILD_TOOL_NAME,
  INDEX_TARGETS,
  isIndexAction,
  loadIndexRunner,
  matchIndexVector,
  PROD_INDEX_BUILD_TOOL_NAME,
  PROD_INDEX_TARGET,
  type IndexAction,
  type IndexRunnerResult,
  type IndexTargetConfig,
  type IndexWorkflow,
} from "./index-build.ts";
import {
  createPlanRunner,
  createPlanWorkflow,
  isFirmId,
  isPlanTarget,
  loadPlanSources,
  matchPlanVector,
  nodePlanSpawn,
  PLAN_TOOL_NAME,
  type PlanInput,
  type PlanRunnerResult,
  type PlanSources,
  type PlanWorkflow,
} from "./plan-check.ts";
import {
  createOperations,
  nodeSpawn as nodeOperationSpawn,
  type ApprovedOutcome,
  type Operations,
} from "./operations.ts";
import {
  createWorkflow,
  isReadResource,
  PROD_TOOL_NAME,
  RESOURCES,
  type ProdKubeWorkflow,
  type WorkflowResult,
} from "./workflow.ts";

const OWNER_ONLY_MESSAGE =
  "Refused: this production read tool is available only in the owner interactive session. No production command ran.";
const BAD_RESOURCE_MESSAGE =
  "Refused: the production read resource must be exactly pods or deployments. No command ran.";
const INTERNAL_MESSAGE =
  "Stopped: the production read workflow failed unexpectedly. No further result is returned; check the deck before trying again.";
const LOGIN_OWNER_MESSAGE =
  "Refused: Duplo sign-in is available only to the owner interactive model. Nothing ran.";
const PLAN_OWNER_MESSAGE =
  "Refused: the ECFX-20203 plan check is available only to the owner interactive model. Nothing ran.";
const INDEX_OWNER_MESSAGE =
  "Refused: the staging01 index build is available only to the owner interactive model. Nothing ran.";
const PROD_INDEX_OWNER_MESSAGE =
  "Refused: the prod01 index build is available only to the owner interactive model. Nothing ran.";
const DEV_OWNER_MESSAGE =
  "Refused: dev01 exec is available only to the owner interactive model. Nothing ran.";

// This is the JSON Schema shape TypeBox emits for an exact two-value enum; Pi validates
// any JSON Schema from the tool definition.
const toolParameters = {
  type: "object",
  additionalProperties: false,
  required: ["resource"],
  properties: {
    resource: {
      type: "string",
      enum: ["pods", "deployments"],
      description: "Exact fixed resource to read: pods or deployments.",
    },
  },
} as const;

export type ProdKubeGuardDeps = {
  readonly operations: Operations;
  readonly gate: ApprovalGate;
  /** Test seam; defaults to APPROVAL_TTL_MS. */
  readonly ttlMs?: number;
  /** Test seam; defaults to the pinned repo copies of the reviewed SQL package. */
  readonly planSources?: PlanSources;
  /** Test seam; defaults to the pinned index-build/runner.py. */
  readonly indexRunnerText?: string;
  /** Direct runner used by session-approved read-only dev01 scripts without a new card. */
  readonly devRunner?: { runApproved(argv: readonly string[], signal: AbortSignal): Promise<DevRunnerResult> };
};

export type ProdKubeGuardRegistration = {
  readonly workflow: ProdKubeWorkflow;
  readonly loginWorkflow: ReturnType<typeof createLoginWorkflow>;
  readonly planWorkflow: PlanWorkflow;
  readonly indexWorkflow: IndexWorkflow;
  readonly prodIndexWorkflow: IndexWorkflow;
  readonly devWorkflow: ReturnType<typeof createDevWorkflow>;
};

/** Route a prod01 vector to the prod runner; every other frozen target stays staging. */
export function createIndexDispatch(
  staging: { runApproved(argv: readonly string[], signal: AbortSignal): Promise<IndexRunnerResult> },
  prod: { runApproved(argv: readonly string[], signal: AbortSignal): Promise<IndexRunnerResult> },
): { runApproved(argv: readonly string[], signal: AbortSignal): Promise<IndexRunnerResult> } {
  return {
    runApproved: (argv, signal) =>
      argv[1] === PROD_INDEX_TARGET
        ? prod.runApproved(argv, signal)
        : staging.runApproved(argv, signal),
  };
}

/** Wire the real, inert adapters. Importing this module still starts nothing. */
export function realDeps(): ProdKubeGuardDeps {
  const config = resolveProdKubeConfig();
  const operations = createOperations(config.commands, { spawn: nodeOperationSpawn });
  const loginRunner = createLoginRunner(
    { home: config.commands.env.HOME, tmp: config.commands.env.TMPDIR },
    { spawn: nodeLoginSpawn },
  );
  const deck = createDecideAdapter({ decideBin: config.decidePath });
  const planSources = loadPlanSources();
  const planRunner = createPlanRunner(config.commands, { spawn: nodePlanSpawn, sources: planSources });
  const indexRunnerText = loadIndexRunner();
  const stagingIndexRunner = createIndexRunner(config.commands, INDEX_TARGETS.staging01, { spawn: nodePlanSpawn, runner: indexRunnerText });
  const prodIndexRunner = createIndexRunner(config.commands, INDEX_TARGETS.prod01, { spawn: nodePlanSpawn, runner: indexRunnerText });
  const indexRunner = createIndexDispatch(stagingIndexRunner, prodIndexRunner);
  const devRunner = createDevRunner(config.commands, { spawn: createNodeDevSpawn() });
  return {
    operations,
    gate: createGuardGate(operations, loginRunner, deck, planRunner, indexRunner, devRunner),
    planSources,
    indexRunnerText,
    devRunner,
  };
}

/** Share one approval gate while preserving the original read command dispatch. */
export function createGuardGate(
  operations: Operations,
  loginRunner: ReturnType<typeof createLoginRunner>,
  deck: DecideAdapter,
  planRunner?: { runApproved(argv: readonly string[], signal: AbortSignal): Promise<PlanRunnerResult> },
  indexRunner?: { runApproved(argv: readonly string[], signal: AbortSignal): Promise<IndexRunnerResult> },
  devRunner?: { runApproved(argv: readonly string[], signal: AbortSignal): Promise<DevRunnerResult> },
): ApprovalGate {
  const gate = createApprovalGate({
    now: () => Date.now(),
    fileCard: (card: Card, signal: AbortSignal): Promise<CardRef> =>
      deck.fileCard(card, signal),
    wait: async (cardId: string, signal: AbortSignal): Promise<WaitResult> => {
      const result = await deck.wait(cardId, signal);
      return { cardId: result.cardId, code: result.code, stdout: result.stdout };
    },
    retire: (cardId: string, reason: string): Promise<void> =>
      deck.retire(cardId, reason),
    run: (argv: readonly string[], signal: AbortSignal): Promise<unknown> => {
      if (matchLoginVector(argv)) return loginRunner.runApproved(argv, signal);
      if (matchPlanVector(argv)) return planRunner?.runApproved(argv, signal) ?? Promise.resolve(null);
      if (matchIndexVector(argv)) return indexRunner?.runApproved(argv, signal) ?? Promise.resolve(null);
      if (matchDevVector(argv)) return devRunner?.runApproved(argv, signal) ?? Promise.resolve(null);
      return operations.runApproved(argv, signal) as Promise<ApprovedOutcome>;
    },
  });
  return Object.freeze({
    request(input, options) {
      // Dev exec scripts can never be reached via the ordinary JSON-only card path.
      if (matchDevVector(input?.argv) && !isReadonlyApprovalVector(input?.argv) && input.verbatimScriptIndex !== DEV_SCRIPT_INDEX) {
        throw new ApprovalError("bad-script", "dev01 requires a verbatim script card");
      }
      return gate.request(input, options);
    },
    cancel: gate.cancel,
    current: gate.current,
  });
}

function isOwnerTui(ctx: HostContext | null | undefined): boolean {
  return process.env.PI_SUBAGENT !== "1" && ctx?.mode === "tui";
}

/**
 * Register the owner extension. Exported with injected dependencies so integration
 * tests can exercise the same handlers without a spawn, deck, cluster, or credential.
 */
export function registerProdKubeGuard(
  pi: ExtensionApi,
  deps: ProdKubeGuardDeps,
): ProdKubeGuardRegistration {
  const workflow = createWorkflow({
    operations: deps.operations,
    gate: deps.gate,
    ttlMs: deps.ttlMs,
  });
  const loginWorkflow = createLoginWorkflow(deps.gate, deps.ttlMs);
  const devWorkflow = createDevWorkflow(deps.gate, {
    isSignedIn: loginWorkflow.hasDevSignIn,
    ttlMs: deps.ttlMs,
    runApproved: deps.devRunner?.runApproved,
  });
  const planWorkflow = createPlanWorkflow(deps.gate, {
    sources: deps.planSources ?? loadPlanSources(),
    ttlMs: deps.ttlMs,
  });
  const indexRunnerText = deps.indexRunnerText ?? loadIndexRunner();
  const indexWorkflow = createIndexWorkflow(deps.gate, INDEX_TARGETS.staging01, {
    runner: indexRunnerText,
    ttlMs: deps.ttlMs,
    operations: deps.operations,
  });
  const prodIndexWorkflow = createIndexWorkflow(deps.gate, INDEX_TARGETS.prod01, {
    runner: indexRunnerText,
    ttlMs: deps.ttlMs,
    operations: deps.operations,
  });
  let toolRegistered = false;
  let loginRegistered = false;
  let planRegistered = false;
  let indexRegistered = false;
  let prodIndexRegistered = false;
  let devRegistered = false;

  const productionCardPending = (): boolean => {
    try {
      return deps.gate.current() !== null;
    } catch {
      // If the pending-card state is unknown, keep model shells out of the queue.
      return true;
    }
  };

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === DEV_EXEC_TOOL_NAME) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true || event.parentToolCallId !== undefined) {
        return { block: true, reason: DEV_OWNER_MESSAGE };
      }
      return;
    }
    if (event.toolName === DUPLO_LOGIN_TOOL_NAME) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true || event.parentToolCallId !== undefined) {
        return { block: true, reason: LOGIN_OWNER_MESSAGE };
      }
      return;
    }
    if (event.toolName === PLAN_TOOL_NAME) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true || event.parentToolCallId !== undefined) {
        return { block: true, reason: PLAN_OWNER_MESSAGE };
      }
      return;
    }
    if (event.toolName === INDEX_BUILD_TOOL_NAME) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true || event.parentToolCallId !== undefined) {
        return { block: true, reason: INDEX_OWNER_MESSAGE };
      }
      return;
    }
    if (event.toolName === PROD_INDEX_BUILD_TOOL_NAME) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true || event.parentToolCallId !== undefined) {
        return { block: true, reason: PROD_INDEX_OWNER_MESSAGE };
      }
      return;
    }
    if (event.toolName === PROD_TOOL_NAME) {
      if (!isOwnerTui(ctx)) return { block: true, reason: OWNER_ONLY_MESSAGE };
      return;
    }
    const reason = blockReason(
      event.toolName,
      event.input as Record<string, unknown>,
      { productionCardPending },
    );
    if (reason) return { block: true, reason };
  });

  pi.on("session_start", (_event, ctx) => {
    if (isOwnerTui(ctx)) {
      if (toolRegistered) return;
      toolRegistered = true;
      pi.registerTool({
        name: PROD_TOOL_NAME,
        label: "Production Kubernetes read",
        description:
          "Read the fixed prod01 context's pods or deployments through the production guard. It accepts only the exact resource enum, runs a dry preflight check, stages separate deck cards for any required login and for the read, and returns only a successful read's rows fenced as untrusted data. Owner interactive session only.",
        promptSnippet:
          "Read prod01 pods or deployments through the fixed approval workflow",
        promptGuidelines: [
          "Use prod_kube_read when the user asks for a prod01 pod or deployment list; it accepts only resource pods or deployments and no argv.",
          "If prod_kube_read returns a blocked or cancelled result, stop that request and do not retry the same read through bash or another tool.",
        ],
        parameters: toolParameters,
        exposure: "model-only",
        executionMode: "sequential",
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          if (!isOwnerTui(ctx)) {
            return blockedToolResult(OWNER_ONLY_MESSAGE, "owner-only");
          }
          const resource = typeof params === "object" && params !== null
            ? params.resource
            : undefined;
          if (!isReadResource(resource)) {
            return blockedToolResult(BAD_RESOURCE_MESSAGE, "bad-resource");
          }

          let result: WorkflowResult;
          try {
            result = await workflow.run(resource, { signal });
          } catch {
            return blockedToolResult(INTERNAL_MESSAGE, "internal-error");
          }
          if (result.kind === "read") {
            return {
              content: [{ type: "text" as const, text: result.content }],
              details: {
                kind: "read" as const,
                resource: result.resource,
                cardId: result.cardId,
              },
            };
          }
          return blockedToolResult(result.message, result.reason);
        },
      });
      return;
    }

    // A non-owner session must not keep an owner-registered tool active.
    const getActive = pi.getActiveTools?.bind(pi);
    const setActive = pi.setActiveTools?.bind(pi);
    if (getActive && setActive) {
      const active = getActive();
      if (active.includes(PROD_TOOL_NAME) || active.includes(DUPLO_LOGIN_TOOL_NAME) || active.includes(PLAN_TOOL_NAME) || active.includes(INDEX_BUILD_TOOL_NAME) || active.includes(PROD_INDEX_BUILD_TOOL_NAME) || active.includes(DEV_EXEC_TOOL_NAME)) {
        setActive(active.filter((name) => name !== PROD_TOOL_NAME && name !== DUPLO_LOGIN_TOOL_NAME && name !== PLAN_TOOL_NAME && name !== INDEX_BUILD_TOOL_NAME && name !== PROD_INDEX_BUILD_TOOL_NAME && name !== DEV_EXEC_TOOL_NAME));
      }
    }
  });

  pi.on("session_start", (_event, ctx) => {
    if (isOwnerTui(ctx) && ctx.hasUI === true) {
      if (!loginRegistered) {
        loginRegistered = true;
        pi.registerTool(loginTool(loginWorkflow));
      }
      if (!planRegistered) {
        planRegistered = true;
        pi.registerTool(planTool(planWorkflow));
      }
      if (!indexRegistered) {
        indexRegistered = true;
        pi.registerTool(indexTool(indexWorkflow, INDEX_TARGETS.staging01));
      }
      if (!prodIndexRegistered) {
        prodIndexRegistered = true;
        pi.registerTool(indexTool(prodIndexWorkflow, INDEX_TARGETS.prod01));
      }
      if (!devRegistered) {
        devRegistered = true;
        pi.registerTool(devTool(devWorkflow));
      }
    } else {
      const active = pi.getActiveTools?.();
      if (active?.includes(DUPLO_LOGIN_TOOL_NAME) || active?.includes(PLAN_TOOL_NAME) || active?.includes(INDEX_BUILD_TOOL_NAME) || active?.includes(PROD_INDEX_BUILD_TOOL_NAME) || active?.includes(DEV_EXEC_TOOL_NAME)) {
        pi.setActiveTools?.(active.filter((name) => name !== DUPLO_LOGIN_TOOL_NAME && name !== PLAN_TOOL_NAME && name !== INDEX_BUILD_TOOL_NAME && name !== PROD_INDEX_BUILD_TOOL_NAME && name !== DEV_EXEC_TOOL_NAME));
      }
    }
  });

  pi.on("session_shutdown", () => {
    workflow.cancel("cancelled");
    loginWorkflow.cancel("cancelled");
    planWorkflow.cancel("cancelled");
    indexWorkflow.cancel("cancelled");
    prodIndexWorkflow.cancel("cancelled");
    devWorkflow.cancel("cancelled");
    devWorkflow.forgetReadOnlyApproval();
    loginWorkflow.forgetDevSignIn();
    prodIndexWorkflow.forgetIdentity();
  });
  pi.on("session_before_switch", () => {
    workflow.cancel("switched");
    loginWorkflow.cancel("switched");
    planWorkflow.cancel("switched");
    indexWorkflow.cancel("switched");
    prodIndexWorkflow.cancel("switched");
    devWorkflow.cancel("switched");
    devWorkflow.forgetReadOnlyApproval();
    loginWorkflow.forgetDevSignIn();
    prodIndexWorkflow.forgetIdentity();
  });
  pi.on("session_before_fork", () => {
    workflow.cancel("switched");
    loginWorkflow.cancel("switched");
    planWorkflow.cancel("switched");
    indexWorkflow.cancel("switched");
    prodIndexWorkflow.cancel("switched");
    devWorkflow.cancel("switched");
    devWorkflow.forgetReadOnlyApproval();
    loginWorkflow.forgetDevSignIn();
    prodIndexWorkflow.forgetIdentity();
  });

  return { workflow, loginWorkflow, planWorkflow, indexWorkflow, prodIndexWorkflow, devWorkflow };
}

function loginTool(loginWorkflow: ReturnType<typeof createLoginWorkflow>): ToolDefinition {
  return {
    name: DUPLO_LOGIN_TOOL_NAME,
    label: "Duplo browser sign-in",
    description: "Start a standalone Duplo browser sign-in for exactly prod01, staging01 or dev01, after a separate target-specific Decisions approval. No cluster or database read. Owner interactive TUI only.",
    promptSnippet: "Request approved standalone Duplo sign-in for prod01, staging01 or dev01",
    promptGuidelines: [
      "Use duplo_login for a requested prod01, staging01 or dev01 sign-in; it files its own exact-target approval card. dev01_exec requires a successful dev01 sign-in in this session.",
      "If duplo_login is denied, cancelled, times out or fails, stop and do not retry through bash, a child or another tool.",
    ],
    parameters: {
      type: "object", additionalProperties: false, required: ["target"],
      properties: { target: { type: "string", enum: ["prod01", "staging01", "dev01"] } },
    },
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true) {
        return blockedToolResult(LOGIN_OWNER_MESSAGE, "owner-only");
      }
      if (!params || typeof params !== "object" || Array.isArray(params) ||
          Object.keys(params).length !== 1 || !Object.hasOwn(params, "target") || !isDuploTarget(params.target)) {
        return blockedToolResult("Refused: target must be exactly prod01, staging01 or dev01, with no other arguments. Nothing ran.", "bad-target");
      }
      const result = await loginWorkflow.run(params.target, signal);
      if (result.kind === "blocked") return blockedToolResult(result.message, result.reason);
      return {
        content: [{ type: "text", text: result.message }],
        details: { kind: result.kind, target: result.target, cardId: result.cardId },
      };
    },
  };
}

function devTool(workflow: ReturnType<typeof createDevWorkflow>): ToolDefinition {
  return {
    name: DEV_EXEC_TOOL_NAME,
    label: "Approved dev01 Python exec",
    description: `Run an exact agent-proposed Python script on dev01 only, after a successful dev01 duplo_login in this session. Write scripts get a Decisions card showing the full script and SHA-256. For read-only scripts pass readOnly: true: the first such call asks once per session to allow read-only dev01 scripts, then later readOnly calls (including retries with small fixes) run without another card, with PGOPTIONS default_transaction_read_only=on. Only fully captured successful output returns, fenced as untrusted; recognizable credential patterns, stderr and failures are suppressed. Script limit: ${MAX_REVIEW_SCRIPT_BYTES} UTF-8 bytes. Owner interactive TUI only.`,
    promptSnippet: "Request approval to run an exact Python script on dev01",
    promptGuidelines: [
      "Use dev01_exec only for requested dev01 work; provide the complete Python script. Set readOnly: true only for scripts that do not write; the first readOnly call asks once for the session and later readOnly scripts and retries run without another card. Write scripts leave readOnly false and get their own review card.",
      "If a write dev01_exec card is denied, cancelled, times out or fails, stop and do not retry through bash, a child or another tool; do not print credentials.",
    ],
    parameters: {
      type: "object", additionalProperties: false, required: ["script"],
      properties: {
        script: { type: "string", description: "Exact Python source for the owner's review; no target or other arguments." },
        readOnly: { type: "boolean", description: "True only for scripts that do not write. The first true call asks once per session; later readOnly calls run without another card in a read-only PostgreSQL session." },
      },
    },
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true) return blockedToolResult(DEV_OWNER_MESSAGE, "owner-only");
      if (!params || typeof params !== "object" || Array.isArray(params) ||
          Object.keys(params).length < 1 || Object.keys(params).length > 2 ||
          Object.keys(params).some((key) => key !== "script" && key !== "readOnly") ||
          !Object.hasOwn(params, "script") || !isReviewScript(params.script) ||
          (Object.hasOwn(params, "readOnly") && typeof params.readOnly !== "boolean")) {
        return blockedToolResult("Refused: provide exactly one non-empty, display-safe Python script within the size limit, with an optional boolean readOnly. Nothing ran.", "bad-input");
      }
      const readOnly = Object.hasOwn(params, "readOnly") && params.readOnly === true;
      const result = await workflow.run(params.script, signal, { readOnly });
      if (result.kind === "blocked") return blockedToolResult(result.message, result.reason);
      return { content: [{ type: "text", text: result.content }], details: { kind: "dev01-exec", cardId: result.cardId, readOnly } };
    },
  };
}

function blockedToolResult(text: string, reason: string): ToolResult {
  return {
    content: [{ type: "text", text }],
    details: { kind: "blocked", reason },
    isError: true,
  };
}

function planTool(planWorkflow: PlanWorkflow): ToolDefinition {
  return {
    name: PLAN_TOOL_NAME,
    label: "ECFX-20203 dashboard plan check",
    description:
      "Capture the reviewed ECFX-20203 dashboard EXPLAIN plans on exactly prod01 (estimates only) or staging01 (ANALYZE only after the V1100 index guard passes), through a per-target Decisions approval that binds the firms, pinned windows and exact query digests. Trusted extension code discovers a running ecfx-admin pod and execs the pinned read-only python-stdin script; read-only transaction, rollback, 30s statement and 2s lock budgets. Returns server identity plus fenced untrusted plans. Owner interactive TUI only.",
    promptSnippet: "Run the approval-gated ECFX-20203 plan check for prod01 or staging01",
    promptGuidelines: [
      "Use ecfx_plan_check only for a requested ECFX-20203 plan capture; it accepts target prod01 or staging01 plus verified integer largeFirm and smallFirm, and files its own exact-target approval card.",
      "If ecfx_plan_check is denied, cancelled, times out or fails, stop and do not retry through bash, a child or another tool; confirm the returned identity block matches the target before comparing plans.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["target", "largeFirm", "smallFirm"],
      properties: {
        target: {
          type: "string",
          enum: ["prod01", "staging01"],
          description: "Exact target environment: prod01 (estimates only) or staging01 (ANALYZE after the index guard).",
        },
        largeFirm: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
          description: "Verified largest firm ID (positive integer; never discovered by scanning).",
        },
        smallFirm: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
          description: "Verified small firm ID (positive integer; never discovered by scanning).",
        },
      },
    },
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true) {
        return blockedToolResult(PLAN_OWNER_MESSAGE, "owner-only");
      }
      if (!params || typeof params !== "object" || Array.isArray(params) ||
          Object.keys(params).length !== 3 ||
          !Object.hasOwn(params, "target") || !Object.hasOwn(params, "largeFirm") || !Object.hasOwn(params, "smallFirm") ||
          !isPlanTarget(params.target) || !isFirmId(params.largeFirm) || !isFirmId(params.smallFirm)) {
        return blockedToolResult(
          "Refused: target must be exactly prod01 or staging01 and both firm ids must be positive integers, with no other arguments. Nothing ran.",
          "bad-input",
        );
      }
      const input: PlanInput = { target: params.target, largeFirm: params.largeFirm, smallFirm: params.smallFirm };
      const result = await planWorkflow.run(input, signal);
      if (result.kind === "blocked") return blockedToolResult(result.message, result.reason);
      return {
        content: [{ type: "text", text: result.content }],
        details: { kind: "plans", target: result.target, cardId: result.cardId },
      };
    },
  };
}

function indexTool(indexWorkflow: IndexWorkflow, target: IndexTargetConfig): ToolDefinition {
  const isProd = target.target === PROD_INDEX_TARGET;
  const label = isProd ? "prod01 V1100 index build" : "staging01 V1100 index build";
  const ownerMessage = isProd ? PROD_INDEX_OWNER_MESSAGE : INDEX_OWNER_MESSAGE;
  const description = isProd
    ? "Build, roll back or inspect the V1100 private.court_envelope covering indexes on exactly prod01, through a Decisions approval that binds the action, the recorded identity and the pinned runner digest. `inspect` reports identity, table size, index state and replica lag and records the identity; `build` and `rollback` refuse without that recorded inspect, then the runner aborts on an identity mismatch, replica lag above 60s or an unknown lag before running the reviewed DDL. A prod01 login card runs first when the cached sign-in is expired or missing; a stale cached credential stops before any card. Trusted extension code discovers a running ecfx-admin pod and execs the pinned python-stdin runner. Owner interactive TUI only."
    : "Build, roll back or inspect the V1100 private.court_envelope covering indexes on exactly staging01, through a Decisions approval that binds the action and the pinned runner digest. `build` runs the two CREATE INDEX CONCURRENTLY statements from the V1100 header, building, verifying and swapping each index in turn; `rollback` rebuilds the true pre-V1100 narrow indexes and restores them the same way; `inspect` reports identity, table size, index state and replica lag and writes nothing. Trusted extension code discovers a running ecfx-admin pod and execs the pinned python-stdin runner. It cannot address prod01. Owner interactive TUI only.";
  return {
    name: target.toolName,
    label,
    description,
    promptSnippet: isProd
      ? "Inspect, build or roll back the prod01 V1100 covering indexes"
      : "Build, roll back or inspect the staging01 V1100 covering indexes",
    promptGuidelines: isProd
      ? [
          "Use prod_index_build only for a requested prod01 V1100 index action; it accepts action inspect, build or rollback, has no target argument, and files its own approval card after any required prod01 sign-in card.",
          "Run prod_index_build inspect first: build and rollback refuse without a recorded identity from that same session. If denied, cancelled, timed out or failed, stop and do not retry through bash, a child or another tool.",
        ]
      : [
          "Use staging_index_build only for a requested staging01 V1100 index action; it accepts action inspect, build or rollback, has no target argument, and files its own approval card.",
          "If staging_index_build is denied, cancelled, times out or fails, stop and do not retry through bash, a child or another tool; after a build that did not verify, run action inspect before anything else.",
        ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [...INDEX_ACTIONS],
          description: "Exact action: inspect (read-only), build (V1100 indexes), or rollback (restore the narrow indexes).",
        },
      },
    },
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!isOwnerTui(ctx) || ctx.hasUI !== true) {
        return blockedToolResult(ownerMessage, "owner-only");
      }
      if (!params || typeof params !== "object" || Array.isArray(params) ||
          Object.keys(params).length !== 1 || !Object.hasOwn(params, "action") || !isIndexAction(params.action)) {
        return blockedToolResult(
          "Refused: action must be exactly inspect, build or rollback, with no other arguments. Nothing ran.",
          "bad-action",
        );
      }
      const action: IndexAction = params.action;
      const result = await indexWorkflow.run(action, signal);
      if (result.kind === "blocked") return blockedToolResult(result.message, result.reason);
      return {
        content: [{ type: "text", text: result.content }],
        details: { kind: "index-build", target: target.target, action: result.action, cardId: result.cardId },
      };
    },
  };
}

export default function prodKubeGuard(pi: ExtensionApi): void {
  // Subagents load the explicit child guard, never this owner extension.
  if (process.env.PI_SUBAGENT === "1") return;
  registerProdKubeGuard(pi, realDeps());
}

// Keep these values exported for tests and documentation; they are not model input.
export { BAD_RESOURCE_MESSAGE, INTERNAL_MESSAGE, OWNER_ONLY_MESSAGE, RESOURCES };