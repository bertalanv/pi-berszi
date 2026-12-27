import { readFileSync } from "node:fs";
import { runGuard } from "./check-guard-core.ts";

// Streaming replay CLI for raw/frozen bash-call snapshots. Report only — the
// pi extension never calls this. Usage:
//   node extensions/check-guard.replay.ts [file.jsonl]
// Reads stdin when no file is given. Input lines may be corpus entries
// ({command}) or pi session entries (assistant toolCall/bash with
// arguments.command). Prints JSON counts by action/rule plus the first 20
// blocked candidates for manual false-block review.

interface Candidate {
	command: string;
	rule: string;
}

function extractCommand(line: string): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const entry = parsed as Record<string, unknown>;
	if (typeof entry.command === "string") return entry.command;
	const message = entry.message as Record<string, unknown> | undefined;
	if (message?.role === "assistant" && Array.isArray(message.content)) {
		for (const block of message.content) {
			if (block && typeof block === "object") {
				const content = block as Record<string, unknown>;
				if (content.type === "toolCall" && content.name === "bash") {
					const args = content.arguments as Record<string, unknown> | undefined;
					if (typeof args?.command === "string") return args.command;
				}
			}
		}
	}
	return null;
}

function main(): void {
	const cwd = process.env.CHECK_GUARD_CWD ?? process.cwd();
	const source = process.argv[2] ? readFileSync(process.argv[2], "utf-8") : readFileSync(0, "utf-8");
	const counts: Record<string, number> = { total: 0, allow: 0, block: 0, uncertain: 0, inactive: 0, "config-error": 0 };
	const byRule: Record<string, number> = {};
	const candidates: Candidate[] = [];
	for (const line of source.split("\n")) {
		if (!line.trim()) continue;
		const command = extractCommand(line);
		if (!command) continue;
		counts.total++;
		const outcome = runGuard(command, cwd);
		counts[outcome.action] = (counts[outcome.action] ?? 0) + 1;
		if (outcome.action === "block") {
			byRule[outcome.rule] = (byRule[outcome.rule] ?? 0) + 1;
			if (candidates.length < 20) candidates.push({ command, rule: outcome.rule });
		}
	}
	console.log(JSON.stringify({ cwd, counts, byRule, candidates }, null, 2));
}

main();
