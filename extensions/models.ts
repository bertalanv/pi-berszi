import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/**
 * spotlight — models feature (bundled model config)
 *
 * Mirror of the author's local vLLM, Basalt, Strata, Glimmer, and MLX (Dory) providers, shipped inside the
 * extension: every machine that has berszi installed gets the same models
 * without the extension writing to models.json.
 * pi.registerProvider() is the supported extension API: the call is queued
 * during initial load and applied once the runner binds its context, so the
 * models are available from the first session (no /reload). Re-registration
 * replaces the provider's models, so it stays idempotent. If a local
 * models.json also defines the provider under the same ID, the extension
 * layer composes on top of it (same model IDs → identical result). Edit
 * this file to change what the extension ships.
 */

export const VLLM_PROVIDER = "vllm";
const VLLM_BASE_URL = "http://100.116.35.7:8000/v1";
// The local vLLM server ignores the key; the literal dummy value marks the
// provider as auth-configured so pi's model picker lists the models.
const VLLM_API_KEY = "EMPTY";
// models.json expresses `compat` at provider level; the extension API takes
// it per model, so it is applied to each entry. supportsReasoningEffort is
// load-bearing: without it pi never puts reasoning_effort on the wire.
const VLLM_COMPAT = { supportsDeveloperRole: false, supportsReasoningEffort: true };
// Thinking policy for the local Qwen models. The map values are what goes on
// the wire as reasoning_effort (openai-completions, supportsReasoningEffort):
// the session normally runs at xhigh (high maps to xhigh too). Every level stays
// supported (no nulls) — the compaction feature re-runs pi's compact() at
// "low" for these models, and a nulled level would clamp it back up to
// xhigh. With these Qwen-on-vLLM setups thinking is always on, so "low" is
// the floor (even "off" sends low).
const VLLM_THINKING = {
	off: "low",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "xhigh",
	xhigh: "xhigh",
	max: "xhigh",
};
const VLLM_MODELS: ProviderModelConfig[] = [
	{
		id: "heavy/Qwen3.8-27B-FP8-VISION",
		name: "Qwen3.8-27B dense (local, FP8-VISION)",
		input: ["text", "image"],
		reasoning: true,
		thinkingLevelMap: VLLM_THINKING,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		// Window matches the engine's max_model_len exactly. The compaction
		// trigger reserve is delivered by this file (VLLM_COMPACTION_RESERVES
		// -> settings.json compaction.modelOverrides): 38,077 -> compact at
		// 224,067. maxTokens equals that reserve on purpose: it is the other
		// side of the summary cap (see compaction.ts).
		contextWindow: 262144,
		maxTokens: 38077,
		compat: VLLM_COMPAT,
	},
];

// --- Strata provider ---------------------------------------------------------
// The Strata server (same box as vLLM, port 8080). Serves one quantized
// Qwen3.8-Flash-Next GGUF. The model id is the alias Strata reports for the
// loaded model (started with --alias "heavy/Qwen3.8-Flash-Next-Q4" — heavy/
// prefix, dashes, no spaces, same shape as the vLLM model ids) — pi sends it
// verbatim, so it must stay exactly what the server lists under /v1/models.
// A local compaction override for this model keys off
// "strata/heavy/Qwen3.8-Flash-Next-Q4".
//
// No compat override and no thinkingLevelMap, on purpose: for an unknown
// local URL pi's auto-detection already picks thinkingFormat "openai" with
// supportsReasoningEffort on, so the session's thinking level rides the wire
// as reasoning_effort (Strata accepts it) and "off" sends no effort at all.
// The vLLM server gets its explicit thinking map instead, because its Qwen
// template thinks even at off — different server, different policy.
export const STRATA_PROVIDER = "strata";
const STRATA_BASE_URL = "http://100.116.35.7:8080/v1";
// The Strata server ignores the key; the literal dummy value marks the
// provider as auth-configured so pi's model picker lists the models.
const STRATA_API_KEY = "none";
const STRATA_MODELS: ProviderModelConfig[] = [
	{
		id: "heavy/Qwen3.8-Flash-Next-Q4",
		name: "heavy/Qwen3.8-Flash-Next-Q4",
		input: ["text"],
		reasoning: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262144,
		maxTokens: 32768,
	},
];

// --- Basalt provider ---------------------------------------------------------
// The Basalt server (same box as vLLM, port 8090) serves the Mistral model
// with --vision dynamic (text + image). With one model loaded, Basalt accepts
// any alias in chat requests, so -FULL and the plain id are two pi-side entries
// for the same physical model. Its Mistral support accepts three reasoning
// levels on the wire — low, high (the server default) and max — and converts
// the other names: off/minimal -> low, medium -> high, xhigh -> max. So thinking
// is always on, the usual "xhigh" session level rides the wire as "max", and
// "low" (the compaction feature's summarization level) is accepted verbatim.
export const BASALT_PROVIDER = "basalt";
const BASALT_BASE_URL = "http://100.116.35.7:8090/v1";
// The Basalt server ignores the key; the literal dummy value marks the
// provider as auth-configured so pi's model picker lists the models.
const BASALT_API_KEY = "EMPTY";
const BASALT_THINKING = {
	off: "low",
	minimal: "low",
	low: "low",
	medium: "high",
	high: "high",
	xhigh: "max",
	max: "max",
};
// Same shape as VLLM_COMPAT: supportsReasoningEffort is load-bearing (the
// levels above ride the wire as reasoning_effort), and the local server does
// not take the Anthropic-style developer role.
const BASALT_COMPAT = { supportsDeveloperRole: false, supportsReasoningEffort: true };
const BASALT_MODELS: ProviderModelConfig[] = [
	// Full-context entry for long sessions.
	{
		id: "heavy/Mistral-5-Nano-FULL",
		name: "Mistral-5-Nano FULL (local)",
		input: ["text", "image"],
		reasoning: true,
		thinkingLevelMap: BASALT_THINKING,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 786432,
		maxTokens: 36864,
		compat: BASALT_COMPAT,
	},
	// Shorter-context entry for parallel/short sessions. 264K = 264 * 1024.
	{
		id: "heavy/Mistral-5-Nano",
		name: "Mistral-5-Nano (local)",
		input: ["text", "image"],
		reasoning: true,
		thinkingLevelMap: BASALT_THINKING,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 270336,
		maxTokens: 36864,
		compat: BASALT_COMPAT,
	},
];

// --- Glimmer provider --------------------------------------------------------
// The second vLLM instance on the same box (port 8002) serves Muse-Glimmer-1.5-30B
// in NVFP4 with a 1,048,576-token FULL profile, text + image (up to 16
// images per request) and tool calling. Unlike Basalt, vLLM validates the served
// model names, so the FULL/350K split cannot invent a "-FULL" alias: the two
// pi-side profiles use the two aliases the server actually lists — both hit the
// same loaded model, the contextWindow difference is pi-side only.
//   heavy/Muse-Glimmer-1.5-30B-NVFP4 -> the 1,048,576 profile (long sessions)
//   heavy/glimmer                    -> the 358,400 profile (short/parallel sessions)
export const GLIMMER_PROVIDER = "glimmer";
const GLIMMER_BASE_URL = "http://100.116.35.7:8002/v1";
// The server ignores the key; the literal dummy value marks the provider as
// auth-configured so pi's model picker lists the models.
const GLIMMER_API_KEY = "EMPTY";
// The server takes exactly low, medium, high and xhigh on the wire and answers
// 400 for off/minimal/max (its schema lists more, its template rejects them).
// The chat template thinks at every level, so low is the floor — and low must
// stay a supported level, because the compaction feature re-runs pi's compact()
// at "low" for these models.
const GLIMMER_THINKING = {
	off: "low",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "xhigh",
};
// Same shape as VLLM_COMPAT/BASALT_COMPAT: supportsReasoningEffort is
// load-bearing (the levels above ride the wire as reasoning_effort), and the
// local server does not take the Anthropic-style developer role.
const GLIMMER_COMPAT = { supportsDeveloperRole: false, supportsReasoningEffort: true };
// Sampling is left unset on purpose: the server already applies the model card
// defaults (temperature 1.0, top_p 0.95, top_k 64).
const GLIMMER_MODELS: ProviderModelConfig[] = [
	// Full-context entry for long sessions — 1,048,576 tokens (1M).
	{
		id: "heavy/Muse-Glimmer-1.5-30B-NVFP4",
		name: "Muse-Glimmer-1.5-30B FULL (local)",
		label: "1024K",
		input: ["text", "image"],
		inputLimits: { images: { maxPerRequest: 16 } },
		reasoning: true,
		thinkingLevelMap: GLIMMER_THINKING,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1048576,
		maxTokens: 32768,
		compat: GLIMMER_COMPAT,
	},
	// Same model, shorter window: 350K = 350 * 1024, for parallel/short sessions.
	{
		id: "heavy/glimmer",
		name: "Muse-Glimmer-1.5-30B (local, 350K)",
		label: "350K",
		input: ["text", "image"],
		inputLimits: { images: { maxPerRequest: 16 } },
		reasoning: true,
		thinkingLevelMap: GLIMMER_THINKING,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 358400,
		maxTokens: 32768,
		compat: GLIMMER_COMPAT,
	},
];

// --- MLX (Dory) provider ----------------------------------------------------
// The MLX Dory server (mlx-dory) serves Nemotron-Labs-Dory2.0-4B-MLX-8bit,
// text-only, on the MacBook. A single `mlx` provider points at the Tailscale
// URL, which is also reachable from the MacBook itself, so one entry covers
// both loopback and remote sessions (replacing the earlier dory-local and
// dory-tailnet pair). The id is `macbook/Dory-2.0-4B`, the alias the
// mlx_lm.server install on the MacBook was patched to accept (added to its
// model map and to GET /v1/models, alongside the absolute model path) —
// pi sends it verbatim, and the server loads the started model. The
// unpatched server only accepted `default_model` and the absolute path, so
// do not "fix" the id back to either. No thinkingLevelMap: thinking is driven by the chat template
// itself, through chatTemplateKwargs ($var: thinking.enabled) with
// thinkingFormat "chat-template". The low-effort compaction pin and the
// per-model compaction reserves do not cover this provider (same as
// strata): a Dory session compacts with pi's built-in behavior.
export const MLX_PROVIDER = "mlx";
const MLX_BASE_URL = "https://bertalans-macbook-air.tail5cb87c.ts.net/v1";
// The server ignores the key; the literal dummy value marks the provider as
// auth-configured so pi's model picker lists the models.
const MLX_API_KEY = "EMPTY";
const MLX_COMPAT = {
	supportsDeveloperRole: false,
	thinkingFormat: "chat-template",
	chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
};
const MLX_MODELS: ProviderModelConfig[] = [
	{
		id: "macbook/Dory-2.0-4B",
		name: "macbook/Dory-2.0-4B",
		input: ["text"],
		reasoning: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		// Twice the 32,768 the model block was first drafted at.
		contextWindow: 65536,
		maxTokens: 16384,
		samplingParams: { temperature: 1.0, top_p: 0.95 },
		compat: MLX_COMPAT,
	},
];
// Provider names the Dory model was shipped under before the `mlx` rename;
// a default still pointing at one of them is dangling once it is gone.
const LEGACY_MLX_PROVIDER_NAMES = ["dory-local", "dory-tailnet"];

let vllmRegistered = false;
let basaltRegistered = false;
let strataRegistered = false;
let glimmerRegistered = false;
let mlxRegistered = false;

// --- Per-model compaction reserves ------------------------------------------
// pi triggers auto-compaction at contextWindow - reserveTokens, with the
// per-model value taken from compaction.modelOverrides["provider/modelId"]
// in <agent dir>/settings.json. There is no extension API for it, and the
// built-in default (16,384) makes the 262K models compact ~8 points late
// (93.75% instead of 85.5%), so the bundle ships these entries too and
// maintains them like the default model: missing entries are written, a
// legacy name of this server is moved to the vllm key keeping its value, and
// any other explicit value is the user's local tuning — respected, never
// overwritten. Disabling the feature drops the entries it wrote (bundled
// value under the vllm key) and never touches tuned values. A reserve must
// stay >= the model's compaction summary output budget (SUMMARY_OUTPUT_CAP,
// compaction.ts) — VISION's maxTokens and reserve are 38,077 on purpose.
const VLLM_COMPACTION_RESERVES: Record<string, number> = {
	"heavy/Qwen3.8-27B-FP8-VISION": 38077,
};
const BASALT_COMPACTION_RESERVES: Record<string, number> = {
	"heavy/Mistral-5-Nano-FULL": 24576,
	"heavy/Mistral-5-Nano": 24576,
};
const GLIMMER_COMPACTION_RESERVES: Record<string, number> = {
	"heavy/Muse-Glimmer-1.5-30B-NVFP4": 24576,
	"heavy/glimmer": 24576,
};
// Which provider each reserve map is written under in settings.json.
const COMPACTION_RESERVE_SPECS = [
	{ provider: VLLM_PROVIDER, reserves: VLLM_COMPACTION_RESERVES },
	{ provider: BASALT_PROVIDER, reserves: BASALT_COMPACTION_RESERVES },
	{ provider: GLIMMER_PROVIDER, reserves: GLIMMER_COMPACTION_RESERVES },
];

// --- Shipped default model ---------------------------------------------------
// The bundle makes glimmer/heavy/glimmer at xhigh thinking the default for new
// sessions — but only when the machine has no usable default of its own (or
// still carries one of the bundle's own earlier defaults). pi resolves
// startup models from settings.json (defaultProvider + defaultModel +
// defaultThinkingLevel); there is no extension API for defaults, so the
// feature maintains those three fields in <agent dir>/settings.json itself,
// touching nothing else:
//   - no default at all            -> set the shipped default (all three)
//   - a legacy name of this server -> rewrite the provider to vllm, keeping
//                                     the model choice if it is one of ours
//   - an earlier bundle default    -> migrate to the current default
//   - vllm/glimmer + a model we no longer ship -> fix to the shipped default
//   - any other resolvable default -> respected, never overwritten
// defaultThinkingLevel is only written together with a shipped/migrated
// default (or filled in when the shipped default is present but no level was
// ever set, or still carries an earlier shipped level — see below); any
// other explicit level the user chose is left alone, and disabling the
// feature does not drop it. Disabling the feature clears a dangling
// bundled-provider default (the provider goes away with it).
// Project-level .pi/settings.json defaults still win over the global file,
// exactly like pi's own Ctrl+S default.

const DEFAULT_PROVIDER = GLIMMER_PROVIDER;
const DEFAULT_MODEL_ID = "heavy/glimmer";
const DEFAULT_THINKING_LEVEL = "xhigh";
// Thinking levels the bundle itself previously shipped as the default for
// the shipped model. Boxes carrying them got the level from an earlier
// bundle release, so they migrate to the current level like any other
// legacy state (an explicit level other than these is the user's choice).
const LEGACY_DEFAULT_THINKING_LEVELS = ["high"];
// Model ids the bundle itself previously shipped as the default (all under
// the vllm provider). Boxes that carry them got that choice from an earlier
// bundle release, not from the user, so they migrate to the current default
// like any other legacy state (any other shipped model is still the user's
// choice and stays respected).
const LEGACY_DEFAULT_MODELS = ["heavy/Qwen3.8-27B-FP8", "heavy/Qwen3.8-27B-FP8-VISION"];
// Provider names this local server carried on the author's machines before
// the bundle; settings.json files from that era still reference them.
const LEGACY_PROVIDER_NAMES = ["vllm-tailscale", "vllm-local"];

function settingsPath(): string {
	return join(getAgentDir(), "settings.json");
}

function readSettingsFile(): { exists: boolean; settings: Record<string, unknown> | undefined } {
	try {
		const parsed = JSON.parse(readFileSync(settingsPath(), "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { exists: true, settings: undefined }; // corrupt: never rewrite
		}
		return { exists: true, settings: parsed as Record<string, unknown> };
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { exists: false, settings: undefined };
		return { exists: true, settings: undefined }; // unreadable/corrupt: never rewrite
	}
}

/** Atomic patch of settings.json: merge over the read base, tmp file + rename. */
function writeSettings(base: Record<string, unknown> | undefined, patch: Record<string, unknown>): boolean {
	try {
		const next: Record<string, unknown> = { ...(base ?? {}), ...patch };
		const path = settingsPath();
		writeFileSync(`${path}.berszi-tmp`, JSON.stringify(next, null, 2) + "\n", "utf-8");
		renameSync(`${path}.berszi-tmp`, path); // atomic on the same filesystem
		return true;
	} catch {
		return false; // fail-open: the default simply stays as-is
	}
}

/** The shipped default as written to settings.json (all three fields). */
function shippedDefault(): Record<string, unknown> {
	return {
		defaultProvider: DEFAULT_PROVIDER,
		defaultModel: DEFAULT_MODEL_ID,
		defaultThinkingLevel: DEFAULT_THINKING_LEVEL,
	};
}

/** Returns the new default (provider/model[ • thinking]) when a fix was written, else undefined. */
function ensureDefaultModel(): { newDefault: string; previous: string } | undefined {
	const { exists, settings } = readSettingsFile();
	if (!exists || settings === undefined) {
		if (!exists) {
			// Fresh machine: pi owns this file, but creating it with just the
			// three default fields is safe — pi merges field-by-field on save.
			if (writeSettings(undefined, shippedDefault())) {
				return {
					newDefault: `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID} • ${DEFAULT_THINKING_LEVEL}`,
					previous: "(none)",
				};
			}
		}
		return; // corrupt/unreadable: never rewrite by hand
	}
	const provider = typeof settings.defaultProvider === "string" ? settings.defaultProvider : undefined;
	const model = typeof settings.defaultModel === "string" ? settings.defaultModel : undefined;
	const thinking = typeof settings.defaultThinkingLevel === "string" ? settings.defaultThinkingLevel : undefined;
	const previous = provider || model ? `${provider ?? "?"}/${model ?? "?"}${thinking ? ` • ${thinking}` : ""}` : "(none)";
	const shippedIds = VLLM_MODELS.map((m) => m.id);
	const glimmerIds = GLIMMER_MODELS.map((m) => m.id);
	const isLegacyDefault =
		model !== undefined &&
		LEGACY_DEFAULT_MODELS.includes(model) &&
		(provider === VLLM_PROVIDER || (provider !== undefined && LEGACY_PROVIDER_NAMES.includes(provider)));

	if (provider === DEFAULT_PROVIDER && model === DEFAULT_MODEL_ID) {
		// Already the shipped default: fill in the level if none was ever
		// set, or migrate an earlier shipped level (e.g. high -> xhigh).
		// Any other explicit level is the user's choice — respect it.
		if (
			(thinking === undefined || LEGACY_DEFAULT_THINKING_LEVELS.includes(thinking)) &&
			writeSettings(settings, { defaultThinkingLevel: DEFAULT_THINKING_LEVEL })
		) {
			return { newDefault: `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID} • ${DEFAULT_THINKING_LEVEL}`, previous };
		}
		return;
	}

	// A default an earlier bundle release set: the bundle owns its own
	// defaults, so migrate it to the current one.
	if (isLegacyDefault) {
		if (writeSettings(settings, shippedDefault())) {
			return {
				newDefault: `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID} • ${DEFAULT_THINKING_LEVEL}`,
				previous,
			};
		}
		return;
	}

	// Legacy name of this same server: keep the model choice if it is one of
	// ours (an earlier bundle default was handled above). Thinking is left
	// alone — a kept model is a kept choice.
	if (provider && LEGACY_PROVIDER_NAMES.includes(provider)) {
		if (model && shippedIds.includes(model)) {
			if (writeSettings(settings, { defaultProvider: VLLM_PROVIDER })) {
				return { newDefault: `${VLLM_PROVIDER}/${model}`, previous };
			}
			return;
		}
		if (writeSettings(settings, shippedDefault())) {
			return {
				newDefault: `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID} • ${DEFAULT_THINKING_LEVEL}`,
				previous,
			};
		}
		return;
	}

	// No default at all: ship the bundle default.
	if (!provider || !model) {
		if (writeSettings(settings, shippedDefault())) {
			return {
				newDefault: `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID} • ${DEFAULT_THINKING_LEVEL}`,
				previous,
			};
		}
		return;
	}

	// Our provider, but a model id we no longer ship (renamed/removed).
	// The shipped default now lives on glimmer, so fix both fields rather
	// than pairing the new model id with the old provider.
	const mlxIds = MLX_MODELS.map((m) => m.id);
	if (
		(provider === VLLM_PROVIDER && !shippedIds.includes(model)) ||
		(provider === DEFAULT_PROVIDER && !glimmerIds.includes(model)) ||
		(provider === MLX_PROVIDER && !mlxIds.includes(model)) ||
		LEGACY_MLX_PROVIDER_NAMES.includes(provider ?? "")
	) {
		if (writeSettings(settings, shippedDefault())) {
			return {
				newDefault: `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID} • ${DEFAULT_THINKING_LEVEL}`,
				previous,
			};
		}
		return;
	}

	// A default for another provider, or one of our other shipped models:
	// the user's choice — respect it.
}

// Providers the bundle registers; a default pointing at one of them must not
// dangle after the feature is disabled.
const BUNDLED_PROVIDERS = [VLLM_PROVIDER, BASALT_PROVIDER, STRATA_PROVIDER, GLIMMER_PROVIDER, MLX_PROVIDER, ...LEGACY_MLX_PROVIDER_NAMES];

/** Clear a dangling bundled-provider default (only ours; never the user's others). */
function clearBundledDefault(): void {
	const { settings } = readSettingsFile();
	if (!settings) return;
	if (typeof settings.defaultProvider === "string" && BUNDLED_PROVIDERS.includes(settings.defaultProvider)) {
		writeSettings(settings, { defaultProvider: undefined, defaultModel: undefined }); // keys dropped
	}
}

// --- Per-model compaction reserve maintenance --------------------------------

/** The reserveTokens of one modelOverrides entry, or undefined. */
function overrideReserve(overrides: Record<string, unknown>, key: string): number | undefined {
	const entry = overrides[key];
	const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>).reserveTokens : undefined;
	return typeof value === "number" ? value : undefined;
}

/**
 * Ensure the shipped per-model compaction reserves are in settings.json.
 * Returns a notice of what changed, or undefined when nothing did.
 */
function ensureCompactionReserves(): string | undefined {
	const { exists, settings } = readSettingsFile();
	if (!exists) {
		// Fresh machine: pi owns this file; creating it with just the
		// compaction block is safe — pi merges field-by-field on save.
		const overrides: Record<string, { reserveTokens: number }> = {};
		for (const { provider, reserves } of COMPACTION_RESERVE_SPECS) {
			for (const [modelId, reserve] of Object.entries(reserves)) {
				overrides[`${provider}/${modelId}`] = { reserveTokens: reserve };
			}
		}
		if (writeSettings(undefined, { compaction: { modelOverrides: overrides } })) {
			return "compaction reserves set for the bundled models";
		}
		return;
	}
	if (settings === undefined) return; // corrupt: never rewrite by hand
	const compactionRaw = settings.compaction;
	if (compactionRaw !== undefined && (typeof compactionRaw !== "object" || compactionRaw === null || Array.isArray(compactionRaw))) {
		return; // broken compaction block: leave it to pi/user
	}
	const compaction = (compactionRaw ?? {}) as Record<string, unknown>;
	const overrides = { ...((compaction.modelOverrides ?? {}) as Record<string, unknown>) };
	const changed: string[] = [];
	for (const { provider, reserves } of COMPACTION_RESERVE_SPECS) {
		for (const [modelId, shipped] of Object.entries(reserves)) {
			const key = `${provider}/${modelId}`;
			const current = overrideReserve(overrides, key);
			if (current !== undefined) continue; // correct or locally tuned: hands off
			let source = overrides[key]; // entry with other fields, e.g. keepRecentTokens
			let value = shipped;
			if (provider === VLLM_PROVIDER) {
				for (const legacy of LEGACY_PROVIDER_NAMES) {
					const legacyKey = `${legacy}/${modelId}`;
					const legacyValue = overrideReserve(overrides, legacyKey);
					if (legacyValue === undefined) continue;
					value = legacyValue; // same server's old name: keep the chosen value
					source = overrides[legacyKey];
					delete overrides[legacyKey];
					break;
				}
			}
			const entry = { ...(source && typeof source === "object" ? (source as Record<string, unknown>) : {}) };
			entry.reserveTokens = value;
			overrides[key] = entry;
			changed.push(value === shipped ? key : `${key}=${value}`);
		}
	}
	if (!changed.length) return;
	if (!writeSettings(settings, { compaction: { ...compaction, modelOverrides: overrides } })) return;
	return `compaction reserves set: ${changed.join(", ")}`;
}

/** Drop the reserve entries the bundle wrote; never touch locally tuned values. */
function clearBundledCompactionReserves(): void {
	const { settings } = readSettingsFile();
	if (!settings) return;
	const compactionRaw = settings.compaction;
	if (compactionRaw === undefined || compactionRaw === null || typeof compactionRaw !== "object" || Array.isArray(compactionRaw)) return;
	const compaction = compactionRaw as Record<string, unknown>;
	const overridesRaw = compaction.modelOverrides;
	if (overridesRaw === undefined || overridesRaw === null || typeof overridesRaw !== "object" || Array.isArray(overridesRaw)) return;
	const overrides = { ...(overridesRaw as Record<string, unknown>) };
	let changed = false;
	for (const { provider, reserves } of COMPACTION_RESERVE_SPECS) {
		for (const [modelId, shipped] of Object.entries(reserves)) {
			const key = `${provider}/${modelId}`;
			if (overrideReserve(overrides, key) === shipped) {
				delete overrides[key]; // bundled value under our provider: we own it
				changed = true;
			}
		}
	}
	if (!changed) return;
	const empty = Object.keys(overrides).length === 0;
	writeSettings(settings, { compaction: { ...compaction, modelOverrides: empty ? undefined : overrides } }); // keys dropped
}

let defaultNotice: string | undefined;

export const modelsFeature = {
	name: "models",
	description: "bundled vLLM + Basalt + Strata + Glimmer + MLX providers, default model, per-model compaction reserves",
	enable(pi: ExtensionAPI): boolean {
		let ok = false;
		try {
			pi.registerProvider(VLLM_PROVIDER, {
				baseUrl: VLLM_BASE_URL,
				apiKey: VLLM_API_KEY,
				api: "openai-completions",
				models: VLLM_MODELS,
			});
			ok = true;
		} catch {
			// fail-open: provider simply absent
		}
		let basaltOk = false;
		try {
			pi.registerProvider(BASALT_PROVIDER, {
				baseUrl: BASALT_BASE_URL,
				apiKey: BASALT_API_KEY,
				api: "openai-completions",
				models: BASALT_MODELS,
			});
			basaltOk = true;
		} catch {
			// fail-open: provider simply absent
		}
		let strataOk = false;
		try {
			pi.registerProvider(STRATA_PROVIDER, {
				baseUrl: STRATA_BASE_URL,
				apiKey: STRATA_API_KEY,
				api: "openai-completions",
				models: STRATA_MODELS,
			});
			strataOk = true;
		} catch {
			// fail-open: provider simply absent
		}
		let glimmerOk = false;
		try {
			pi.registerProvider(GLIMMER_PROVIDER, {
				baseUrl: GLIMMER_BASE_URL,
				apiKey: GLIMMER_API_KEY,
				api: "openai-completions",
				models: GLIMMER_MODELS,
			});
			glimmerOk = true;
		} catch {
			// fail-open: provider simply absent
		}
		let mlxOk = false;
		try {
			pi.registerProvider(MLX_PROVIDER, {
				baseUrl: MLX_BASE_URL,
				apiKey: MLX_API_KEY,
				api: "openai-completions",
				models: MLX_MODELS,
			});
			mlxOk = true;
		} catch {
			// fail-open: provider simply absent
		}
		vllmRegistered = ok;
		basaltRegistered = basaltOk;
		strataRegistered = strataOk;
		glimmerRegistered = glimmerOk;
		mlxRegistered = mlxOk;
		// Settings.json maintenance runs even if registration failed: the
		// settings fixes are independent, and a broken provider registration
		// must not mask a stale default or missing reserves. (It will re-run
		// on the next enable.)
		const notices: string[] = [];
		const fix = ensureDefaultModel();
		if (fix) notices.push(`default model set to ${fix.newDefault} (was ${fix.previous})`);
		const reserves = ensureCompactionReserves();
		if (reserves) notices.push(reserves);
		if (notices.length) {
			defaultNotice = `berszi: ${notices.join("; ")}`;
			pi.on("session_start", (_event, ctx) => {
				if (!defaultNotice) return;
				const note = defaultNotice;
				defaultNotice = undefined; // one-shot
				try {
					ctx.ui?.notify?.(note);
				} catch {
					/* non-interactive mode */
				}
			});
		}
		return ok || basaltOk || strataOk || glimmerOk || mlxOk;
	},
	disable(pi: ExtensionAPI): boolean {
		if (vllmRegistered) {
			try {
				pi.unregisterProvider(VLLM_PROVIDER);
			} catch {
				/* already gone */
			}
			vllmRegistered = false;
		}
		if (basaltRegistered) {
			try {
				pi.unregisterProvider(BASALT_PROVIDER);
			} catch {
				/* already gone */
			}
			basaltRegistered = false;
		}
		if (strataRegistered) {
			try {
				pi.unregisterProvider(STRATA_PROVIDER);
			} catch {
				/* already gone */
			}
			strataRegistered = false;
		}
		if (glimmerRegistered) {
			try {
				pi.unregisterProvider(GLIMMER_PROVIDER);
			} catch {
				/* already gone */
			}
			glimmerRegistered = false;
		}
		if (mlxRegistered) {
			try {
				pi.unregisterProvider(MLX_PROVIDER);
			} catch {
				/* already gone */
			}
			mlxRegistered = false;
		}
		try {
			clearBundledDefault(); // the provider goes away; don't leave a dangling default
			clearBundledCompactionReserves(); // ...or dangling reserve entries
		} catch {
			/* best effort */
		}
		return true;
	},
	attached(): boolean {
		return vllmRegistered || basaltRegistered || strataRegistered || glimmerRegistered || mlxRegistered;
	},
};
