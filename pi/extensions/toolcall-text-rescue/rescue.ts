// Some providers (observed: opencode-go) occasionally emit a tool call as
// plain assistant text in Anthropic's atem XML format instead of a structured
// toolCall block. Pi then shows the raw XML in the transcript and never runs
// the call. This module converts such text blocks back into toolCall blocks
// before the message is persisted; index.ts wires it into message_end.

export interface ToolSchemaLike {
	name: string
	parameters?: unknown
}

interface TextBlock {
	type: "text"
	text: string
	[key: string]: unknown
}

interface ToolCallBlock {
	type: "toolCall"
	id: string
	name: string
	arguments: Record<string, unknown>
}

type ContentBlock = TextBlock | ToolCallBlock | { type: string; [key: string]: unknown }

export interface AssistantMessageLike {
	role: string
	content?: unknown
	stopReason?: string
	[key: string]: unknown
}

type JsonValue = string | number | boolean | JsonValue[] | { [key: string]: JsonValue } | null
type CoercedValue = Exclude<JsonValue, null>

const FUNCTION_CALLS_RE = /<atem:function_calls>([\s\S]*?)<\/atem:function_calls>/g
const INVOKE_RE = /<atem:invoke\s+name="([^"]+)">([\s\S]*?)<\/atem:invoke>/g
const PARAMETER_RE = /<atem:parameter\s+name="([^"]+)">([\s\S]*?)<\/atem:parameter>/g

function decodeEntities(value: string): string {
	return value
		.replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&")
}

function paramSchema(tool: ToolSchemaLike, param: string): Record<string, unknown> | undefined {
	const params = tool.parameters
	if (!params || typeof params !== "object") return undefined
	const props = (params as Record<string, unknown>).properties
	if (!props || typeof props !== "object") return undefined
	const schema = (props as Record<string, unknown>)[param]
	return schema && typeof schema === "object" ? (schema as Record<string, unknown>) : undefined
}

function schemaTypes(schema: Record<string, unknown> | undefined): string[] {
	const type = schema?.type
	if (typeof type === "string") return [type]
	if (Array.isArray(type)) return type.filter((t): t is string => typeof t === "string")
	return []
}

// Returns undefined when the value cannot be coerced to the schema type; the
// caller then leaves the whole text block untouched rather than guess.
function coerce(value: string, schema: Record<string, unknown> | undefined): CoercedValue | undefined {
	const types = schemaTypes(schema)
	const trimmed = value.trim()
	if (types.includes("object") || types.includes("array")) {
		try {
			return JSON.parse(trimmed) as JsonValue
		} catch {
			return undefined
		}
	}
	if (types.includes("integer") || types.includes("number")) {
		const n = Number(trimmed)
		return Number.isFinite(n) ? n : undefined
	}
	if (types.includes("boolean")) {
		if (trimmed === "true") return true
		if (trimmed === "false") return false
		return undefined
	}
	if (types.length > 0) return value // declared string (or other): keep verbatim
	// No schema to go by: only unambiguously structured values get parsed.
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return JSON.parse(trimmed) as JsonValue
		} catch {
			return value
		}
	}
	return value
}

function parseInvokes(inner: string, tools: ToolSchemaLike[], makeId: () => string): ToolCallBlock[] | undefined {
	const byName = new Map(tools.map((t) => [t.name, t]))
	const calls: ToolCallBlock[] = []
	for (const match of inner.matchAll(INVOKE_RE)) {
		const [, name, body] = match
		const tool = byName.get(name)
		if (!tool) return undefined
		const args: Record<string, unknown> = {}
		for (const param of body.matchAll(PARAMETER_RE)) {
			const [, paramName, raw] = param
			const value = coerce(decodeEntities(raw), paramSchema(tool, paramName))
			if (value === undefined || value === null) return undefined
			args[paramName] = value
		}
		calls.push({ type: "toolCall", id: makeId(), name, arguments: args })
	}
	return calls.length > 0 ? calls : undefined
}

// Replaces atem XML in text blocks with toolCall blocks. Returns a new
// message, or undefined when nothing was rescued (leave the message alone).
export function rescueAssistantMessage(
	message: AssistantMessageLike,
	tools: ToolSchemaLike[],
	makeId: () => string,
): AssistantMessageLike | undefined {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return undefined
	// Truncated or failed output may carry partial arguments; never execute those.
	if (message.stopReason === "length" || message.stopReason === "error" || message.stopReason === "aborted") {
		return undefined
	}

	let changed = false
	const content: ContentBlock[] = []
	for (const block of message.content as ContentBlock[]) {
		if (block.type !== "text" || typeof block.text !== "string" || !block.text.includes("<atem:")) {
			content.push(block)
			continue
		}
		const parts: ContentBlock[] = []
		let last = 0
		let ok = true
		for (const match of block.text.matchAll(FUNCTION_CALLS_RE)) {
			const parsed = parseInvokes(match[1], tools, makeId)
			if (!parsed) {
				ok = false
				break
			}
			const prose = block.text.slice(last, match.index)
			if (prose.trim()) parts.push({ type: "text", text: prose.trim() })
			parts.push(...parsed)
			last = match.index + match[0].length
		}
		if (!ok || parts.length === 0) {
			content.push(block)
			continue
		}
		const tail = block.text.slice(last)
		if (tail.trim()) parts.push({ type: "text", text: tail.trim() })
		changed = true
		content.push(...parts)
	}
	if (!changed) return undefined
	const out: AssistantMessageLike = { ...message, content }
	if (out.stopReason === "stop") out.stopReason = "toolUse"
	return out
}
