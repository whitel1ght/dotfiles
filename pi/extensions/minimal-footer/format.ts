/**
 * Pure formatting helpers for the minimal footer.
 * No imports, so `node --test format.test.ts` works without pi packages installed.
 */

/** Status keys whose display is hidden (the extensions themselves keep running). */
export const HIDDEN_STATUS_KEYS: ReadonlySet<string> = new Set(["pi-lens-lsp", "ponytail"]);

export type ContextUsageLike = {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
};

/** Format token counts for compact footer display (matches pi's built-in footer). */
export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/** Context display like `5.1%/1.0M`, or `?/1.0M` when tokens/percent are unknown. */
export function contextText(usage: ContextUsageLike | undefined): string {
	const window = formatTokens(usage?.contextWindow ?? 0);
	const percent = usage?.percent != null ? `${usage.percent.toFixed(1)}%` : "?";
	return `${percent}/${window}`;
}

/** Sanitize a status for single-line display: collapse \r\n\t to spaces. */
export function sanitizeStatusText(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

/** Filtered, sanitized extension statuses sorted by key, joined by a single space. */
export function statusesText(statuses: ReadonlyMap<string, string>): string {
	return Array.from(statuses.entries())
		.filter(([key]) => !HIDDEN_STATUS_KEYS.has(key))
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => sanitizeStatusText(text))
		.join(" ");
}
