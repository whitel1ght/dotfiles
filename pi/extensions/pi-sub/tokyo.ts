// The /agents overlay is painted with the Tokyo Night Storm palette instead of
// pi's current theme; tokens the overlay does not know keep the base paint.

import type { Paint } from "./ui.ts";

/** Tokyo Night Storm (tokyo-night-storm) hex values for the tokens the overlay paints with. */
const COLORS: Record<string, string> = {
  accent: "#7aa2f7",
  success: "#9ece6a",
  error: "#f7768e",
  warning: "#e0af68",
  dim: "#545c7e",
  muted: "#565f89",
  text: "#c0caf5",
  borderMuted: "#3b4261",
  selectedBg: "#33375c",
  userMessageBg: "#292e42",
  customMessageBg: "#2a2841",
  toolPendingBg: "#252a3f",
  toolSuccessBg: "#1f2e2a",
  toolErrorBg: "#3b2530",
  searchMatchBg: "#33375c",
};

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const fgOpen = (hex: string) => {
  const [r, g, b] = rgb(hex);
  return `\x1b[38;2;${r};${g};${b}m`;
};

const bgOpen = (hex: string) => {
  const [r, g, b] = rgb(hex);
  return `\x1b[48;2;${r};${g};${b}m`;
};

/** Wrap a base Paint so the overlay's tokens are coloured with Tokyo Night Storm. */
export function tokyoNightPaint(base: Paint): Paint {
  return {
    fg: (c, s) => (c in COLORS ? `${fgOpen(COLORS[c])}${s}\x1b[39m` : base.fg(c, s)),
    bg: (c, s) => (c in COLORS ? `${bgOpen(COLORS[c])}${s}\x1b[49m` : base.bg(c, s)),
    bold: (s) => base.bold(s),
    panel: base.panel,
  };
}
