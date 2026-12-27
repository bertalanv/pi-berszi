import { appendFileSync, chmodSync, existsSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { getAgentDir, isToolCallEventType, type ExtensionAPI, type ExtensionContext, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { runGuard } from "./check-guard-core.ts";

const LOG_FILENAME = "check-guard.log";
const MAX_LOG_BYTES = 1024 * 1024;

type LogRecord =
	| { ts: string; rule: string; action: "block"; session: string | null; cwd: string; runner: string | null }
	| { ts: string; rule: null; action: "uncertain" | "config-error"; session: string | null; cwd: string; runner: null };

function nowIso(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sessionBasename(ctx: ExtensionContext): string | null {
	try {
		const file = ctx.sessionManager?.getSessionFile?.();
		return file ? basename(file) : null;
	} catch {
		return null;
	}
}

export function appendGuardLog(logPath: string, record: LogRecord): void {
	try {
		if (existsSync(logPath)) {
			try {
				if (statSync(logPath).size >= MAX_LOG_BYTES) {
					renameSync(logPath, `${logPath}.prev`);
				}
			} catch {
				// Rotation failure must not break the tool call.
			}
		}
		appendFileSync(logPath, JSON.stringify(record) + "\n", { mode: 0o600 });
		try {
			chmodSync(logPath, 0o600);
		} catch {
			// Mode enforcement is best-effort after a successful append.
		}
	} catch {
		// Logging never blocks or breaks a tool call.
	}
}

export function makeBashHandler(logPath: string) {
	return (event: ToolCallEvent, ctx: ExtensionContext): { block: true; reason: string } | undefined => {
		try {
			if (!isToolCallEventType("bash", event)) return undefined;
			const command = event.input.command;
			if (typeof command !== "string") return undefined;
			const outcome = runGuard(command, ctx.cwd);
			if (outcome.action === "block") {
				appendGuardLog(logPath, { ts: nowIso(), rule: outcome.rule, action: "block", session: sessionBasename(ctx), cwd: outcome.cwd, runner: outcome.runner });
				return { block: true, reason: outcome.reason };
			}
			if (outcome.action === "uncertain") {
				appendGuardLog(logPath, { ts: nowIso(), rule: null, action: "uncertain", session: sessionBasename(ctx), cwd: outcome.cwd, runner: null });
			} else if (outcome.action === "config-error") {
				appendGuardLog(logPath, { ts: nowIso(), rule: null, action: "config-error", session: sessionBasename(ctx), cwd: outcome.cwd, runner: null });
			}
			return undefined;
		} catch {
			return undefined;
		}
	};
}

// The factory runs multiple times per process; attach idempotently per
// ExtensionAPI object, mirroring extensions/chime.ts.
const attachedTo = new Set<ExtensionAPI>();
const detachFns = new Map<ExtensionAPI, (() => void)[]>();

export const checkGuardFeature = {
	name: "check-guard",
	description: "blocks piped/backgrounded test runs, long sleeps, lost exit codes, and literal secret args (only in repos with a .check-guard.json)",
	enable(pi: ExtensionAPI): boolean {
		if (attachedTo.has(pi)) return true;
		try {
			const logPath = join(getAgentDir(), LOG_FILENAME);
			const off = pi.on("tool_call", makeBashHandler(logPath));
			attachedTo.add(pi);
			detachFns.set(pi, [off]);
			return true;
		} catch {
			return false;
		}
	},
	disable(_pi: ExtensionAPI): boolean {
		for (const offs of detachFns.values()) {
			for (const off of offs) {
				try {
					off();
				} catch {
					/* already gone */
				}
			}
		}
		attachedTo.clear();
		detachFns.clear();
		return true;
	},
	attached(): boolean {
		return attachedTo.size > 0;
	},
};
