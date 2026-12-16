import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { matchesKey, type TUI } from "@earendil-works/pi-tui";
import { buildHintLine, buildUsageLines, type Paint } from "./render.ts";
import { loadUsage, type ProviderSection, type UsageDeps } from "./usage.ts";

function clockLabel(timestamp: number): string {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((value) => String(value).padStart(2, "0")).join(":");
}

export class UsageView {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly done: () => void;
  private readonly terminalRows: () => number;
  private readonly deps: Partial<UsageDeps> | undefined;
  private sections: ProviderSection[] = [];
  private loading = true;
  private updatedAt: number | undefined;
  private requestId = 0;
  private disposed = false;

  constructor(
    tui: TUI,
    theme: Theme,
    done: () => void,
    terminalRows: () => number,
    deps?: Partial<UsageDeps>,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    this.terminalRows = terminalRows;
    this.deps = deps;
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    const requestId = ++this.requestId;
    this.loading = true;
    this.tui.requestRender();
    try {
      const sections = await loadUsage(this.deps, (section) => {
        if (this.disposed || requestId !== this.requestId) return;
        const existing = this.sections.findIndex((item) => item.id === section.id);
        this.sections =
          existing === -1
            ? [...this.sections, section]
            : this.sections.map((item) => (item.id === section.id ? section : item));
        this.tui.requestRender();
      });
      if (this.disposed || requestId !== this.requestId) return;
      this.sections = sections;
      this.updatedAt = Date.now();
    } finally {
      if (!this.disposed && requestId === this.requestId) {
        this.loading = false;
        this.tui.requestRender();
      }
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.done();
      return;
    }
    if (data === "r" || data === "R") void this.refresh();
  }

  invalidate(): void {}

  dispose(): void {
    this.disposed = true;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(20, width);
    const rows = Math.max(8, Math.floor(this.terminalRows() || 24));
    const pad = safeWidth >= 44 ? 2 : 0;
    const innerWidth = Math.max(10, safeWidth - pad * 2);
    const paint: Paint = {
      fg: (token, text) => this.theme.fg(token as ThemeColor, text),
      bold: (text) => this.theme.bold(text),
    };
    let meta = "";
    if (this.loading) {
      meta = this.updatedAt === undefined ? "loading…" : "refreshing…";
    } else if (this.updatedAt !== undefined) {
      meta = `updated ${clockLabel(this.updatedAt)}`;
    }
    const content = buildUsageLines({
      sections: this.sections,
      width: innerWidth,
      paint,
      now: Date.now(),
      meta,
      loading: this.loading && this.updatedAt === undefined,
    });
    const indent = " ".repeat(pad);
    const top = [this.theme.fg("border", "─".repeat(safeWidth)), ""];
    const body = content.map((line) => (line ? indent + line : ""));
    const hint = indent + buildHintLine(innerWidth, paint);
    const bottom = ["", hint, "", this.theme.fg("border", "─".repeat(safeWidth))];

    let lines = [...top, ...body, ...bottom];
    if (lines.length < rows) {
      lines = [...top, ...body, ...Array(rows - lines.length).fill(""), ...bottom];
    } else if (lines.length > rows) {
      const room = Math.max(0, rows - top.length - bottom.length);
      lines = [...top, ...body.slice(0, room), ...bottom].slice(0, rows);
    }
    return lines;
  }
}
