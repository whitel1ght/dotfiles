// Pure, defensive shell classifier for the D-1712 production guard.
//
// Scope: inspect the command string that an ordinary Pi model reaches through the
// `bash` or `bg_start` tool and refuse a *recognized direct* invocation of:
//   - kubectl for prod01, for a default/ambiguous context, or for any context that is
//     not on the small explicit development allowlist (and every kubectl exec except the
//     one fixed prod01 ecfx-admin python-stdin shape defined below),
//   - the prod-kube-preflight helper,
//   - duplo / duploctl,
//   - `decide`/`decisions` queue mutations while a production approval card is pending.
//
// It is intentionally a best-effort lexical check, not a sandbox. It does not read a
// kubeconfig, run a subprocess, inspect the environment, expand variables, resolve
// aliases/functions, or model arbitrary shell. Nested shells, `eval`, variable-built
// command names, other harnesses, MCP tools and the user's own `!` shell are outside
// this module. The goal is to stop accidental recognized invocations, not to contain a
// determined process.
//
// The one permitted production exec runs `env PYTHONPATH=/app python -` in an ecfx-admin
// pod with a file on stdin. The guard cannot read that file: once the shape is permitted,
// the pod runs whatever python it is handed, with the pod's own credentials, and this
// lexical check cannot tell a read from a write. The read-only assertion lives in the
// script, not here.
//
// Returned refusals are fixed sentences. They never include the command string, an
// argument value, a context name, a path, or anything that could carry a credential.

export type RefusalCode =
  | "kubectl-prod"
  | "kubectl-context"
  | "kubectl-override"
  | "kubectl-exec"
  | "preflight"
  | "duplo"
  | "decide-pending";

export type Refusal = {
  readonly code: RefusalCode;
  readonly message: string;
};

export type GuardOptions = {
  /**
   * Whether a production approval card is currently pending. A callback is evaluated
   * only when a decide/decisions mutation is recognized; a throwing callback fails
   * closed for that mutation. No other command consults this.
   */
  readonly productionCardPending?: boolean | (() => boolean);
};

/** The only kubectl contexts this classifier permits from a model-owned shell. */
export const ALLOWED_KUBECTL_CONTEXTS: readonly string[] = Object.freeze(["dev01"]);

/** The ordinary Pi model tool surfaces that expose a shell command string. */
export const GUARDED_TOOL_NAMES: readonly string[] = Object.freeze(["bash", "bg_start"]);

/**
 * The one production exec shape permitted from a model shell:
 *
 *   kubectl --context prod01 -n duploservices-prod01 exec -i <ecfx-admin…> --
 *     env PYTHONPATH=/app python - < script.py
 *
 * The trailing file redirect is required. The guard cannot inspect the script, so this
 * permits arbitrary python in that pod with the pod's own credentials.
 */
export const PERMITTED_PROD_EXEC = Object.freeze({
  context: "prod01",
  namespace: "duploservices-prod01",
  podPrefix: "ecfx-admin",
  argv: Object.freeze(["env", "PYTHONPATH=/app", "python", "-"]),
});

const ALLOWED_CONTEXTS = new Set(ALLOWED_KUBECTL_CONTEXTS);
const GUARDED_TOOLS = new Set(GUARDED_TOOL_NAMES);

const MESSAGES: Readonly<Record<RefusalCode, string>> = Object.freeze({
  "kubectl-prod":
    "Blocked: a direct production kubectl call is not allowed from a model shell. Hand the production read to the user; do not retry another way.",
  "kubectl-context":
    "Blocked: kubectl without an explicitly permitted development --context is not allowed from a model shell. Do not look up or guess the current context; hand the production read to the user.",
  "kubectl-override":
    "Blocked: kubectl with a kubeconfig or credential override is not allowed from a model shell.",
  "kubectl-exec":
    "Blocked: kubectl exec is not allowed from a model shell except the one fixed prod01 ecfx-admin python-stdin read. That permitted shape runs whatever python it is handed, with the pod's own credentials, and this lexical guard cannot tell a read from a write.",
  preflight:
    "Blocked: the production preflight helper is run only by the extension's approved path, not from a model shell.",
  duplo: "Blocked: duploctl/duplo is not available from a model shell in this session.",
  "decide-pending":
    "Blocked: the decisions queue is read-only from a model shell while a production approval card is pending. Leave the card to the user and the deck.",
});

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KUBECONFIG_ASSIGNMENT = /^KUBECONFIG=/;

// A deliberately small wrapper set. Options that take a value are skipped only for the
// wrappers below; unknown wrappers are not treated as executing their arguments.
const WRAPPERS = new Set(["sudo", "doas", "command", "exec", "env", "nohup", "time", "nice", "ionice"]);

const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set([
    "-u",
    "--user",
    "-g",
    "--group",
    "-p",
    "--prompt",
    "-C",
    "--close-from",
    "-h",
    "--host",
    "-r",
    "--role",
    "-t",
    "--type",
    "-T",
    "--command-timeout",
    "-U",
    "--other-user",
  ]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  exec: new Set(["-a"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]),
};

// Long kubectl flags whose next token is a value. This is used only to find the
// subcommand; context and override flags are handled explicitly.
const KUBECTL_LONG_VALUE_FLAGS = new Set([
  "--context",
  "--namespace",
  "--kubeconfig",
  "--user",
  "--cluster",
  "--server",
  "--token",
  "--as",
  "--as-group",
  "--request-timeout",
  "--cache-dir",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--username",
  "--password",
  "--tls-server-name",
  "--profile",
  "--profile-output",
  "--log-file",
  "--log-file-max-size",
  "--v",
  "--vmodule",
  "--output",
  "--selector",
  "--container",
  "--filename",
  "--field-selector",
  "--sort-by",
  "--timeout",
  "--grace-period",
]);

// Selecting a different kubeconfig, server or credential makes an otherwise explicit
// context untrustworthy. Refuse rather than try to resolve it.
const KUBECTL_OVERRIDE_FLAGS = new Set([
  "--kubeconfig",
  "--user",
  "--cluster",
  "--server",
  "--token",
  "--as",
  "--as-group",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--username",
  "--password",
]);

const KUBECTL_SHORT_VALUE_FLAGS = new Set(["-n", "-s", "-o", "-v", "-f", "-l", "-c", "-p"]);

const DECIDE_QUEUE_MUTATIONS = new Set(["answer", "tell", "reply", "withdraw", "close"]);

const CLIENT_VERSION_ARGS = new Set(["--client", "--client=true", "--short"]);

/**
 * Classify one model-owned shell command. Returns a fixed refusal or null when the
 * command is not a recognized denied invocation.
 */
export function checkCommand(command: string, options: GuardOptions = {}): Refusal | null {
  if (typeof command !== "string" || command.trim() === "") return null;

  for (const tokens of splitShellCommands(command)) {
    const commandIndex = resolveCommandIndex(tokens);
    if (commandIndex < 0 || commandIndex >= tokens.length) continue;

    const program = programName(tokens[commandIndex]);

    if (program === "prod-kube-preflight") return refusal("preflight");
    if (program === "duplo" || program === "duploctl") return refusal("duplo");

    if (program === "kubectl") {
      const kubectlRefusal = checkKubectl(tokens, commandIndex);
      if (kubectlRefusal) return kubectlRefusal;
      continue;
    }

    if (
      (program === "decide" || program === "decisions") &&
      isDecideQueueMutation(tokens, commandIndex) &&
      productionCardPending(options)
    ) {
      return refusal("decide-pending");
    }
  }

  return null;
}

/**
 * Pi tool-call adapter. Only the ordinary model bash and background-start tools are
 * inspected; every other tool is left alone.
 */
export function blockReason(
  toolName: string,
  input: Record<string, unknown> | null | undefined,
  options: GuardOptions = {},
): string | undefined {
  if (!GUARDED_TOOLS.has(toolName)) return undefined;
  if (input === null || typeof input !== "object") return undefined;
  const command = (input as { command?: unknown }).command;
  if (typeof command !== "string") return undefined;
  return checkCommand(command, options)?.message;
}

function refusal(code: RefusalCode): Refusal {
  return Object.freeze({ code, message: MESSAGES[code] });
}

function checkKubectl(tokens: readonly string[], commandIndex: number): Refusal | null {
  const args = tokens.slice(commandIndex + 1);

  if (hasKubeconfigAssignment(tokens, commandIndex)) return refusal("kubectl-override");

  const info = parseKubectl(args);
  if (info.credentialOverride) return refusal("kubectl-override");

  if (isLocalOnlyKubectl(args)) return null;

  if (info.subcommand === "exec") {
    return isPermittedProdExec(args) ? null : refusal("kubectl-exec");
  }

  if (info.malformedContext || info.contexts.length !== 1) {
    return refusal("kubectl-context");
  }

  const context = info.contexts[0];
  if (!ALLOWED_CONTEXTS.has(context)) {
    return refusal(context === "prod01" ? "kubectl-prod" : "kubectl-context");
  }

  return null;
}

function isPermittedProdExec(args: readonly string[]): boolean {
  const context = matchLongValueFlag(args, 0, "--context");
  if (context === null || context.value !== PERMITTED_PROD_EXEC.context) return false;

  const namespace = matchNamespaceFlag(args, context.next);
  if (namespace === null || namespace.value !== PERMITTED_PROD_EXEC.namespace) return false;

  let i = namespace.next;
  if (args[i] !== "exec") return false;
  i += 1;

  if (args[i] !== "-i") return false;
  i += 1;

  const pod = args[i];
  if (pod === undefined || !pod.startsWith(PERMITTED_PROD_EXEC.podPrefix)) return false;
  i += 1;

  if (args[i] !== "--") return false;
  i += 1;

  for (const expected of PERMITTED_PROD_EXEC.argv) {
    if (args[i] !== expected) return false;
    i += 1;
  }

  return isSingleStdinRedirect(args, i);
}

type FlagValue = { readonly value: string; readonly next: number };

function matchLongValueFlag(
  args: readonly string[],
  index: number,
  name: string,
): FlagValue | null {
  const token = args[index];
  if (token === name) {
    const value = args[index + 1];
    return value === undefined ? null : { value, next: index + 2 };
  }
  if (token.startsWith(`${name}=`)) {
    const value = token.slice(name.length + 1);
    return value === "" ? null : { value, next: index + 1 };
  }
  return null;
}

function matchNamespaceFlag(args: readonly string[], index: number): FlagValue | null {
  if (args[index] === "-n") {
    const value = args[index + 1];
    return value === undefined ? null : { value, next: index + 2 };
  }
  return matchLongValueFlag(args, index, "--namespace");
}

/** Exactly one `< file` / `<file` redirect, with nothing after it. */
function isSingleStdinRedirect(args: readonly string[], index: number): boolean {
  const token = args[index];
  if (token === undefined) return false;

  let path: string | undefined;
  let next: number;
  if (token === "<") {
    path = args[index + 1];
    next = index + 2;
  } else if (
    token.startsWith("<") &&
    !token.startsWith("<<") &&
    !token.startsWith("<&") &&
    !token.startsWith("<>")
  ) {
    path = token.slice(1);
    next = index + 1;
  } else {
    return false;
  }

  return path !== undefined && path !== "" && next === args.length;
}

type KubectlInfo = {
  readonly contexts: readonly string[];
  readonly malformedContext: boolean;
  readonly credentialOverride: boolean;
  readonly subcommand: string | null;
};

function parseKubectl(args: readonly string[]): KubectlInfo {
  const contexts: string[] = [];
  let malformedContext = false;
  let credentialOverride = false;
  let subcommand: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];

    if (token === "--") {
      if (subcommand === null && i + 1 < args.length) subcommand = args[i + 1];
      break;
    }

    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const key = equals === -1 ? token : token.slice(0, equals);
      const value = equals === -1 ? undefined : token.slice(equals + 1);

      if (key === "--context") {
        if (value !== undefined) {
          contexts.push(value);
        } else if (i + 1 < args.length) {
          contexts.push(args[i + 1]);
          i += 1;
        } else {
          malformedContext = true;
        }
        continue;
      }

      if (KUBECTL_OVERRIDE_FLAGS.has(key)) credentialOverride = true;

      if (value === undefined && KUBECTL_LONG_VALUE_FLAGS.has(key)) i += 1;
      continue;
    }

    if (token.startsWith("-") && token !== "-") {
      if (token === "-s") credentialOverride = true;
      if (KUBECTL_SHORT_VALUE_FLAGS.has(token) && i + 1 < args.length) i += 1;
      continue;
    }

    if (subcommand === null) subcommand = token;
  }

  return { contexts, malformedContext, credentialOverride, subcommand };
}

function isLocalOnlyKubectl(args: readonly string[]): boolean {
  if (args.length === 2 && args[0] === "config" && args[1] === "current-context") return true;

  if (args[0] !== "version") return false;
  let hasClient = false;
  for (const arg of args.slice(1)) {
    if (!CLIENT_VERSION_ARGS.has(arg)) return false;
    if (arg === "--client" || arg === "--client=true") hasClient = true;
  }
  return hasClient;
}

function hasKubeconfigAssignment(tokens: readonly string[], commandIndex: number): boolean {
  for (let i = 0; i < commandIndex; i += 1) {
    if (KUBECONFIG_ASSIGNMENT.test(tokens[i])) return true;
  }
  return false;
}

function isDecideQueueMutation(tokens: readonly string[], commandIndex: number): boolean {
  const verb = firstNonOption(tokens.slice(commandIndex + 1));
  return verb !== null && DECIDE_QUEUE_MUTATIONS.has(verb);
}

function firstNonOption(args: readonly string[]): string | null {
  for (const arg of args) {
    if (arg === "--" || (arg.startsWith("-") && arg !== "-")) continue;
    return arg;
  }
  return null;
}

function productionCardPending(options: GuardOptions): boolean {
  const value = options.productionCardPending;
  if (typeof value === "function") {
    try {
      return value() === true;
    } catch {
      // Uncertainty about a pending card must not open the queue to a model shell.
      return true;
    }
  }
  return value === true;
}

function programName(token: string): string {
  const slash = token.lastIndexOf("/");
  return slash === -1 ? token : token.slice(slash + 1);
}

/**
 * Split a command into simple commands on unquoted shell control operators. Quotes are
 * removed from tokens, and an unquoted `(`, `)`, backtick or newline starts a new
 * segment so a plainly written command substitution is still inspected. This is not a
 * shell parser: it does not understand expansion, arithmetic, heredocs or quoting inside
 * command substitutions.
 */
function splitShellCommands(command: string): string[][] {
  const commands: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let tokenStarted = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const pushToken = () => {
    if (!tokenStarted) return;
    tokens.push(token);
    token = "";
    tokenStarted = false;
  };

  const pushCommand = () => {
    pushToken();
    if (tokens.length > 0) {
      commands.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];

    if (escaped) {
      token += ch;
      tokenStarted = true;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") quote = null;
      else token += ch;
      tokenStarted = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        escaped = true;
      } else {
        token += ch;
      }
      tokenStarted = true;
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      tokenStarted = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      tokenStarted = true;
      continue;
    }

    if (ch === "`" || ch === "(" || ch === ")") {
      pushCommand();
      continue;
    }

    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "\r") {
      pushCommand();
      continue;
    }

    if (ch === " " || ch === "\t") {
      pushToken();
      continue;
    }

    token += ch;
    tokenStarted = true;
  }

  pushCommand();
  return commands;
}

function resolveCommandIndex(tokens: readonly string[]): number {
  let i = skipAssignments(tokens, 0);

  while (i < tokens.length) {
    const name = programName(tokens[i]);
    if (!WRAPPERS.has(name)) return i;
    i = skipWrapper(tokens, i);
    if (i < 0) return -1;
    i = skipAssignments(tokens, i);
  }

  return -1;
}

function skipAssignments(tokens: readonly string[], start: number): number {
  let i = start;
  while (i < tokens.length && ENV_ASSIGNMENT.test(tokens[i])) i += 1;
  return i;
}

function skipWrapper(tokens: readonly string[], start: number): number {
  const name = programName(tokens[start]);
  const valueFlags = WRAPPER_VALUE_FLAGS[name];
  let i = start + 1;
  let queryOnly = false;

  while (i < tokens.length) {
    const token = tokens[i];

    if (token === "--") {
      i += 1;
      break;
    }

    if (name === "env" && ENV_ASSIGNMENT.test(token)) {
      i += 1;
      continue;
    }

    if (!token.startsWith("-") || token === "-") break;

    if (name === "command" && (token === "-v" || token === "-V")) queryOnly = true;

    const key = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    i += 1;

    if (!token.includes("=") && valueFlags?.has(key) && i < tokens.length && !tokens[i].startsWith("-")) {
      i += 1;
    }
  }

  return queryOnly ? -1 : i;
}