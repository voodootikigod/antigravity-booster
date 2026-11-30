# Roadmap: antigravity-booster adaptation to agy 1.5.20 & ADLC 1.13.0

Delta audit since [roadmap-agy-1.5.13-adlc-1.13.0](roadmap-agy-1.5.13-adlc-1.13.0.md) and post-v2.0/Wave-5 (`#208`–`#218`). Produced by `/modernize` on 2026-11-29.

Claims marked `[probed]` were verified live on this machine. Claims marked `[registry]` come from `npm view` against the npm registry. Claims marked `[changelog]` come from `agy changelog` (`1.5.14` through `1.5.20`).

---

## 1. Probed Live Facts & Upstream Delta

### agy runtime (`1.5.13` -> `1.5.20`)
- Installed `agy` is **1.5.20** `[probed]`.
- **Live model catalog (`agy models`) & November 30, 2026 sunset overlap `[probed]`:**
  - On 2026-11-29 (one day ahead of the scheduled **November 30, 2026** Antigravity model sunset), live `agy models` still serves **27 slugs**: the **19** post-Nov-30 active slugs (`gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`) plus the **8** retiring slugs (`gemini-4-argon-{low,medium,high}`, `gemini-pro-orchestrator-argon`, `gemini-3.8-flash-{low,medium,high}`, `gpt-oss-120b-medium`) `[probed]`.
  - PR `#208` (`5800fb3`, `specs/v2-1-multi-surface-and-nov30-spec.md`) already migrated `lib/models.mjs` `ALL_MODELS` to the 19 surviving slugs and placed the 8 retiring slugs in `RETIRED_MODEL_MAP` (plus `ENTERPRISE_MODEL_ALIASES` for Enterprise-live `gemini-3.7-flash-*`, `gemini-3.6-flash-*`, `gemini-3.1-pro-*`). Zero new model additions or unmapped slugs exist in `1.5.20` `[probed]`.
- **Quota pools (`agy -p /quota --output-format json`) `[probed]`:** unchanged two-pool topology (`Gemini Models` + `Claude and GPT models`, each with `weekly` and `5h` buckets). Post-GPT group renames (`Claude Models`, `Anthropic Models`) and single-group Gemini-only envelopes are already handled in `lib/pools.mjs` (`#208`).
- **CLI flags & subcommands `[probed]`:**
  - Print & session flags verified: `--output-format {text,json,stream-json}`, `--input-format {text,stream-json}`, `--json-schema`, `--sandbox`, `--print-timeout`, `--project`, `--effort {low,medium,high,xhigh,max}`, `--mode {accept-edits,auto,plan}`, `--disable-slash-commands`, `--remote-agent`, `--remote-control`, `--settings`, and new short/long resume aliases `-r` / `--resume` for `--conversation` (`1.5.16` `[changelog]`, `[probed]`).
  - New `agy conversations` lifecycle subcommands (`1.5.19`–`1.5.20` `[changelog]`, `[probed]`): `agy conversations list`, `agy conversations clean` (`--dry-run`, `--older-than`, `--keep-recent`, `--min-size`, `--yes`), and `agy conversations compact` (`--dry-run`, `--yes`, `--undo`, `--delete-backups`).
- **Behavioral, protocol & security changes relevant to `agb` (`1.5.14`–`1.5.20`) `[changelog]` + `[probed]`:**
  - **`1.5.20` — Unknown `--conversation` IDs now fail fast in headless mode `[probed]`:** `-p` and `--input-format stream-json` previously started a brand-new conversation with exit code `0` when passed an unknown `--conversation <id>`. In `1.5.20`, `agy` immediately exits `1` before creating a session with stderr `error: conversation "<id>" not found` and `{"event":"result","result":{"conversation_id":"<id>","status":"ERROR","response":"","error":"conversation \"<id>\" not found","finished_reason":"error"}}` `[probed]`.
  - **`1.5.20` — `agy acp` cross-app trajectory isolation:** `session/list` hides conversations created by other apps (e.g. desktop IDE) and `session/load` / `session/resume` reject them upfront with JSON-RPC `-32002` instead of failing on the next prompt (`lib/acp-pool.mjs` uses fresh `session/new` sessions and is unaffected `[probed]`).
  - **`1.5.20` — Custom & Gemini Developer API `--effort xhigh|max`:** `customModels` and `gemini-api://...` URLs now accept `xhigh` and `max` reasoning efforts instead of rejecting `max` locally.
  - **`1.5.19` — Subagent/background wakeup & `agy acp` tool output:** Fixed quiet sessions stalling indefinitely while background tasks/subagents run; fixed `agy acp` omitting MCP tool call and file-read outputs from updates; fixed admin-removed `"Always allow"` rules returning mid-turn; `-p --mode auto` fallback warnings now include the sandbox unavailability reason (e.g. AppArmor userns restriction).
  - **`1.5.18` — `file:///` permission resolution & Windows cross-drive plugins:** File reads/edits via `file:///` URIs now resolve to the real file before permission rules apply; plugins load properly on Windows when workspace and config live on different drives; truncated/corrupt images are rejected upfront instead of poisoning retries.
  - **`1.5.17` — Pre-expiry OAuth refresh & `503` stream continuation:** Long turns refresh Google OAuth tokens ahead of 1h expiry (preventing mid-run `401 UNAUTHENTICATED`) and resume multi-part streaming responses across transient `503` / `MODEL_CAPACITY_EXHAUSTED` errors; `run_command` gained `NotificationTimeoutSeconds`.
  - **`1.5.15` — Hook process-group reaping, `$PLUGIN_ROOT` strictness & Windows UNC block:** Timed-out/canceled `hooks.json` command hooks on Linux/macOS now kill their entire process group; `agy plugin validate --strict` rejects `${PLUGIN_ROOT}` / `$PLUGIN_ROOT` inside `hooks.json` commands (booster's `hooks.json` already uses relative `bin/hook-runner.sh` and `bin/node-launcher.sh`, `0` hook findings `[probed]`; `mcp_config.json` `${PLUGIN_ROOT}` remains valid `[probed]`); Windows UNC/device/NT object paths are blocked without network lookup; `run_workflow` allows top-level `return`.
- **Agent tool surface (`init.tools`) `[probed]`:** Live `agy -p "pong" --output-format stream-json --mode plan` emits **60 tools** — `0` added and `0` removed compared to `test/fixtures/agy-1.5.9-init-tools.json` (`update_steps` added in `1.5.16` is interactive-only and absent from headless `-p`). Zero `hooks/policy/` tool-table changes required.

### ADLC (`1.13.0` -> `1.13.0`, no upstream bump)
- `@adlc/cli` (`1.13.0`), `@adlc/core` (`1.13.0`), and `@adlc/antigravity` (`1.7.0`) are at the latest published npm versions `[registry]` and match `package.json`, `package-lock.json`, and `vendor/cache/adlc-antigravity-1.7.0.tgz` `[probed]`. Zero ADLC dependency bumps required.

### Booster impact (static & live audit findings) `[probed]`
1. **[P0 / Release Blocker] `npm run plugin:validate` fails with `errors: 3` (`components.agents: 0`) on `agy 1.5.20` `[probed]`:**
   - PR `#212` (`a8cf61a`) added concrete model slugs to `agents/*.md` frontmatter (`model: gemini-4-hydrogen-high` in `agents/fleet-scheduler.md`, `model: claude-sonnet-5-5-high` in `agents/prosecutor.md`, `model: gemini-4-neon-high` in `agents/spec-linter.md`).
   - `agy plugin validate --strict --json` fails all three with `Invalid model tier <slug>. The loader skips this agent` `[probed]`.
   - Live probing against `agy 1.5.20` confirms `agents/*.md` `model:` accepts **only** the 4 abstract tiers `inherit`, `pro`, `flash`, `flash_lite` (or omitting `model`), rejecting concrete slugs and `sonnet`/`opus`/`haiku` `[probed]`.
   - Neither `test/plugin-layout.test.mjs` nor `test/fixtures/fake-agy` (`plugin validate --json`) validated `agents/*.md` `model:` values, letting the regression slip past `npm test`.
2. **[P1 / High Runtime Regression] `agy 1.5.20` unknown `--conversation` fail-fast breaks Strike-2 `warmResume` after worktree gating:**
   - During Strike 1, the sandboxed builder runs with `HOME=<worktree>/.agb_home`, storing its session under `<worktree>/.agb_home/.gemini/antigravity-cli/conversations/<conversationId>`.
   - Before running `checkRailsGuard` and worktree `gate.build`/`gate.test`, `lib/scheduler.mjs:3298` calls `discardProjection(worktree, 'HEAD')`, which executes `rmSync(join(worktree, '.agb_home'), { recursive: true, force: true })` (`lib/worktrees.mjs:465`), wiping `.agb_home` and its saved conversation.
   - When gating, holdout checks, or P5 prosecution fails on Strike 1, `recordStrikeSession()` records `lastConversationId = build.conversationId`, and Strike 2 (`warmResume`, `lib/scheduler.mjs:2966`) passes `--conversation <lastConversationId>` to `runAgy`.
   - Under `agy <= 1.5.19`, `agy` silently ignored the missing conversation and started a fresh turn with exit `0`. Under **`agy 1.5.20`**, `agy` immediately exits `1` (`status: "ERROR"`, `conversation "<id>" not found`), which `classifyAgyOutcome` (`lib/agy.mjs`) classifies as `kind: 'server'` and `lib/scheduler.mjs:3234` counts as Strike 2 — **failing the ticket immediately without executing a Strike-2 build**.
3. **[P2 / Diagnostics & Drift] `agb doctor` sunset-overlap/Enterprise catalog warning, `RECOMMENDED_AGY_VERSION`, `(XHigh)` casing & `audit.mjs` catalog list `[probed]`:**
   - `node bin/agb.mjs doctor` emits `WARN | Model catalog | unrecognized: gemini-4-argon-medium, gemini-4-argon-high, gemini-4-argon-low, gemini-pro-orchestrator-argon, gemini-3.8-flash-high, gemini-3.8-flash-medium, gemini-3.8-flash-low, gpt-oss-120b-medium` `[probed]` because `checkModelCatalog()` (`lib/doctor-models.mjs:112`) calls `compareModelCatalog(live, ALL_MODELS)` without passing known `ENTERPRISE_MODEL_ALIASES` or `RETIRED_MODEL_MAP` slug keys — advising operators to re-add retiring models to `lib/models.mjs` (and flagging Enterprise accounts serving `3.7`/`3.6`/`3.1`).
   - `lib/doctor.mjs` sets `MIN_AGY_VERSION = '1.5.17'` and `RECOMMENDED_AGY_VERSION = '1.5.17'` without warning on `1.5.17`–`1.5.19`.
   - `scripts/sync-models.mjs` formats `-xhigh` display names as `(Xhigh)` instead of upstream `(XHigh)` `[probed]`.
   - `maintainer-skills/modernize/scripts/audit.mjs` Stage 1 `candidateModels` still lists the 27 pre-Nov-30 slugs (including the 8 retired slugs) instead of importing/matching the 19 post-Nov-30 `ALL_MODELS`, and `test/modernize-skill.test.mjs` still pins `AUDIT_AGY_TARGET = '1.5.13'`.
4. **Codeweight & repo hygiene `[probed]`:**
   - `lib/` totals **64 `.mjs` modules, 41,753 lines (1,511.6 KB)** with **0 dead-code pruning candidates** flagged by Stage 2.
   - `npm run skills:check`, `AGB_SYNC_MODELS_OFFLINE=1 node scripts/sync-models.mjs --check`, and `node website/scripts/gen-reference.mjs --check` (`39` partials) all pass `[probed]`.
   - `.adlc/tickets/` has **0 stale active shards** (Wave 5 shards were completed and archived in `#218` `[probed]`).

---

## 2. Subsystem Delta Matrix

| Pillar | Existing (`agy 1.5.17` baseline / `ADLC 1.13.0`) | Delta / Action (`agy 1.5.20` / `ADLC 1.13.0`) |
| :--- | :--- | :--- |
| **1. Model Catalog & Dual-Pool Quota Routing** | 19 post-Nov-30 `ALL_MODELS` + `RETIRED_MODEL_MAP` + `ENTERPRISE_MODEL_ALIASES` (`#208`); `checkModelCatalog` ignores alias/retired maps; `sync-models.mjs` emits `(Xhigh)`. | Keep 19-slug `ALL_MODELS` (Hydrogen fast lane, Neon primary `gemini-pro` ahead of Carbon) and 2-pool routing unchanged; teach `checkModelCatalog` (`lib/doctor-models.mjs`) to recognize `ENTERPRISE_MODEL_ALIASES` and scheduled-sunset `RETIRED_MODEL_MAP` slugs without masking missing `ALL_MODELS` or genuinely unknown slugs; fix `(XHigh)` casing in `scripts/sync-models.mjs`; set `model: inherit` on all 3 `agents/*.md` to avoid `agy`'s `flash` tier (3.8 Flash). |
| **2. Subprocess Protocol & Structured Output** | `--output-format json\|stream-json`, `--json-schema`, `warmResume` via `--conversation <id>`, `discardProjection` deletes `.agb_home` pre-gate. | Preserve `.agb_home` conversations across mid-ticket `discardProjection` (stashing outside `<worktree>` during gates and deleting on integration/cleanup); classify `agy 1.5.20` `conversation "<id>" not found` as `kind: 'conversation_not_found'` in `lib/agy.mjs` and fall back once in `buildOnce` (`lib/scheduler.mjs`) to cold Strike-2 `prompt` with zero strike penalty. |
| **3. Execution Timeouts & Watchdog Controls** | `--print-timeout`, `--effort low\|medium\|high\|xhigh\|max`, `MIN_AGY_VERSION = '1.5.17'`, `RECOMMENDED_AGY_VERSION = '1.5.17'`. | Bump `RECOMMENDED_AGY_VERSION` to `'1.5.20'` in `lib/doctor.mjs` (retaining `MIN_AGY_VERSION = '1.5.17'` with `warn` on `1.5.17`–`1.5.19`) so operators pick up `1.5.17` OAuth/`503` continuation, `1.5.19` quiet-subagent wakeup, and `1.5.20` `--conversation` + `customModels` `max` effort fixes. |
| **4. ADLC Deep Integration & Binary Authority** | `@adlc/*` `1.13.0` devDeps, vendored bundle, `@adlc/antigravity` `1.7.0`. | Already at latest npm versions (`1.13.0` / `1.7.0`). Zero ADLC dependency or digest changes needed. |
| **5. Platform Sandboxing & Policy Guard** | `bwrap` / `sandbox-exec`; 60-tool `PreToolUse` policy guard; relative `hooks.json` commands; `acp-pool.mjs` uses `session/new`. | `init.tools` is 100% unchanged (`60/60` tools `[probed]`); `hooks.json` has `0` `$PLUGIN_ROOT` warnings; harden `test/plugin-layout.test.mjs` and `test/fixtures/fake-agy` (`plugin validate`) to enforce valid `agents/*.md` `model` tiers so loader skips can never recur offline. |
| **6. Deprecation & Codeweight Pruning** | `lib/` at 41,753 LOC / 1,511.6 KB; 0 dead-code pruning candidates; 0 stale `.adlc/tickets/` shards; `audit.mjs` lists 27 slugs. | Align `audit.mjs` Stage 1 `candidateModels` with the 19 post-Nov-30 slugs (plus synced `.claude`/`.agents` mirrors) and update `test/modernize-skill.test.mjs` to `1.5.20`; document `agy conversations compact\|clean` alongside `agb brains` / `agb sweep`. |

---

## 3. Design Decisions

1. **Bundled subagent `model:` frontmatter tiers (`agents/*.md`).**
   - Antigravity's plugin loader validates `agents/*.md` `model:` against the abstract subagent tier enum (`inherit | pro | flash | flash_lite`), not concrete model slugs `[probed]`. Furthermore, `agy changelog` confirms `agy`'s `flash` subagent tier mapped to `Gemini 3.8 Flash` (`[changelog]`).
   - Owner-approved (`2026-11-29`): set `model: inherit` on all 3 bundled subagents (`agents/fleet-scheduler.md`, `agents/prosecutor.md`, `agents/spec-linter.md`) so interactive invocations inherit the caller's active modern model (Neon, Carbon, Hydrogen, or Claude 5.5) and never downgrade onto 3.8 Flash. Headless `agb run` / `agb review` continues dispatching explicit `--model <slug>` (Hydrogen fast lane, Neon primary `gemini-pro` ahead of Carbon, Claude 5.5 cross-family).
2. **Two-layer Strike-2 `warmResume` resilience for `agy 1.5.20`.**
   - **Layer 1 (Root cause):** `discardProjection(worktree, 'HEAD')` exists so untracked orchestrator artifacts (`AGENTS.md`, `.adlc/tickets`, `.agb_home`) cannot trip `checkRailsGuard` or target-repo filesystem hygiene tests during `runConfiguredGates`. Adding an optional stash/restore helper (moving `<worktree>/.agb_home` to `<repo>/.worktrees/.agb_home_stash/<safeTicketId>` before worktree gates and restoring it in `safeResetToBase`, while `mergeWorktree` and `removeWorktree` purge both) keeps `<worktree>` 100% clean during gates **and** preserves `<worktree>/.agb_home/.gemini/antigravity-cli/conversations/<id>` so Strike-2 `warmResume` actually resumes the Strike-1 trajectory on `agy 1.5.20`.
   - **Layer 2 (Defense-in-depth):** If `agy` still returns `conversation "<id>" not found` (`kind: 'conversation_not_found'` in `classifyAgyOutcome`, e.g. operator ran `agy conversations clean` mid-run or worktree home was recreated), `buildOnce` retries transparently inside the active pool lease with the cold `regenPrompt` (`conversation: undefined` and Strike-1 `--effort`) without consuming an extra strike or incrementing `fleetCliFailures`.
3. **Provenance boundary.**
   - No ticket `scope`, `rails`, or `gate` command is derived from upstream changelog strings; every path comes from static inspection of this repository. Standing rails (`lib/lock.mjs`, `lib/gates.mjs`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`) remain frozen across every ticket.

---

## 4. Verification Gates
- `npm test` (offline suite including `agents/*.md` tier assertions, `fake-agy` `plugin validate` tier enforcement, and Strike-2 `warmResume` + `conversation_not_found` fallback tests).
- `npm run build && git diff --exit-code dist/ vendor/adlc/dist/` (zero bundle drift).
- `npm run skills:check` (zero mirror drift across `maintainer-skills/`, `.claude/skills/`, `.agents/skills/`).
- `npm run plugin:validate` (`agy plugin validate --strict --json` -> `ok: true, errors: 0, warnings: 0, notes: 0, components.agents: 3`).
- `node bin/agb.mjs doctor` (`agy CLI` -> `PASS v1.5.20`; `Model catalog` -> `PASS`).
- `AGB_SYNC_MODELS_OFFLINE=1 node scripts/sync-models.mjs --check` & `node website/scripts/gen-reference.mjs --check`.
- `adlc rails-guard --base main --rails lib/lock.mjs,lib/gates.mjs,vendor/cache/**,scripts/rails-guard-ci.mjs`.
- `adlc hollow-test --test-cmd "npm test" --base main` on modified `lib/` modules.
- `node maintainer-skills/modernize/scripts/audit.mjs 1.13.0 "" 1.5.20` (all 5 stages `[PASS]` once operator trust anchor is signed via `trust-anchor.mjs`).
- `agb review` 4-lens refutation fleet (`correctness`, `security`, `tests`, `contracts`) looped to consecutive dry rounds, recorded with `adlc gate-manifest record`.

---

## 5. Open Questions for the Owner
1. ~~**Bundled plugin subagent `model:` tiers (`t-plugin-agents-tier-fix-1-5-20`):**~~ **Resolved 2026-11-29 (`model: inherit` on all 3):** Set `model: inherit` on `agents/fleet-scheduler.md`, `agents/prosecutor.md`, and `agents/spec-linter.md` so interactive subagent invocations inherit the session's active modern model (Neon, Carbon, Hydrogen, or Claude 5.5) and never downgrade onto `agy`'s `flash` tier (3.8 Flash).
2. ~~**Strike-2 `warmResume` architecture (`t-warm-resume-1-5-20`):**~~ **Resolved 2026-11-29 (Two-layer fix approved):** Stash/restore `.agb_home` under `<repo>/.worktrees/.agb_home_stash/<safeTicketId>` across worktree gates so Strike 2 gets true warm-session continuation, plus classify `conversation_not_found` in `lib/agy.mjs` and fall back cleanly to cold `regenPrompt` in `buildOnce`.
3. ~~**Doctor `agy` version band (`t-doctor-and-modernize-1-5-20`):**~~ **Resolved 2026-11-29:** Keep `MIN_AGY_VERSION = '1.5.17'` (hard `FAIL` `< 1.5.17`) and bump `RECOMMENDED_AGY_VERSION` to `'1.5.20'` (non-blocking `WARN` on `1.5.17`–`1.5.19`).
4. ~~**CLI conversation disk hygiene (`agy conversations compact|clean`):**~~ **Resolved 2026-11-29 (Docs-only):** Document `agy conversations compact` and `agy conversations clean` in `USAGE.md` and website docs with zero extra `lib/` codeweight or `doctor` filesystem walk.

---

## 6. Implementation Ticket DAG

Edge convention: `{ "to": X }` on ticket A means A completes before X starts.

1. **Wave 1 (Parallel, disjoint scopes):**
   - `t-plugin-agents-tier-fix-1-5-20` (`agents/*.md`, `test/plugin-layout.test.mjs`, `test/cloud-init.test.mjs`)
   - `t-warm-resume-1-5-20` (`lib/adlc-tool.mjs`, `lib/agy.mjs`, `lib/charters.mjs`, `lib/handoff.mjs`, `lib/holdout.mjs`, `lib/pools.mjs`, `lib/prosecute.mjs`, `lib/rescue.mjs`, `lib/run-integrity.mjs`, `lib/worktrees.mjs`, `lib/scheduler.mjs`, `lib/scheduler-verify.mjs`, `scripts/run-tests.mjs`, `dist/**`, `test/fixtures/fake-agy`, `test/adlc-tool.test.mjs`, `test/agy-1-5-9-print.test.mjs`, `test/agy-no-mcp-storm.test.mjs`, `test/builder-stream-json.test.mjs`, `test/cache-stable-charters.test.mjs`, `test/control-ipc.test.mjs`, `test/handoff-and-plan-delta.test.mjs`, `test/holdout.test.mjs`, `test/prosecute.test.mjs`, `test/scheduler-consensus-fix.test.mjs`, `test/scheduler-warm-resume.test.mjs`, `test/scheduler.test.mjs`)
2. **Wave 2:** `t-doctor-and-modernize-1-5-20` (`lib/doctor.mjs`, `lib/doctor-models.mjs`, `scripts/sync-models.mjs`, `skills/adversarial-review/references/models.json`, `maintainer-skills/modernize/scripts/audit.mjs`, `.claude/skills/modernize/**`, `.agents/skills/modernize/**`, `evals/runner.mjs`, `evals/v13-enhancements-bench.mjs`, `docs/research/roadmap-agy-1.5.20-adlc-1.13.0.md`, `dist/**`, `test/fixtures/fake-agy`, `test/doctor.test.mjs`, `test/models-live-catalog.test.mjs`, `test/cloud-init.test.mjs`, `test/sync-models.test.mjs`, `test/modernize-skill.test.mjs`)
3. **Wave 3:** `t-docs-refresh-1-5-20` (`USAGE.md`, `website/content/docs/**`, `website/generated/**`)

> **In-session ticket-store invariant:** Initial P0 shards in `.adlc/tickets/*.json` are created before Wave 1 to activate live PreToolUse rail protection (`lib/lock.mjs`, `lib/gates.mjs`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`), and are intentionally frozen as `existing ticket shard` implicit rails by `hooks/policy/paths.mjs` (`matchImplicitRail`) and `hooks/policy/shell.mjs` (`LIFECYCLE_VERBS` requiring `--authorize`) during in-session execution. The JSON DAG below is the canonical evolved P5 scope contract until the human P6 operator runs `adlc ticket complete` / `archive --write --authorize`.

### Canonical Machine-Readable Ticket Plan

```json
{
  "repo": "/home/voodootikigod/Projects/voodootikigod/antigravity-booster",
  "base": "main",
  "concurrencyCap": 3,
  "gate": {
    "build": "npm run build",
    "test": "npm test"
  },
  "tickets": [
    {
      "id": "t-plugin-agents-tier-fix-1-5-20",
      "title": "Fix invalid concrete model slugs in bundled agents/*.md frontmatter for agy 1.5.20",
      "body": "Fix the 3 errors reported by `npm run plugin:validate` (`agy plugin validate --strict --json`) where `agy 1.5.20` skips all 3 bundled subagents due to concrete model slugs in `model:` frontmatter. Update `agents/fleet-scheduler.md`, `agents/prosecutor.md`, and `agents/spec-linter.md` `model:` frontmatter to `inherit` so all 3 pass `agy plugin validate --strict` and inherit the caller's active modern model (avoiding `agy`'s `flash` 3.8 Flash tier). In `test/plugin-layout.test.mjs` and the top-level `agents/*.md` test in `test/cloud-init.test.mjs`, assert that every `agents/*.md` file declaring a `model` frontmatter key uses one of the valid Antigravity subagent model tiers (`inherit`, `pro`, `flash`, `flash_lite`) and never a concrete model slug. Acceptance: `npm test` and `npm run plugin:validate` both exit 0 with `errors: 0, warnings: 0, notes: 0, components.agents: 3`.",
      "scope": [
        "agents/fleet-scheduler.md",
        "agents/prosecutor.md",
        "agents/spec-linter.md",
        "test/plugin-layout.test.mjs",
        "test/cloud-init.test.mjs"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs"
      ],
      "edges": [
        { "to": "t-doctor-and-modernize-1-5-20" },
        { "to": "t-docs-refresh-1-5-20" }
      ],
      "tier": "cheap",
      "pool_hint": "gemini"
    },
    {
      "id": "t-warm-resume-1-5-20",
      "title": "Preserve .agb_home conversations across worktree gates and handle agy 1.5.20 conversation_not_found on warmResume",
      "body": "Adapt Strike-2 `warmResume` to `agy 1.5.20`, which now exits 1 with `conversation \"<id>\" not found` (`status: \"ERROR\"`) instead of silently starting a fresh conversation when `--conversation <id>` is missing. (1) In `lib/worktrees.mjs` and `lib/scheduler.mjs`, preserve Strike-1 saved conversation files across mid-ticket `discardProjection(worktree, 'HEAD')` calls by stashing regular non-symlink files from `<worktree>/.agb_home/.gemini/antigravity-cli/conversations/` under `<repo>/.worktrees/.agb_home_stash/<safeTicketId>` (validated against symlinks and strict repo/worktree containment) before `checkRailsGuard` / `runConfiguredGates` and restoring them into a clean `.agb_home` in `safeResetToBase`, while ensuring `mergeWorktree`, `removeWorktree`, `reapIntegrationWorktrees`, and final cleanup permanently delete both `.agb_home` and any stash entry. (2) In `lib/agy.mjs` (`ALL_AGY_ERROR_KINDS` and `classifyAgyOutcome`), classify zero-turn matching `conversation \"<id>\" not found` errors as `kind: 'conversation_not_found'`. (3) In `lib/scheduler.mjs` (`buildOnce`), when `useWarmResume` is true and `runAgy` returns `kind === 'conversation_not_found'`, verify `.git` pointer integrity, reset the worktree, and transparently retry once within the same lease using the cold `prompt` (`conversation: undefined` and Strike-1 `selectCliEffortFlag`) without consuming an extra strike or incrementing `fleetCliFailures`. (4) Emulate unknown `--conversation` failure in `test/fixtures/fake-agy` (via `FAKE_AGY_CONVERSATION_NOT_FOUND=1` or missing staged conversation marker), add unit tests in `test/agy-1-5-9-print.test.mjs` and `test/scheduler.test.mjs`, and run `npm run build`. Acceptance: `npm run build && npm test` green with zero `dist/` drift.",
      "scope": [
        "lib/accept.mjs",
        "lib/adlc-tool.mjs",
        "lib/agy.mjs",
        "lib/browser-gate.mjs",
        "lib/charters.mjs",
        "lib/gate-ticket.mjs",
        "lib/handoff.mjs",
        "lib/holdout.mjs",
        "lib/plan-integrity.mjs",
        "lib/pools.mjs",
        "lib/prosecute.mjs",
        "lib/rescue.mjs",
        "lib/run-integrity.mjs",
        "lib/worktrees.mjs",
        "lib/scheduler.mjs",
        "lib/scheduler-verify.mjs",
        "scripts/run-tests.mjs",
        "dist/**",
        "test/fixtures/fake-adlc",
        "test/fixtures/fake-agy",
        "test/accept.test.mjs",
        "test/adlc-tool.test.mjs",
        "test/agy-1-5-9-print.test.mjs",
        "test/agy-no-mcp-storm.test.mjs",
        "test/audit-scheduler-sidecar.test.mjs",
        "test/audit2-scheduler-gates.test.mjs",
        "test/browser-gate.test.mjs",
        "test/builder-stream-json.test.mjs",
        "test/cache-stable-charters.test.mjs",
        "test/control-ipc.test.mjs",
        "test/gate-ticket-and-prompt-only.test.mjs",
        "test/handoff-and-plan-delta.test.mjs",
        "test/holdout.test.mjs",
        "test/pools.test.mjs",
        "test/prosecute.test.mjs",
        "test/scheduler-consensus-fix.test.mjs",
        "test/scheduler-warm-resume.test.mjs",
        "test/scheduler.test.mjs",
        "test/security.test.mjs"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs"
      ],
      "edges": [
        { "to": "t-doctor-and-modernize-1-5-20" },
        { "to": "t-docs-refresh-1-5-20" }
      ],
      "tier": "frontier",
      "pool_hint": "claude-gpt"
    },
    {
      "id": "t-doctor-and-modernize-1-5-20",
      "title": "Align agb doctor, sync-models, fake-agy validator, and modernize audit with agy 1.5.20",
      "body": "(1) In `lib/doctor-models.mjs`, update `checkModelCatalog` to pass known hyphenated slug keys from `ENTERPRISE_MODEL_ALIASES` and `RETIRED_MODEL_MAP` so Enterprise accounts (`gemini-3.7-flash-*`, `gemini-3.6-flash-*`, `gemini-3.1-pro-*`) and upstream sunset-overlap windows do not trigger false `unrecognized` warnings when all 19 `ALL_MODELS` are present, while still warning whenever any `ALL_MODELS` slug is missing (`retired`) or any genuinely unknown slug (e.g. `gemini-9-nova-high`) is returned. (2) In `lib/doctor.mjs`, keep `MIN_AGY_VERSION = '1.5.17'` and bump `RECOMMENDED_AGY_VERSION` to `'1.5.20'`, returning `level: 'warn'` when `MIN_AGY_VERSION <= version < RECOMMENDED_AGY_VERSION`, and update `CLOUD_PROSECUTOR_AGENT_MD` and `CLOUD_SPEC_LINTER_AGENT_MD` (`runInit({ cloud: true })`) to `model: inherit` with assertions in `test/cloud-init.test.mjs`; update `FAKE_AGY_VERSION` default in `test/fixtures/fake-agy` to `1.5.20` and update `test/doctor.test.mjs` and `evals/v13-enhancements-bench.mjs`. (3) In `test/fixtures/fake-agy` (`plugin validate --json`), validate `agents/*.md` `model:` frontmatter against `inherit|pro|flash|flash_lite` and emit `severity: 'error'` findings on invalid values, matching live `agy 1.5.20`. (4) In `scripts/sync-models.mjs`, normalize `(Xhigh)` to `(XHigh)` in `DISPLAY_BY_SLUG`, regenerate `skills/adversarial-review/references/models.json`, and update `test/sync-models.test.mjs`. (5) Update `maintainer-skills/modernize/scripts/audit.mjs` Stage 1 `candidateModels` to the 19 post-Nov-30 slugs with delimited matching, run `npm run skills:sync` to sync `.claude/skills/modernize` and `.agents/skills/modernize`, update `test/modernize-skill.test.mjs` to `AUDIT_AGY_TARGET = '1.5.20'` and `roadmap-agy-1.5.20-adlc-1.13.0.md`, and run `npm run build`. Acceptance: `npm run build && npm run skills:check && AGB_SYNC_MODELS_OFFLINE=1 node scripts/sync-models.mjs --check && npm test` green; `node bin/agb.mjs doctor` reports `agy CLI` PASS and `Model catalog` PASS.",
      "scope": [
        "lib/doctor.mjs",
        "lib/doctor-models.mjs",
        "scripts/sync-models.mjs",
        "skills/adversarial-review/references/models.json",
        "maintainer-skills/modernize/scripts/audit.mjs",
        ".claude/skills/modernize/**",
        ".agents/skills/modernize/**",
        "evals/runner.mjs",
        "evals/v13-enhancements-bench.mjs",
        "docs/research/roadmap-agy-1.5.20-adlc-1.13.0.md",
        "dist/**",
        "test/fixtures/fake-adlc",
        "test/fixtures/fake-agy",
        "test/doctor.test.mjs",
        "test/models-live-catalog.test.mjs",
        "test/cloud-init.test.mjs",
        "test/sync-models.test.mjs",
        "test/modernize-skill.test.mjs"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs"
      ],
      "edges": [
        { "to": "t-docs-refresh-1-5-20" }
      ],
      "tier": "mid",
      "pool_hint": "gemini"
    },
    {
      "id": "t-docs-refresh-1-5-20",
      "title": "Update operational docs and regenerate website reference pages for agy 1.5.20",
      "body": "After Wave 1 and Wave 2 land, update `USAGE.md` and `website/content/docs/**` to reflect `RECOMMENDED_AGY_VERSION = '1.5.20'`, document `agy conversations compact` / `agy conversations clean` alongside `agb brains` and `agb sweep` for reclaiming local CLI trajectory disk usage, note valid abstract `model` tiers (`inherit`, `pro`, `flash`, `flash_lite`) for custom/plugin `agents/*.md`, and run `node website/scripts/gen-reference.mjs` so `website/generated/**` has zero drift. Acceptance: `node website/scripts/gen-reference.mjs --check && npm test` exits 0.",
      "scope": [
        "USAGE.md",
        "website/content/docs/**",
        "website/generated/**"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs"
      ],
      "edges": [],
      "tier": "cheap",
      "pool_hint": "gemini"
    }
  ]
}
```
