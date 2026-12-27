import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

// Pure core for check-guard. No pi imports: every rule is testable without pi.
// Node 24 type-stripping is used by the tests, so keep syntax erasable only
// (no enums, namespaces, or parameter properties).

export interface SecretArgConfig {
	command: string;
	position: number;
	hint: string;
}

export interface CheckGuardConfig {
	enabled: boolean;
	sleepMaxSeconds: number;
	summaryPattern: string;
	extraRunners: string[];
	secretArgs: SecretArgConfig[];
}

export const DEFAULT_CONFIG: CheckGuardConfig = {
	enabled: true,
	sleepMaxSeconds: 20,
	summaryPattern: "Test Files|Tests |FAIL|×|✗|AssertionError|error TS|ERR_PNPM|Failed|error:|Done",
	extraRunners: [],
	secretArgs: [],
};

export type RuleId = "R1" | "R2" | "R3" | "R4" | "R5";

export interface GuardBlock {
	action: "block";
	rule: RuleId;
	reason: string;
	runner: string | null;
	cwd: string;
}

export type GuardOutcome =
	| GuardBlock
	| { action: "allow"; cwd: string }
	| { action: "uncertain"; cwd: string }
	| { action: "config-error"; cwd: string }
	| { action: "inactive"; cwd: string };

export interface EvaluateResult {
	block: boolean;
	rule?: RuleId;
	reason?: string;
	runner?: string | null;
	uncertain?: boolean;
}

interface Token {
	raw: string;
	value: string;
}

interface CommandInfo {
	commandWord: string | null;
	commandIndex: number;
	effectiveWord: string | null;
	effectiveIndex: number;
	args: Token[];
	isAssignmentOnly: boolean;
	isControl: boolean;
}

interface PartInfo {
	original: string;
	tokens: Token[];
	info: CommandInfo;
	inner: ParsedCommand | null;
}

interface StatementInfo {
	original: string;
	detection: string;
	parts: PartInfo[];
	separatorAfter: string | null;
}

interface ParsedCommand {
	original: string;
	detection: string;
	statements: StatementInfo[];
	parseIssue: boolean;
}

interface CompiledConfig {
	config: CheckGuardConfig;
	extraRunnerRegexes: RegExp[];
	secretArgRegexes: RegExp[];
}

const CONTROL_WORDS = new Set(["then", "do", "done", "if", "elif", "else", "fi", "while", "until", "for", "in", "case", "esac", "select", "time"]);
const PREFIX_COMMANDS = new Set(["nice", "nohup", "setsid", "env", "time"]);
const MVN_VERBS = new Set(["test", "package", "verify", "install", "compile", "build", "check"]);
const GRADLE_VERBS = new Set(["test", "build", "check", "compileTestJava", "compileJava"]);
const POLL_VERBS = ["curl", "pgrep", "test", "tail", "grep", "wait", "nc"];
const LOOP_WORDS = ["for", "while", "until"];

export function parseConfig(raw: string): CheckGuardConfig | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		const config: CheckGuardConfig = { ...DEFAULT_CONFIG, extraRunners: [], secretArgs: [] };
		if ("enabled" in obj) {
			if (typeof obj.enabled !== "boolean") return null;
			config.enabled = obj.enabled;
		}
		if ("sleepMaxSeconds" in obj) {
			if (typeof obj.sleepMaxSeconds !== "number" || !Number.isFinite(obj.sleepMaxSeconds) || obj.sleepMaxSeconds < 0) return null;
			config.sleepMaxSeconds = obj.sleepMaxSeconds;
		}
		if ("summaryPattern" in obj) {
			if (typeof obj.summaryPattern !== "string") return null;
			config.summaryPattern = obj.summaryPattern;
		}
		if ("extraRunners" in obj) {
			if (!Array.isArray(obj.extraRunners) || !obj.extraRunners.every((v) => typeof v === "string")) return null;
			for (const pattern of obj.extraRunners as string[]) {
				try {
					new RegExp(pattern);
				} catch {
					return null;
				}
			}
			config.extraRunners = [...(obj.extraRunners as string[])];
		}
		if ("secretArgs" in obj) {
			if (!Array.isArray(obj.secretArgs)) return null;
			const secrets: SecretArgConfig[] = [];
			for (const entry of obj.secretArgs) {
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
				const e = entry as Record<string, unknown>;
				if (typeof e.command !== "string" || typeof e.hint !== "string" || typeof e.position !== "number" || !Number.isInteger(e.position) || e.position < 1) return null;
				try {
					new RegExp(e.command);
				} catch {
					return null;
				}
				secrets.push({ command: e.command, position: e.position, hint: e.hint });
			}
			config.secretArgs = secrets;
		}
		return config;
	} catch {
		return null;
	}
}

function compileConfig(config: CheckGuardConfig): CompiledConfig {
	return {
		config,
		extraRunnerRegexes: config.extraRunners.map((p) => new RegExp(p)),
		secretArgRegexes: config.secretArgs.map((s) => new RegExp(s.command)),
	};
}

export interface LoadedConfig {
	config: CheckGuardConfig | null;
	path: string | null;
	error: boolean;
}

// Walk up from startDir, checking each directory including the git root.
// Stop after checking the git root (or the filesystem root).
export function findConfig(startDir: string): LoadedConfig {
	let dir = resolve(startDir);
	for (;;) {
		const candidate = join(dir, ".check-guard.json");
		if (existsSync(candidate)) {
			try {
				const parsed = parseConfig(readFileSync(candidate, "utf-8"));
				if (!parsed) return { config: null, path: candidate, error: true };
				return { config: parsed, path: candidate, error: false };
			} catch {
				return { config: null, path: candidate, error: true };
			}
		}
		if (existsSync(join(dir, ".git"))) return { config: null, path: null, error: false };
		const parent = dirname(dir);
		if (parent === dir) return { config: null, path: null, error: false };
		dir = parent;
	}
}

// --- Lexical helpers -------------------------------------------------------

function isSpace(ch: string | undefined): boolean {
	return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < text.length) {
		while (i < text.length && isSpace(text[i])) i++;
		if (i >= text.length) break;
		// Detach shell operators so `(`, `)`, `;`, `&&`, `||`, `|`, `&`, `>` are
		// their own tokens even when glued to a word.
		const two = text.slice(i, i + 2);
		if (two === "&&" || two === "||" || two === "|&" || two === ">>" || two === "&>" || two === "<<" || two === "2>" || two === "&>>") {
			// Keep `2>`/`>>` as operators only when they stand alone-ish; fall through
			// to the generic single-char handling below except for && / || / |&.
			if (two === "&&" || two === "||" || two === "|&") {
				tokens.push({ raw: two, value: two });
				i += 2;
				continue;
			}
		}
		const ch = text[i];
		if (ch === "(" || ch === ")" || ch === ";" || ch === "|" || ch === "&" || ch === ">" || ch === "<" || ch === "{") {
			// `2>&1` should stay one token for redirection handling.
			if (ch === ">" && text[i + 1] === "&" && /\d/.test(text[i - 1] ?? "")) {
				const match = text.slice(i).match(/>&-?\d*/);
				if (match) {
					tokens.push({ raw: match[0], value: match[0] });
					i += match[0].length;
					continue;
				}
			}
			if (ch === "&" && text[i + 1] === ">") {
				const match = text.slice(i).match(/&>>?/);
				if (match) {
					tokens.push({ raw: match[0], value: match[0] });
					i += match[0].length;
					continue;
				}
			}
			if (ch === ">" && text[i + 1] === ">") {
				tokens.push({ raw: ">>", value: ">>" });
				i += 2;
				continue;
			}
			tokens.push({ raw: ch, value: ch });
			i++;
			continue;
		}
		// A leading digit glued to `>` (e.g. `2>&1`) is a redirection, not a word.
		if (/\d/.test(ch) && text[i + 1] === ">") {
			const match = text.slice(i).match(/^\d*>&-?\d*/);
			if (match) {
				tokens.push({ raw: match[0], value: match[0] });
				i += match[0].length;
				continue;
			}
		}
		let raw = "";
		let value = "";
		while (i < text.length) {
			const c = text[i];
			if (isSpace(c) || c === "(" || c === ")" || c === ";" || c === "|" || c === "&" || c === ">" || c === "<") break;
			if (c === "'" || c === '"') {
				const quote = c;
				raw += c;
				i++;
				while (i < text.length && text[i] !== quote) {
					if (quote === '"' && text[i] === "\\" && i + 1 < text.length) {
						raw += text[i] + text[i + 1];
						value += text[i + 1];
						i += 2;
					} else if (quote === "'" && text[i] === "\\" && text[i + 1] === "'") {
						raw += text[i] + text[i + 1];
						value += text[i + 1];
						i += 2;
					} else {
						raw += text[i];
						value += text[i];
						i++;
					}
				}
				if (i < text.length) {
					raw += text[i];
					i++;
				}
				continue;
			}
			if (c === "\\" && i + 1 < text.length) {
				raw += text[i] + text[i + 1];
				value += text[i + 1];
				i += 2;
				continue;
			}
			raw += c;
			value += c;
			i++;
		}
		if (raw) tokens.push({ raw, value });
	}
	return tokens;
}

function blankQuotes(text: string): { detection: string; parseIssue: boolean } {
	const chars = text.split("");
	let parseIssue = false;
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === "'" || c === '"') {
			const quote = c;
			chars[i] = " ";
			i++;
			let closed = false;
			while (i < text.length) {
				if (quote === '"' && text[i] === "\\" && i + 1 < text.length) {
					chars[i] = " ";
					chars[i + 1] = " ";
					i += 2;
					continue;
				}
				if (quote === "'" && text[i] === "\\" && text[i + 1] === "'") {
					chars[i] = " ";
					chars[i + 1] = " ";
					i += 2;
					continue;
				}
				if (text[i] === quote) {
					chars[i] = " ";
					i++;
					closed = true;
					break;
				}
				chars[i] = " ";
				i++;
			}
			if (!closed) parseIssue = true;
			continue;
		}
		if (c === "\\" && i + 1 < text.length) {
			i += 2;
			continue;
		}
		i++;
	}
	return { detection: chars.join(""), parseIssue };
}

function removeHeredocs(text: string): { text: string; parseIssue: boolean } {
	const chars = text.split("");
	let parseIssue = false;
	let i = 0;
	let quote: string | null = null;
	while (i < text.length) {
		const c = text[i];
		if (quote) {
			if (quote === '"' && c === "\\" && i + 1 < text.length) {
				i += 2;
				continue;
			}
			if (c === quote) quote = null;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			i++;
			continue;
		}
		if (c === "\\" && i + 1 < text.length) {
			i += 2;
			continue;
		}
		if (c === "<" && text[i + 1] === "<") {
			let j = i + 2;
			const stripTabs = text[j] === "-";
			if (stripTabs) j++;
			while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
			let delimiter = "";
			let quoted = false;
			if (text[j] === "'" || text[j] === '"') {
				quoted = true;
				const q = text[j];
				j++;
				const start = j;
				while (j < text.length && text[j] !== q) j++;
				delimiter = text.slice(start, j);
				if (text[j] === q) j++;
			} else {
				const start = j;
				while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
				delimiter = text.slice(start, j);
			}
			if (delimiter) {
				const newline = text.indexOf("\n", j);
				if (newline === -1) {
					i = j;
					continue;
				}
				// Find the delimiter line.
				let pos = newline + 1;
				let foundEnd = -1;
				while (pos <= text.length) {
					const nextNl = text.indexOf("\n", pos);
					const line = nextNl === -1 ? text.slice(pos) : text.slice(pos, nextNl);
					const candidate = stripTabs ? line.replace(/^\t+/, "").trim() : line.trim();
					if (candidate === delimiter) {
						foundEnd = nextNl === -1 ? text.length : nextNl;
						break;
					}
					if (nextNl === -1) break;
					pos = nextNl + 1;
				}
				if (foundEnd === -1) {
					parseIssue = true;
					i = newline + 1;
				} else {
					for (let k = newline + 1; k < foundEnd; k++) {
						if (chars[k] !== "\n") chars[k] = " ";
					}
					i = foundEnd;
					continue;
				}
			} else {
				i = j;
			}
			continue;
		}
		i++;
	}
	return { text: chars.join(""), parseIssue };
}

function splitStatements(text: string): { text: string; separatorAfter: string | null }[] {
	const parts: { text: string; separatorAfter: string | null }[] = [];
	let start = 0;
	let i = 0;
	let parenDepth = 0;
	let quote: string | null = null;
	const flush = (end: number, sep: string | null) => {
		const slice = text.slice(start, end);
		if (slice.trim()) parts.push({ text: slice, separatorAfter: sep });
		start = end + (sep === "&&" || sep === "||" ? 2 : 1);
	};
	while (i < text.length) {
		const c = text[i];
		if (quote) {
			if (quote === '"' && c === "\\" && i + 1 < text.length) {
				i += 2;
				continue;
			}
			if (quote === "'" && c === "\\" && text[i + 1] === "'") {
				i += 2;
				continue;
			}
			if (c === quote) quote = null;
			i++;
			continue;
		}
		if (c === "\\" && i + 1 < text.length) {
			i += 2;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			i++;
			continue;
		}
		if (c === "(") parenDepth++;
		if (c === ")") parenDepth = Math.max(0, parenDepth - 1);
		if (parenDepth === 0) {
			if (c === ";") {
				flush(i, ";");
				i++;
				continue;
			}
			if (c === "\n") {
				flush(i, "\n");
				i++;
				continue;
			}
			if ((c === "&" && text[i + 1] === "&") || (c === "|" && text[i + 1] === "|")) {
				flush(i, text.slice(i, i + 2));
				i += 2;
				continue;
			}
		}
		i++;
	}
	const tail = text.slice(start);
	if (tail.trim()) parts.push({ text: tail, separatorAfter: null });
	return parts;
}

function splitPipelines(text: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let i = 0;
	let parenDepth = 0;
	let quote: string | null = null;
	while (i < text.length) {
		const c = text[i];
		if (quote) {
			if (quote === '"' && c === "\\" && i + 1 < text.length) {
				i += 2;
				continue;
			}
			if (quote === "'" && c === "\\" && text[i + 1] === "'") {
				i += 2;
				continue;
			}
			if (c === quote) quote = null;
			i++;
			continue;
		}
		if (c === "\\" && i + 1 < text.length) {
			i += 2;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			i++;
			continue;
		}
		if (c === "(") parenDepth++;
		if (c === ")") parenDepth = Math.max(0, parenDepth - 1);
		if (parenDepth === 0 && c === "|") {
			if (text[i + 1] === "|") {
				i += 2;
				continue;
			}
			const end = i;
			parts.push(text.slice(start, end));
			i += text[i + 1] === "&" ? 2 : 1;
			start = i;
			continue;
		}
		i++;
	}
	parts.push(text.slice(start));
	return parts.filter((p) => p.trim());
}

function analyzeCommand(tokens: Token[]): CommandInfo {
	let idx = 0;
	// Leading ( and assignments.
	while (idx < tokens.length && tokens[idx].value === "(") idx++;
	let assignmentOnly = true;
	while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx].value)) {
		idx++;
	}
	assignmentOnly = idx >= tokens.length;
	if (idx >= tokens.length) {
		return { commandWord: null, commandIndex: -1, effectiveWord: null, effectiveIndex: -1, args: [], isAssignmentOnly: true, isControl: false };
	}
	// Skip prefix commands.
	while (idx < tokens.length) {
		const word = tokens[idx].value;
		if (PREFIX_COMMANDS.has(word)) {
			idx++;
			continue;
		}
		if (word === "timeout") {
			idx++;
			// Skip flag tokens, then one duration token.
			while (idx < tokens.length && tokens[idx].value.startsWith("-")) idx++;
			if (idx < tokens.length) idx++;
			continue;
		}
		break;
	}
	if (idx >= tokens.length) {
		return { commandWord: null, commandIndex: -1, effectiveWord: null, effectiveIndex: -1, args: [], isAssignmentOnly: assignmentOnly, isControl: false };
	}
	const commandWord = tokens[idx].value;
	const args = tokens.slice(idx + 1);
	let effectiveWord = commandWord;
	let effectiveIndex = idx;
	// Interpreter + script: the script is the effective command.
	if ((commandWord === "bash" || commandWord === "sh" || commandWord === "node" || commandWord === "python" || commandWord === "python3") && args.length > 0) {
		const next = args[0];
		if (next.value.includes("/") || /\.(sh|js|mjs|cjs|py)$/.test(next.value)) {
			effectiveWord = next.value;
			effectiveIndex = idx + 1;
		}
	}
	return {
		commandWord,
		commandIndex: idx,
		effectiveWord,
		effectiveIndex,
		args: effectiveIndex > idx ? tokens.slice(effectiveIndex + 1) : args,
		isAssignmentOnly: false,
		isControl: CONTROL_WORDS.has(commandWord),
	};
}

function bashCInner(tokens: Token[]): string | null {
	const info = analyzeCommand(tokens);
	if (info.commandWord !== "bash" && info.commandWord !== "sh") return null;
	// Find a -c flag; the next token is the script.
	for (let k = info.commandIndex + 1; k < tokens.length; k++) {
		const value = tokens[k].value;
		if (/^-[A-Za-z]*c/.test(value)) {
			return k + 1 < tokens.length ? tokens[k + 1].value : null;
		}
	}
	return null;
}

function parseCommand(text: string, depth: number): ParsedCommand {
	const heredoc = removeHeredocs(text);
	const blanked = blankQuotes(heredoc.text);
	const statements: StatementInfo[] = splitStatements(heredoc.text).map((stmt) => {
		const parts: PartInfo[] = splitPipelines(stmt.text).map((partText) => {
			const tokens = tokenize(partText);
			const info = analyzeCommand(tokens);
			let inner: ParsedCommand | null = null;
			if (depth < 2) {
				const script = bashCInner(tokens);
				if (script !== null) inner = parseCommand(script, depth + 1);
			}
			return { original: partText, tokens, info, inner };
		});
		const detection = blankQuotes(stmt.text).detection;
		return { original: stmt.text, detection, parts, separatorAfter: stmt.separatorAfter };
	});
	return { original: text, detection: blanked.detection, statements, parseIssue: heredoc.parseIssue || blanked.parseIssue };
}

function flattenCommands(root: ParsedCommand): ParsedCommand[] {
	const out: ParsedCommand[] = [root];
	const visit = (cmd: ParsedCommand) => {
		for (const stmt of cmd.statements) {
			for (const part of stmt.parts) {
				if (part.inner) {
					out.push(part.inner);
					visit(part.inner);
				}
			}
		}
	};
	visit(root);
	return out;
}

function firstNonFlag(tokens: Token[]): Token | null {
	for (const token of tokens) {
		if (!token.value.startsWith("-")) return token;
	}
	return null;
}

function firstNonFlagValue(tokens: Token[]): string | null {
	const token = firstNonFlag(tokens);
	return token ? token.value : null;
}

interface RunnerMatch {
	kind: string;
	display: string;
	operation: string | null;
}

function displayFor(commandWord: string, tokens: Token[], info: CommandInfo): string {
	if (commandWord === "npm") {
		if (info.args[0]?.value === "test") return "npm test";
		if (info.args[0]?.value === "run" && info.args[1]) return `npm run ${info.args[1].value}`;
		return "npm";
	}
	if (commandWord === "pnpm") {
		const verb = info.args.find((t) => ["test", "lint", "build"].includes(t.value))?.value;
		return verb ? `pnpm ${verb}` : "pnpm";
	}
	if (commandWord === "yarn") {
		return info.args[0] ? `yarn ${info.args[0].value}` : "yarn";
	}
	if (commandWord === "npx" && info.args[0]) {
		const pkg = info.args[0].value;
		if (pkg === "vitest" && info.args.some((t) => t.value === "run")) return "npx vitest run";
		return `npx ${pkg}`;
	}
	if ((commandWord === "vitest" || commandWord === "jest") && info.args.some((t) => t.value === "run")) return `${commandWord} run`;
	if (commandWord === "python" && info.args[0]?.value === "-m" && info.args[1]?.value === "pytest") return "python -m pytest";
	const verb = firstNonFlagValue(info.args);
	return verb ? `${commandWord} ${verb}` : commandWord;
}

function isRunner(part: PartInfo, compiled: CompiledConfig): RunnerMatch | null {
	const { info, tokens } = part;
	if (!info.commandWord || info.isAssignmentOnly || info.isControl) return null;
	const word = info.commandWord;
	const args = info.args;
	const make = (kind: string, operation: string | null = null): RunnerMatch => ({ kind, display: displayFor(word, tokens, info), operation });
	const hasVerb = (set: Set<string>): string | null => {
		const first = firstNonFlagValue(args);
		return first && set.has(first) ? first : null;
	};

	// extraRunners first (cheap, config-defined) — checked against the
	// effective command (script path for interpreter invocations) and the
	// raw command word.
	const commandCandidates = [info.effectiveWord, word];
	for (const regex of compiled.extraRunnerRegexes) {
		if (commandCandidates.some((candidate) => candidate && regex.test(candidate))) {
			return make("extra");
		}
	}

	if (word === "npm") {
		if (args[0]?.value === "test") return make("npm-test", "test");
		if (args[0]?.value === "run" && args[1]) {
			const verb = args[1].value;
			if (/^test(:.*)?$/.test(verb)) return make("npm-run", "test");
			if (["lint", "build", "preflight"].includes(verb)) return make("npm-run", verb);
		}
		return null;
	}
	if (word === "pnpm") {
		if (args[0]?.value === "-r") {
			const verb = args[1]?.value;
			if (verb && ["test", "lint", "build"].includes(verb)) return make("pnpm", verb);
			return null;
		}
		if (args[0]?.value === "--filter" && args[1]) {
			let rest = args.slice(2);
			if (rest[0]?.value === "run") rest = rest.slice(1);
			const verb = rest[0]?.value;
			if (verb && ["test", "lint", "build"].includes(verb)) return make("pnpm-filter", verb);
			return null;
		}
		if (args[0]?.value === "run" && args[1] && ["test", "lint", "build"].includes(args[1].value)) return make("pnpm-run", args[1].value);
		if (args[0] && ["test", "lint", "build"].includes(args[0].value)) return make("pnpm", args[0].value);
		return null;
	}
	if (word === "yarn" && args[0] && ["test", "lint", "build"].includes(args[0].value)) return make("yarn", args[0].value);

	const isVitest = word === "vitest" || word.endsWith("/vitest") || (word === "npx" && args[0]?.value === "vitest") || ((word === "pnpm") && (args[0]?.value === "exec" || args[0]?.value === "dlx") && args[1]?.value === "vitest");
	const isJest = word === "jest" || word.endsWith("/jest") || (word === "npx" && args[0]?.value === "jest") || (word === "pnpm" && (args[0]?.value === "exec" || args[0]?.value === "dlx") && args[1]?.value === "jest");
	if (isVitest) return make("vitest");
	if (isJest) return make("jest");

	if ((word === "tsc" || word.endsWith("/tsc") || (word === "npx" && args[0]?.value === "tsc")) && args.some((t) => t.value === "--noEmit")) {
		return make("tsc", "tsc");
	}
	if (word === "pytest") return make("pytest");
	if (word === "python" && args[0]?.value === "-m" && args[1]?.value === "pytest") return make("pytest");
	if (word === "go" && args[0]?.value === "test") return make("go-test", "test");
	if (word === "cargo" && args[0] && ["test", "build", "check"].includes(args[0].value)) return make("cargo", args[0].value);
	if (word === "mvn" || basename(word).startsWith("mvnw")) {
		const verb = hasVerb(MVN_VERBS);
		if (verb) return make("mvn", verb);
		return null;
	}
	if (word === "gradle" || word.endsWith("/gradlew")) {
		const verb = hasVerb(GRADLE_VERBS);
		if (verb) return make("gradle", verb);
		return null;
	}
	if (word === "make" && args[0] && ["test", "check"].includes(args[0].value)) return make("make", args[0].value);
	if (word === "playwright" || basename(word).startsWith("playwright")) {
		if (args[0]?.value === "test") return make("playwright", "test");
		return null;
	}
	if (word === "npx" && args[0]?.value === "playwright" && args[1]?.value === "test") return make("playwright", "test");
	return null;
}

function stripTrailingRedirections(text: string): string {
	let result = text.trim();
	// A trailing background marker belongs to the statement, not the runner.
	if (/(^|[^&])&$/.test(result) && !result.endsWith("&&")) result = result.slice(0, -1).trimEnd();
	for (let guard = 0; guard < 6; guard++) {
		const trimmed = result.trimEnd();
		// `2>&1` / `>&1` / `>&-` style, alone at the end.
		if (/[ \t]*\d*>&-?\d+$/.test(trimmed)) {
			const next = trimmed.replace(/[ \t]*\d*>&-?\d+$/, "").trimEnd();
			if (next !== trimmed) {
				result = next;
				continue;
			}
		}
		// `> file` / `>> file` / `2> file` / `&> file` at the end.
		const withTarget = trimmed.match(/^(.*?)[ \t]*(&>>?|\d*>>?)\s*\S+$/);
		if (withTarget && withTarget[1].trim()) {
			result = withTarget[1].trimEnd();
			continue;
		}
		// Bare `> file` glued form already handled above; stop.
		break;
	}
	return result.trim();
}

function suggestionBase(part: PartInfo): string {
	let base = stripTrailingRedirections(part.original.trim());
	if (base.startsWith("(") && base.endsWith(")")) {
		const inner = base.slice(1, -1).trim();
		// Keep a parenthesized compound group intact: stripping the parens
		// would attach the log redirection to only the last inner command.
		if (/(?:&&|\|\||;)/.test(inner)) return base;
		return inner;
	}
	if (base.startsWith("(")) base = base.slice(1).trim();
	if (base.endsWith(")")) base = base.slice(0, -1).trim();
	return base;
}

function computeLabel(base: string, part: PartInfo, match: RunnerMatch): string {
	const lower = base.toLowerCase();
	const distinct = ["test", "lint", "build"].filter((word) => new RegExp(`\\b${word}\\b`).test(lower));
	if (lower.includes("preflight") || distinct.length >= 2) return "preflight";
	// Label from the cleaned suggestion base, not the raw part: raw redirections
	// (`> /tmp/t.log`) would otherwise look like path filters.
	const args = tokenize(base).map((t) => t.value).filter((a) => !/^(?:\d*>&|\d*>>?|&>>?)/.test(a));
	const hasFilter = args.some((a) => a === "-t" || a === "--runTestsByPath" || a.startsWith("--runTestsByPath=") || a.startsWith("-Dtest=") || a === "--run" || a.includes("/") || a.includes(".test.") || a.includes(".spec.") || a.includes("tests/") || a === "./...");
	if ((match.kind === "vitest" || match.kind === "jest" || match.kind === "pytest" || match.kind === "go-test") && hasFilter) return "unit";
	if (match.kind === "npm-test" || (match.kind === "pnpm" && match.operation === "test")) {
		// args[0] is the package manager, args[1] the `test` verb.
		const rest = args.slice(2);
		if (rest.every((a) => a.startsWith("-")) && !rest.includes("--")) return "full";
	}
	if (match.operation === "lint") return "lint";
	if (match.operation === "build") return "build";
	if (match.kind === "tsc") return "tsc";
	if (match.kind === "playwright") return "e2e";
	if (match.operation === "test") {
		// Filtered vitest/jest/pytest/go already returned "unit" above; a
		// filtered test run of another kind is still a unit-style run.
		if (hasFilter) return "unit";
		return "check";
	}
	return "check";
}

function sanitizeLabel(label: string): string {
	return label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "check";
}

function logPathFor(label: string): string {
	return `/tmp/check-${sanitizeLabel(label)}.log`;
}

function r1Message(runnerBase: string, label: string, summary: string): string {
	const log = logPathFor(label);
	return `Blocked by check-guard (R1): the output of a test/lint/build run is piped\ninto another program. A pipe hides the real exit code and discards output\nyou will need if it fails.\nRun it instead (output to a file, real exit code, short summary):\n  ${runnerBase} > ${log} 2>&1; echo "EXIT=$?"; grep -E '${summary}' ${log} | head -60\nIf it fails, grep that log for more detail. Do not rerun to see more output.`;
}

function r4Message(runnerBase: string, label: string, summary: string): string {
	const log = logPathFor(label);
	return `Blocked by check-guard (R4): the exit code of the test/lint/build run is\ndiscarded by the next statement. The caller can no longer tell pass from\nfail. Capture it immediately after the run:\n  ${runnerBase} > ${log} 2>&1; echo "EXIT=$?"; grep -E '${summary}' ${log} | head -60`;
}

function r2Message(runnerBase: string, label: string): string {
	const log = logPathFor(label);
	return `Blocked by check-guard (R2): a test/lint/build run started in the\nbackground loses its exit code unless it is recorded.\nStart it this way, then wait with the pid (no sleep):\n  ( ${runnerBase} > ${log} 2>&1; echo "EXIT=$?" >> ${log} ) & echo "pid=$!"\n  # later:\n  timeout 540 tail --pid=<pid> -f /dev/null; tail -3 ${log}`;
}

function r3Message(rawDuration: string): string {
	return `Blocked by check-guard (R3): \`sleep ${rawDuration}\` used to wait. Waiting blindly\nwastes minutes and may wake up too early or too late. If this waits for a\nbackground check, use the pid wait from the R2 message. If it waits for a\nserver, poll the endpoint instead:\n  for i in $(seq 1 60); do curl -sf <url> && break; sleep 2; done`;
}

function r5Message(command: string, position: number, hint: string): string {
	return `Blocked by check-guard (R5): a literal value was supplied for argument ${position} of ${command}. Use the environment variable instead: ${hint}`;
}

function hasBackgroundAmpersand(detection: string): boolean {
	for (let i = 0; i < detection.length; i++) {
		if (detection[i] !== "&") continue;
		const prev = detection[i - 1];
		const next = detection[i + 1];
		if (prev === "&" || next === "&") continue;
		if (prev === ">" || next === ">") continue;
		return true;
	}
	return false;
}

function statementContainsRunner(stmt: StatementInfo, compiled: CompiledConfig): RunnerMatch | null {
	for (const part of stmt.parts) {
		const match = isRunner(part, compiled);
		if (match) return match;
	}
	return null;
}

function innerContainsRunner(part: PartInfo, compiled: CompiledConfig): RunnerMatch | null {
	if (!part.inner) return null;
	for (const cmd of flattenCommands(part.inner)) {
		for (const stmt of cmd.statements) {
			const match = statementContainsRunner(stmt, compiled);
			if (match) return match;
		}
	}
	return null;
}

function isRecordedExitBackground(stmt: StatementInfo): boolean {
	const trimmed = stmt.original.trim();
	if (!trimmed.startsWith("(")) return false;
	if (!/\)\s*&\s*echo\b.*pid=\$!/.test(trimmed)) return false;
	if (!trimmed.includes('EXIT=$?') && !trimmed.includes("EXIT=$?")) return false;
	const close = trimmed.lastIndexOf(")");
	return close > 0 && trimmed.slice(1, close).includes("EXIT=$?");
}

function isVariableArg(raw: string): boolean {
	if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) return true;
	if (/^\$\([^)]*\)$/.test(raw)) return true;
	if (/^"[^"]*\$[^"]*"$/.test(raw)) return true;
	if (/^'[^']*\$[^']*'$/ .test(raw)) return true;
	return false;
}

function nextStatementCapturesStatus(stmt: StatementInfo): boolean {
	const text = stmt.original.trim();
	if (/^\s*[A-Za-z_]\w*\s*=\s*"?\$\?/.test(text)) return true;
	if (/^\s*echo\b.*\$\?/.test(text)) return true;
	return false;
}

export function evaluate(command: string, config: CheckGuardConfig): EvaluateResult {
	const compiled = compileConfig(config);
	const root = parseCommand(command, 0);
	const views = flattenCommands(root);

	// R5 — literal secret argument.
	for (const cmd of views) {
		for (const stmt of cmd.statements) {
			for (const part of stmt.parts) {
				for (let s = 0; s < config.secretArgs.length; s++) {
					const secret = config.secretArgs[s];
					const regex = compiled.secretArgRegexes[s];
					if (!part.info.effectiveWord || !regex.test(part.info.effectiveWord)) continue;
					const args = part.info.args;
					if (secret.position < 1 || secret.position > args.length) continue;
					const token = args[secret.position - 1];
					if (!isVariableArg(token.raw)) {
						return { block: true, rule: "R5", reason: r5Message(part.info.effectiveWord, secret.position, secret.hint), runner: part.info.effectiveWord };
					}
				}
			}
		}
	}

	// R1 — runner piped into another program.
	for (const cmd of views) {
		for (const stmt of cmd.statements) {
			for (let p = 0; p < stmt.parts.length - 1; p++) {
				const match = isRunner(stmt.parts[p], compiled);
				if (match) {
					const base = suggestionBase(stmt.parts[p]);
					const label = sanitizeLabel(computeLabel(base, stmt.parts[p], match));
					return { block: true, rule: "R1", reason: r1Message(base, label, config.summaryPattern), runner: match.display };
				}
			}
		}
	}

	// R2 — backgrounded runner.
	for (const cmd of views) {
		for (const stmt of cmd.statements) {
			if (!hasBackgroundAmpersand(stmt.detection)) continue;
			if (isRecordedExitBackground(stmt)) continue;
			let found: RunnerMatch | null = statementContainsRunner(stmt, compiled);
			let runnerPart: PartInfo | null = found ? stmt.parts.find((p) => isRunner(p, compiled)) ?? null : null;
			if (!found) {
				for (const part of stmt.parts) {
					const innerMatch = innerContainsRunner(part, compiled);
					if (innerMatch) {
						found = innerMatch;
						runnerPart = part;
						break;
					}
				}
			}
			if (found && runnerPart) {
				const base = suggestionBase(runnerPart);
				const label = sanitizeLabel(computeLabel(base, runnerPart, found));
				return { block: true, rule: "R2", reason: r2Message(base, label), runner: found.display };
			}
		}
	}

	// R4 — lost exit code.
	for (const cmd of views) {
		for (let i = 0; i < cmd.statements.length; i++) {
			const stmt = cmd.statements[i];
			if (stmt.parts.length !== 1) continue;
			const match = isRunner(stmt.parts[0], compiled);
			if (!match) continue;
			if (stmt.separatorAfter === "&&" || stmt.separatorAfter === "||") continue;
			const next = cmd.statements.slice(i + 1).find((s) => s.original.trim());
			if (!next) continue;
			if (nextStatementCapturesStatus(next)) continue;
			const base = suggestionBase(stmt.parts[0]);
			const label = sanitizeLabel(computeLabel(base, stmt.parts[0], match));
			return { block: true, rule: "R4", reason: r4Message(base, label, config.summaryPattern), runner: match.display };
		}
	}

	// R3 — long sleep.
	for (const cmd of views) {
		for (const stmt of cmd.statements) {
			const tokens = tokenize(stmt.original);
			let idx = 0;
			while (tokens[idx]?.value === "(") idx++;
			while (tokens[idx] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx].value)) idx++;
			if (tokens[idx]?.value !== "sleep") continue;
			const durationToken = tokens[idx + 1];
			if (!durationToken) continue;
			const match = /^(\d+)([sm]?)$/.exec(durationToken.value);
			if (!match) continue;
			const seconds = Number(match[1]) * (match[2] === "m" ? 60 : 1);
			if (seconds < config.sleepMaxSeconds) continue;
			const pollExempt = LOOP_WORDS.some((w) => new RegExp(`\\b${w}\\b`).test(cmd.original)) && POLL_VERBS.some((v) => new RegExp(`\\b${v}\\b`).test(cmd.original));
			if (pollExempt) continue;
			return { block: true, rule: "R3", reason: r3Message(durationToken.value), runner: "sleep" };
		}
	}

	const parseIssue = views.some((v) => v.parseIssue);
	if (parseIssue && /\b(npm|pnpm|yarn|vitest|jest|pytest|go|cargo|mvn|gradle|playwright|tsc|test|lint|build)\b/i.test(command)) {
		return { block: false, uncertain: true };
	}
	return { block: false };
}

export function resolveCdTarget(command: string, cwd: string): string {
	try {
		const parsed = parseCommand(command, 0);
		let current = resolve(cwd);
		for (const stmt of parsed.statements) {
			if (stmt.parts.length !== 1) continue;
			const info = stmt.parts[0].info;
			if (info.commandWord !== "cd" || info.args.length === 0) continue;
			const target = info.args[0].value;
			if (!target || target.includes("$")) return resolve(cwd);
			if (isAbsolute(target)) return resolve(target);
			current = resolve(current, target);
		}
		return current;
	} catch {
		return resolve(cwd);
	}
}

export function runGuard(command: string, cwd: string): GuardOutcome {
	try {
		const targetDir = resolveCdTarget(command, cwd);
		const loaded = findConfig(targetDir);
		if (loaded.error) return { action: "config-error", cwd: targetDir };
		let config = loaded.config;
		if (!config && targetDir !== resolve(cwd)) {
			const fallback = findConfig(cwd);
			if (fallback.error) return { action: "config-error", cwd: resolve(cwd) };
			config = fallback.config;
		}
		if (!config || !config.enabled) return { action: "inactive", cwd: targetDir };
		const result = evaluate(command, config);
		if (result.block && result.rule && result.reason) {
			return { action: "block", rule: result.rule, reason: result.reason, runner: result.runner ?? null, cwd: targetDir };
		}
		if (result.uncertain) return { action: "uncertain", cwd: targetDir };
		return { action: "allow", cwd: targetDir };
	} catch {
		return { action: "uncertain", cwd: resolve(cwd) };
	}
}
