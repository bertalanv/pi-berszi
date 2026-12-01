import type { ExtensionAPI, Theme, ToolRendererResolver, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * berszi — tools-compact feature (flat one-line tool rows)
 *
 * The stock tool row is a boxed shell: a leading blank line plus a Box with
 * one line of padding top and bottom on a full-width background, so even a
 * settled, result-hidden row still owns ~4 colored lines. This feature
 * replaces the `bash` and `read` rows with flat, box-free lines:
 *
 *   bash live:      ● bash $ git log --oneline | head -5
 *                   <streaming output tail>
 *   bash settled:   ⏺ bash · 0.3s — git log --oneline | head -5
 *   bash failed:    ✗ bash · 1.2s — npm test
 *   read live:      ● read /path/to/file:10-40
 *   read settled:   ⏺ read · 0.1s — /path/to/file:10-40
 *   expanded:       the full call header (dim), then the full output
 *                   (Ctrl+O / click, same as every other row)
 *
 * `write` and `edit` deliberately keep the stock renderer: their results
 * (the written content, the diff) are what the user wants to see without
 * an extra click.
 *
 * How it works: pi.registerToolRenderer() (public API) swaps the rendering
 * of the claimed tools only — execution, schema, model context, and every
 * other tool are untouched; the resolver delegates to next() for everything
 * it does not own. renderShell: "self" drops the native Box; the row renders
 * its own flat lines instead. Spotlight's tool fold leaves self-shell rows
 * alone (its settled check excludes renderShell "self"), so the two
 * coexist: tools-compact owns the claimed lines, spotlight keeps its
 * live-expand/collapse and header fold for the other tools.
 *
 * Display-only: the session file, model context, and compaction are never
 * touched. pi replaces the extension runner on /reload and on in-process
 * session swaps, and registerToolRenderer binds to the current runner
 * only — so the resolver is re-registered on every factory run. The
 * globalThis state (same discipline as display.ts) survives the re-runs
 * and decides whether the resolver claims `bash` or `read`, so
 * /berszi tools-compact off restores stock rendering for new rows
 * without any unregistering. Rows already on screen keep their look
 * until /reload.
 *
 * Adding a tool: extend TOOLS plus a preview/header case below.
 *
 * Tested against pi 1.6.0 (registerToolRenderer + renderShell "self").
 */

// ── Per-tool call formatting ───────────────────────────────────────────

interface ToolArgs {
	command?: unknown;
	path?: unknown;
	offset?: unknown;
	limit?: unknown;
}

const argsOf = (args: unknown): ToolArgs => (args ?? {}) as ToolArgs;

/** One line of a bash command, the rest elided. */
function commandPreview(command: unknown): string {
	if (typeof command !== "string") return "";
	const lines = command.split("\n").map((l) => l.trim()).filter(Boolean);
	if (!lines.length) return "";
	const head = lines[0];
	return lines.length > 1 ? `${head} …` : head;
}

/** A read target: the path, plus :start-end when an offset/limit was given. */
function readPreview(args: ToolArgs): string {
	const p = typeof args.path === "string" ? args.path : "";
	if (!p) return "";
	const off = typeof args.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
	if (off === undefined) return p;
	const lim = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
	return lim !== undefined ? `${p}:${off}-${off + lim}` : `${p}:${off}`;
}

/** Dim header for the expanded view (full detail, no truncation). */
function expandedHeader(tool: string, args: ToolArgs): string {
	if (tool === "read") return `read ${readPreview(args) || "(no path)"}`;
	return `$ ${typeof args.command === "string" && args.command ? args.command : "(no command)"}`;
}

// ── Rendering ──────────────────────────────────────────────────────────

type Kind = "live" | "partial" | "settled" | "expanded";

interface Spec {
	kind: Kind;
	toolName: string;
	/** bash only: the live line carries a "$" before the preview. */
	dollar: boolean;
	/** read only: long previews truncate from the left (the path tail
	 *  is the meaningful part), bash commands from the right. */
	leftTruncate: boolean;
	preview: string;
	header: string;
	output: string;
	durationMs: number | undefined;
	isError: boolean;
	theme: Theme;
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

/** Left-truncate to maxWidth, keeping the tail (for paths). */
function truncateLeft(text: string, maxWidth: number): string {
	if (visibleWidth(text) <= maxWidth) return text;
	let acc = "";
	let w = 0;
	for (let i = text.length - 1; i >= 0; i--) {
		const ch = text[i];
		const cw = visibleWidth(ch);
		if (w + cw > maxWidth) break;
		acc = ch + acc;
		w += cw;
	}
	return `…${acc}`;
}

const truncatePreview = (preview: string, budget: number, left: boolean): string =>
	left ? truncateLeft(preview, budget) : truncateToWidth(preview, budget, "…");

class ZeroLine {
	render(_width: number): string[] {
		return [];
	}
	invalidate(): void {}
}

/**
 * The flat row body. A small component (not a Text) because the settled and
 * live lines must be truncated to the terminal width, not wrapped — wrapping
 * a long command or path would re-create the multi-line block this feature
 * removes.
 */
class CompactToolLine {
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
		const { theme: t, toolName, dollar, leftTruncate, preview, header, output, durationMs, isError } = this.spec;
		const w = Math.max(10, width);
		let lines: string[];

		switch (this.spec.kind) {
			case "live": {
				const prefix = t.fg("toolTitle", t.bold(`● ${toolName} `)) + (dollar ? t.fg("muted", "$ ") : "");
				const budget = Math.max(1, w - visibleWidth(prefix) - 1);
				lines = [
					preview
						? prefix + truncatePreview(preview, budget, leftTruncate)
						: prefix.trimEnd(),
				];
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
					t.fg("toolTitle", t.bold(` ${toolName}`)) +
					(dur ? t.fg("muted", ` · ${dur}`) : "");
				const budget = w - visibleWidth(prefix) - 4;
				lines = [
					budget >= 8 && preview
						? prefix + t.fg("muted", ` — ${truncatePreview(preview, budget, leftTruncate)}`)
						: prefix.trimEnd(),
				];
				break;
			}
			case "expanded": {
				const ls: string[] = [];
				ls.push(...wrapTextWithAnsi(t.fg("dim", header), w));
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

/** Claimed tools. `write`/`edit` stay stock on purpose (see header). */
const TOOLS = new Set(["bash", "read"]);
/** Tools whose preview is a path (left-truncated) rather than a command. */
const PATH_TOOLS = new Set(["read"]);

interface CompactContext {
	args?: Record<string, unknown>;
	expanded?: boolean;
	isPartial?: boolean;
	durationMs?: number;
	isError?: boolean;
}

const outputOf = (result: unknown): string => {
	const r = (result ?? {}) as { content?: Array<{ type?: string; text?: string }> };
	return (r.content ?? [])
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text as string)
		.join("\n");
};

// The renderer reads one global flag. globalThis survives factory re-runs
// (/reload, session swaps), the same discipline display.ts uses for its
// prototype patches. The resolver itself is re-registered on every factory
// run: pi's extension runner (and its toolRenderers list) is replaced on
// each reload, so a process-wide "registered once" guard would silently
// drop the resolver from every runner after the first.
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

const specOf = (toolName: string, ctx: CompactContext, kind: Kind, result: unknown): Omit<Spec, "theme"> => {
	const args = argsOf(ctx.args);
	return {
		kind,
		toolName,
		dollar: toolName === "bash",
		leftTruncate: PATH_TOOLS.has(toolName),
		preview: toolName === "read" ? readPreview(args) : commandPreview(args.command),
		header: expandedHeader(toolName, args),
		output: kind === "partial" || kind === "expanded" ? outputOf(result) : "",
		durationMs: ctx.durationMs,
		isError: ctx.isError === true,
	};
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
				// carries the full header + output, so the call goes quiet.
				if (ctx.expanded === true) return new ZeroLine();
				return new CompactToolLine({
					...specOf(toolName, ctx, "settled", undefined),
					theme,
				});
			}
			const args2 = argsOf(args);
			return new CompactToolLine({
				kind: "live",
				toolName,
				dollar: toolName === "bash",
				leftTruncate: PATH_TOOLS.has(toolName),
				preview: toolName === "read" ? readPreview(args2) : commandPreview(args2.command),
				header: expandedHeader(toolName, args2),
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
				return new CompactToolLine({ ...specOf(toolName, ctx, "partial", result), theme });
			}
			rowStateOf(context).finalSeen = true;
			if (options.expanded) {
				// Full header then full output; the call slot is quiet.
				return new CompactToolLine({ ...specOf(toolName, ctx, "expanded", result), theme });
			}
			// Settled + collapsed: the call slot renders the one line.
			return new ZeroLine();
		},
	};
};

// ── Feature API for the entry (index.ts) ────────────────────────────────

export const toolsCompactFeature = {
	name: "tools-compact",
	description: "flat one-line bash/read rows (command or path + duration, no tool box)",
	enable(pi: ExtensionAPI): boolean {
		if (typeof pi.registerToolRenderer !== "function") return false;
		try {
			// Every factory run binds to the runner that is current at that
			// moment; /reload and session swaps replace the runner and re-run
			// the factory, so registering unconditionally keeps the resolver
			// attached. A second registration on the same runner is harmless
			// (the first resolver in the chain wins, the rest never see the
			// claimed tools).
			pi.registerToolRenderer(resolver);
		} catch {
			return false;
		}
		state().registered = true;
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
