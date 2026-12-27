# Specification — `check-guard`: pi extension that keeps test output usable

Status: ready for implementation (2026-12-21). The extension is built on the
implementer's machine and installed globally on each dev box. This document
is the complete contract: behaviour, parsing rules, messages, config format,
and acceptance fixtures. Do not improvise rules beyond what is written here.

## 0. Purpose

Agents shorten test output with pipes (`npm test | tail`, `… | grep`) and
wait with `sleep N`. In 14.5 weeks of measured sessions this cost ~31 h of
re-running unchanged trees just to see more output, ~78 h of blind waiting,
and left 21 % of runs without a knowable pass/fail. The extension refuses
the *forms* that destroy output or the exit code, and returns the corrected
command. It does not run, change, or substitute any test itself.

## 1. Hard principles (do not violate)

1. **No false blocks.** If the implementation is unsure whether a command
   is a test run, it allows it and logs the call as `uncertain` (see §9).
   A blocked *legitimate* command is a defect worse than a missed bad one.
2. **Never block a correct form** of running tests — any test scope,
   any tool, foreground, output going to a file or to the terminal.
3. **Never block reading logs** (`tail`, `head`, `grep`, `cat`, `rg` on files),
   searching code, or editing files.
4. **Never block the human** (`!` / `!!` user_bash).
5. **Never mutate a command.** The extension may only return
   `{ block: true, reason }` or allow. No rewriting of `event.input`.
6. **No secrets in its own log** (§9). Never log command text.
7. **Opt-out by directory**: inactive where no `.check-guard.json` exists
   (§3). Inside a configured repo it is always on and always blocks.
   **There is no warn mode**: a warning appended to tool output is never
   read by anyone, so it only creates noise.
8. **No network, no spawning other processes** (except reading
   `.check-guard.json` and appending to its own log file).

## 2. The rules

All rules apply only to `bash` tool calls (`tool_call` event, see §4). A rule
fires on the *first* matching statement; only one block per call, rule
order: R5, R1, R2, R4, R3.

### R1 — piped runner output (block)

A **runner** (see §5) that is **not the last part** of its pipeline — i.e.
its stdout is consumed by another program. Blocks:

```
npm test 2>&1 | tail -30
npx vitest run apps/api/billing 2>&1 | grep -E "FAIL|×"
npm test | tee /tmp/t.log
(npm test && npm run lint) 2>&1 | tail -40        (whole group piped)
bash -c 'npx vitest run x | tail -5'              (inside bash -c)
npm test 2>&1 | tail -6 && npm run lint 2>&1 | tail -3 && npm run build 2>&1 | tail -4 && echo PREFLIGHT GREEN
```

Does not block: runner as last part of a pipeline (impossible in practice
for these tools — a runner feeding nothing), runner with no pipe at all,
`… | grep` where the thing being grepped is a file, `… | head` on non-runner
commands (e.g. `git log`, `ls`).

Message (replace `<RUNNER>` with the runner statement exactly as found):

```
Blocked by check-guard (R1): the output of a test/lint/build run is piped
into another program. A pipe hides the real exit code and discards output
you will need if it fails.
Run it instead (output to a file, real exit code, short summary):
  <RUNNER> > /tmp/check-<LABEL>.log 2>&1; echo "EXIT=$?"; grep -E '<SUMMARY>' /tmp/check-<LABEL>.log | head -60
If it fails, grep that log for more detail. Do not rerun to see more output.
```

`<LABEL>` = short slug from the runner (`unit`, `full`, `lint`, `build`,
`tsc`, `e2e`, …) — see §6. `<SUMMARY>` = `summaryPattern` from config or the
built-in default in §3.1.

### R2 — backgrounded runner (block)

A runner started with `&`, `nohup … &`, or `setsid … &` (the `&` must not
be part of `&&`/`||`/`>&`). Does not block `&` inside quotes, in a
heredoc body, or backgrounding non-runner commands.

```
nohup bash -c 'npm test && npm run lint' > /tmp/p.log 2>&1 &    → block
npm test > /tmp/t.log 2>&1 &                                    → block
```

Message:

```
Blocked by check-guard (R2): a test/lint/build run started in the
background loses its exit code unless it is recorded.
Start it this way, then wait with the pid (no sleep):
  ( <RUNNER> > /tmp/check-<LABEL>.log 2>&1; echo "EXIT=$?" >> /tmp/check-<LABEL>.log ) & echo "pid=$!"
  # later:
  timeout 540 tail --pid=<pid> -f /dev/null; tail -3 /tmp/check-<LABEL>.log
```

### R3 — long sleep (block)

A `sleep` statement with duration ≥ `sleepMaxSeconds` (default 20), at
statement start (after `&&`, `;`, newline, `(`). Only durations written as
plain integers or `N<s|m` (e.g. `sleep 300`, `sleep 5m`); `sleep $N` is
allowed (unknown). Does not block `sleep` inside loops that poll
(`for`/`while`/`until` bodies — detect by the enclosing command text
containing `for`/`while`/`until` and a poll verb: `curl`, `pgrep`, `test`,
`tail`, `grep`, `wait`, `nc`).

```
sleep 300; tail -5 /tmp/p.log              → block
sleep 240; grep -c "Test Files" /tmp/p.log  → block
for i in $(seq 1 30); do curl -sf <url> && break; sleep 2; done   → allow
```

Message:

```
Blocked by check-guard (R3): `sleep <N>` used to wait. Waiting blindly
wastes minutes and may wake up too early or too late. If this waits for a
background check, use the pid wait from the R2 message. If it waits for a
server, poll the endpoint instead:
  for i in $(seq 1 60); do curl -sf <url> && break; sleep 2; done
```

### R4 — lost exit code (block)

A runner as its own statement (not joined with `&&`/`||`), followed by
another statement, where the *next* statement does not capture `$?`
(`echo … $?`, `X=$?`, or `echo "EXIT=$?"`). Only the first statement after
the runner matters. Does not block: `runner && echo OK` (exit preserved by
`&&`), `runner > file 2>&1; echo EXIT=$?`, `runner; echo done` **if the
runner is the last command the caller cares about** — no: this IS the
blocked case, because the agent can no longer tell pass from fail.

```
npm test > /tmp/t.log 2>&1; grep -c FAIL /tmp/t.log     → block
npx vitest run x.test.ts; tail -3 /tmp/x.log            → block
npm test > /tmp/t.log 2>&1; echo "EXIT=$?"              → allow
npm test && npm run lint                                → allow
```

Message:

```
Blocked by check-guard (R4): the exit code of the test/lint/build run is
discarded by the next statement. The caller can no longer tell pass from
fail. Capture it immediately after the run:
  <RUNNER> > /tmp/check-<LABEL>.log 2>&1; echo "EXIT=$?"; grep -E '<SUMMARY>' /tmp/check-<LABEL>.log | head -60
```

### R5 — literal secret argument (block, no override)

Config-defined (`secretArgs`, §3.2). If a configured command is invoked
and the configured argument position is a **literal** (not `$VAR`,
`"$VAR"`, `"${VAR}"`, `"$(…)"`, `'<quoted variable>'`), block and say to
use the environment variable instead. Default: **off** unless configured.

```
bash scripts/web-e2e-probe.sh http://box:3777 owner@example.hu Literal-Pass-1 settings   → block (if configured)
bash scripts/web-e2e-probe.sh http://box:3777 "$PROBE_OWNER_EMAIL" "$PROBE_OWNER_PASSWORD" settings → allow
```

Message: name the command, the argument position, and the env variable
name from the config's `hint`. Never echo the literal value back.

## 3. Configuration — `.check-guard.json` (per repo, committed)

### 3.1 Built-in defaults (when the file exists but omits a key)

```json
{
  "enabled": true,
  "sleepMaxSeconds": 20,
  "summaryPattern": "Test Files|Tests |FAIL|×|✗|AssertionError|error TS|ERR_PNPM|Failed|error:|Done",
  "extraRunners": [],
  "secretArgs": []
}
```

### 3.2 Full format (all keys optional except that the file exists)

```json
{
  "enabled": true,
  "sleepMaxSeconds": 20,
  "summaryPattern": "Test Files|Tests |FAIL|×|✗|AssertionError|error TS|ERR_PNPM|Failed|error:",
  "extraRunners": [
    "scripts/clean-preflight\\.sh",
    "scripts/run-verification-gates\\.sh",
    "scripts/api-flake-sample\\.sh",
    "scripts/(?:test|verify)-[\\w-]+\\.sh",
    "scripts/web-e2e-probe\\.(sh|js)"
  ],
  "secretArgs": [
    { "command": "web-e2e-probe\\.(sh|js)", "position": 3, "hint": "Use the box .env variable, e.g. \"$PROBE_OWNER_PASSWORD\"" }
  ]
}
```

- There is **no `mode` key and no warn mode**. A finding always blocks
  (see §1.7).
- `extraRunners`: regexes (strings) matched against the **command word**
  portion of a pipeline part (§5). Any match makes it a runner.
- `secretArgs[].position`: 1-based position **after the command name**.
  `web-e2e-probe.sh URL EMAIL PASSWORD SCENARIO` → position 3.
- `summaryPattern`: regex used in R1/R4 messages to suggest a grep of the log.
- Config is re-read on each `tool_call` (cheap; file is tiny). A parse
  error disables the extension for that call and appends one line to the
  log (`"config-error"`); it must never crash or block on a bad config.

#Example for a Java + Docker-wrapped repo (the Maven/Playwright wrappers
are built in per §5; only the repo's own gate scripts need listing):

```json
{
  "enabled": true,
  "extraRunners": [
    "scripts/preflight\\.sh",
    "scripts/(?:test|verify)-[\\w-]+\\.sh"
  ]
}
```

Note: `scripts/check-pr-commits.sh` is deliberately **not** a runner —
a fast hygiene check, not a test run.

## 3.3 Scope

- Active only when a `.check-guard.json` exists in `ctx.cwd` or in any
  ancestor directory up to the git root / filesystem root (walk up, stop at
  first hit). The nearest config wins.
- If the command `cd`s into a different directory, evaluate with the
  `cd` target's config (resolve `cd` statements in order; first `cd` to an
  absolute path wins, otherwise join relative cds onto `ctx.cwd`).
  If that lookup fails, fall back to `ctx.cwd`'s config.

## 4. pi integration

- Language: TypeScript (as shipped by pi), file
  `~/.pi/agent/extensions/check-guard/index.ts` (or `*/index.ts`).
- Entry: `export default function (pi: ExtensionAPI) { … }`.
- Subscribe to `pi.on("tool_call", …)` only.
- `tool_call`: only `isToolCallEventType("bash", event)`. Return
  `{ block: true, reason: <message> }` on a finding.
  Do not use `terminate: true`. Do not mutate `event.input`.
  Do **not** register a `tool_result` handler: warnings are not shown to
  the agent (see §1.7).
- Installation is a **symlink** `~/.pi/agent/extensions/check-guard` →
  the repo's `tools/pi/check-guard` (or a copy). Not project-local
  (project-local extensions need project trust, which print/RPC modes
  cannot grant). Document the symlink in the repo's box-bootstrap runbook.

## 5. Parsing — the shared core

All rules operate on the same cleaned view of the command:

1. **Unwrap** `bash -c '…'` / `sh -c "…"` (repeat up to 2 levels).
2. **Remove heredoc bodies** (both `<<EOF` and `<<'EOF'`), replacing them
   with a space. Anything inside a heredoc is never matched.
3. **Blank out quoted spans** for *detection* purposes (single and double
   quotes), but keep the original text for messages and for §R5's literal
   check. Escape handling: `\` inside double quotes, `\'` inside single.
4. **Statements**: split on `;`, `&&`, `||`, newline (respecting quotes
   and subshell parens: a `;` inside `( … )` does not split).
5. **Pipeline parts**: split each statement on single `|` (not `||`,
   not `|&` — treat `|&` as a pipe too, and `2>&1` is not a pipe).
   Keep the part's original text.
6. **Command position**: the first word of a pipeline part after
   skipping: `VAR=value` assignments, `cd …` (the `cd` statement itself is
   not a runner), `timeout <n>`, `nice`, `nohup`, `setsid`, `env`,
   `time`, `(`. A part that is just an assignment or a control word
   (`then`, `do`, `done`) is not a runner.

A **runner** is a part whose command position matches one of:

Built-in (case-sensitive, except `npm run`/`pnpm` verb):

```
npm test | npm run test[:…] | npm run lint | npm run build | npm run preflight
pnpm test | pnpm lint | pnpm build | pnpm -r test|lint|build
pnpm --filter <pkg> [run] test|lint|build
yarn test | yarn lint | yarn build
vitest — npx vitest, bare vitest, pnpm exec|dlx vitest, or any path
  ending in /vitest (e.g. node_modules/.bin/vitest)
jest — npx jest, bare jest, pnpm exec|dlx jest, or any path ending in /jest
tsc --noEmit — npx tsc --noEmit, bare tsc --noEmit, or any path ending
  in /tsc --noEmit (e.g. node_modules/.bin/tsc --noEmit)
pytest | python -m pytest
go test | cargo test | cargo build | cargo check
mvn / mvnw family — `mvn`, or any path whose basename starts with `mvnw`
  (e.g. `mvnw`, `./mvnw`, `backend/mvnw-docker`), followed by one of
  `test`, `package`, `verify`, `install`, `compile`, `build`, `check`
gradle family — `gradle` or any path ending in `/gradlew`, followed by
  one of `test`, `build`, `check`, `compileTestJava`, `compileJava`
make test | make check
Playwright — `npx playwright test`, `playwright test`, or any path whose
  basename starts with `playwright` (e.g. `frontend/playwright-docker`)
  followed by `test`
```

plus any regex in `extraRunners` matching the command-word portion.

Intentionally **not** runners (common false-positive sources): `grep`,
`rg`, `tail`, `head`, `cat`, `ls`, `git`, `python3 -c`, `node -e`,
`npm install`, `pnpm install`, `npm run dev`, `make` without `test|check`,
`go build` (a build, not a test — allowed), `cargo build` **is** included
as a build check, `npm audit`, `docker`, `curl`, `ss`, `ps`.

## 6. Suggestion builder

For R1/R2/R4 the message contains a replacement command, built from the
matched pipeline part, verbatim except:

- The part is taken **without** the pipe target, without a trailing
  `2>&1 | …` chain, and with any leading `(` removed.
- `<LABEL>` slug: `preflight` if the part mentions `preflight` or is a
  compound of ≥2 of test/lint/build; `unit` for a vitest/jest/pytest/go test
  with a path or `-t`/`--runTestsByPath` filter; `full` for `npm test` /
  `pnpm test` with no filter; `lint`, `build`, `tsc`, `e2e` otherwise;
  else `check`. Lowercase, `[a-z0-9-]+`, ≤ 20 chars.
- The log path is `/tmp/check-<LABEL>.log`.

The suggestion must be runnable as-is and must itself be **allowed** by all
rules (test this — the fixture suite includes "suggestions are clean").

## 7. Acceptance fixtures

The implementation ships `check-guard.test.ts` with the two lists below
(ported to the test framework the implementer chooses; the lists are the
contract, the runner is not). Every fixture must pass. Config = the §3.1
defaults plus the ebilling `extraRunners`/`secretArgs` from §3.2.

### 7.1 Must block

```
npm test 2>&1 | tail -30
cd /repo && npx vitest run apps/api/billing 2>&1 | grep -E "FAIL|×"
npx vitest run apps/web/app/x.test.tsx 2>&1 | head -40
npx tsc --noEmit -p apps/api | head -20
npm run lint 2>&1 | tail -20 && echo "=== BUILD ===" && npm run build 2>&1 | tail -25
npm test 2>&1 | tail -6 && npm run lint 2>&1 | tail -3 && npm run build 2>&1 | tail -4 && echo "PREFLIGHT GREEN"
npm test 2>&1 | tee /tmp/t.log
bash -c 'npx vitest run apps/api/x 2>&1 | tail -5'
(npm test && npm run lint && npm run build) 2>&1 | tail -40
set -a; . ./.env; set +a; npm test 2>&1 | grep -E "Test Files|Tests " | tail -10
pnpm --filter ebilling-api test 2>&1 | tail -5
pytest tests/ -q 2>&1 | tail -10
go test ./... 2>&1 | tail -5
mvn -q test 2>&1 | tail -20
npx playwright test e2e/login.spec.ts 2>&1 | grep -E "passed|failed"
nohup bash -c 'npm test && npm run lint && npm run build' > /tmp/p.log 2>&1 &
npm test > /tmp/t.log 2>&1 &
sleep 300; tail -5 /tmp/p.log
sleep 240; grep -c "Test Files" /tmp/p.log
sleep 5m; tail -3 /tmp/p.log
npm test > /tmp/t.log 2>&1; grep -c FAIL /tmp/t.log
npx vitest run x.test.ts; tail -3 /tmp/x.log
bash scripts/web-e2e-probe.sh http://box:3777 owner@example.hu Literal-Pass-1 settings
bash scripts/web-e2e-probe.sh http://box:3777 "$EMAIL" Plain-Pass-2
```

### 7.2 Must allow (never block)

```
npx vitest run apps/api/billing/card.test.ts
npx vitest run apps/api/billing/card.test.ts -t "rounds VAT"
npm test
npm test && npm run lint && npm run build
npm test > /tmp/t.log 2>&1; echo "EXIT=$?"; grep -E "Test Files|Tests " /tmp/t.log | head -60
npm test > /tmp/t.log 2>&1; echo "EXIT=$?"
npx tsc --noEmit -p apps/api; echo "TSC_EXIT=$?"
tail -50 /tmp/t.log
grep -n "FAIL" /tmp/t.log | head -20
cat /tmp/t.log | tail -40
rg -n "vitest run" docs/ specs/
grep -n "npm test | tail" AGENTS.md
git commit -m "fix: never run npm test | tail"
git log --oneline -20 | tail -5
python3 - <<'EOF'
print("npm test 2>&1 | tail")
EOF
for i in $(seq 1 30); do curl -sf http://127.0.0.1:3777 && break; sleep 2; done
while ! curl -sf http://127.0.0.1:3777 >/dev/null; do sleep 3; done
( npm test > /tmp/check-full.log 2>&1; echo "EXIT=$?" >> /tmp/check-full.log ) & echo "pid=$!"
sleep 5; tail -3 /tmp/x.log
bash scripts/web-e2e-probe.sh http://box:3777 "$PROBE_OWNER_EMAIL" "$PROBE_OWNER_PASSWORD" settings
bash scripts/web-e2e-probe.sh http://box:3777 uat-owner@example.hu "$(grep PROBE_PW .env | cut -d= -f2)"
```

### 7.3 Docker-wrapped tools (Maven / Playwright)

```text
# Must block
backend/mvnw-docker test 2>&1 | tail -20
cd backend && ./mvnw-docker test -Dtest='FooTest,BarTest' 2>&1 | grep -E "Tests run"
backend/mvnw-docker package -DskipTests 2>&1 | tail -10
frontend/playwright-docker test 2>&1 | grep -E "passed|failed"
frontend/playwright-docker test e2e/login.spec.ts | head -30
bash scripts/preflight.sh --base origin/main 2>&1 | tail -30

# Must allow
backend/mvnw-docker test
backend/mvnw-docker test -Dtest='FooTest,BarTest'
frontend/playwright-docker test e2e/login.spec.ts
cd frontend && npm run test -- --run src/<area>
bash scripts/preflight.sh --base origin/main
PR_TITLE="feat: x" bash scripts/check-pr-commits.sh origin/main HEAD
gh run list --branch main
```

## 8. Delivery / rollout

1. Implement against §4–§7; all fixtures green.
2. Send the extension to the analysis workspace for a **replay over the
   413,512 real bash calls** from the frozen snapshot. Expect: blocks only
   on R1/R2/R3/R4/R5 patterns; report false-block candidates. Do not install
   on any box until the replay is clean.
3. Install the symlink on all boxes. It blocks immediately — there is no
   warn period (§1.7).
4. The owner submits `~/.pi/agent/check-guard.log` (per box) periodically
   for analysis; it is the only feedback channel and contains no command
   text by design (§9).
5. Re-measure after 2–3 weeks against the baseline in §0.

## 9. Own logging

Append one JSON line per finding to `~/.pi/agent/check-guard.log`,
created `0600`. This log is the feedback channel: the owner submits it
periodically for analysis, so it must be self-explanatory and safe to send:

```json
{"ts":"2026-12-21T14:15:02Z","rule":"R1","action":"block","session":"<session file name only>","cwd":"/repo","runner":"npx vitest run"}
{"ts":"2026-12-21T14:15:03Z","rule":null,"action":"uncertain","session":"<session file name only>","cwd":"/repo","runner":null}
```

Fields: timestamp, rule id (`null` for `uncertain`), action
(`block` or `uncertain`), session **basename only**, cwd, runner name
(command word only, never arguments).
No command text, ever. Rotate the file at 1 MB (keep one previous copy).
