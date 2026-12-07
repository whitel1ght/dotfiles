import assert from "node:assert/strict";
import { test } from "node:test";
import { contextText, formatTokens, sanitizeStatusText, statusesText } from "./format.ts";

test("formatTokens: raw counts below 1000", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(1), "1");
	assert.equal(formatTokens(999), "999");
});

test("formatTokens: one decimal k below 10000", () => {
	assert.equal(formatTokens(1000), "1.0k");
	assert.equal(formatTokens(1500), "1.5k");
	assert.equal(formatTokens(9999), "10.0k");
});

test("formatTokens: rounded k below 1e6", () => {
	assert.equal(formatTokens(10000), "10k");
	assert.equal(formatTokens(190000), "190k");
	assert.equal(formatTokens(33400), "33k");
	assert.equal(formatTokens(999999), "1000k");
});

test("formatTokens: one decimal M below 1e7", () => {
	assert.equal(formatTokens(1000000), "1.0M");
	assert.equal(formatTokens(3600000), "3.6M");
	assert.equal(formatTokens(9999999), "10.0M");
});

test("formatTokens: rounded M at 1e7 and above", () => {
	assert.equal(formatTokens(10000000), "10M");
	assert.equal(formatTokens(123456789), "123M");
});

test("contextText: percent with one decimal and formatted window", () => {
	assert.equal(contextText({ tokens: 51000, contextWindow: 1000000, percent: 5.1 }), "5.1%/1.0M");
	assert.equal(contextText({ tokens: 991000, contextWindow: 1000000, percent: 99.1 }), "99.1%/1.0M");
	assert.equal(contextText({ tokens: 1000, contextWindow: 200000, percent: 0.5 }), "0.5%/200k");
});

test("contextText: null percent/tokens renders ?", () => {
	assert.equal(contextText({ tokens: null, contextWindow: 1000000, percent: null }), "?/1.0M");
});

test("contextText: undefined usage falls back to ?/0", () => {
	assert.equal(contextText(undefined), "?/0");
});

test("statusesText: drops pi-lens-lsp and ponytail, keeps others", () => {
	const map = new Map([
		["pi-lens-lsp", "LSP Active: typescript, marksman"],
		["ponytail", "○ 🦥 ponytail: ⚡ FULL"],
		["pi-sub", "2 agents running"],
	]);
	assert.equal(statusesText(map), "2 agents running");
});

test("statusesText: empty when only hidden keys present", () => {
	const map = new Map([
		["pi-lens-lsp", "LSP Active: typescript"],
		["ponytail", "○ 🦥 ponytail: ⚡ FULL"],
	]);
	assert.equal(statusesText(map), "");
	assert.equal(statusesText(new Map()), "");
});

test("statusesText: sorts remaining statuses by key", () => {
	const map = new Map([
		["zeta", "last"],
		["alpha", "first"],
		["pi-lens-lsp", "hidden"],
		["mid", "middle"],
	]);
	assert.equal(statusesText(map), "first middle last");
});

test("statusesText: sanitizes newlines, tabs and carriage returns", () => {
	const map = new Map([["pi-sub", "agents:\r\n\tone  two\tthree\n"]]);
	assert.equal(statusesText(map), "agents: one two three");
});

test("sanitizeStatusText: collapses control whitespace and trims", () => {
	assert.equal(sanitizeStatusText("  a\r\nb\tc  d \n"), "a b c d");
	assert.equal(sanitizeStatusText("plain"), "plain");
	assert.equal(sanitizeStatusText("\r\n\t"), "");
});
