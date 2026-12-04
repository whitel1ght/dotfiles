import assert from "node:assert/strict";
import test from "node:test";

import { tokyoNightPaint } from "./tokyo.ts";

const base = {
  fg: (c: string, s: string) => `base:${c}:${s}`,
  bg: (c: string, s: string) => `basebg:${c}:${s}`,
  bold: (s: string) => `bold:${s}`,
  panel: "userMessageBg",
};

const sgr = (hex: string, slot: "38;2" | "48;2") => {
  const n = parseInt(hex.slice(1), 16);
  return `\x1b[${slot};${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
};

test("tokyoNightPaint: known tokens get Tokyo Night Storm colours", () => {
  const p = tokyoNightPaint(base);
  assert.equal(p.fg("accent", "x"), `${sgr("#7aa2f7", "38;2")}x\x1b[39m`);
  assert.equal(p.bg("userMessageBg", "y"), `${sgr("#292e42", "48;2")}y\x1b[49m`);
  assert.equal(p.bg("selectedBg", "s"), `${sgr("#33375c", "48;2")}s\x1b[49m`);
});

test("tokyoNightPaint: unknown tokens fall back to the base paint", () => {
  const p = tokyoNightPaint(base);
  assert.equal(p.fg("unknown", "z"), "base:unknown:z");
  assert.equal(p.bg("unknown", "z"), "basebg:unknown:z");
});

test("tokyoNightPaint: bold delegates and panel is inherited", () => {
  const p = tokyoNightPaint(base);
  assert.equal(p.bold("b"), "bold:b");
  assert.equal(p.panel, "userMessageBg");
});
