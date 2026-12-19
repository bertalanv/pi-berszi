import { compact, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BASALT_PROVIDER, GLIMMER_PROVIDER, VLLM_PROVIDER } from "./models.js";

/**
 * berszi — compaction feature (low-effort summarization for local models)
 *
 * pi compacts long sessions with a summarization LLM call that always runs
 * at the session's current thinking level, and pi has no setting to change
 * that. For the local vLLM models that means a mechanical summarization
 * runs at full effort on slow local inference.
 *
 * When the active model belongs to a bundled local provider (vllm, basalt or
 * glimmer),
 * this feature re-runs pi's own compact() for that model with the thinking
 * level pinned to "low" — same model, same cut point, same prompt, same
 * persistence; only the effort of the summarization call differs. Every other
 * model (cloud Qwen, DeepSeek, Claude via pi-claude-bridge, ...) is left
 * alone: the hook returns undefined and pi compacts as usual.
 *
 * The match is on the provider, not a model-ID list, so the feature cannot
 * silently drift out of sync with the models feature: every model the
 * bundle registers under those providers is covered, plus any model a local
 * models.json adds under the same provider IDs.
 *
 * "low" only reaches the servers because models.ts keeps it a supported
 * thinking level (a nulled thinkingLevelMap entry would clamp it upward) and
 * maps it to a wire value the server accepts.
 *
 * On failure: one short warning, then pi's built-in compaction. Never
 * cancels, never crashes the session; an aborted (Esc) compaction is silent.
 */

const LOW_EFFORT_THINKING_LEVEL = "low";
// pi 1.4 double-uses reserveTokens: it is the trigger headroom (compact when
// context > window - reserveTokens) AND the summary output budget (cap =
// min(0.8 * reserveTokens, model.maxTokens)). Per-model trigger reserves
// live in settings.json and are smaller, so the hook raises the prepared
// budget to the smallest value whose 0.8x still covers SUMMARY_OUTPUT_CAP —
// that is what lets the trigger and the summary cap differ. pi computes the
// trigger before the hook and never reuses preparation afterwards, so this
// only affects the summarization call below. A model whose maxTokens is
// below SUMMARY_OUTPUT_CAP keeps maxTokens as its (lower) cap.
const SUMMARY_OUTPUT_CAP = 38077;
const SUMMARY_RESERVE_TOKENS = Math.ceil(SUMMARY_OUTPUT_CAP / 0.8); // 47,597
// The bundled local providers (models.ts): their models compact at low
// effort, everything else runs pi's built-in compaction.
const LOCAL_PROVIDERS = [VLLM_PROVIDER, BASALT_PROVIDER, GLIMMER_PROVIDER];

type FileOps = { read: Set<string>; edited: Set<string> };

/**
 * pi does not carry file lists over from hook-provided compactions (its own
 * carry-over only merges details from entries it generated itself), so merge
 * the previous compaction's lists back into the preparation pi handed over.
 * Without this, the lists would silently vanish after two rounds of hook
 * compaction. Defensive shape checks guard against foreign details.
 */
function restorePreviousFileOps(fileOps: FileOps, branchEntries: { type: string; details?: unknown }[]): void {
	const previous = [...branchEntries].reverse().find((entry) => entry.type === "compaction");
	const details = previous?.details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
	if (!details) return;
	for (const f of Array.isArray(details.readFiles) ? details.readFiles : []) if (typeof f === "string") fileOps.read.add(f);
	for (const f of Array.isArray(details.modifiedFiles) ? details.modifiedFiles : []) if (typeof f === "string") fileOps.edited.add(f);
}

// The factory runs multiple times per process; each run's pi object holds
// its own handlers, and only the last run's object is live. A module-level
// guard would skip attaching to the live object (the chime.ts bug) — track
// per object instead.
const detachFns = new Map<ExtensionAPI, () => void>();

export const compactionFeature = {
	name: "compaction",
	description: "compact local vllm/basalt/glimmer sessions at low thinking effort (same model, pi's own compact())",
	enable(pi: ExtensionAPI): boolean {
		if (detachFns.has(pi)) return true; // already attached to this object (idempotent)
		try {
			const off = pi.on("session_before_compact", async (event, ctx) => {
				const model = ctx.model;
				if (!model || !LOCAL_PROVIDERS.includes(model.provider)) return; // built-in compaction
				// Already aborted (Esc landed before the hook ran): compact() would not
				// throw on a pre-aborted signal — it would return an empty summary, and
				// returning that would persist a useless compaction entry. Do nothing.
				if (event.signal.aborted) return;

				try {
					const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
					if (!auth.ok) throw new Error(auth.error);
					restorePreviousFileOps(event.preparation.fileOps, event.branchEntries);
					event.preparation.settings.reserveTokens = Math.max(
						event.preparation.settings.reserveTokens,
						SUMMARY_RESERVE_TOKENS,
					);
					const compaction = await compact(
						event.preparation,
						model,
						auth.apiKey,
						auth.headers,
						event.customInstructions,
						event.signal,
						LOW_EFFORT_THINKING_LEVEL,
						undefined,
						auth.env,
					);
					return { compaction };
				} catch (error) {
					if (event.signal.aborted) return; // Esc: silent, like pi's own aborts
					const message = error instanceof Error ? error.message : String(error);
					try {
						ctx.ui?.notify?.(`local-compaction: ${message} — using pi's built-in compaction`, "warning");
					} catch {
						/* non-interactive mode: the fallback still happens */
					}
					return;
				}
			});
			detachFns.set(pi, off);
			return true;
		} catch {
			// fail-open: pi's built-in compaction is unaffected
			return false;
		}
	},
	disable(_pi: ExtensionAPI): boolean {
		for (const off of detachFns.values()) {
			try {
				off();
			} catch {
				/* already gone */
			}
		}
		detachFns.clear();
		return true;
	},
	attached(): boolean {
		return detachFns.size > 0;
	},
};
