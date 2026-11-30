import type { ExtensionAPI, Theme, ToolRendererResolver, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * berszi — tools-compact feature (flat one-line bash rows)
 *
 * The stock tool row is a boxed shell: a leading blank line plus a Box with
 * one line of padding top and bottom on a full-width background, so even a
 * settled, result-hidden row still owns ~4 colored lines. This feature
 * replaces the `bash` row with flat, box-free lines:
 *
 *   live:      ● bash $ git log --oneline | head -5
 *              <streaming output tail>
 *   settled:   ⏺ bash · 0.3s — git log --oneline | head -5
 *   failed:    ✗ bash · 1.2s — npm test
 *   expanded:  the full command (dim), then the full output
 *              (Ctrl+O / click, same as every other row)
 *
 * How it works: pi.registerToolRenderer() (public API, pi >= 1.0.1) swaps
 * the rendering of `bash` only — execution, schema, model context, and every
 * other tool are untouched; the resolver delegates to next() for everything
 * it does not own. renderShell: "self" drops the native Box; the row renders
 * its own flat lines instead. Spotlight's tool fold leaves self-shell rows
 * alone (its settled check excludes renderShell "self"), so the two
 * coexist: tools-compact owns the bash line, spotlight keeps its
 * live-expand/collapse and header fold for the other tools.
 *
 * Display-only: the session file, model context, and compaction are never
 * touched. The resolver is registered exactly once per process (flag on
 * globalThis, same discipline as display.ts) and a module-level flag it
 * reads decides whether it claims `bash`, so /berszi tools-compact off
 * restores stock rendering for new rows without any unregistering. Rows
 * already on screen keep their look until /reload.
 *
 * Tested against pi 1.6.0 (registerToolRenderer + renderShell "self").
 */

// ── Rendering ──────────────────────────────────────────────────────────

type Kind = "live" | "partial" | "settled" | "expanded";

interface Spec {
	kind: Kind;
	command: string;
	output: string;
	durationMs: number | undefined;
	isError: boolean;
	theme: Theme;
}

/** One line of a settled command, the rest elided. */
function commandPreview(command: string): string {
	const lines = command.split("\n").map((l) => l.trim()).filter(Boolean);
	if (!lines.length) return "";
	const head = lines[0];
	return lines.length > 1 ? `${head} …` : head;
}

function formatDuration(ms: number | undefined): string {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
	if (ms < 60000) return `${Math.round(ms / 1000)}s`;
	const m = Math.floor(ms / 60000);
	const s = Math.round((ms % 60000) / 1000);
	return `${m}m ${String(s).padStart(2, "0")}s`;
}

/** Streaming tail: the last N non-empty lines of a live output. */
function outputTail(output: string, lines = 12): string {
	const ls = output.split("\n");
	const kept: string[] = [];
	for (let i = ls.length - 1; i >= 0 && kept.length < lines; i--) {
		if (ls[i].trim() === "") continue;
		kept.push(ls[i]);
	}
	if (kept.length === ls.length) return output;
	kept.reverse();
	return `…\n${kept.join("\n")}`;
}

class ZeroLine {
	render(_width: number): string[] {
		return [];
	}
	invalidate(): void {}
}

/**
 * The flat row body. A small component (not a Text) because the settled and
 * live lines must be truncated to the terminal width, not wrapped — wrapping
 * a long command would re-create the multi-line block this feature removes.
 */
class BashCompactLine {
	private readonly spec: Spec;
	private cachedWidth: number | undefined;
	private cached: string[] = [];

	constructor(spec: Spec) {
		this.spec = spec;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cached = [];
	}

	render(width: number): string[] {
		if (this.cached.length && this.cachedWidth === width) return this.cached;
		const { theme: t, command, output, durationMs, isError } = this.spec;
		const w = Math.max(10, width);
		const preview = commandPreview(command);
		let lines: string[];

		switch (this.spec.kind) {
			case "live": {
				const prefix = t.fg("toolTitle", t.bold("● bash ")) + t.fg("muted", "$ ");
				const budget = Math.max(1, w - visibleWidth(prefix) - 1);
				lines = [preview ? prefix + truncateToWidth(preview, budget, "…") : prefix.trimEnd()];
				break;
			}
			case "partial": {
				lines = output ? wrapTextWithAnsi(t.fg("toolOutput", outputTail(output)), w) : [];
				break;
			}
			case "settled": {
				const dur = formatDuration(durationMs);
				const prefix =
					t.fg(isError ? "error" : "success", isError ? "✗" : "⏺") +
					t.fg("toolTitle", t.bold(" bash")) +
					(dur ? t.fg("muted", ` · ${dur}`) : "");
				const budget = w - visibleWidth(prefix) - 4;
				lines = [
					budget >= 8 && preview
						? prefix + t.fg("muted", ` — ${truncateToWidth(preview, budget, "…")}`)
						: prefix.trimEnd(),
				];
				break;
			}
			case "expanded": {
				const ls: string[] = [];
				ls.push(...wrapTextWithAnsi(t.fg("dim", `$ ${command || "(no command)"}`), w));
				if (output) ls.push(...wrapTextWithAnsi(t.fg("toolOutput", output), w));
				lines = ls;
				break;
			}
		}

		this.cached = lines;
		this.cachedWidth = width;
		return lines;
	}
}

// ── Renderer ───────────────────────────────────────────────────────────

const TOOLS = new Set(["bash"]);

interface CompactContext {
	args?: Record<string, unknown>;
	expanded?: boolean;
	isPartial?: boolean;
	durationMs?: number;
	isError?: boolean;
}

const commandOf = (args: unknown): string => {
	const a = (args ?? {}) as Record<string, unknown>;
	return typeof a.command === "string" ? a.command : "";
};

const outputOf = (result: unknown): string => {
	const r = (result ?? {}) as { content?: Array<{ type?: string; text?: string }> };
	return (r.content ?? [])
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text as string)
		.join("\n");
};

// The renderer reads one global flag; the resolver itself is registered at
// most once per process. globalThis survives factory re-runs (/reload), the
// same discipline display.ts uses for its prototype patches.
const STATE_KEY = Symbol.for("berszi.toolsCompact.state");
const g = globalThis as Record<symbol, unknown>;
interface Gs {
	active: boolean;
	registered: boolean;
}
const state = (): Gs => {
	let s = g[STATE_KEY] as Gs | undefined;
	if (!s) {
		s = { active: false, registered: false };
		g[STATE_KEY] = s;
	}
	return s;
};

// Row-local shared state (pi's rendererState): the call slot renders
// before the result slot in each display update, so the result slot sets
// finalSeen and the call slot picks it up on the next (same-frame-invalida-
// ted) render. At most one transient frame shows the live line in place of
// the settled one — the row never renders both.
interface RowState {
	finalSeen?: boolean;
}
const rowStateOf = (context: unknown): RowState => {
	const st = (context as { state?: unknown } | undefined)?.state;
	return (st && typeof st === "object" ? (st as RowState) : {}) as RowState;
};

const resolver: ToolRendererResolver = (toolName, next): ToolRenderers | undefined => {
	if (!state().active || !TOOLS.has(toolName)) return next();
	return {
		renderShell: "self",
		renderCall: (args, theme, context) => {
			const ctx = (context ?? {}) as CompactContext;
			const st = rowStateOf(context);
			if (st.finalSeen === true && ctx.isPartial !== true) {
				// Settled: this slot owns the single line (duration + error
				// state are on the shared context). Expanded: the result slot
				// carries the full command + output, so the call goes quiet.
				if (ctx.expanded === true) return new ZeroLine();
				return new BashCompactLine({
					kind: "settled",
					command: commandOf(args),
					output: "",
					durationMs: ctx.durationMs,
					isError: ctx.isError === true,
					theme,
				});
			}
			return new BashCompactLine({
				kind: "live",
				command: commandOf(args),
				output: "",
				durationMs: undefined,
				isError: false,
				theme,
			});
		},
		renderResult: (result, options, theme, context) => {
			const ctx = (context ?? {}) as CompactContext;
			if (options.isPartial) {
				// Live: streaming tail under the call line.
				return new BashCompactLine({
					kind: "partial",
					command: commandOf(ctx.args),
					output: outputOf(result),
					durationMs: undefined,
					isError: false,
					theme,
				});
			}
			rowStateOf(context).finalSeen = true;
			if (options.expanded) {
				// Full command (dim) then full output; the call slot is quiet.
				return new BashCompactLine({
					kind: "expanded",
					command: commandOf(ctx.args),
					output: outputOf(result),
					durationMs: ctx.durationMs,
					isError: ctx.isError === true,
					theme,
				});
			}
			// Settled + collapsed: the call slot renders the one line.
			return new ZeroLine();
		},
	};
};

// ── Feature API for the entry (index.ts) ────────────────────────────────

export const toolsCompactFeature = {
	name: "tools-compact",
	description: "flat one-line bash rows (command + duration, no tool box)",
	enable(pi: ExtensionAPI): boolean {
		if (typeof pi.registerToolRenderer !== "function") return false;
		if (!state().registered) {
			try {
				pi.registerToolRenderer(resolver);
				state().registered = true;
			} catch {
				return false;
			}
		}
		state().active = true;
		return true;
	},
	disable(): boolean {
		// The resolver is a pass-through while inactive; nothing to detach.
		state().active = false;
		return true;
	},
	attached(): boolean {
		return state().registered && state().active;
	},
};
