import type { ProviderSection } from "./usage.ts";

export interface Paint {
  fg(token: string, text: string): string;
  bold(text: string): string;
}

type Seg = { text: string; token?: string; bold?: boolean };

const PARTIALS = ["▏", "▎", "▍", "▌", "▋", "▊", "▉"];

export function progressParts(usedPercent: number, cells: number): { filled: string; empty: string } {
  const cellsCount = Math.max(1, Math.floor(cells));
  const percent = Math.min(100, Math.max(0, usedPercent));
  const units = (percent / 100) * cellsCount;
  let full = Math.floor(units);
  let partial = "";
  const fraction = units - full;
  if (fraction > 0) {
    const eighths = Math.round(fraction * 8);
    if (eighths >= 8) full += 1;
    else if (eighths > 0) partial = PARTIALS[eighths - 1];
  }
  full = Math.min(full, cellsCount);
  if (full === cellsCount) partial = "";
  const occupied = full + (partial ? 1 : 0);
  return {
    filled: "█".repeat(full) + partial,
    empty: "░".repeat(Math.max(0, cellsCount - occupied)),
  };
}

function renderSegs(segs: Seg[], width: number, paint: Paint): string {
  let remaining = Math.max(0, width);
  let out = "";
  for (const seg of segs) {
    if (remaining <= 0) break;
    const chars = [...seg.text];
    const piece = chars.slice(0, remaining).join("");
    remaining -= Math.min(chars.length, remaining);
    if (!piece) continue;
    let text = piece;
    if (seg.bold) text = paint.bold(text);
    if (seg.token) text = paint.fg(seg.token, text);
    out += text;
  }
  return out;
}

function barColor(usedPercent: number): string {
  if (usedPercent >= 90) return "error";
  if (usedPercent >= 70) return "warning";
  return "success";
}

export interface RenderOptions {
  sections: ProviderSection[];
  width: number;
  paint: Paint;
  now: number;
  meta: string;
  loading: boolean;
}

export function buildUsageLines(options: RenderOptions): string[] {
  const { sections, width, paint, meta, loading } = options;
  const lines: string[] = [];
  const title = "Provider Usage";
  const header: Seg[] = [{ text: title, token: "accent", bold: true }];
  if (meta && width > title.length + meta.length + 1) {
    header.push({ text: " ".repeat(width - title.length - meta.length) }, { text: meta, token: "dim" });
  }
  lines.push(renderSegs(header, width, paint));
  lines.push("");

  if (sections.length === 0) {
    lines.push(renderSegs([{ text: loading ? "  loading…" : "  no providers", token: "dim" }], width, paint));
    return lines;
  }

  const labelWidth = Math.max(
    8,
    ...sections.flatMap((section) => section.bars.map((bar) => [...bar.label].length)),
  );
  const maxDetail = Math.max(
    0,
    ...sections.flatMap((section) => section.bars.map((bar) => [...bar.detail].length)),
  );
  const barWidth = Math.max(8, Math.min(32, width - 14 - maxDetail));

  sections.forEach((section, index) => {
    const head: Seg[] = [{ text: `  ${section.name}`, token: "accent", bold: true }];
    if (section.meta) head.push({ text: ` · ${section.meta}`, token: "muted" });
    lines.push(renderSegs(head, width, paint));

    if (section.error) {
      lines.push(renderSegs([{ text: `    ! ${section.error}`, token: "error" }], width, paint));
    } else if (section.bars.length === 0) {
      lines.push(renderSegs([{ text: "    (no limits reported)", token: "dim" }], width, paint));
    } else {
      for (const bar of section.bars) {
        const parts = progressParts(bar.usedPercent, barWidth);
        lines.push(
          renderSegs(
            [
              { text: `    ${bar.label.padEnd(labelWidth)} ` },
              { text: parts.filled, token: barColor(bar.usedPercent) },
              { text: parts.empty, token: "dim" },
              { text: ` ${bar.detail}`, token: "muted" },
            ],
            width,
            paint,
          ),
        );
      }
    }

    if (index < sections.length - 1) lines.push("");
  });

  return lines;
}

export function buildHintLine(width: number, paint: Paint): string {
  return renderSegs(
    [
      { text: "R", token: "accent" },
      { text: " Refresh", token: "dim" },
      { text: " · ", token: "dim" },
      { text: "Esc", token: "accent" },
      { text: " Close", token: "dim" },
    ],
    width,
    paint,
  );
}
