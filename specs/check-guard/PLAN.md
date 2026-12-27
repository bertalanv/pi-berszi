# Plan — `check-guard` extension for pi-berszi

Status: **implemented on branch `feature/check-guard` (2026-12-26).**
Decisions §1.1/§1.2/§1.5/§1.6 were taken as recommended (FEATURES feature,
toggle kept, union fixture config, `getAgentDir()` log path); §1.3 logging
uses parse-failure `uncertain` and a `config-error` record with no error or
command text. Local spec fixtures pass; the frozen 413,512-call replay and
labelled real-corpus triage remain rollout gates (§8, Phase 8).
Source of truth: `SPECIFICATION-v2.md`
(vendored snapshot fetched 2026-12-26 from
`http://100.99.127.95:8877/SPECIFICATION-v2.md` — Tailscale-only, hence the copy).
If this plan and the spec disagree, the spec wins unless a decision below is
explicitly approved.

Goal: block the *forms* of bash that hide test/lint/build output or exit codes
(piped runners, backgrounded runners, long sleeps, lost `$?`, literal secrets)
and return the corrected command — never run, rewrite, or substitute a test.

## 1. Decisions needed before implementation (please confirm)

1. **Integration shape.** The spec (§4) wants a standalone
   `~/.pi/agent/extensions/check-guard/index.ts` installed by symlink.
   pi-berszi instead ships one entry (`extensions/index.ts`, already listed in
   `package.json` → `pi.extensions`) with a `FEATURES` registry and
   `/berszi <feature> on|off` toggles. **Plan: follow pi-berszi** —
   `extensions/check-guard.ts` as a feature in `FEATURES`, no symlink and no
   `pi.extensions` change. Test/typecheck scripts may still be added to
   `package.json`. The spec's standalone path is dropped.
2. **Toggle vs. "always on".** Spec §1.7: inside a configured repo it always
   blocks, no warn mode. A `/berszi check-guard off` master switch is a
   deliberate deviation (same as every other feature). **Plan: keep the
   toggle, keep per-repo opt-out by config absence.** Confirm.
3. **`uncertain` / `config-error` logging (§1.1, §3.2, §9).** The spec says
   unsure → allow + log `uncertain`, but never defines what counts as unsure;
   it also requires a `config-error` log line without giving its exact schema.
   **Do not implement the earlier script-name heuristic silently.** Recommended:
   log `uncertain` only for an internal parse/classification failure, and use a
   documented `config-error` record with no error text or command text. A
   script-name heuristic (`test|verify|preflight` but no matching regex) is an
   optional extension that needs explicit approval.
4. **Real-history corpus (§8 of this plan).** You supply real bash calls from
   your repo history (format in §7). Raw/unlabelled commands are also useful:
   they produce candidates for manual triage, not automatic pass/fail labels.
   Until then, only the spec fixtures gate work; the real-corpus gate gates
   *enabling it in a real repo*.
5. **Fixture config conflict.** §7.3 requires `bash scripts/preflight.sh … |
   tail` to block, but the full §3.2 `extraRunners` list does not contain
   `scripts/preflight\.sh`; the Java/Docker example does. **Plan:** use the
   union of the ebilling list and the Java example's preflight regex for the
   combined fixture suite, and pin that choice in a test. If you intended
   separate configs per §7 subsection, say so instead.
6. **Log location.** The spec names `~/.pi/agent/check-guard.log`; the plan
   uses pi's `getAgentDir()` so custom agent dirs are respected (the default
   is identical). Confirm if the literal path is required even with a custom
   agent dir.

## 2. Ground truth verified against the installed pi (not assumed)

- Installed pi is **1.10.0**; the bundle's `TESTED_VERSION` is still `"1.1"`,
  so the existing session-start notice already reports this installation as
  untested. Decide separately whether to bump that metadata after verifying the
  whole bundle; do not claim check-guard was tested on pi 1.1.
- `pi.on("tool_call", …)` with `isToolCallEventType("bash", event)` narrows to
  `BashToolCallEvent`; `event.input.command: string`. Handler returns
  `{ block: true, reason }` (no `terminate`). `ctx.cwd` is the working
  directory; `ctx.sessionManager.getSessionFile()` gives the session path
  (basename only goes in the log). `getAgentDir()` gives `~/.pi/agent` by
  default and respects a custom agent dir.
- Existing features use the `enable(pi)/disable(pi)/attached()` shape and
  attach idempotently per `ExtensionAPI` instance (factory runs ~2×/process —
  see `extensions/chime.ts`). `check-guard` will follow the same pattern.
- No test infra exists in this repo (no `tsconfig`, no `npm test`). Spike
  confirmed: Node 24.14 runs `node --test` on `.ts` natively (type
  stripping). Tests therefore import the core as `./check-guard-core.ts`;
  production code imports `./check-guard-core.js`. The installed pi loader uses
  jiti, and a local spike confirmed that its `.js`→`.ts` resolution works;
  Node's test runner does not resolve that specifier, so the pure/stateless
  core is imported with the appropriate extension in each context.
- **Pi fails closed if a `tool_call` handler throws:** `agent-session.js`
  rethrows handler errors as `Extension failed, blocking execution`. The
  adapter must therefore catch every exception (including config and log
  writes) and return `undefined` to allow. This is stronger than merely
  catching config parse errors.
- Typecheck: `npx tsc --noEmit` (typescript 7 already a devDep); add a
  `tsconfig.json` scoped to `extensions/` only if needed by the spike.

## 3. Architecture

Pure core, thin adapter — so every rule is testable without pi:

```
extensions/
  check-guard-core.ts    # NO pi imports: config load/merge, parser,
                         # runner detection, R1–R5, label/suggestion,
                         # evaluate(command, cwd, opts) -> {block, reason, rule, runner} | allow
  check-guard.ts         # pi adapter: tool_call handler, config lookup,
                         # logging (§9), FEATURES export `checkGuardFeature`
  check-guard.test.ts    # spec fixtures §7.1–7.3 + parser/suggestion unit tests
  check-guard.real.test.ts  # labelled/raw real-history corpus (skips if absent)
  check-guard.replay.ts     # optional streaming CLI for raw/frozen snapshots;
                            # report only, never called by the pi extension
```

Hard constraints from spec §1, enforced by construction:

- Only `bash` tool calls; never `user_bash` (`!`/`!!`); never mutate
  `event.input`; no `tool_result` handler; no network; no spawning
  (config read + log append only).
- Fail-open everywhere: any exception, unreadable/invalid config, or
  unparseable command → allow (and, for bad config, one `config-error`
  log line). The adapter catches all exceptions so pi cannot turn a logging or
  parsing bug into a blocked command. A crash or a false block is worse than a
  missed bad one. Config/git-root discovery uses filesystem reads only — never
  `git rev-parse` or another subprocess.
- Rule order: **R5, R1, R2, R4, R3**; first match wins, one block per call.
- Log: default `~/.pi/agent/check-guard.log` (use `getAgentDir()` so a custom
  agent dir works), `0600`, rotate at 1 MB (one previous copy). JSON line per
  block / `uncertain`: `ts, rule, action, session (basename only), cwd,
  runner` (runner schema per §5; never arguments or command text). **Never
  command text.** R5 messages never echo the literal value.

## 4. Implementation phases (TDD: fixtures red first, per phase)

**Phase 0 — setup.** Branch. Vendor the spec (done). Confirm §1 decisions.
Spike `node --test` + `tsc --noEmit` on a dummy core file; add `npm test` /
`npm run typecheck` scripts and a scoped `tsconfig.json` if the spike needs
one. Keep the core to erasable TypeScript syntax for Node's type stripping.

**Phase 1 — config (§3).** Defaults merge (including exact `sleepMaxSeconds`,
`summaryPattern`, `extraRunners`, and `secretArgs` defaults); walk up from
`ctx.cwd`, checking each directory including the git root. Stop at the first
`.check-guard.json` (nearest wins), after checking the git root (`.git`
directory or file), or at filesystem root. A nearest `enabled: false` wins and disables;
it does not fall through to an ancestor. Resolve `cd` statements in order
(first absolute `cd` wins; otherwise join relative cds onto `ctx.cwd`;
fallback to `ctx.cwd`'s config when lookup fails). The `cd` scanner must use
the same quote/heredoc-aware parsing as Phase 2, so reorder those two phases
or share the scanner. Re-read config on every call; `enabled: false`
disables; bad JSON, unreadable config, or invalid regex → allow + one
`config-error` log line (schema per §1.3).
*Tests:* missing file → inactive; nested dirs; git-root boundary; nearest
`enabled: false`; exact defaults and `summaryPattern` override; bad JSON/regex;
config re-read; relative and absolute `cd` sequences; `cd` fallback; quoted/
heredoc `cd` text ignored; default `secretArgs: []` means R5 is off.

**Phase 2 — shared parser (§5.1–6).** The riskiest part; everything else
sits on it. Unwrap `bash -c`/`sh -c` (≤2 levels) → strip heredoc bodies
(`<<EOF`, `<<'EOF'`) → blank quoted spans for detection only (keep original
for messages/R5) → split statements on `;`/`&&`/`||`/newline (quote- and
paren-aware) → split pipelines on single `|` / `|&` (not `||`, not `2>&1`)
→ command position after skipping `VAR=…`, `cd`, `timeout <n>`, `nice`,
`nohup`, `setsid`, `env`, `time`, `(`; control words such as `then`/`do`/`done`
are never runners by themselves. Preserve the specified escape rules (`\`
inside double quotes, `\'` inside single quotes).
*Tests:* heredoc body containing `npm test | tail` allowed; `git commit -m
"…npm test | tail…"` allowed; `(npm test && …) | tail` detected as group;
quotes/escapes and command substitutions do not create false pipes or
statements.

**Phase 3 — runner detection (§5).** Implement the §5 built-in table verbatim,
including npm/pnpm/yarn forms, vitest/jest path and `pnpm exec|dlx` forms,
`tsc --noEmit`, `pytest`/`python -m pytest`, go/cargo, mvn/mvnw path basenames
and required verbs, gradle/gradlew and required verbs, make test/check, and
Playwright path basenames (including `*-docker`) followed by `test`. Add
`extraRunners` regexes matched against the command-word portion. Explicit
non-runners: `grep/rg/tail/head/cat/ls/git`, `npm install|audit|run dev`,
`make` bare, `go build` (but `cargo build` is a runner), `python3 -c`,
`node -e`, `docker`, `curl`, `ss`, `ps`. Negative tests must cover
`mvn --version`, `gradle tasks`, `playwright --version`, and other wrong verbs;
do not silently add unlisted forms such as `python3 -m pytest`.
*Interpretation to pin in tests:* for `bash scripts/web-e2e-probe.sh …`,
the script path (first token after an interpreter) is the command word, so
`extraRunners` and R5 positions count from after it (spec §3.2 example).

**Phase 4 — suggestion builder (§6).** Implement every `<LABEL>` rule
(`preflight`, `unit`, `full`, `lint`, `build`, `tsc`, `e2e`, `check`), the
lowercase `[a-z0-9-]+` / ≤20-character slug, and `/tmp/check-<LABEL>.log`.
Build the replacement from the matched part verbatim except the §6 removals;
keep the original runner text separately for the message placeholder.
Property tests: every fully substituted R1/R4 replacement and the R2 start
command must itself be allowed; this forces the exact recorded-exit R2
exception and R4's immediate `echo "EXIT=$?"` acceptance. Check the R3 poll
example with a real URL separately. `<pid>` and `<url>` are intentional
placeholders, not literal runnable commands. Add exact suggestion golden
tests, especially for wrapped groups and existing redirections (§5 below).

**Phase 5 — rules R5, R1, R2, R4, R3.** Exact messages from the spec,
including `<SUMMARY>` from config. Edge cases: R1 runner-not-last-part and
first matching statement; R2 `&` vs `&&`/`||`/`>&`, quoted/`nohup`/`setsid`,
nested `bash -c`, and the narrow recorded-exit exception; R3 plain integers
and `Ns`/`Nm` only (`sleep $N`, decimals, and other suffixes allowed), the
`≥ sleepMaxSeconds` boundary, statement-start position, and poll-loop
exemption (`for`/`while`/`until` + poll verb); R4 only the *next* statement
matters, `&&`/`||`-joined runners exempt, `echo … $?` / `X=$?` /
`echo "EXIT=$?"` capture the status, and `runner; echo done` blocks;
R5 literal vs `$VAR`, `"$VAR"`, `"${VAR}"`, `"$(…)"`, and the spec's
`'quoted variable'` form. R5 messages name command/position/hint but never
the literal value.
*Tests:* all §7.1/7.2/7.3 fixtures verbatim; exact reason strings; rule
precedence (R5 → R1 → R2 → R4 → R3); long (`sleep 30`) polling-loop sleeps;
`sleep 19`/`20`/`20s`/`5m` boundaries; R4 `echo done` and later-capture
cases; R5 direct and `bash scripts/...` invocation forms.

**Phase 6 — pi adapter + logging (§4, §9).** `tool_call` only, using
`isToolCallEventType("bash", event)`; idempotent attach/disable; return
`undefined` on allow and never mutate `event.input`. Catch every exception
around evaluation, config loading, session lookup, and log writing. Log with
`0600`, rotate at 1 MB keeping one previous copy, and emit no command text.
Implement `uncertain`/`config-error` only after §1.3 is confirmed.
*Tests:* handler-level test with a fake `ExtensionAPI`/`ctx` (blocked →
`{block:true, reason}`; non-bash → undefined; input unchanged; injected
sync/async config/log exceptions → undefined, never a throw); human `user_bash` is
untouched by construction; log mode, rotation, basename-only session, and
absence of command/literal text.

**Phase 7 — integration.** Register `checkGuardFeature` in `FEATURES`,
update the `/berszi` help text, Commands table, feature table, and a README
section covering config discovery/`cd`, the no-warn behavior, log path and
privacy, and the package install/update flow. Decide the `TESTED_VERSION` /
pi 1.10.0 metadata separately after verifying the bundle. **Do not add a
`.check-guard.json` to pi-berszi itself** until the real-corpus and required
replay gates pass — this repo has no test suite to guard, and activating here
first would only dogfood the guard on its own build.

**Phase 8 — rollout (§8 of spec).** During development, use direct
handler/unit tests (not a global installation) for scratch UAT:
`npm test | tail` blocks with the correct reason; the corrected form runs;
the log is inspected. Run the spec fixtures and local real-corpus gate.
The spec's **413,512-call frozen replay is a hard rollout gate**: use the
streaming `check-guard.replay.ts` CLI when the snapshot is available to
produce counts by rule/action and false-block candidates without loading all
commands into memory. Do not install/activate in a real repo or on any box
until that replay is clean; if it is unavailable, rollout remains explicitly
blocked pending owner approval. After a clean replay, update all boxes via
the existing pi-berszi package flow (or the symlink flow if §1.1 is rejected);
activation is immediate, with no warn period. Then perform the post-install
scratch UAT, enable one real repo, watch `check-guard.log`, have the owner
periodically submit it, and re-measure after 2–3 weeks against §0's
rerun/blind-wait/unknown-exit metrics. The local real-corpus harness is an
additional check, not a claim to have run the frozen replay.

## 5. Spec ambiguities to resolve in code (record decisions as tests)

- "Runner as last part of a pipeline (impossible in practice)" — treat as:
  only a runner that is *not* the last part blocks (e.g. `ls | npm test`
  is not R1; `npm test` alone never is).
- R3 poll exemption: spec says "enclosing command text" — implement as
  whole-command contains loop keyword + poll verb (literal reading), and
  pin with the `for`/`while` fixtures.
- `npm run` / `pnpm` case-sensitivity: the phrase "case-sensitive, except
  `npm run`/`pnpm` verb" is ambiguous. It may exempt only verb casing; it
  does **not** clearly license optional `run`, `yarn run`, or arbitrary option
  placement. Implement the explicit §5 forms and pin any generalization with
  an owner-approved fixture.
- R2 backgrounded `bash -c '…'` whose inner command contains a runner
  (fixture `nohup bash -c 'npm test && …' &`): unwrap first, then detect
  `&` on the outer statement. Pin exactly which inner/outer text becomes
  `<RUNNER>` in the suggestion.
- A wrapped group such as `(npm test && npm run lint) 2>&1 | tail` makes the
  §6 instruction to remove a leading `(` potentially leave an unmatched `)`.
  Resolve this against the requirement that suggestions be runnable; add a
  golden test rather than guessing. Apply the same check to existing `>` /
  `2>&1` redirections before appending the suggestion's log redirection.
- The R2 recorded-exit command is a necessary exception to the blanket R2
  rule (§6 requires suggestions to be allowed). Exempt only that recorded
  form, not arbitrary backgrounded runners.
- §9's example logs `runner: "npx vitest run"` while the prose says "command
  word only". Confirm whether the log should include the tool + operation
  (`npx vitest run`, `npm test`) but no filters/paths/other arguments; also
  pin whether `cwd` is the original `ctx.cwd` or the resolved `cd` target and
  what happens when no session file is available.

## 6. Testing strategy

1. **Spec fixtures** — `check-guard.test.ts`: §7.1 (must block), §7.2 (must
   allow), §7.3 block/allow lists, exact-message golden tests, rule
   precedence, suggestion-self-clean, label, and parser unit tests. Fixture
   config = §3.1 defaults + the §3.2 `extraRunners`/`secretArgs`, with the
   preflight-regex resolution in §1.5 made explicit.
2. **Real-history corpus** — see §7. Separate gate; support both labelled
   entries (automated assertions) and raw entries (manual candidate report).
   Never silently merge real commands into the spec fixtures (they carry
   repo-specific context).
3. **Typecheck** — `npx tsc --noEmit`; **run** — `node --test
   extensions/check-guard.test.ts` (+ `.real.test.ts` when corpus present).
   Add `npm test` / `npm run typecheck` scripts to `package.json`.
4. **Manual UAT** — Phase 8 checklist in a scratch repo, then one real repo.

## 7. Testing with real commands from your repo history

**What I need from you** (any one, in increasing order of value):

1. **Paste** a batch of real bash commands you (or agents) have run —
   especially the ugly ones: `| tail`/`| grep` after test runs, `&`,
   `sleep`, `;`-chained test + `tail`, heredocs, quoted strings that
   *mention* test commands. Replace any real secret with `$VAR` first.
2. **Point me at a source** and I'll extract + dedupe: pi session files
   (`~/.pi/agent/sessions/**/*.jsonl`) or a shell history file. The local
   session schema is nested: assistant `message.content[]` items with
   `type: "toolCall"`, `name: "bash"`, and `arguments.command` (an object,
   not a top-level `toolName` event). Human `bashExecution` messages are
   excluded. At inspection the local snapshot had 282 session files and about
   9.2k such bash tool-call objects (the snapshot was still being written);
   skip entries without a string `arguments.command`. This is not the spec's
   413,512-call frozen replay. Raw extracts stay local, gitignored, and are
   not printed to chat. During integration, run a one-off extractor that
   dedupes exact commands, writes raw JSONL with mode `0600`, and skips
   malformed/missing-command entries; do not use the extension's own log for
   this corpus.
3. **Drop a file** at `specs/check-guard/real-commands.jsonl` (already
   gitignored — it may contain paths/URLs you don't want committed).

**Format** — one JSON object per line:

```json
{"command": "npm test 2>&1 | tail -30", "expect": "block:R1", "source": "session:2026-12-20T14-15-02Z.jsonl", "note": "preflight"}
{"command": "git commit -m \"fix: never run npm test | tail\"", "expect": "allow", "source": "shell-history", "note": "quoted trap"}
```

`expect` is `allow` or `block:R1`…`block:R5`. `source`/`note` are
provenance only; the harness ignores them. A line may omit `expect` for a
raw candidate: the harness then reports `allow` / `block:R*` / `uncertain`
for manual review instead of asserting a label. Keep raw extracts `0600`
and redact secrets before sharing; only redacted, labelled fixtures should
be committed.

**How the harness uses it** (`extensions/check-guard.real.test.ts`):

- Runs the pure `evaluate()` on each entry with the fixture config
  (§3.1 + §3.2, including the §1.5 preflight resolution) and, where a
  `config` field is present, that config.
- Reports two buckets separately: **false blocks** (expected `allow`,
  got `block`) — the release blocker, per spec §1.1 — and **missed
  blocks** (expected `block`, got `allow`) — lower priority, reported as
  `uncertain` candidates for manual review (not automatically written to the
  extension log).
- Triage loop: a false block is fixed in the parser/runner detection,
  never by weakening the fixture; the fixed case is then promoted to a
  permanent regression fixture in `check-guard.test.ts`.
- **Gate:** 100% of spec fixtures + 100% of labelled real commands, with
  **zero false blocks on real `allow` entries**, before enabling
  `check-guard` in a real repo. The `sleep`-in-poll-loop, `bash -c`,
  heredoc, and quoted-text entries are the most valuable — they are
  where a naive implementation over-blocks.

## 8. Definition of done

- [x] §1 decisions taken as recommended (see status note); spec snapshot +
      this plan in repo.
- [x] `check-guard-core.ts` + adapter + feature registration; `tsc` clean.
- [x] All spec fixtures (§7.1–7.3) + suggestion-self-clean green (`npm test`).
- [x] Local history extracted (9,070 unique bash commands, gitignored);
      replay with fixture config: 8,998 allow, 72 block (45 R1, 27 R3),
      0 uncertain / config-error. Candidates look like genuine violations.
- [ ] Labelled real-corpus triage (owner to label candidates or approve
      unlabelled-only gating) — see §7.
- [x] Manual UAT via adapter tests + scratch replay (log inspected: no
      command text, mode `0600`).
- [ ] Frozen 413,512-call replay — external snapshot not yet supplied;
      rollout remains blocked pending it or explicit owner approval.
- [x] README updated; no `.check-guard.json` added to pi-berszi yet.
