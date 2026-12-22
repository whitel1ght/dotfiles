// The small structural slice of Pi's extension host this extension uses.
//
// Keeping the surface local means the pure workflow and its tests need no host package
// resolution, and the extension still receives Pi's real objects at runtime (TypeScript
// types are erased). The fields and names match docs/extensions.md.

export type ToolCallEvent = {
  readonly toolName: string;
  readonly parentToolCallId?: string;
  readonly input: Readonly<Record<string, unknown>>;
};

export type HostContext = {
  readonly mode?: string;
  readonly hasUI?: boolean;
};

export type ToolCallDecision = {
  readonly block: true;
  readonly reason: string;
};

export type ToolResult = {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly details: unknown;
  readonly isError?: boolean;
};

export type ToolExecuteContext = HostContext;

export type ToolParameters = Readonly<Record<string, unknown>>;

export type ToolDefinition = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  readonly parameters: ToolParameters;
  readonly exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
  readonly executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: {
      readonly resource?: unknown;
      readonly target?: unknown;
      readonly largeFirm?: unknown;
      readonly smallFirm?: unknown;
      readonly action?: unknown;
      readonly script?: unknown;
      readonly readOnly?: unknown;
    },
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ToolExecuteContext,
  ): Promise<ToolResult>;
};

export type Unsubscribe = () => void;

export interface ExtensionApi {
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: HostContext,
    ) => ToolCallDecision | void | Promise<ToolCallDecision | void>,
  ): Unsubscribe;
  on(
    event: "session_start",
    handler: (event: unknown, ctx: HostContext) => void | Promise<void>,
  ): Unsubscribe;
  on(
    event: "session_shutdown" | "session_before_switch" | "session_before_fork",
    handler: () => void | Promise<void>,
  ): Unsubscribe;
  registerTool(tool: ToolDefinition): void;
  getActiveTools?(): string[];
  setActiveTools?(names: readonly string[]): void;
}