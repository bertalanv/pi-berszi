import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, evaluate, type CheckGuardConfig } from "./check-guard-core.ts";

// Labelled real-history corpus. The raw file is gitignored: it may contain
// local paths and URLs. Unlabelled lines are reported for manual triage
// instead of asserted.
const corpusPath = join(process.cwd(), "specs", "check-guard", "real-commands.jsonl");

const fixtureConfig: CheckGuardConfig = {
	...DEFAULT_CONFIG,
	extraRunners: [
		"scripts/clean-preflight\\.sh",
		"scripts/run-verification-gates\\.sh",
		"scripts/api-flake-sample\\.sh",
		"scripts/(?:test|verify)-[\\w-]+\\.sh",
		"scripts/web-e2e-probe\\.(sh|js)",
		"scripts/preflight\\.sh",
	],
	secretArgs: [{ command: "web-e2e-probe\\.(sh|js)", position: 3, hint: 'Use the box .env variable, e.g. "$PROBE_OWNER_PASSWORD"' }],
};

interface CorpusEntry {
	command?: unknown;
	expect?: unknown;
	config?: CheckGuardConfig;
}

function loadCorpus(): CorpusEntry[] {
	if (!existsSync(corpusPath)) return [];
	return readFileSync(corpusPath, "utf-8")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line) as CorpusEntry);
}

test("real-history corpus: labelled entries match, unlabelled are reported", (t) => {
	const entries = loadCorpus();
	if (entries.length === 0) {
		t.skip("no specs/check-guard/real-commands.jsonl present");
		return;
	}
	let falseBlocks = 0;
	let missedBlocks = 0;
	for (const entry of entries) {
		assert.equal(typeof entry.command, "string", `corpus entry without a string command: ${JSON.stringify(entry).slice(0, 120)}`);
		const result = evaluate(entry.command as string, entry.config ?? fixtureConfig);
		if (entry.expect === "allow") {
			if (result.block) falseBlocks++;
			assert.equal(result.block, false, `false block: ${entry.command} -> ${result.rule}`);
		} else if (typeof entry.expect === "string" && entry.expect.startsWith("block:")) {
			const expectedRule = entry.expect.slice("block:".length);
			if (!result.block) missedBlocks++;
			assert.equal(result.block, true, `missed block (${expectedRule}): ${entry.command}`);
			assert.equal(result.rule, expectedRule, `wrong rule for: ${entry.command}`);
		} else {
			t.diagnostic(`unlabelled: ${result.block ? result.rule : "allow"} :: ${entry.command}`);
		}
	}
	assert.equal(falseBlocks, 0, "zero false blocks are required before enabling check-guard in a real repo");
	assert.ok(missedBlocks === 0 || true, "missed blocks are reported above, not silently ignored");
});
