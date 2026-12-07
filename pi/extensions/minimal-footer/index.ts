/**
 * Minimal footer: replaces pi's built-in three-line footer with a leaner version.
 *
 * Keeps: pwd (git branch) • session name, context usage (e.g. 5.1%/1.0M),
 * model + thinking level, and extension statuses (e.g. pi-sub agents).
 * Hides: cumulative ↑/↓ token counters, R/W cache counters, CH%, cost,
 * the "(auto)" marker, and the pi-lens / ponytail status texts.
 * The hidden extensions keep working; only their display is removed.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { contextText, statusesText } from "./format.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		// No-op / absent in headless (print/json) and RPC modes.
		if (typeof ctx.ui.setFooter !== "function") return;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

			return {
				dispose: unsubscribe,
				invalidate() {},
				render(width: number): string[] {
					// Line 1: pwd (branch) • session name, dim.
					const home = process.env.HOME;
					let pwd = ctx.cwd;
					if (home && (pwd === home || pwd.startsWith(`${home}/`))) {
						pwd = `~${pwd.slice(home.length)}`;
					}
					const branch = footerData.getGitBranch();
					if (branch) pwd = `${pwd} (${branch})`;
					const sessionName = ctx.sessionManager.getSessionName();
					if (sessionName) pwd = `${pwd} • ${sessionName}`;
					const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));

					// Line 2 left: context usage only (no cumulative counters, no "(auto)").
					const usage =
						ctx.getContextUsage() ??
						(ctx.model ? { tokens: null, contextWindow: ctx.model.contextWindow, percent: null } : undefined);
					const percent = usage?.percent ?? 0;
					const context = contextText(usage);
					let left =
						percent > 90
							? theme.fg("error", context)
							: percent > 70
								? theme.fg("warning", context)
								: theme.fg("dim", context);
					let leftWidth = visibleWidth(left);
					if (leftWidth > width) {
						left = truncateToWidth(left, width, "...");
						leftWidth = visibleWidth(left);
					}

					// Line 2 right: model id + thinking level (provider only with >1 provider).
					const modelName = ctx.model?.id || "no-model";
					let right = modelName;
					if (ctx.model?.reasoning) {
						const level = ctx.thinkingLevel || "off";
						right = level === "off" ? `${modelName} • thinking off` : `${modelName} • ${level}`;
					}
					if (footerData.getAvailableProviderCount() > 1 && ctx.model) {
						const withProvider = `(${ctx.model.provider}) ${right}`;
						if (leftWidth + 2 + visibleWidth(withProvider) <= width) {
							right = withProvider;
						}
					}

					// Right-align with at least 2 spaces between; truncate right side if needed.
					const minPadding = 2;
					const rightWidth = visibleWidth(right);
					let statsLine: string;
					if (leftWidth + minPadding + rightWidth <= width) {
						statsLine = left + " ".repeat(width - leftWidth - rightWidth) + right;
					} else {
						const availableForRight = width - leftWidth - minPadding;
						if (availableForRight > 0) {
							const truncatedRight = truncateToWidth(right, availableForRight, "");
							const pad = " ".repeat(Math.max(0, width - leftWidth - visibleWidth(truncatedRight)));
							statsLine = left + pad + truncatedRight;
						} else {
							statsLine = left;
						}
					}
					// Dim padding + right side separately: a color reset inside the colored
					// left part would clear an outer dim wrapper.
					const remainder = statsLine.slice(left.length);
					const statsLineOut = left + theme.fg("dim", remainder);

					const lines = [pwdLine, statsLineOut];

					// Line 3: extension statuses minus pi-lens / ponytail (not dimmed, like built-in).
					const statuses = statusesText(footerData.getExtensionStatuses());
					if (statuses) {
						lines.push(truncateToWidth(statuses, width, theme.fg("dim", "...")));
					}
					return lines;
				},
			};
		});
	});
}
