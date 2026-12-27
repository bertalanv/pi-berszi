import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, findConfig, parseConfig, evaluate, runGuard, type CheckGuardConfig } from "./check-guard-core.ts";
import { makeBashHandler } from "./check-guard.ts";

// Fixture config: §3.1 defaults + §3.2 ebilling extraRunners/secretArgs,
// plus the Java-example preflight regex (plan §1.5 — §7.3 requires it).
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

const mustBlock: Array<[string, string]> = [
	["npm test 2>&1 | tail -30", "R1"],
	["cd /repo && npx vitest run apps/api/billing 2>&1 | grep -E \"FAIL|×\"", "R1"],
	["npx vitest run apps/web/app/x.test.tsx 2>&1 | head -40", "R1"],
	["npx tsc --noEmit -p apps/api | head -20", "R1"],
	["npm run lint 2>&1 | tail -20 && echo \"=== BUILD ===\" && npm run build 2>&1 | tail -25", "R1"],
	["npm test 2>&1 | tail -6 && npm run lint 2>&1 | tail -3 && npm run build 2>&1 | tail -4 && echo \"PREFLIGHT GREEN\"", "R1"],
	["npm test 2>&1 | tee /tmp/t.log", "R1"],
	["bash -c 'npx vitest run apps/api/x 2>&1 | tail -5'", "R1"],
	["(npm test && npm run lint && npm run build) 2>&1 | tail -40", "R1"],
	["set -a; . ./.env; set +a; npm test 2>&1 | grep -E \"Test Files|Tests \" | tail -10", "R1"],
	["pnpm --filter ebilling-api test 2>&1 | tail -5", "R1"],
	["pytest tests/ -q 2>&1 | tail -10", "R1"],
	["go test ./... 2>&1 | tail -5", "R1"],
	["mvn -q test 2>&1 | tail -20", "R1"],
	["npx playwright test e2e/login.spec.ts 2>&1 | grep -E \"passed|failed\"", "R1"],
	["nohup bash -c 'npm test && npm run lint && npm run build' > /tmp/p.log 2>&1 &", "R2"],
	["npm test > /tmp/t.log 2>&1 &", "R2"],
	["sleep 300; tail -5 /tmp/p.log", "R3"],
	["sleep 240; grep -c \"Test Files\" /tmp/p.log", "R3"],
	["sleep 5m; tail -3 /tmp/p.log", "R3"],
	["npm test > /tmp/t.log 2>&1; grep -c FAIL /tmp/t.log", "R4"],
	["npx vitest run x.test.ts; tail -3 /tmp/x.log", "R4"],
	["bash scripts/web-e2e-probe.sh http://box:3777 owner@example.hu Literal-Pass-1 settings", "R5"],
	["bash scripts/web-e2e-probe.sh http://box:3777 \"$EMAIL\" Plain-Pass-2", "R5"],
	// §7.3 Docker-wrapped
	["backend/mvnw-docker test 2>&1 | tail -20", "R1"],
	["cd backend && ./mvnw-docker test -Dtest='FooTest,BarTest' 2>&1 | grep -E \"Tests run\"", "R1"],
	["backend/mvnw-docker package -DskipTests 2>&1 | tail -10", "R1"],
	["frontend/playwright-docker test 2>&1 | grep -E \"passed|failed\"", "R1"],
	["frontend/playwright-docker test e2e/login.spec.ts | head -30", "R1"],
	["bash scripts/preflight.sh --base origin/main 2>&1 | tail -30", "R1"],
];

const mustAllow: string[] = [
	"npx vitest run apps/api/billing/card.test.ts",
	"npx vitest run apps/api/billing/card.test.ts -t \"rounds VAT\"",
	"npm test",
	"npm test && npm run lint && npm run build",
	"npm test > /tmp/t.log 2>&1; echo \"EXIT=$?\"; grep -E \"Test Files|Tests \" /tmp/t.log | head -60",
	"npm test > /tmp/t.log 2>&1; echo \"EXIT=$?\"",
	"npx tsc --noEmit -p apps/api; echo \"TSC_EXIT=$?\"",
	"tail -50 /tmp/t.log",
	"grep -n \"FAIL\" /tmp/t.log | head -20",
	"cat /tmp/t.log | tail -40",
	"rg -n \"vitest run\" docs/ specs/",
	"grep -n \"npm test | tail\" AGENTS.md",
	"git commit -m \"fix: never run npm test | tail\"",
	"git log --oneline -20 | tail -5",
	"python3 - <<'EOF'\nprint(\"npm test 2>&1 | tail\")\nEOF",
	"for i in $(seq 1 30); do curl -sf http://127.0.0.1:3777 && break; sleep 2; done",
	"while ! curl -sf http://127.0.0.1:3777 >/dev/null; do sleep 3; done",
	"( npm test > /tmp/check-full.log 2>&1; echo \"EXIT=$?\" >> /tmp/check-full.log ) & echo \"pid=$!\"",
	"sleep 5; tail -3 /tmp/x.log",
	"bash scripts/web-e2e-probe.sh http://box:3777 \"$PROBE_OWNER_EMAIL\" \"$PROBE_OWNER_PASSWORD\" settings",
	"bash scripts/web-e2e-probe.sh http://box:3777 uat-owner@example.hu \"$(grep PROBE_PW .env | cut -d= -f2)\"",
	// §7.3 allow
	"backend/mvnw-docker test",
	"backend/mvnw-docker test -Dtest='FooTest,BarTest'",
	"frontend/playwright-docker test e2e/login.spec.ts",
	"cd frontend && npm run test -- --run src/<area>",
	"bash scripts/preflight.sh --base origin/main",
	"PR_TITLE=\"feat: x\" bash scripts/check-pr-commits.sh origin/main HEAD",
	"gh run list --branch main",
];

test("spec §7.1/§7.3: every must-block fixture blocks with the expected rule", () => {
	for (const [command, rule] of mustBlock) {
		const result = evaluate(command, fixtureConfig);
		assert.equal(result.block, true, `expected block for: ${command}`);
		assert.equal(result.rule, rule, `expected ${rule} for: ${command}`);
		assert.ok(result.reason?.startsWith(`Blocked by check-guard (${rule})`), `reason prefix for ${rule}: ${command}`);
	}
});

test("spec §7.2/§7.3: every must-allow fixture is allowed", () => {
	for (const command of mustAllow) {
		const result = evaluate(command, fixtureConfig);
		assert.equal(result.block, false, `expected allow for: ${command}`);
	}
});

test("suggestions are clean: every generated replacement is itself allowed", () => {
	const suggestionLines = (reason: string): string[] =>
		reason.split("\n").filter((line) => line.startsWith("  ") && !line.startsWith("  #")).map((line) => line.slice(2));
	for (const [command] of mustBlock) {
		const result = evaluate(command, fixtureConfig);
		if (!result.block || !result.reason || result.rule === "R3" || result.rule === "R5") continue;
		for (const line of suggestionLines(result.reason)) {
			// R2's second line references <pid>; substitute a plausible pid.
			const runnable = line.replace(/<pid>/g, "12345").replace(/<url>/g, "http://127.0.0.1:3777");
			assert.equal(evaluate(runnable, fixtureConfig).block, false, `suggestion must be clean (${command}) -> ${runnable}`);
		}
	}
});

test("exact messages: R1 suggestion and R4 capture form", () => {
	const r1 = evaluate("npm test 2>&1 | tail -30", fixtureConfig);
	assert.ok(r1.reason?.includes("npm test > /tmp/check-full.log 2>&1; echo \"EXIT=$?\"; grep -E 'Test Files|Tests "));
	const r4 = evaluate("npm test > /tmp/t.log 2>&1; grep -c FAIL /tmp/t.log", fixtureConfig);
	assert.equal(r4.rule, "R4");
	assert.ok(r4.reason?.includes("npm test > /tmp/check-full.log 2>&1"));
	const r2 = evaluate("npm test > /tmp/t.log 2>&1 &", fixtureConfig);
	assert.equal(r2.rule, "R2");
	assert.ok(r2.reason?.includes('( npm test > /tmp/check-full.log 2>&1; echo "EXIT=$?" >> /tmp/check-full.log ) & echo "pid=$!"'));
});

test("rule precedence: R5 before R1, R1 before R2/R4, R2 before R4", () => {
	assert.equal(evaluate("bash scripts/web-e2e-probe.sh http://box:3777 x@y.hu Literal-Pass-1 settings 2>&1 | tail -5", fixtureConfig).rule, "R5");
	assert.equal(evaluate("npm test | tail -5 &", fixtureConfig).rule, "R1");
	assert.equal(evaluate("npm test > /tmp/t.log 2>&1 &; echo done", fixtureConfig).rule, "R2");
});

test("R3 boundaries and poll exemption", () => {
	assert.equal(evaluate("sleep 19; tail -3 /tmp/x.log", fixtureConfig).block, false);
	assert.equal(evaluate("sleep 20; tail -3 /tmp/x.log", fixtureConfig).rule, "R3");
	assert.equal(evaluate("sleep 20s; tail -3 /tmp/x.log", fixtureConfig).rule, "R3");
	assert.equal(evaluate("sleep $N; tail -3 /tmp/x.log", fixtureConfig).block, false);
	assert.equal(evaluate("sleep 1.5; tail -3 /tmp/x.log", fixtureConfig).block, false);
	assert.equal(evaluate("for i in $(seq 1 10); do curl -sf http://127.0.0.1:3777 && break; sleep 30; done", fixtureConfig).block, false);
});

test("R4: runner; echo done blocks; later capture does not rescue", () => {
	assert.equal(evaluate("npm test; echo done", fixtureConfig).rule, "R4");
	assert.equal(evaluate("npm test; grep -q FAIL /tmp/x.log; echo \"EXIT=$?\"", fixtureConfig).rule, "R4");
	assert.equal(evaluate("npm test; STATUS=$?", fixtureConfig).block, false);
});

test("R5 never echoes the literal value", () => {
	const result = evaluate("bash scripts/web-e2e-probe.sh http://box:3777 owner@example.hu Literal-Pass-1 settings", fixtureConfig);
	assert.equal(result.block, true);
	assert.ok(!result.reason?.includes("Literal-Pass-1"));
	assert.ok(result.reason?.includes("argument 3"));
	assert.ok(result.reason?.includes("$PROBE_OWNER_PASSWORD"));
});

test("runner detection negatives: wrong verbs and non-runners", () => {
	for (const command of ["mvn --version", "gradle tasks", "npx playwright --version", "npm install", "go build ./...", "make", "python3 -m pytest tests/"]) {
		assert.equal(evaluate(`${command} 2>&1 | tail -5`, fixtureConfig).block, false, command);
	}
	assert.equal(evaluate("cargo build 2>&1 | tail -5", fixtureConfig).rule, "R1");
});

test("config: defaults, overrides, and invalid inputs", () => {
	assert.deepEqual(parseConfig("{}"), DEFAULT_CONFIG);
	const custom = parseConfig('{"sleepMaxSeconds": 5, "summaryPattern": "FAIL"}');
	assert.equal(custom?.sleepMaxSeconds, 5);
	assert.equal(custom?.summaryPattern, "FAIL");
	assert.equal(parseConfig("{not json"), null);
	assert.equal(parseConfig('{"enabled": "yes"}'), null);
	assert.equal(parseConfig('{"extraRunners": ["("]}'), null);
	assert.equal(parseConfig('{"secretArgs": [{"command": "x", "position": 0, "hint": "h"}]}'), null);
});

test("config discovery: nearest wins, git-root boundary, enabled:false", () => {
	const root = mkdtempSync(join(tmpdir(), "check-guard-cfg-"));
	try {
		writeFileSync(join(root, ".git"), "");
		writeFileSync(join(root, ".check-guard.json"), '{"enabled": true}');
		const child = join(root, "a", "b");
		mkdirSync(child, { recursive: true });
		assert.equal(findConfig(child).config?.enabled, true);
		writeFileSync(join(root, "a", ".check-guard.json"), '{"enabled": false}');
		assert.equal(findConfig(child).config?.enabled, false);
		// Above the git root there is no config.
		assert.equal(findConfig(tmpdir()).config, null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("runGuard: inactive without config, blocks with config, bad config allows", () => {
	const root = mkdtempSync(join(tmpdir(), "check-guard-run-"));
	try {
		assert.equal(runGuard("npm test | tail -5", root).action, "inactive");
		writeFileSync(join(root, ".check-guard.json"), "{}");
		const blocked = runGuard("npm test | tail -5", root);
		assert.equal(blocked.action, "block");
		if (blocked.action === "block") assert.equal(blocked.rule, "R1");
		writeFileSync(join(root, ".check-guard.json"), "{bad");
		assert.equal(runGuard("npm test | tail -5", root).action, "config-error");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("adapter: blocks bash, ignores other tools, never mutates input, fail-open on log errors", () => {
	const dir = mkdtempSync(join(tmpdir(), "check-guard-adapter-"));
	try {
		const logPath = join(dir, "check-guard.log");
		writeFileSync(join(dir, ".check-guard.json"), "{}");
		const handler = makeBashHandler(logPath);
		const ctx: any = { cwd: dir, sessionManager: { getSessionFile: () => join(dir, "2026-12-26T00-00-00Z_deadbeef.jsonl") } };
		const event: any = { type: "tool_call", toolName: "bash", input: { command: "npm test | tail -5" } };
		const snapshot = JSON.stringify(event.input);
		const result = handler(event, ctx);
		assert.equal(result?.block, true);
		assert.equal(JSON.stringify(event.input), snapshot);
		const logLine = JSON.parse(readFileSync(logPath, "utf-8").trim());
		assert.equal(logLine.rule, "R1");
		assert.equal(logLine.action, "block");
		assert.equal(logLine.session, "2026-12-26T00-00-00Z_deadbeef.jsonl");
		assert.ok(!JSON.stringify(logLine).includes("npm test | tail"));
		assert.equal(statSync(logPath).mode & 0o777, 0o600);
		assert.equal(handler({ type: "tool_call", toolName: "read", toolCallId: "1", input: { path: "x" } } as any, ctx), undefined);
		// Log path in a non-existent directory must not throw.
		const broken = makeBashHandler(join(dir, "missing", "deep", "check-guard.log"));
		assert.equal(broken({ type: "tool_call", toolName: "bash", toolCallId: "2", input: { command: "npm test | tail -5" } } as any, ctx)?.block, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
