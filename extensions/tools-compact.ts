import { renderDiff, type ExtensionAPI, type Theme, type ToolRendererResolver, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * berszi — tools-compact feature (flat one-line tool rows)
 *
 * The stock tool row is a boxed shell: a leading blank line plus a Box with
 * one line of padding top and bottom on a full-width background, so even a
 * settled, result-hidden row still owns ~4 colored lines. This feature
 * replaces the `bash`, `read`, `write`, and `edit` rows with flat,
 * box-free lines:
 *
 *   bash live:      ● bash $ git log --oneline | head -5 · 1.2s
 *                   <streaming output tail>
 *   bash settled:   ⏺ bash · 0.3s — git log --oneline | head -5
 *   bash failed:    ✗ bash · 1.2s — npm test
 *   read live:      ● read /path/to/file:10-40
 *   read settled:   ⏺ read · 0.1s — /path/to/file:10-40
 *   write settled:  ⏺ write · 0.1s — /path/to/file
 *   edit settled:   ⏺ edit · 0.3s — /path/to/file
 *   expanded:       the full call header (dim), then the full output
 *                   (Ctrl+O / click, same as every other row)
 *
 * The live line carries a ticking elapsed time after the preview
 * (· 1.2s) while the tool executes — useful to watch long test commands
 * run; it is replaced by the final duration on the settled line.
 *
 * `edit` was previously left stock on purpose (its diff stayed visible
 * without an extra click), but the stock row is a Box with a full-width
 * success background plus the diff — so `edit` is claimed too, and its
 * diff only shows on expand, rendered through pi's public `renderDiff()`
 * from `result.details.diff`. For `write`, the expanded view shows the
 * written content from the call arguments (the result itself is only
 * "Successfully wrote to <path>").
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
	content?: unknown;
	offset?: unknown;
	limit?: unknown;
	edits?: unknown;
	oldText?: unknown;
	newText?: unknown;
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

/** A read/write target: the path, plus :start-end when an offset/limit was given. */
function pathPreview(args: ToolArgs): string {
	const p = typeof args.path === "string" ? args.path : "";
	if (!p) return "";
	const off = typeof args.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
	if (off === undefined) return p;
	const lim = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
	return lim !== undefined ? `${p}:${off}-${off + lim}` : `${p}:${off}`;
}

/** Dim header for the expanded view (full detail, no truncation). */
function expandedHeader(tool: string, args: ToolArgs): string {
	if (tool === "read") return `read ${pathPreview(args) || "(no path)"}`;
	if (tool === "write") return `write ${typeof args.path === "string" ? args.path : "(no path)"}`;
	if (tool === "edit") return `edit ${typeof args.path === "string" ? args.path : "(no path)"}`;
	return `$ ${typeof args.command === "string" && args.command ? args.command : "(no command)"}`;
}

/** The written content of a `write` call — the result text is only a
 *  confirmation, so the expanded view shows the arguments instead. */
const writtenContentOf = (args: ToolArgs): string =>
	typeof args.content === "string" ? (args.content as string) : "";

interface EditPair {
	oldText: string;
	newText: string;
}

const isEditPair = (v: unknown): v is EditPair =>
	!!v && typeof v === "object" && typeof (v as EditPair).oldText === "string" && typeof (v as EditPair).newText === "string";

/** The edits of an `edit` call, in any shape pi accepts: an `edits` array,
 *  a legacy single `{ oldText, newText }` pair, or `edits` as a JSON string
 *  (some models send it that way; pi's prepareArguments normalizes it). */
function editsOf(args: ToolArgs): EditPair[] {
	let list: unknown = args.edits;
	if (typeof list === "string") {
		try {
			const parsed = JSON.parse(list);
			list = Array.isArray(parsed) ? parsed : isEditPair(parsed) ? [parsed] : [];
		} catch {
			return [];
		}
	}
	if (Array.isArray(list)) return list.filter(isEditPair);
	if (isEditPair(args)) return [args];
	return [];
}

/** The display diff pi computed for a settled `edit` result. */
const editDiffOf = (result: unknown): string | undefined => {
	const d = (result ?? {}) as { details?: { diff?: unknown } };
	return typeof d.details?.diff === "string" && d.details.diff ? d.details.diff : undefined;
};

/** Fallback diff from the call arguments alone — for stored results that
 *  predate `details.diff`. `-` lines are the old text, `+` the new text. */
function editsFallbackOf(args: ToolArgs): string {
	const edits = editsOf(args);
	if (!edits.length) return "";
	return edits
		.map((e) =>
			[...e.oldText.split("\n").map((l) => `-${l}`), ...e.newText.split("\n").map((l) => `+${l}`)].join("\n"),
		)
		.join("\n");
}

/** `renderDiff` (public pi API) with a plain-text fallback if the theme
 *  has not been initialized yet. */
const renderDiffSafe = (diff: string): string => {
	try {
		return renderDiff(diff);
	} catch {
		return diff;
	}
};

// ── Rendering ──────────────────────────────────────────────────────────

type Kind = "live" | "partial" | "settled" | "expanded";

interface Spec {
	kind: Kind;
	toolName: string;
	/** bash only: the live line carries a "$" before the preview. */
	dollar: boolean;
	/** path tools (read/write): long previews truncate from the left (the
	 *  path tail is the meaningful part), bash commands from the right. */
	leftTruncate: boolean;
	preview: string;
	header: string;
	output: string;
	/** expanded kind only: `output` is already themed (renderDiff) and
	 *  must not be re-wrapped in toolOutput. */
	diff?: boolean;
	/** live kind only: when execution started (row-local state) — the live
	 *  line appends a ticking `· <elapsed>` after the preview. */
	startedAt: number | undefined;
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
		const cacheable = this.spec.kind !== "live";
		if (cacheable && this.cached.length && this.cachedWidth === width) return this.cached;
		const { theme: t, toolName, dollar, leftTruncate, preview, header, output, durationMs, isError } = this.spec;
		const w = Math.max(10, width);
		let lines: string[];

		switch (this.spec.kind) {
			case "live": {
				const elapsed = this.spec.startedAt
					? formatDuration(Date.now() - this.spec.startedAt)
					: "";
				const suffix = elapsed ? ` · ${elapsed}` : "";
				const prefix = t.fg("toolTitle", t.bold(`● ${toolName} `)) + (dollar ? t.fg("muted", "$ ") : "");
				const budget = Math.max(1, w - visibleWidth(prefix) - visibleWidth(suffix) - 1);
				lines = [
					preview
						? prefix + truncatePreview(preview, budget, leftTruncate) + suffix
						: prefix.trimEnd() + suffix,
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
				if (output) {
					ls.push(...(this.spec.diff ? wrapTextWithAnsi(output, w) : wrapTextWithAnsi(t.fg("toolOutput", output), w)));
				}
				lines = ls;
				break;
			}
		}

		this.cached = cacheable ? lines : [];
		this.cachedWidth = cacheable ? width : undefined;
		return lines;
	}
}

// ── Renderer ───────────────────────────────────────────────────────────

/** Claimed tools. */
const TOOLS = new Set(["bash", "read", "write", "edit"]);
/** Tools whose preview is a path (left-truncated) rather than a command. */
const PATH_TOOLS = new Set(["read", "write", "edit"]);

interface CompactContext {
	args?: Record<string, unknown>;
	expanded?: boolean;
	isPartial?: boolean;
	executionStarted?: boolean;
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
// the settled one — the row never renders both. execStartedAt anchors the
// live elapsed timer to the moment execution began (survives the per-frame
// component re-creation).
interface RowState {
	finalSeen?: boolean;
	execStartedAt?: number;
}
const rowStateOf = (context: unknown): RowState => {
	const st = (context as { state?: unknown } | undefined)?.state;
	return (st && typeof st === "object" ? (st as RowState) : {}) as RowState;
};

const specOf = (
	toolName: string,
	ctx: CompactContext,
	kind: Kind,
	result: unknown,
	startedAt?: number,
): Omit<Spec, "theme"> => {
	const args = argsOf(ctx.args);
	const isError = ctx.isError === true;
	// Expanded `edit` shows the diff (pi's own rendering when the result
	// carries one, else the args fallback); a failed edit shows the error.
	const editDiff = toolName === "edit" && kind === "expanded" ? editDiffOf(result) : undefined;
	return {
		kind,
		toolName,
		dollar: toolName === "bash",
		leftTruncate: PATH_TOOLS.has(toolName),
		preview: PATH_TOOLS.has(toolName) ? pathPreview(args) : commandPreview(args.command),
		header: expandedHeader(toolName, args),
		output:
			kind === "partial" || kind === "expanded"
				? toolName === "edit"
					? editDiff
						? renderDiffSafe(editDiff)
						: isError
							? outputOf(result)
							: editsFallbackOf(args) || outputOf(result)
					: toolName === "write"
						? writtenContentOf(args) || outputOf(result)
						: outputOf(result)
				: "",
		diff: !!editDiff,
		startedAt: kind === "live" ? startedAt : undefined,
		durationMs: ctx.durationMs,
		isError,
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
			// Anchor the elapsed timer the first frame execution is live.
			if (ctx.executionStarted === true && st.execStartedAt === undefined) {
				st.execStartedAt = Date.now();
			}
			return new CompactToolLine({
				kind: "live",
				toolName,
				dollar: toolName === "bash",
				leftTruncate: PATH_TOOLS.has(toolName),
				preview: PATH_TOOLS.has(toolName) ? pathPreview(args2) : commandPreview(args2.command),
				header: expandedHeader(toolName, args2),
				output: "",
				startedAt: st.execStartedAt,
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
	description: "flat one-line bash/read/write/edit rows (command or path + duration, no tool box, live elapsed timer)",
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
