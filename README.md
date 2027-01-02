# pi-berszi

For humans:
This is a mono package, with all the extension I use with Pi, so I can copy it over my VMs easily. This how I like to use the Pi harness. I recommend not to copy it, but for inspiration and ideas to create your own customization.

For machines:

Personal [pi](https://github.com/badlogic/pi-mono) setup in one package: everything you tweak
on one machine, carried to all of them — including [pi-exa](https://github.com/junnjiee/pi-exa)
(web search), [pi-subagents](https://github.com/nicobailon/pi-subagents) (subagent
delegation), [pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge)
(Claude Code as a model provider) and the
[bigpowers-berszi fork](https://github.com/bertalanv/bigpowers-berszi) (80 agent skills), which this
package pins and pulls in automatically.
Install once per machine;
change it here, commit, and `pi update --extensions` on the other machines.

## Features

| Feature | Carries | Default |
|---|---|---|
| `display` | the spotlight fold — active thinking and tool calls render fully and live; the moment they finish they fold to a single line (thinking keeps a 3-line glimpse of the reasoning) | on |
| `tools-compact` | flat, box-free `bash`, `read`, `write`, and `edit` rows — while running: `● bash $ <command> · 1.2s` (ticking elapsed time; `● read/write/edit <path>`) plus a streaming tail; settled: one line `⏺ bash · 0.3s — <command first line>` / `⏺ read · 0.1s — <path>:start-end` / `⏺ write · 0.1s — <path>` / `⏺ edit · 0.3s — <path>` (`✗` on failure); expanded (click / Ctrl+O) shows the full command/path and full output — for `write`, the written content; for `edit`, the diff. No background color (the stock `edit` row is a greenish success Box). Rendering-only via `pi.registerToolRenderer()`, all other tools keep the stock box | on |
| `models` | the local `vllm` provider with the Qwen models, the local `basalt` provider with the Mistral models, the local `strata` provider with the Qwen3.8-Flash-Next model, the local `glimmer` provider with the Muse-Glimmer models, and the local `mlx` provider with the Dory 2.0 4B model — the model config registered in-process via `pi.registerProvider()`, so no machine-local `models.json` entry is needed or written. Also ships `glimmer/heavy/glimmer` at `xhigh` thinking as the default for new sessions, per-model compaction reserves for the vllm, basalt, and glimmer models, and migrates the bundle's own earlier defaults (the user's other choices are respected) | on |
| `exa` | the `mcpUseApiKey` flag in pi-exa's `pi-exa.json` — with it on, `web_search_exa` / `web_fetch_exa` connect to the Exa MCP with your stored key (paid tier) instead of keyless (anonymous free tier + its rate limit) | on |
| `chime` | terminal bell for backgrounded/SSH sessions: rings when the agent settles (waiting for your input) and when pi shows a question or confirmation. Cross-platform, no assets; no-op in non-TTY runs | on |
| `compaction` | when the active model is a local `vllm`, `basalt`, or `glimmer` model, pi's session compaction runs at **low** thinking effort instead of the session's level — same model, same cut point, pi's own `compact()`; every other model compacts as usual | on |
| `check-guard` | blocks bash forms that hide test/lint/build output or exit codes (piped runners, backgrounded runners, long sleeps, lost `$?`, literal secret arguments) and returns the corrected command — only active in repos with a committed `.check-guard.json`; no warn mode | on (gated by config) |
| `footer` | pi's stock status footer replaced with a two-line one for local-server monitoring across VMs: `host: ~/folder (branch) • session` (machine hostname prefixed, so you always know which VM you're on) and a stats line with the cache-health icon (`✓` ≥90%, `⚠` ≥80%, `✗` below — the latest response's cache hit rate, colored success/warning/error) plus the context usage `95.3%/200k` (yellow >70%, red >90%, no `(auto)` marker); no token/cost counters, no third line — extension statuses like pi-exa's "exa deep search: on" are gone. Model id (with provider in parens when several providers exist) stays on the right. Thresholds are constants at the top of `extensions/footer.ts` | on |
| `bigpowers` | the full [bigpowers-berszi fork](https://github.com/bertalanv/bigpowers-berszi) — 80 agent skills (`.pi/skills`, registered as `/skill:*` only — the mirror prompt templates are intentionally not registered, so nothing shows up twice in the slash menu) and the `omp-hooks.ts` guard extension — as a git dependency (`github:bertalanv/bigpowers-berszi`), pinned to an exact fork commit in `package-lock.json`; re-sync the fork's `main`, then `npm install` here to move the fleet | on |

### display

- **Thinking** — while a thinking run streams, pi renders it normally. The moment a run
  settles it folds to a 3-line glimpse of the reasoning itself (no "Thought" label); the
  first line stays clickable to re-expand the full run. Runs you expand are never re-folded.
  Honors native Ctrl+T: with it on, spotlight steps back.
- **Tools** — the moment a tool starts, its row expands and streams live output; the moment
  the result lands, the row collapses to a compact header: `⏺ bash · 0.3s` for command
  tools, `⏺ read specs/state.yaml` (path kept) for file tools. Click the row or press
  Ctrl+O to re-expand; rows you touch are never re-folded. Failed rows compact the same
  way, with a `✗` marker. Self-shell rows (`edit`, and the tools `tools-compact` claims)
  render themselves instead.
- Display-only: the session file, model context, and compaction are never touched.

### tools-compact

The stock tool row is a boxed shell — a leading blank line plus one line of padding top
and bottom on a full-width background — so even a folded row owns ~4 colored lines.
This feature replaces the `bash`, `read`, `write`, and `edit` rows with flat lines, rendering-only via
the public `pi.registerToolRenderer()` API (execution, schema, and model context are
unchanged; every other tool is delegated to the stock renderer):

- **Running** — `● bash $ <command>`, `● read <path>` (plus `:start-end` when an
  offset/limit was given), `● write <path>`, or `● edit <path>`, truncated to the
  terminal width, with a ticking elapsed time after the preview (`· 1.2s`) while the
  tool executes — useful to watch long test commands run — plus the streaming output
  tail (last 12 lines). The timer is replaced by the final duration on the settled line.
- **Settled** — one line: `⏺ bash · 0.3s — <command first line>`,
  `⏺ read · 0.1s — <path>`, `⏺ write · 0.1s — <path>`, or `⏺ edit · 0.3s — <path>`;
  `✗` in error color on failure. Long commands truncate from the right, long paths from
  the left (`…/tail-of-path`) so the meaningful part survives. The duration comes from
  the renderer context; old sessions without recorded durations show the line without it.
- **Expanded** (click the line or Ctrl+O, same as every other row) — the full header
  (command / read path / write path / edit path) in dim, then the full untruncated
  output. For `write` the body is the written content taken from the call arguments (the
  stock result text is only "Successfully wrote to <path>"). For `edit` the body is
  the diff, rendered with pi's `renderDiff()` from `result.details.diff` (fallback:
  `-old`/`+new` lines from the call arguments when a stored result has no diff).
  Unlike the stock `edit` row, none of it carries the greenish success background.

It coexists with `display` (spotlight): spotlight's fold skips self-shell rows, so it
keeps owning live expand/collapse and the header fold for every tool but the claimed
ones. Turning the feature off restores the stock boxed rows for new bash/read/write/edit
rows; rows already on screen keep their look until `/reload`. Adding another tool is a
matter of extending `TOOLS` plus a preview case in `extensions/tools-compact.ts`.

### models

- provider `vllm` at `http://100.116.35.7:8000/v1` (openai-completions, dummy key — the
  local vLLM server ignores it)

  | model | contextWindow | maxTokens | input |
  |---|---|---|---|
  | `heavy/Qwen3.8-27B-FP8-VISION` | 262144 | 38077 | text + image |

  It runs thinking with the graded wire map: the usual `xhigh` session level maps to
  `reasoning_effort: "xhigh"` on the wire, `low` to `"low"` (which the compaction feature
  uses for summarization), and `off` still sends `"low"` — with these Qwen-on-vLLM setups
  thinking is always on, so low is the floor.

- provider `glimmer` at `http://100.116.35.7:8002/v1` (openai-completions, dummy key — the
  server ignores it), the second vLLM instance on the same box, serving
  `Muse-Glimmer-1.5-30B-NVFP4`

  | model | contextWindow | maxTokens | input |
  |---|---|---|---|
  | `heavy/Muse-Glimmer-1.5-30B-NVFP4` | 1048576 | 32768 | text + image |
  | `heavy/glimmer` | 358400 | 32768 | text + image |

  Same FULL/350K split as the Mistral pair, but on the two aliases the server actually
  lists: vLLM validates the served model names (an invented `heavy/glimmer-FULL` gets a
  404), so the 1,048,576 profile is the long name and the 358,400 profile (`350 × 1024` tokens) is
  the short alias. Both hit one loaded model — the window difference is pi-side only, and
  the model list shows a `1024K` / `350K` label next to each.

  The FULL profile is `1,048,576` tokens; the model takes up to 16 images per request (no
  video) and tool calls work. Its reasoning accepts exactly `low`, `medium`, `high` and
  `xhigh` on the wire (`off`/`minimal`/`max` answer 400, even though the request schema
  lists them), and the template thinks at every level, so the map is 1:1 with `low` as the
  floor: the usual `xhigh` session level rides the wire as `reasoning_effort: "xhigh"` and
  `low` (the compaction feature's summarization level) is accepted verbatim. Sampling is
  left unset — the server applies the model card defaults (temperature 1.0, top_p 0.95,
  top_k 64).

- provider `basalt` at `http://100.116.35.7:8090/v1` (openai-completions, dummy key — the
  Basalt server ignores it), same box as the vLLM server

  | model | contextWindow | maxTokens | input |
  |---|---|---|---|
  | `heavy/Mistral-5-Nano-FULL` | 786432 | 36864 | text + image |
  | `heavy/Mistral-5-Nano` | 270336 | 36864 | text + image |

  The `FULL` entry keeps the 768K context for long sessions; the plain entry uses a 264K
  context (264 × 1024 = 270,336 tokens) for shorter, parallel sessions. Both are pi-side
  aliases for the same loaded model, which Basalt accepts while one model is loaded.
  Both use `--vision dynamic`. Mistral support takes three reasoning levels on the wire —
  `low`, `high` (the server default) and `max` — and converts the other names:
  `off`/`minimal` → `low`, `medium` → `high`, `xhigh` → `max`. Thinking is therefore
  always on, the usual `xhigh` session level rides the wire as `reasoning_effort: "max"`,
  and `low` (the compaction feature's summarization level) is accepted verbatim.

- provider `strata` at `http://100.116.35.7:8080/v1` (openai-completions, dummy key —
  the Strata server ignores it), same box as the vLLM server

  | model | contextWindow | maxTokens | input |
  |---|---|---|---|
  | `heavy/Qwen3.8-Flash-Next-Q4` | 262144 | 32768 | text |

  The model id is the alias Strata reports for the loaded model — `heavy/`
  prefix, dashes, no spaces, the same shape as the vLLM models, so it looks
  like its siblings in the picker. pi sends it verbatim, so it must stay
  exactly what the server lists under `/v1/models` (Strata is started with
  `--alias "heavy/Qwen3.8-Flash-Next-Q4"`). A local compaction override for
  this model uses the key `strata/heavy/Qwen3.8-Flash-Next-Q4`. No `compat` override
  and no thinking map: for an unknown local URL pi's auto-detection already picks the
  "openai" thinking format with `supportsReasoningEffort` on, so the session's thinking
  level rides the wire as `reasoning_effort` and `off` sends no effort at all (unlike the
  vLLM models, which think even at `off`). The low-effort compaction pin covers the vLLM,
  Basalt, and Glimmer models; a Strata session compacts with pi's built-in behavior.

- provider `mlx` at `http://100.87.105.97:8080/v1`
  (openai-completions, dummy key — the server ignores it), the MLX Dory
  server on the MacBook over Tailscale — also reachable from the MacBook
  itself, so one provider covers both

  | model | contextWindow | maxTokens | input |
  |---|---|---|---|
  | `macbook/Dory-2.0-4B` | 65536 | 16384 | text |

  The id `macbook/Dory-2.0-4B` is the alias the `mlx_lm.server` install on
  the MacBook was patched to accept (added to its model map and to
  `GET /v1/models`, alongside the absolute model path) — pi sends it
  verbatim. The unpatched server only accepted `default_model` and the
  absolute path. Sampling is pinned to `temperature: 1.0, top_p: 0.95`,
  and thinking is driven by the chat template: `thinkingFormat: "chat-template"`
  with `chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } }`
  and `supportsDeveloperRole: false`. There is no `thinkingLevelMap`, no
  low-effort compaction pin, and no per-model compaction reserve for this
  provider — a Dory session compacts with pi's built-in behavior (default
  reserve, compact at 49,152).

#### Default model

The feature also ships `(glimmer) heavy/glimmer • xhigh` as the **default for new
sessions**, written into `defaultProvider`/`defaultModel`/`defaultThinkingLevel` in
the agent's `settings.json` — the only mechanism pi provides for startup defaults
(there is no extension API for them). It runs only when the machine has no usable
default of its own (or still carries one of the bundle's own earlier defaults):

- no default set → the shipped default is written
- a **legacy name of this server** (`vllm-tailscale`, `vllm-local`) → the provider is
  rewritten to `vllm`, keeping the model choice if it is one of the shipped models
- an **earlier bundle default** (the `FP8` base model or the `FP8-VISION` model) →
  migrated to the current default — the bundle owns the defaults it set itself
- `vllm`/`glimmer` + a model id no longer shipped (renamed/removed) → the shipped
  default is written
- any other resolvable default (another provider, or one of the other shipped models) →
  **respected, never overwritten** — Ctrl+S a different model and it sticks

`defaultThinkingLevel` is written together with a shipped/migrated default (and
filled in if the shipped default is already set but no level was ever chosen, or
still carries an earlier shipped level such as `high`); any other explicit level
is left alone. A one-shot notice announces any change (`berszi:
default model set to … (was …)`), and the write is atomic (tmp file + rename)
touching only the three default fields. Disabling the feature clears a default
that points at one of its own providers (`vllm`, `basalt`, `strata`, `glimmer`,
  `mlx`) or a retired Dory provider (`dory-local`, `dory-tailnet`)
so it never dangles; the shipped default comes back on re-enable.
Project-level `.pi/settings.json` defaults still win over the global file, same
as pi's own default.

#### Per-model compaction reserve

The feature also ships the `compaction.modelOverrides["vllm/<model>"]`,
`compaction.modelOverrides["basalt/<model>"]` and
`compaction.modelOverrides["glimmer/<model>"]` entries in
`settings.json` — the trigger reserve (pi compacts at `contextWindow - reserveTokens`).
Shipped values: `24,576` for every model except `VISION`, which is `38,077` (compact at
224,067) to leave room for its longer iterative summaries. Missing entries are written
and a legacy server name is moved to the `vllm` key keeping its value; any other explicit
value is local tuning — respected, never overwritten. Disabling the feature drops the
entries it wrote and keeps tuned ones.

To change what the extension ships, edit `extensions/models.ts`. If a local `models.json`
also defines the provider under the same ID, both layers compose and identical entries give
an identical result — the `models.json` entry can safely be dropped once this extension is
updated everywhere.

### compaction

pi compacts long sessions with a summarization LLM call that **always runs at the
session's thinking level** — there is no setting to change it. For a local model that
means a mechanical summarization running at full effort on slow local inference.

When the active model belongs to a bundled local provider (`vllm`, `basalt`, `glimmer`), this
feature re-runs pi's own `compact()` for that model with the thinking level pinned to
**low**: same model, same cut point, same prompt, same persistence — only the effort of
the summarization call differs. The match is on the provider, not a model-ID list, so
every model the `models` feature ships (and any model a local `models.json` adds under
those providers) is covered without anything to keep in sync.

- every other model (cloud Qwen, DeepSeek, Claude via pi-claude-bridge, ...) is
  untouched: the hook returns undefined and pi compacts as usual
- `low` reaches the server because `extensions/models.ts` keeps it a supported thinking
  level and maps it to the wire value — the summarization request carries
  `reasoning_effort: "low"` while normal turns carry the session level
- on failure: one warning (`local-compaction: … — using pi's built-in compaction`),
  then pi's built-in compaction runs; an Esc during compaction is silent
- verify after a compaction: the session `.jsonl` entry for the summary has
  `"fromHook": true` (pi-native entries lack the flag)

### exa

pi-exa's MCP tools connect to the remote Exa MCP **without your key by default** —
keyless, Exa serves the anonymous free tier and its low rate limit. (The direct-SDK
tool `deep_search_exa` was never affected: it always reads the stored key.)

This feature covers both halves, and defaults both to **on**:

- **The flag** — it sets `mcpUseApiKey` in `~/.pi/agent/pi-exa.json`, preserving every
  other pi-exa config field. `/exa-status` should show `MCP uses API key: yes`.
- **The first-launch key prompt** — the key itself lives in `~/.pi/agent/auth.json`
  (provider `exa`), the same place pi-exa's own `/exa-login` writes it. On a machine
  where it is missing, the first interactive pi start prompts once for the key
  (2-minute auto-dismiss) and stores it exactly like `/exa-login` does — 0600, other
  providers preserved. Because berszi's extension loads first and pi runs
  `session_start` handlers in order, the key is in place before pi-exa's first MCP
  connection: the very first search is already keyed. Dismiss the prompt and
  `/exa-login` remains as the manual path; print mode never prompts (it announces
  that `/exa-login` is needed instead); `EXA_API_KEY` counts as key present.

Workflow: keep the key in your password manager. New machine → install pi-berszi →
start pi → paste the key once → done, forever. The key is never sent anywhere but
Exa and never stored outside `auth.json` on that machine.

`/berszi exa off` clears the flag and stops the prompt; the new flag takes effect on
the next MCP (re)connect — pi-exa's own `/exa-mcp-use-api-key` toggle or a `/reload`
drops the cached client.

### chime

A terminal bell (BEL, `\x07`) at the moments a human is actually needed, so a pi
session you've backgrounded — especially **over SSH** — gets your attention without
watching:

- `agent_settled` — the response is finished and pi is waiting for your input
- `ui_prompt_start` — pi is showing a blocking prompt (question / confirm / input)

The bell is used deliberately instead of a sampled sound: over SSH a sound played on
the remote host (e.g. `afplay`) is never heard by you — the only audio that reaches you
is what your **local terminal** plays for BEL (or a title flash, per your terminal's
settings). Locally the bell works the same way. It is a single byte on the stdout stream
the TUI already owns, handled out-of-band by the terminal, so it cannot disturb frame
rendering; in non-interactive/piped runs there is no terminal, so it stays silent.

> Your terminal controls the actual sound/flash. If it never rings, check the
> "audible bell" / "visual bell" setting in your terminal (and your SSH client forwards
> the BEL byte automatically — nothing to configure).

### footer

Replaces pi's built-in status footer (via the official `ctx.ui.setFooter()` API) with a
two-line version tuned for watching a local inference server across multiple VMs:

```
host: ~/Documents/notebooks/pi-berszi (main) • session-name
✓97  95.3%/200k                    (vllm) heavy/Qwen3.8-27B-FP8-VISION • high
```

- **Line 1 — where you are**: the machine hostname (accent color), then the folder, git
  branch and session name as in the stock footer. The host prefix is the point: on a
  fleet of VMs you always see which machine you're on.
- **Line 2 — cache health + context**:
  - the cache icon is the **latest response's** cache hit rate
    (`cacheRead / (input + cacheRead + cacheWrite)` of that response) — the number that
    tells you whether your server's prompt cache is actually hitting:
    - `✓` (success color) at ≥ `cacheOkPct` (90%)
    - `⚠` (warning color) at ≥ `cacheWarnPct` (80%)
    - `✗` (error color) below — go check the server
  - the whole context usage: `percent/contextWindow` with the stock colors
    (yellow >70%, red >90%), **without** the `(auto)` auto-compact marker.
  - the model id stays on the right, with the provider in parens when several providers
    are available and the thinking level when the model supports it — both as in stock.
- **What's gone**: the `↑input ↓output R… W… CH…% $cost` counters (you can flip
  `showTokens` back on for `↑/↓` only) and the third line of extension statuses — pi-exa's
  `exa deep search: on` is the visible casualty, along with any other `setStatus()` text.

All four knobs (`cacheOkPct`, `cacheWarnPct`, `showHost`, `showTokens`) are constants in
the `CONFIG` block at the top of `extensions/footer.ts`. `/berszi footer off` restores
the stock footer at any time (and back on mid-session works too).

### check-guard

Blocks the *forms* of bash that hide test/lint/build output or the exit code, and
returns the corrected command (output to a file, real exit code, short summary).
It never runs, rewrites, or substitutes a test, and never blocks the human
(`!` / `!!`). Rules, in order: R5 literal secret argument, R1 piped runner,
R2 backgrounded runner, R4 lost exit code, R3 long sleep.

- **Opt-in by directory**: inactive unless a `.check-guard.json` exists in the
  working directory or an ancestor up to the git root (nearest wins; a command's
  `cd` target is used instead when it cds elsewhere). Inside a configured repo
  it always blocks — there is no warn mode.
- **Config** (`extensions/check-guard-core.ts`): `enabled`, `sleepMaxSeconds`
  (default 20), `summaryPattern`, `extraRunners` (regexes matched against the
  command word), and `secretArgs` (`command`, 1-based `position`, `hint`).
  Re-read on every `bash` call; a bad config allows the call and logs
  `config-error`. Example:

  ```json
  { "enabled": true, "extraRunners": ["scripts/preflight\\.sh"] }
  ```

- **Logging**: one JSON line per block / `uncertain` / `config-error` to
  `<agent dir>/check-guard.log` (`0600`, rotates at 1 MB) — timestamp, rule,
  session basename, cwd, and runner name only. **Never command text or a
  literal secret.** `/berszi check-guard off` is a global kill switch; the
  per-repo gate is the config file.
- **Tests**: `npm test` (spec fixtures §7.1–7.3, suggestion-self-clean, parser
  and adapter tests) and `npm run typecheck`. A labelled real-history corpus
  can be dropped at `specs/check-guard/real-commands.jsonl` (gitignored);
  `extensions/check-guard.replay.ts` replays a snapshot for a by-rule report.

### Merge gate (local preflight, no GitHub Actions)

GitHub Actions deliberately does not run on PRs here (paid credits). Instead,
merges go through the bigpowers `merge-pr.sh` gate, fed by a local preflight:

- `specs/risk-paths.yaml` — merge tiers by changed path (extensions,
  package files, and gate scripts → medium; docs → low; `.github/**` and
  the policy file itself → high). Read from the base branch. Medium tiers
  are merged by the agent once the local preflight is green on the exact
  head commit; high tiers need a human.
- `scripts/local-preflight.sh <ref>` — runs `npm ci`, `node --test`, and
  `npx tsc --noEmit` (only what the repo configures) in a fresh detached
  worktree of that commit, then posts the result as a `local-preflight`
  commit status via `gh api`. `gh pr checks` reports it, so the gate sees
  it as a real check — no Actions minutes spent.

```bash
scripts/local-preflight.sh <pr-head-sha>   # posts pending -> success/failure
bash scripts/merge-pr.sh <pr-number> --delete-branch
```

**The guard enforces this.** The bigpowers `omp-hooks` guard blocks
`gh pr merge` (and API merges) and tells the agent to run
`bash scripts/merge-pr.sh <pr-number>`. `scripts/merge-pr.sh` here is a thin
wrapper delegating to the installed bigpowers copy, so that hint works
verbatim. The gate classifies the PR by `specs/risk-paths.yaml` (read from
the base branch), waits for the `local-preflight` status, and merges
low/medium tiers itself. **High tiers exit 3** with a pinned
`gh pr merge … --match-head-commit <sha>` command for a human — that is
the designed hand-off, not a failure. `GIT_BIGPOWERS_LAND=1` does not
unlock merges. The first attempt at a direct merge is therefore expected
to be blocked; the second attempt, through the wrapper, always ends in
either a merge or a human hand-off.

## Bundled: pi-exa (web search), pi-subagents (delegation), pi-claude-bridge (provider), bigpowers (skills)

pi-berszi ships [pi-exa](https://github.com/junnjiee/pi-exa) as a **pinned npm dependency**
(currently `0.6.1` in `package.json`), so you never install it separately. It adds Exa web
search (`web_search_exa`), fetch (`web_fetch_exa`), optional deep search (needs an Exa API
key via `/exa-login`), and its own `/exa-*` commands — no key required for the free
search/fetch tier.

It also ships [pi-subagents](https://github.com/nicobailon/pi-subagents) (currently
`0.90.0` in `package.json`), so the subagent delegation tools, their skills, and prompts
load with the same install — no separate `npm:pi-subagents` package entry needed.

It also ships [pi-claude-bridge](https://www.npmjs.com/package/pi-claude-bridge)
(currently `0.13.4` in `package.json`): **Claude Code via the Agent SDK as a model
provider** — pick `claude-bridge/claude-opus-…`, `claude-bridge/claude-sonnet-…` etc. in
`/model`, with all tool calls still flowing through pi's TUI (Claude Code's 120s bash
timeout, skills forwarded to Claude, mid-turn steering at the next tool boundary). It uses
your regular Claude subscription quota, like Claude Code itself. The legacy `AskClaude`
tool stays off (deprecated; opt-in via `askClaude.enabled` in
`~/.pi/agent/claude-bridge.json`).

It also ships the [bigpowers-berszi fork](https://github.com/bertalanv/bigpowers-berszi)
as a **git dependency** (`github:bertalanv/bigpowers-berszi`) — this fork, distinct from
upstream [bigpowers](https://github.com/danielvm-git/bigpowers) by Daniel: the full 80-skill agentic
methodology — the `.pi/skills` catalog and the `extensions/omp-hooks.ts` guard
(destructive-git argv hook), all loaded from `node_modules/bigpowers` by this
package's `pi` manifest. The fork's mirror prompt templates (`.pi/prompts`) are
**not** registered: pi would expose every skill twice (once as `/name` from the
prompt, once as `/skill:name` from the skill), so the manifest declares skills
only and the slash menu carries `/skill:*` exclusively. No separate
`pi install git:github.com/bertalanv/bigpowers-berszi` needed; if you have that standalone
install from before, `pi remove git:github.com/bertalanv/bigpowers-berszi` so the skills load
from one place.

Updates are manual, your call:

1. Check the latest version: `npm view pi-exa version` / `npm view pi-subagents version`
   / `npm view pi-claude-bridge version` (compare with the pins in `package.json`)
2. If you want it: bump the pin in `package.json`, commit, push
3. `pi update --extensions` on each machine — when the repo moves, pi re-resolves the
   dependency and the new package version is picked up automatically

While a pin is unchanged, `pi update` never touches that package.

The **bigpowers-berszi fork** is pinned differently — by commit, in `package-lock.json`
(`github:bertalanv/bigpowers-berszi`). To move the fleet to a new fork `main`: rebase + push
the fork (see its `personal/README.md` for the sync flow), then here run `npm install`
(refreshes the locked commit), bump the `pi-berszi` version, commit + push, and
`pi update --extensions` on each machine. `pi update` never moves bigpowers on its own —
a fleet bigpowers bump is always a pi-berszi release.

## Commands

| Command | Effect |
|---|---|
| `/berszi` | status of all features |
| `/berszi on` / `/berszi off` | all features |
| `/berszi display on` \| `off` | the display fold |
| `/berszi tools-compact on` \| `off` | the flat bash rows |
| `/berszi models on` \| `off` | the bundled models |
| `/berszi exa on` \| `off` | the Exa API-key flag |
| `/berszi chime on` \| `off` | the macOS system sounds |
| `/berszi footer on` \| `off` | the custom footer (host + cache icon + context) |
| `/berszi check-guard on` \| `off` | the check-guard bash blocker (still only active with a `.check-guard.json`) |
| `/berszi guard on` \| `off` | the bigpowers bash guard (merge blocking, destructive-git argv) — the toggle reloads the runtime, so it takes effect immediately |

Toggles persist to `~/.pi/agent/berszi-state.json`, so they survive restarts and
`/reload`. Delete that file to reset to the defaults.

## Add a feature

1. Create `extensions/<name>.ts` exporting:

   ```ts
   import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

   export const myFeature = {
       name: "myfeature",
       description: "one line about what this carries",
       enable(pi: ExtensionAPI): boolean { /* … */ return true; },
       disable(pi: ExtensionAPI): boolean { /* … */ return true; },
       attached(): boolean { /* … */ return true; },
   };
   ```

2. Import it and add it to `FEATURES` in `extensions/index.ts`.

Status, on/off toggles, and persistence come for free.

## Install / update

```bash
pi install git:github.com/bertalanv/pi-berszi   # once, per machine — pulls in pi-exa + pi-subagents + pi-claude-bridge + bigpowers (80 skills) too
pi update --extensions                            # after pushing changes here
```

One install line is the whole ritual. Then restart pi (or `/reload`).

Requires pi 1.1.0 (tested). If a future pi release changes internals, a feature that cannot
attach keeps stock behavior (fail-open) and announces the degradation instead of failing.
