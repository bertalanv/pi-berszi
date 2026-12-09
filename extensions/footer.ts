import { hostname } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * berszi — footer feature (replaces pi's built-in status footer)
 *
 * The stock footer shows:
 *   line 1: ~/folder (branch) • session-name
 *   line 2: ↑input ↓output R cacheRead W cacheWrite CHxx.x% $cost  ctx%/window (auto)   model
 *   line 3: extension statuses (e.g. pi-exa's "exa deep search: on")
 *
 * This feature replaces it with a two-line footer tuned for local-server
 * monitoring across multiple VMs:
 *
 *   line 1: host: ~/folder (branch) • session-name
 *     — the machine hostname is prefixed (which VM am I on?); the folder,
 *       git branch and session name are kept as in the stock footer.
 *
 *   line 2: ✓97  95.3%/200k                    (vllm) model-id • thinking-level
 *     — cache health as an icon: the latest response's cache hit rate
 *       (cacheRead / prompt tokens of that response) vs the thresholds:
 *           ≥ cacheOkPct    ✓  (success color) — server caching is healthy
 *           ≥ cacheWarnPct  ⚠  (warning color) — degrading, glance-worthy
 *           below           ✗  (error color)   — something is wrong, go check
 *        followed by the whole context usage: percent of the model's
 *        context window over the window size (yellow >70%, red >90%, the
 *        stock thresholds), without the "(auto)" auto-compact marker.
 *        The model id stays on the right, provider in parens when several
 *        providers are available, thinking level when the model supports
 *        it — both as in stock.
 *
 *   — and that's it: no token counters, no cost, no third line, so the
 *     pi-exa "exa deep search: on" status (any extension status really)
 *     is not shown.
 *
 * Implementation: ctx.ui.setFooter() — pi's official custom-footer API —
 * with the stock layout algorithm (dim line, colored context segment,
 * right-aligned model, truncation). Data: ctx.getContextUsage(),
 * ctx.sessionManager (last assistant message's usage for the hit rate),
 * ctx.model, and the FooterDataProvider's git branch. The hit-rate scan is
 * cached per leaf id, so per-frame renders are O(1) until a new entry
 * lands. Fail-open: if setFooter is unavailable (older pi / non-TUI), the
 * feature reports it could not attach and the stock footer stays.
 *
 * Toggle: /berszi footer on|off (state persisted like every other feature).
 * Tested against pi 1.1.0.
 */

interface Config {
	/** cache hit rate at or above which the indicator is a ✓ (success) */
	cacheOkPct: number;
	/** cache hit rate at or above which the indicator is a ⚠ (warning) instead of ✗ */
	cacheWarnPct: number;
	/** prefix the pwd line with the machine hostname */
	showHost: boolean;
	/** also show the cumulative session ↑input / ↓output token counters */
	showTokens: boolean;
}

const CONFIG: Config = {
	cacheOkPct: 90,
	cacheWarnPct: 80,
	showHost: true,
	showTokens: false,
};

interface UsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

interface ContextUsageLike {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

/** What this feature reads from the session ctx. */
interface SessionCtx {
	ui: { setFooter(factory: unknown): void };
	model?: { id?: string; provider?: string; reasoning?: boolean } | undefined;
	thinkingLevel?: string;
	sessionManager: {
		getCwd(): string;
		getSessionName(): string | undefined;
		getBranch(): unknown[];
		getLeafId(): string | undefined;
	};
	getContextUsage(): ContextUsageLike | undefined;
}

/** The theme/footerData the setFooter factory receives (per pi's types). */
type FooterTheme = { fg(color: string, text: string): string };
interface FooterData {
	getGitBranch(): string | null;
	getExtensionStatuses(): ReadonlyMap<string, string>;
	getAvailableProviderCount(): number;
	onBranchChange(callback: () => void): () => void;
}

/** `~/…` for paths under $HOME, otherwise the raw cwd (stock behavior). */
function formatPwd(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;
	const rel = relative(resolve(home), resolve(cwd));
	const insideHome =
		rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	if (!insideHome) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

function formatTokens(count: number): string {
	if (count < 1000) return `${count}`;
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

/**
 * Latest response's cache hit rate in percent, or undefined when no
 * assistant response with prompt usage has landed yet. Walks the current
 * branch forwards so the last assistant message wins; side-branch history
 * is never included (getBranch() returns only the active leaf path).
 */
function scanUsage(sessionManager: SessionCtx["sessionManager"]): { rate?: number; input: number; output: number } {
	let input = 0;
	let output = 0;
	let rate: number | undefined;
	const branch = sessionManager.getBranch() as {
		type?: string;
		message?: { role?: string; usage?: UsageLike };
	}[];
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message?.role !== "assistant" || !message.usage) continue;
		const u = message.usage;
		input += u.input ?? 0;
		output += u.output ?? 0;
		const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
		if (prompt > 0) rate = ((u.cacheRead ?? 0) / prompt) * 100;
	}
	return { rate, input, output };
}

function makeFooterFactory(ctx: SessionCtx) {
	// Hit-rate scan cache: recomputed only when the leaf entry changes.
	let cachedLeaf: string | undefined;
	let cached: { rate?: number; input: number; output: number } = { input: 0, output: 0 };

	return (tui: { requestRender(): void }, theme: FooterTheme, footerData: FooterData) => {
		const unsub = footerData.onBranchChange(() => tui.requestRender());

		return {
			dispose: unsub,
			invalidate() {},
			render(width: number): string[] {
				// ── line 1: host: ~/folder (branch) • session-name ──────────
				let line1 = formatPwd(ctx.sessionManager.getCwd());
				const branch = footerData.getGitBranch();
				if (branch) line1 = `${line1} (${branch})`;
				const sessionName = ctx.sessionManager.getSessionName();
				if (sessionName) line1 = `${line1} • ${sessionName}`;
				let line1Colored: string;
				if (CONFIG.showHost) {
					const hostPart = `${hostname()}: `;
					line1Colored = theme.fg("accent", hostPart) + theme.fg("dim", `${line1}`);
					line1 = hostPart + line1;
				} else {
					line1Colored = theme.fg("dim", line1);
				}

				// ── line 2: [↑ ↓] ✓97  95.3%/200k ……… (provider) model ─────
				const leafId = ctx.sessionManager.getLeafId();
				if (leafId !== cachedLeaf) {
					try {
						cached = scanUsage(ctx.sessionManager);
					} catch {
						cached = { input: 0, output: 0 }; // fail-open: no counters
					}
					cachedLeaf = leafId;
				}

				const parts: string[] = [];
				if (CONFIG.showTokens && (cached.input || cached.output)) {
					parts.push(theme.fg("dim", `↑${formatTokens(cached.input)} ↓${formatTokens(cached.output)}`));
				}
				if (cached.rate !== undefined) {
					const icon =
						cached.rate >= CONFIG.cacheOkPct
							? "✓"
							: cached.rate >= CONFIG.cacheWarnPct
								? "⚠"
								: "✗";
					const color =
						cached.rate >= CONFIG.cacheOkPct ? "success" : cached.rate >= CONFIG.cacheWarnPct ? "warning" : "error";
					parts.push(theme.fg(color, `${icon}${Math.round(cached.rate)}`));
				}

				const usage = ctx.getContextUsage();
				const windowSize = usage?.contextWindow ?? 0;
				const percent = usage?.percent ?? null;
				const contextText =
					percent === null ? `?/${formatTokens(windowSize)}` : `${percent.toFixed(1)}%/${formatTokens(windowSize)}`;
				const contextColored =
					percent !== null && percent > 90
						? theme.fg("error", contextText)
						: percent !== null && percent > 70
							? theme.fg("warning", contextText)
							: theme.fg("dim", contextText);
				parts.push(contextColored);

				const left = parts.join(" ");
				const leftWidth = visibleWidth(left);

				// right side: (provider) model • thinking, as in stock
				let right = ctx.model?.id || "no-model";
				if (ctx.model?.reasoning) {
					right += ctx.thinkingLevel ? ` • ${ctx.thinkingLevel}` : " • thinking off";
				}
				if (footerData.getAvailableProviderCount() > 1 && ctx.model?.provider) {
					right = `(${ctx.model.provider}) ${right}`;
				}

				const rightWidth = visibleWidth(right);
				let line2: string;
				if (leftWidth + 2 + rightWidth <= width) {
					line2 = left + " ".repeat(width - leftWidth - rightWidth) + right;
				} else {
					const avail = Math.max(0, width - leftWidth - 2);
					const truncatedRight = truncateToWidth(right, avail, "");
					line2 = left + " ".repeat(Math.max(0, width - leftWidth - visibleWidth(truncatedRight))) + truncatedRight;
					if (visibleWidth(line2) < leftWidth) line2 = left; // no room at all: stats only
				}

				return [
					truncateToWidth(line1Colored, width, theme.fg("dim", "…")),
					truncateToWidth(line2, width, theme.fg("dim", "…")),
				];
			},
		};
	};
}

/**
 * Attach/detach the footer for one session ctx. The footer is per-TUI, so
 * it is (re)set on every session_start while the feature is active; the
 * stock footer is restored with the same call and undefined.
 */
function applyFooter(ctx: SessionCtx, on: boolean): boolean {
	const ui = ctx.ui as { setFooter?: (factory: unknown) => void } | undefined;
	if (!ui || typeof ui.setFooter !== "function") return false;
	try {
		ui.setFooter(on ? makeFooterFactory(ctx) : undefined);
		return true;
	} catch {
		return false;
	}
}

let active = false;
// Live session ctx per ExtensionAPI object. The factory re-runs per process
// (~3 s apart, see chime.ts), so several pi objects can coexist; each keeps
// its own subscription and the ctx of the session it last started.
const liveCtxs = new Map<ExtensionAPI, SessionCtx>();
const sessionStartUnsubs = new Map<ExtensionAPI, (() => void)[]>();

export const footerFeature = {
	name: "footer",
	description:
		"stock footer replaced: host-prefixed pwd line, cache-health icon (✓≥90 ⚠≥80 ✗) + ctx%/window (no auto marker), no token/cost counters, no extension status line (exa line gone)",
	enable(pi: ExtensionAPI, ctx?: SessionCtx | null): boolean {
		active = true;
		// A session may already be running (/berszi footer on mid-session):
		// the command passes its live ctx, or an earlier session_start for
		// this pi object is known. Attach immediately, plus on every later
		// session_start.
		const known = (ctx ?? liveCtxs.get(pi)) as SessionCtx | undefined;
		if (ctx) liveCtxs.set(pi, ctx);
		if (known) applyFooter(known, true);
		const offs = sessionStartUnsubs.get(pi) ?? [];
		offs.push(
			pi.on("session_start", (_event, ctx: unknown) => {
				const c = ctx as SessionCtx;
				liveCtxs.set(pi, c);
				if (active) applyFooter(c, true);
			}),
		);
		sessionStartUnsubs.set(pi, offs);
		return true;
	},
	disable(_pi: ExtensionAPI): boolean {
		active = false;
		for (const [pi, offs] of sessionStartUnsubs) {
			for (const off of offs) {
				try {
					off();
				} catch {
					/* already gone */
				}
			}
			sessionStartUnsubs.delete(pi);
		}
		for (const [pi, ctx] of liveCtxs) {
			applyFooter(ctx, false); // restore stock footer, best effort
			liveCtxs.delete(pi);
		}
		return true;
	},
	attached(): boolean {
		return active;
	},
};
