import assert from "node:assert/strict"
import test from "node:test"

import { rescueAssistantMessage, type ToolSchemaLike } from "./rescue.ts"

// Tag strings are assembled by concatenation: literal closing atem tags in
// this file would break the harness encoding of the write/edit call itself.
const OPEN = "<atem:" + "function_calls>"
const CLOSE = "</atem:" + "function_calls>"
const invoke = (name: string, params: [string, string][]): string => {
	const body = params
		.map(([k, v]) => "<atem:" + `parameter name="${k}">${v}</atem:` + "parameter>")
		.join("\n")
	return `<atem:invoke name="${name}">\n${body}\n</atem:` + "invoke>"
}
const wrapped = (...invokes: string[]): string => `${OPEN}\n${invokes.join("\n")}\n${CLOSE}`

const tools: ToolSchemaLike[] = [
	{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } } },
	{ name: "read", parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer" } } } },
	{ name: "edit", parameters: { type: "object", properties: { path: { type: "string" }, edits: { type: "array" } } } },
]

let seq = 0
const makeId = (): string => `id-${++seq}`

const msg = (text: string, stopReason = "stop") => ({
	role: "assistant",
	stopReason,
	content: [{ type: "text", text }],
})

test("rescues the leaked screenshot case: bash command as text", () => {
	const out = rescueAssistantMessage(msg(wrapped(invoke("bash", [["command", "cd /x && glab api y"]]))), tools, makeId)
	assert.equal(out?.stopReason, "toolUse")
	assert.deepEqual(out?.content, [
		{ type: "toolCall", id: "id-1", name: "bash", arguments: { command: "cd /x && glab api y" } },
	])
})

test("keeps prose around the call and coerces number/integer params", () => {
	const text = `Checking.\n${wrapped(invoke("read", [["path", "a.ts"], ["offset", "42"]]))}\n`
	const out = rescueAssistantMessage(msg(text), tools, makeId)
	assert.deepEqual(out?.content, [
		{ type: "text", text: "Checking." },
		{ type: "toolCall", id: "id-2", name: "read", arguments: { path: "a.ts", offset: 42 } },
	])
})

test("parses JSON array params for schema-typed values", () => {
	const edits = JSON.stringify([{ oldText: "a", newText: "b" }])
	const out = rescueAssistantMessage(msg(wrapped(invoke("edit", [["path", "x.ts"], ["edits", edits]]))), tools, makeId)
	assert.deepEqual((out?.content as any[])[0].arguments.edits, [{ oldText: "a", newText: "b" }])
})

test("decodes XML entities in string params", () => {
	const out = rescueAssistantMessage(msg(wrapped(invoke("bash", [["command", "a &amp;&amp; b &lt; c"]]))), tools, makeId)
	assert.equal((out?.content as any[])[0].arguments.command, "a && b < c")
})

test("two invokes in one wrapper become two calls, in order", () => {
	const text = wrapped(
		invoke("bash", [["command", "one"]]),
		invoke("bash", [["command", "two"], ["timeout", "5"]]),
	)
	const out = rescueAssistantMessage(msg(text), tools, makeId)
	const calls = out?.content as any[]
	assert.equal(calls.length, 2)
	assert.equal(calls[0].arguments.command, "one")
	assert.deepEqual(calls[1].arguments, { command: "two", timeout: 5 })
})

test("unknown tool, bad coercion, truncated stop, and plain text are left alone", () => {
	assert.equal(rescueAssistantMessage(msg(wrapped(invoke("nope", [["command", "x"]]))), tools, makeId), undefined)
	assert.equal(rescueAssistantMessage(msg(wrapped(invoke("read", [["path", "a"], ["offset", "soon"]]))), tools, makeId), undefined)
	assert.equal(
		rescueAssistantMessage(msg(wrapped(invoke("bash", [["command", "x"]])), "length"), tools, makeId),
		undefined,
	)
	assert.equal(rescueAssistantMessage(msg("just prose"), tools, makeId), undefined)
})

test("existing structured tool calls and thinking blocks pass through untouched", () => {
	const message = {
		role: "assistant",
		stopReason: "toolUse",
		content: [
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: wrapped(invoke("bash", [["command", "x"]])) },
			{ type: "toolCall", id: "real-1", name: "bash", arguments: { command: "y" } },
		],
	}
	const out = rescueAssistantMessage(message, tools, makeId)
	assert.deepEqual(out?.content, [
		{ type: "thinking", thinking: "hmm" },
		{ type: "toolCall", id: (out?.content as any[])[1].id, name: "bash", arguments: { command: "x" } },
		{ type: "toolCall", id: "real-1", name: "bash", arguments: { command: "y" } },
	])
})
