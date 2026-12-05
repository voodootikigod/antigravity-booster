# Specification: Antigravity CLI 1.5.25 & Desktop 2.38.0 Adaptation (`MIN_AGY_VERSION = '1.5.22'`, Native `agy usage --json`, Post-429 Probe Dedup & Docs)

**Base:** `feat/agy-1.5.22-desktop-2.37` \
**Gate:** `{"test": "npm test"}`

--------------------------------------------------------------------------------

## 1. Overview & Objectives

Grounded live probing across Windows 11 (`agy 1.5.20`–`1.5.22`, Antigravity Desktop `2.37.0`) and macOS (`agy 1.5.25`, Antigravity Desktop `2.38.0`, `@adlc/cli 1.13.0`, `@adlc/antigravity 1.7.0`), combined with cross-model adversarial review of the initial proposal, established five empirical facts governing this adaptation:

1. **Runtime Floor Raise (`MIN_AGY_VERSION = '1.5.22'`) Before Native `agy usage --json` Cutover `[probed Windows 11 + macOS]`:**
   - `agy changelog` (`1.5.22`) introduced the cross-platform `agy usage` subcommand sharing the internal `/usage` (`/quota`) implementation across `--output-format` (`text`, `json`, `stream-json`) and `--json`, reading the same staged OAuth files (`oauth_creds.json`, `google_accounts.json`, `settings.json`) inside `stageReadonlyGeminiHome` (`lib/agy.mjs` L922, covered across macOS/Linux/`win32` in `test/agy.test.mjs`) as legacy `-p /quota`, with zero `usage` schema changes in `1.5.23`–`1.5.25`. Live probing on both **Windows 11 (`agy 1.5.22`)** and **macOS (`agy 1.5.25`, inside `stageReadonlyGeminiHome`)** confirms `agy usage --json` emits the exact 7-key envelope (`conversation_id: ""`, `status: "SUCCESS"`, `response`, `duration_seconds: 0`, `num_turns: 0`, `usage`, `command.data.groups[].buckets[].{id, name, window, remaining_fraction, reset_time}`, with `"1970-01-01T00:00:00Z"` on unused 100% buckets) already validated fail-closed by `poolsFromAgyEnvelope` and `parseQuotaProbeOutput` (`lib/pools.mjs` L818–L854), whereas plain `agy usage` rounds to whole percentages.
   - `runPlan` in `lib/scheduler.mjs` (L2216–L2220) **already executes `await checkAgyBinary({ env: process.env })` (resolving `AGB_AGY_BIN || resolveAgyBinary() || 'agy'`) at startup on both fresh `agb run` and `agb run --resume` before acquiring the repo lock (`L2476`), reconciling leases, or calling `pools.refreshQuota` (`L2532`)**, throwing immediately when `agyCheck.level === 'fail'` (`< MIN_AGY_VERSION`). Furthermore, live probing of `agy <unknown-subcmd> --json` confirms `agy`'s CLI parser rejects unknown positional subcommands immediately (`exit 2`, `Error: unexpected argument ... Prompts are read only from -p/--print`) without ever launching a model session, so even non-`runPlan` callers on an outdated binary fail closed (`err.kind === 'quota_probe_failure'`).
   - Repository-wide `git grep` audits confirm: (a) **zero** `runPlan` test stubs emit a hardcoded `< 1.5.22` `--version` (`test/cli-nextgen.test.mjs` L161/L195 prints `agy 2.0.0`; `test/modernize-skill.test.mjs` L305 tests `audit.mjs` Stage 1 `!== 'unavailable'` without invoking `checkAgyBinary` or `runPlan`), and (b) `lib/pools.mjs` is the **sole** file in `lib/`, `bin/`, `skills/`, `commands/`, `maintainer-skills/`, and `scripts/` referencing `/quota`.
   - Switching `probeQuota` from `['-p', '/quota', '--output-format', 'json']` to `['usage', '--json']` in Wave 2 requires updating inline `agy` quota-argv stubs in `test/cli-nextgen.test.mjs`, `test/git-sandbox-candidate-isolation.test.mjs`, `test/handoff-and-plan-delta.test.mjs`, `test/scheduler-consensus-fix.test.mjs`, and `test/scheduler.test.mjs` so `npm test` stays green and statusline-cache bypass canaries remain non-hollow.
2. **Duplicate Post-429 Quota Probe & Settling-Lag Handling in `lib/scheduler.mjs` `[probed]`:**
   - When `build.rateLimited === true`, `lib/scheduler.mjs` calls `pools.refreshQuota(...)` at L4101 and then attempts 0-strike cross-pool rerouting (`pickAlternateModel(t, model, { crossPool: true })`, L4103–L4117), which succeeds whenever the opposite pool has capacity even if upstream's ~17s (Claude) to ~60s (Gemini) quota deduction lag reports stale pre-429 balances. When cross-pool rerouting cannot execute (`strikes >= 2`, prior reroute on the same strike, or exhausted alternate pool), execution falls through to L4123 and immediately calls `pools.refreshQuota(...)` a second time milliseconds later on the same worker attempt.
   - `PoolSet.recordQuotaFailure()` (`lib/pools.mjs` L1845–L1848) sets `this.circuitBreakerTripped = true` on the **first (`1st`)** failed quota probe (causing subsequent `pools.acquire` calls at `lib/pools.mjs` L1948 / `lib/scheduler.mjs` L2814 to throw immediately without entering `L2868` quota-wait polling); deduplicating L4101/L4123 per worker attempt preserves immediate 1-failure circuit-breaker trip timing while eliminating the duplicate back-to-back subprocess spawn and double `quotaRefreshFailures` increment on that attempt.
3. **Upstream `agy 1.5.22–1.5.25` Security & Reliability Fixes Warrant `RECOMMENDED_AGY_VERSION = '1.5.25'` `[probed]`:**
   - `1.5.22` adds `agy usage`, atomic multi-edit `edit_file`, `run_workflow` Orchestrator child-agent fixes, and Windows PowerShell 5.1 command guidance; `1.5.23` scopes `force_ask` approvals to a single call; `1.5.24` fixes `--mode auto` / `accept-edits` bypassing `.git`/`.env`/`~/.gemini` and `force_ask` hooks plus headless `-p` launches auto-resuming unrelated interrupted conversations in the background; `1.5.25` fixes rolling 5-hour usage limit errors being retried internally as transient errors instead of failing fast to booster's cross-pool rerouter, and checks 64-char MCP tool prefixes (`agy plugin validate` probed live: `mcp_antigravity-booster_agb_` = 28 chars, `0` prefix warnings).
   - Under `1.5.25`'s `PreToolUse` fail-open-on-execution-error rule, `bin/hook-runner.sh` already guarantees exit `0` + `{"decision":"deny"}` across child crashes, `exit 86`, 9s watchdog timeouts, `SIGTERM`-ignoring hangs, invalid/multiline JSON, and forbidden `allow` outputs (`test/hook-runner.test.mjs`), while missing/relocated hook scripts are caught pre-dispatch by `checkPolicyGuard` (`lib/doctor.mjs`) and `snapshotRunIntegrity` (`lib/scheduler.mjs` L2300–L2301) and bounded post-build by sandboxed worktrees and merge-time `adlc rails-guard`.
4. **Concise Live Quota Check in `agb-quota-resume.json` Delegating Lock & Routing to `agb run --resume` `[probed]`:**
   - `AUTOMATION_TEMPLATES['agb-quota-resume.json']` (`lib/doctor.mjs` L1740–L1756) currently inspects only `agb status .` (stale `.booster/run.json` snapshot) before running `agb run plan.json --resume`. Rather than encoding OS-specific PID commands or DAG logic in prompt prose (`agb run --resume` already enforces cross-platform `.booster/run.lock.d` mutual exclusion in `lib/lock.mjs` and `computeScaledCap` pool routing in `lib/pools.mjs`), the automation prompt only needs to: (a) check `agb status .` / `.booster/run.json` for an interrupted quota-paused run (`done === false` with `PAUSED:` / quota pause, after `updatedAt` is at least 60s old so upstream quota deductions have settled), (b) run `agy usage --json` (never `agy -p /quota`) to confirm `status === "SUCCESS"` and `remaining_fraction >= 0.10` on both `"5h"` and `"weekly"` buckets for an eligible group, and (c) invoke `agb run <plan-file> --resume` (treating lock contention from an already-running coordinator as a clean no-op). Note: because `agy` automations require model turns on the configured default model pool, if both pools (or the automation's own pool) are completely exhausted, the scheduled automation resumes on the first tick after that pool's window resets.
5. **Conversation Compaction Backup Semantics & Desktop `2.37.0+` (`2.38.0`) Chat Links `[probed]`:**
   - Live `agy conversations compact --dry-run` confirms originals remain backed up in `~/.gemini/antigravity-cli/conversations_precompact` until `agy conversations compact --delete-backups` or `agy conversations clean` runs.
   - Desktop `2.37.0+` (`2.38.0`) cross-project drag-in chat link chips (`conversation://<id>`) cannot be dereferenced by headless `agb run` worktree builders and must be distilled inline into ticket bodies during `/agb-shape`.

## Resolved Trade-Offs (from `/grill-me`)

- **Owner-Approved Hard Cutover to `MIN_AGY_VERSION = '1.5.22'` & `RECOMMENDED_AGY_VERSION = '1.5.25'` (`A1`):** Verified live on Windows 11 (`1.5.22`) and macOS (`1.5.25` inside `stageReadonlyGeminiHome`). Owner explicitly approved zero legacy `-p /quota` fallback code, zero capability caches, and zero new env vars; if a future `agy` build breaks the `usage --json` schema, failing closed via `PoolSet`'s circuit breaker (recovering via a booster patch release, or `AGB_AGY_BIN` in unbundled dev runs) is the intentional fail-closed security posture over silent fallback heuristics.
- **Owner-Approved `agb-quota-resume.json` `agy usage --json` `>= 0.10` Check (`A2`):** Keep the automation prompt concise and cross-platform (no POSIX-only `kill -0` commands), delegating lock contention and pool routing to `agb run --resume` while requiring `done === false` quota-paused state (`>= 60s` past `updatedAt` to clear upstream's settling lag) and `agy usage --json` `remaining_fraction >= 0.10` across `"5h"` and `"weekly"` buckets (never `agy -p /quota`). Split the automation update into its own Wave 2 ticket (`T-AUTOMATION-RESUME-1-5-25`, depending on `T-DOCTOR-FLOOR-1-5-25` and serialized ahead of `T-SCHEDULER-429-DEDUP-1-5-25` and `T-DOCS-QUOTA-1-5-25`) so the Wave 1 version-floor root stays minimal while preserving the 4-wave critical path.
- **Owner-Approved `PreToolUse` Fail-Safe & Extended Standing Rails (`A3`):** Keep `bin/hook-runner.sh` unchanged and freeze `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, and `.github/workflows/**` in `Rails` across all 8 tickets, verified against `--base origin/main` via `adlc rails-guard` (`origin/main..feat/agy-1.5.22-desktop-2.37` starts at `0` commits).
- **Gate & Bundle Isolation + Split Docs Topology:** Set **Gate** to `{"test": "npm test"}` (during `T1`–`T7`, `test/plugin-layout.test.mjs:306` checks `dist/hooks/pre-tool-use.bundle.mjs` against root-relative `hooks/**` sources — which are frozen in `Rails` — and `test/mcp-apps.test.mjs:266` checks untouched `mcp/ui-views.mjs`, so `dist/agb.mjs` does not fail intermediate `npm test` runs; in `T8`, `npm run build` recompiles `dist/**` and `vendor/adlc/dist/**` and asserts `git diff --exit-code origin/main -- dist/hooks/pre-tool-use.bundle.mjs` so the hook bundle is verified byte-identical). Add edge `T-DOCS-FLOOR-1-5-25 -> T-DOCS-QUOTA-1-5-25` so floor docs merge before `T-DOCS-QUOTA-1-5-25` runs repo-wide `--final` stale-claim checks. Keep `agb plan --estimate` offline and conversation compaction docs-only.

--------------------------------------------------------------------------------

## 2. Ticket Dependency DAG

```mermaid
flowchart TD
  T1["T-DOCTOR-FLOOR-1-5-25: Raise MIN_AGY_VERSION to 1.5.22 & RECOMMENDED_AGY_VERSION to 1.5.25"] --> T2["T-AGY-USAGE-1-5-25: Switch probeQuota to Native agy usage --json & Update Stubs"]
  T1 --> T3["T-AUTOMATION-RESUME-1-5-25: Upgrade agb-quota-resume Template to agy usage --json"]
  T1 --> T6["T-DOCS-FLOOR-1-5-25: Sync Version Floor & checkAgyBinary Fix Docs"]
  T2 --> T4["T-SCHEDULER-429-DEDUP-1-5-25: Deduplicate Post-429 refreshQuota in Scheduler"]
  T2 --> T7["T-DOCS-QUOTA-1-5-25: Quota, Compaction, env-docs & Reference Generation Sync"]
  T3 --> T4
  T3 --> T7
  T5["T-SHAPE-CHAT-LINKS-2-38: /agb-shape & Writing-Plans Cross-Project Chat Link Distillation Rules"] --> T7
  T6 --> T7
  T4 --> T8["T-BUNDLE-1-5-25: Rebuild dist & vendor/adlc/dist Bundles"]
  T7 --> T8
```

--------------------------------------------------------------------------------

## 3. Ticket Specifications

### Ticket 1: `T-DOCTOR-FLOOR-1-5-25` — Raise `MIN_AGY_VERSION` to `1.5.22` & `RECOMMENDED_AGY_VERSION` to `1.5.25`

- **Scope**: `lib/doctor.mjs`, `lib/ndjson-worker.mjs`, `test/fixtures/fake-agy`, `test/doctor.test.mjs`, `test/ndjson-worker.test.mjs`, `test/orchestrator-routing.test.mjs`, `evals/v13-enhancements-bench.mjs`, `evals/runner.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: `T-DOCTOR-FLOOR-1-5-25 -> T-AGY-USAGE-1-5-25`, `T-DOCTOR-FLOOR-1-5-25 -> T-AUTOMATION-RESUME-1-5-25`, `T-DOCTOR-FLOOR-1-5-25 -> T-DOCS-FLOOR-1-5-25`
- **Tier**: `mid`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. Raise the runtime floor **first** (so both `agb doctor` and `runPlan`'s startup `checkAgyBinary` gate in `lib/scheduler.mjs` L2216–L2220 reject `agy < 1.5.22` before Ticket 2 switches `probeQuota` to `agy usage --json`):
     - In `lib/doctor.mjs`: set `export const MIN_AGY_VERSION = '1.5.22';` and `export const RECOMMENDED_AGY_VERSION = '1.5.25';`.
     - In `lib/ndjson-worker.mjs` (L124): update default `agyVersion = '1.5.22'`.
     - In `lib/doctor.mjs` (`checkAgyBinary`): update the `< MIN_AGY_VERSION` `fail` `fix` string (L57) to `` 'Upgrade agy to >= 1.5.22 (recommended >= 1.5.25; run `agy update`) for native agy usage --json quota probes, Antigravity Booster 2.0 guardrails, PreToolUse force_ask, and Orchestrator support.' ``, and update the `< RECOMMENDED_AGY_VERSION` `warn` `fix` string (L68) to `` `Upgrade agy to >= ${RECOMMENDED_AGY_VERSION} (run \`agy update\`) for --mode auto force_ask enforcement, headless -p no-auto-resume, and 5h-limit fast-fail.` ``.
  2. Update `test/fixtures/fake-agy`, unit tests, and eval benchmarks:
     - In `test/fixtures/fake-agy`: update default `FAKE_AGY_VERSION` (L380) from `1.5.20` to `1.5.25`.
     - Update `test/doctor.test.mjs` (`MIN_AGY_VERSION === '1.5.22'`, `RECOMMENDED_AGY_VERSION === '1.5.25'`, `['1.2.6', '1.5.17', '1.5.20', '1.5.21']` -> `'fail'` matching `/Upgrade agy to >= 1\.5\.22/`, `['1.5.22', '1.5.23', '1.5.24']` -> `'warn'` matching `/Upgrade agy to >= 1\.5\.25/`, `['1.5.25', '1.6.0']` -> `'pass'`).
     - Update `test/ndjson-worker.test.mjs` (L107 `'1.5.22'`), `test/orchestrator-routing.test.mjs` (L308–L338 & L450: `'1.5.21'` rejected at `runPlan` startup with `/required >= v1\.5\.22/` and `'1.5.23'` advancing `statsContext.agyVersion`), `evals/v13-enhancements-bench.mjs` (L1212–L1213 `'1.5.22'` / `'1.5.25'`; L1388–L1392 `'1.5.21'` rejected with `/required >= v1\.5\.22/`), and `evals/runner.mjs` (L962 `'1.5.25'` & L970 `Pre-agy 1.5.22`).
- **Acceptance Criteria**:
  - `checkAgyBinary` and `runPlan` startup reject `< 1.5.22`, warn on `1.5.22`–`1.5.24`, and pass `>= 1.5.25`. Verify: `node --test test/doctor.test.mjs test/ndjson-worker.test.mjs test/orchestrator-routing.test.mjs test/evals.test.mjs`
  - Full repository test suite and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

### Ticket 2: `T-AGY-USAGE-1-5-25` — Switch `probeQuota` to Native `agy usage --json` & Update Stubs

- **Scope**: `lib/pools.mjs`, `test/fixtures/fake-agy`, `test/pools.test.mjs`, `test/cli-nextgen.test.mjs`, `test/git-sandbox-candidate-isolation.test.mjs`, `test/handoff-and-plan-delta.test.mjs`, `test/scheduler-consensus-fix.test.mjs`, `test/scheduler.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: `T-AGY-USAGE-1-5-25 -> T-SCHEDULER-429-DEDUP-1-5-25`, `T-AGY-USAGE-1-5-25 -> T-DOCS-QUOTA-1-5-25`
- **Tier**: `mid`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. In `lib/pools.mjs` (`probeQuota`, around L1621–L1629, plus the `/quota` comments at L7, L812, L850, L934, and L1621):
     - Replace `['-p', '/quota', '--output-format', 'json']` with `['usage', '--json']` on the existing `execFileP` call inside `stageReadonlyGeminiHome(userHome, { allowCodegraph: false })`, passing `{ encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024, env: probeEnv, stdio: ['ignore', 'pipe', 'ignore'] }`, and update `lib/pools.mjs` comments to reference `agy usage --json` so zero `/quota` references remain anywhere under `lib/`, `bin/`, `skills/`, `commands/`, `maintainer-skills/`, or `scripts/`.
     - Add **zero** legacy `-p /quota` fallback branches, **zero** `agy --version` preflight spawns, **zero** new exports, and **zero** new `AGB_*` / `FAKE_*` environment tokens; preserve `writeStatusLineQuotaCache` throttling and `parseQuotaProbeOutput` fail-closed validation unchanged.
  2. In `test/fixtures/fake-agy`:
     - Add `usage` to `Available subcommands:` in `--help`, and share the existing quota output block (L163–L194) so `if [ "$1" = "usage" ]; then` (placed before the `cat` stdin reader at L285) honors `FAKE_AGY_QUOTA_MODE` (`fail`, `unparseable`, `hang`) and emits the structured 2-group `command.data.groups` JSON envelope when `--json` or `--output-format json` is present in `"$@"`, and the plain-text tab-delimited table otherwise (retaining `if [ "$1" = "-p" ] && [ "$2" = "/quota" ]` delegation in the fixture).
  3. Update inline `agy` stubs across the 5 test files that inspect quota argv:
     - `test/cli-nextgen.test.mjs` (L262): check `if [ "$arg" = "/quota" ] || [ "$arg" = "usage" ]; then` so the statusline-cache fast-path canary fails loudly if `probeQuota` spawns `agy usage --json`.
     - `test/git-sandbox-candidate-isolation.test.mjs` (L796): delegate `[ "$arg" = "usage" ]` alongside `"/quota"`, `"--version"`, `"models"` to `realFakeAgy`.
     - `test/handoff-and-plan-delta.test.mjs` (L183): trigger the post-quota symlink check on `process.argv.includes('usage') || process.argv.includes('/quota')`.
     - `test/scheduler-consensus-fix.test.mjs` (L407): delegate `[ "$arg" = "usage" ]` alongside `"/quota"`, `"--version"`, `"models"`.
     - `test/scheduler.test.mjs`: in `s1-agy` (L2133) accept `args[0] === 'usage'`, and in `geminiOnlyAgy` (L2423) match `if [ "$1" = "usage" ] || { [ "$1" = "-p" ] && [ "$2" = "/quota" ]; }; then`.
  4. In `test/pools.test.mjs`:
     - Update the `probeQuota` test description and add explicit assertions verifying: (a) `probeQuota` spawns the binary **once** with exact argv `['usage', '--json']` (no `--version` preflight) inside the ephemeral readonly `.agb_home`, and (b) non-zero exit (`exit 2`), `ENOENT`, timeout (`FAKE_AGY_QUOTA_MODE=hang`), oversized stdout exceeding `1 MiB` (`maxBuffer`), unparseable stdout, and `status: "ERROR"` JSON envelopes all reject fail-closed with `err.kind === 'quota_probe_failure'`.
- **Acceptance Criteria**:
  - `probeQuota` invokes `['usage', '--json']` in a single sandboxed spawn with a `1 MiB` `maxBuffer`, rejects fail-closed with `kind === 'quota_probe_failure'` on non-zero exit, `ENOENT`, timeout, `maxBuffer` overflow, malformed JSON, and `status: "ERROR"` envelopes, and zero `/quota` references remain across `lib/`, `bin/`, `skills/`, `commands/`, `maintainer-skills/`, and `scripts/`. Verify: `node --test test/pools.test.mjs && ! git grep -n "/quota" lib/ bin/ skills/ commands/ maintainer-skills/ scripts/`
  - All updated inline `agy` quota stubs, full `npm test`, and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

### Ticket 3: `T-AUTOMATION-RESUME-1-5-25` — Upgrade `agb-quota-resume` Template to `agy usage --json`

- **Scope**: `lib/doctor.mjs`, `test/automations-init.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: `T-AUTOMATION-RESUME-1-5-25 -> T-SCHEDULER-429-DEDUP-1-5-25`, `T-AUTOMATION-RESUME-1-5-25 -> T-DOCS-QUOTA-1-5-25`
- **Tier**: `cheap`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. In `lib/doctor.mjs` (`AUTOMATION_TEMPLATES` -> `'agb-quota-resume.json'`, L1740–L1756):
     - Update `description` to `'Checks live pool quota via agy usage --json and resumes quota-paused ADLC fleet runs once remaining_fraction >= 0.10.'`.
     - Update `prompt` to a concise, cross-platform instruction (avoiding POSIX-only `kill -0` commands and delegating `.booster/run.lock.d` lock contention + `computeScaledCap` pool routing to `agb run --resume`): `'Run `agb status .` (or `~/.local/bin/agb status .` when `~/.local/bin` is not on PATH) and inspect `.booster/run.json`: proceed ONLY when `.booster/run.json` exists with `done === false`, shows a quota-paused state (`pools.quota.paused === true` or a ticket in `tickets` has `phase === "paused"` with `quota` in `reason` or `detail`), and `updatedAt` is at least 60 seconds old so upstream quota deductions have settled (otherwise stop as a no-op). Next run `agy usage --json` (never `agy -p /quota`) and verify exit `0`, `status === "SUCCESS"`, and at least one group in `command.data.groups[]` with finite `remaining_fraction >= 0.10` on both `window === "5h"` and `window === "weekly"` buckets (if the probe fails or capacity is still `< 0.10`, stop fail-closed without resuming). Resolve `plan.json` (or `.booster/plan.json` if `plan.json` is absent) and invoke `agb run <plan-file> --resume` (treating lock contention from an already-running coordinator as a clean no-op), then summarize merged vs remaining tickets.'`. Leave `agb-nightshift-distill.json` and `agb-pr-prosecutor.json` unchanged.
  2. In `test/automations-init.test.mjs`:
     - Update the expected `agb-quota-resume` `description` and assert essential contract tokens in `parsed.prompt` (`agb status .`, `done === false`, `agy usage --json`, `remaining_fraction >= 0.10`, and `--resume`, plus `!parsed.prompt.includes('kill -0')`).
- **Acceptance Criteria**:
  - `agb init --automations` scaffolds the updated cross-platform `agb-quota-resume.json` template verified by `test/automations-init.test.mjs`. Verify: `node --test test/automations-init.test.mjs test/doctor.test.mjs`
  - Full repository test suite and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

### Ticket 4: `T-SCHEDULER-429-DEDUP-1-5-25` — Deduplicate Post-429 `refreshQuota` in Scheduler

- **Scope**: `lib/scheduler.mjs`, `test/scheduler.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: `T-SCHEDULER-429-DEDUP-1-5-25 -> T-BUNDLE-1-5-25`
- **Tier**: `mid`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. In `lib/scheduler.mjs` (inside the per-attempt strike loop around L4098–L4139):
     - Declare `let refreshedPostDispatch = false;` per dispatch attempt right before `if (build.rateLimited === true)`.
     - Inside `if (build.rateLimited === true)`, guard `if (pools)` around `pools.refreshQuota(process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy")` and set `refreshedPostDispatch = true;` immediately before `try { await pools.refreshQuota(...); } catch {}` so that whether `refreshQuota` succeeds, returns `{ ok: false }` (tripping `pools.circuitBreakerTripped = true` on the 1st failure via `pools.recordQuotaFailure()`), or throws, a fall-through (when cross-pool rerouting does not `continue`) does **not** issue a second identical `pools.refreshQuota(...)` call milliseconds later at L4123.
     - In the post-dispatch reclassification block (`if (pools)` at L4121), wrap `try { await pools.refreshQuota(process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy"); } catch {}` in `if (!refreshedPostDispatch)` while unconditionally executing the subsequent `currentFamilyDepleted || pools.isCircuitBreakerTripped()` pause check (L4125–L4138).
  2. In `test/scheduler.test.mjs` (following the `plan.pools` + `pools.refreshQuota` spy pattern at L1007–L1036; note `runPlan` pre-dispatch `refreshQuota` at L3688 sits **outside** `while (strikes < 2)` at L3748, and when `recordQuotaFailure()` trips `circuitBreakerTripped`, `pools.acquire` at `lib/pools.mjs` L1948 throws a non-`quota_depleted` error that rethrows immediately at `lib/scheduler.mjs` L2814 without entering `L2868` quota-wait polling):
     - Add regression tests constructing `const pools = new PoolSet({ 'gemini-flash': 2, claude: 0 }, { repo })` and scoping the `post429RefreshCount` spy strictly to the window between `attempt1-429` (written when Strike 1's inline `AGB_AGY_BIN` builder emits `429 RESOURCE_EXHAUSTED`) and `attempt2-start` (or run termination when the breaker trips):
       a. Healthy-probe fall-through (`refreshQuota` returns `{ ok: true, quota: { paused: false } }`, Strike 1 emits `429` with `claude: 0` so cross-pool reroute falls through L4101 -> L4123, Strike 2 delegates to `FAKE_AGY` and merges): assert `post429RefreshCount === 1` (unfixed code produces `2`).
       b. Failing-probe fall-through (`refreshQuota` calls `pools.recordQuotaFailure()` and returns `{ ok: false, error: 'simulated post-429 probe failure', tripped: true }` after `attempt1-429`): assert `post429RefreshCount === 1` and `pools.quotaRefreshFailures === 1` (unfixed code produces `2`).
       c. Control case (`FAKE_BUILDER_MODE: 'missing-result'` without `rateLimited`): assert L4123 still invokes `pools.refreshQuota` once on Strike 1 (`postFailureRefreshCount === 1`).
- **Acceptance Criteria**:
  - Post-429 non-rerouted builder failures invoke `pools.refreshQuota` exactly once on that attempt (`post429RefreshCount === 1` on both healthy and failing probes, `pools.quotaRefreshFailures === 1` on failing probe), while non-rate-limited builder failures still invoke `pools.refreshQuota` once post-dispatch. Verify: `node --test test/scheduler.test.mjs`
  - Full repository test suite and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

### Ticket 5: `T-SHAPE-CHAT-LINKS-2-38` — `/agb-shape` & Writing-Plans Cross-Project Chat Link Distillation Rules

- **Scope**: `skills/agb-shape/SKILL.md`, `website/content/docs/guides/writing-plans.mdx`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: `T-SHAPE-CHAT-LINKS-2-38 -> T-DOCS-QUOTA-1-5-25`
- **Tier**: `cheap`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. In `skills/agb-shape/SKILL.md` (Step 1 / Step 3, preserving single-line portable YAML frontmatter and Step 5's `implementation_plan.md` and `.booster/agb_plan_artifact.md` requirements enforced by `test/skills-cross-harness.test.mjs`):
     - Add explicit doctrine for Antigravity Desktop `2.37.0+` (`2.38.0`) cross-project drag-in chat link chips (`conversation://<id>`): linked Desktop threads are valid context during `/agb-shape` reconnaissance and `/grill-me`, **but headless `agb run` worktree builders cannot open or dereference Desktop chat links**, so every referenced contract, file path, schema, and decision must be distilled inline into each ticket's `body` (preserving ADLC P0 and coldstart self-containment).
  2. In `website/content/docs/guides/writing-plans.mdx` (`## Sizing`, around L78):
     - Add a concise bullet noting that Desktop drag-in chat links (`conversation://<id>`, including cross-project threads in Desktop `2.37.0+`) cannot be followed by headless `agb run` builders and must be distilled inline into ticket bodies before `agb plan`.
- **Acceptance Criteria**:
  - Skill portability, frontmatter, stale-claim, and evidence checks pass cleanly. Verify: `npm run skills:check && node --test test/skills-cross-harness.test.mjs && node website/scripts/check-stale-claims.mjs && node website/scripts/check-evidence.mjs`
  - Full repository test suite and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

### Ticket 6: `T-DOCS-FLOOR-1-5-25` — Sync Version Floor & `checkAgyBinary` Fix Docs

- **Scope**: `README.md`, `website/content/docs/reference/cli/doctor.mdx`, `website/content/docs/getting-started/installation.mdx`, `website/content/docs/getting-started/verify.mdx`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: `T-DOCS-FLOOR-1-5-25 -> T-DOCS-QUOTA-1-5-25`
- **Tier**: `cheap`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. Update `README.md` (L19) and `website/content/docs/reference/cli/doctor.mdx` (L14) version floor references from `1.5.17` to `1.5.22`.
  2. Update `website/content/docs/getting-started/installation.mdx` (L3, L18, L22) to sync `MIN_AGY_VERSION` (`1.5.22`), `RECOMMENDED_AGY_VERSION` (`1.5.25`), and quote `checkAgyBinary`'s `< MIN_AGY_VERSION` `fail` `fix` string verbatim.
  3. Update `website/content/docs/getting-started/verify.mdx` (L28) to sync `MIN_AGY_VERSION` (`1.5.22`), warn band (`1.5.22`–`1.5.24`), `RECOMMENDED_AGY_VERSION` (`1.5.25`), and quote both `checkAgyBinary`'s `fail` and `warn` `fix` strings verbatim.
- **Acceptance Criteria**:
  - Verbatim `installation.mdx` (`fail` fix) and `verify.mdx` (`fail` + `warn` fixes) parity, stale-claim checks (including root `README.md`), and evidence checks pass cleanly. Verify: `node website/scripts/check-stale-claims.mjs --with-root && node website/scripts/check-evidence.mjs && node --input-type=module -e 'import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; import { checkAgyBinary, MIN_AGY_VERSION, RECOMMENDED_AGY_VERSION } from "./lib/doctor.mjs"; const f = await checkAgyBinary({ env: { AGB_AGY_BIN: "./test/fixtures/fake-agy", FAKE_AGY_VERSION: "1.5.21" } }); const w = await checkAgyBinary({ env: { AGB_AGY_BIN: "./test/fixtures/fake-agy", FAKE_AGY_VERSION: "1.5.24" } }); const inst = readFileSync("website/content/docs/getting-started/installation.mdx", "utf8"); const ver = readFileSync("website/content/docs/getting-started/verify.mdx", "utf8"); assert.ok(inst.includes(MIN_AGY_VERSION) && inst.includes(RECOMMENDED_AGY_VERSION) && inst.includes(f.fix)); assert.ok(ver.includes(f.fix) && ver.includes(w.fix));'`
  - Full repository test suite and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

### Ticket 7: `T-DOCS-QUOTA-1-5-25` — Quota, Compaction, `env-docs` & Reference Generation Sync

- **Scope**: `USAGE.md`, `website/env-docs.json`, `website/content/docs/concepts/pools-and-tiers.mdx`, `website/content/docs/guides/operating-tips.mdx`, `website/content/docs/reference/agy-integration.mdx`, `website/generated/**`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: `T-DOCS-QUOTA-1-5-25 -> T-BUNDLE-1-5-25`
- **Tier**: `mid`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. Update `website/env-docs.json` (`AGB_IGNORE_STATUS_QUOTA_CACHE` description) to `'Set to 1 to force PoolSet.refreshQuota to bypass agb_statusline_quota.json and spawn agy usage --json directly.'`.
  2. Update quota, automation-upgrade, and conversation-compaction documentation (preserving all `[C*](https://github.com/voodootikigod/antigravity-booster/blob/v1.0.0/...#L...)` evidence permalinks required by `website/scripts/check-evidence.mjs`):
     - `website/content/docs/concepts/pools-and-tiers.mdx` & `website/content/docs/guides/operating-tips.mdx`: update quota probe prose from `agy -p /quota --output-format json` to `agy usage --json` (exact `remaining_fraction` vs. plain-text whole-percent rounding), document upstream quota deduction settling lag (~17s on Claude, up to ~60s on Gemini) motivating reactive 429 cross-pool rerouting and the 10% depletion safety floor, and document `agb-quota-resume.json`'s `agy usage --json` `remaining_fraction >= 0.10` resume check (noting both the default-model-pool requirement on `agy` automations and selective refresh of `.agents/automations/agb-quota-resume.json` vs `agb init --automations --force`).
     - `USAGE.md` & `website/content/docs/reference/agy-integration.mdx`: update version floor/recommendation (`>= 1.5.22` required, `>= 1.5.25` recommended), note selective vs `--force` refresh of `.agents/automations/agb-quota-resume.json`, lead conversation compaction with `agy conversations compact --dry-run` before `--yes`, and state explicitly that compaction deduplicates turn metadata while **retaining original conversation files as backups in `~/.gemini/antigravity-cli/conversations_precompact`** until `agy conversations compact --delete-backups` or `agy conversations clean` runs.
  3. Run `node website/scripts/gen-reference.mjs` to regenerate `website/generated/**`.
- **Acceptance Criteria**:
  - Website IA, schema drift, stale claims (including root docs and C1–C35 claims), evidence permalinks, and generated reference partials all pass. Verify: `node website/scripts/check-all.mjs && node website/scripts/check-stale-claims.mjs --with-root --final`
  - Full repository test suite and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

### Ticket 8: `T-BUNDLE-1-5-25` — Rebuild `dist` & `vendor/adlc/dist` Bundles

- **Scope**: `dist/**`, `vendor/adlc/dist/**`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `bin/hook-runner.sh`, `hooks/**`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `scripts/check-bundle-externals.mjs`, `website/scripts/**`, `test/hook-runner.test.mjs`, `package.json`, `package-lock.json`, `.adlc/config.json`, `.github/workflows/**`
- **Edges**: None
- **Tier**: `cheap`
- **Pool Hint**: `gemini`
- **Objectives**:
  1. Ensure `node_modules` is available in the worktree (`agb run` materializes it automatically from the root checkout via `materializeWorktreeNodeModules`; if running manually outside `agb run`, run `npm ci --ignore-scripts` only if `node_modules` is absent), then run `npm run build` to recompile `dist/agb.mjs`, `dist/mcp-server.mjs`, `dist/hooks/pre-tool-use.bundle.mjs`, and `vendor/adlc/dist/**` from the merged `T1`–`T7` sources.
  2. Verify zero external npm specifiers (`node scripts/check-bundle-externals.mjs`), verify `dist/hooks/pre-tool-use.bundle.mjs` is byte-identical to `origin/main` (since `hooks/**` sources are frozen in `Rails`), verify deterministic build idempotency via a second `npm run build && git diff --exit-code dist/ vendor/adlc/dist/` after staging/committing, and run the bundle/MCP/hook suites.
- **Acceptance Criteria**:
  - `npm run build` produces deterministic, idempotent `dist/` and `vendor/adlc/dist/` bundles with zero external specifiers and zero drift in `dist/hooks/pre-tool-use.bundle.mjs`, and `test/hook-runner.test.mjs`, `test/plugin-layout.test.mjs`, and `test/mcp-apps.test.mjs` pass. Verify: `npm run build && git diff --exit-code origin/main -- dist/hooks/pre-tool-use.bundle.mjs && node scripts/check-bundle-externals.mjs && node --test test/hook-runner.test.mjs test/plugin-layout.test.mjs test/mcp-apps.test.mjs`
  - Idempotent second build (after committing `dist/` + `vendor/adlc/dist/`), full repository test suite, and commit-aware rail guard against `origin/main` pass cleanly. Verify: `npm run build && git diff --exit-code dist/ vendor/adlc/dist/ && npm test && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**"`

--------------------------------------------------------------------------------

## 4. Acceptance Criteria

1. `lib/doctor.mjs` and `runPlan` (`lib/scheduler.mjs` L2216–L2220) enforce `MIN_AGY_VERSION = '1.5.22'` and `RECOMMENDED_AGY_VERSION = '1.5.25'` ahead of `probeQuota`'s `['usage', '--json']` cutover, `agb-quota-resume.json` uses cross-platform `agy usage --json` (`remaining_fraction >= 0.10`, 60s settling guard, no `kill -0`), and `test/hook-runner.test.mjs` confirms exit-`0` `{"decision":"deny"}` fail-safe behavior. Verify: `node --test test/doctor.test.mjs test/automations-init.test.mjs test/ndjson-worker.test.mjs test/orchestrator-routing.test.mjs test/hook-runner.test.mjs test/evals.test.mjs`
2. `probeQuota` (`lib/pools.mjs`) invokes `['usage', '--json']` in a single sandboxed spawn with a `1 MiB` `maxBuffer` and fails closed on all errors with zero remaining `/quota` references in `lib/`, `bin/`, `skills/`, `commands/`, `maintainer-skills/`, and `scripts/`, while post-429 non-rerouted builder failures in `lib/scheduler.mjs` call `pools.refreshQuota` exactly once on that attempt (`post429RefreshCount === 1`, `quotaRefreshFailures === 1` on probe failure). Verify: `node --test test/pools.test.mjs test/scheduler.test.mjs && ! git grep -n "/quota" lib/ bin/ skills/ commands/ maintainer-skills/ scripts/`
3. Post-merge branch verification (after all 8 tickets commit and merge onto `feat/agy-1.5.22-desktop-2.37`): rebuilding `dist/` and `vendor/adlc/dist/` is a clean no-op, `dist/hooks/pre-tool-use.bundle.mjs` matches `origin/main`, skills/docs/reference checks pass, and `adlc rails-guard --base origin/main` confirms all 13 rail globs remain untouched across every commit on the feature branch. Verify: `npm run build && git diff --exit-code dist/ vendor/adlc/dist/ && git diff --exit-code origin/main -- dist/hooks/pre-tool-use.bundle.mjs && npm run skills:check && node website/scripts/check-all.mjs && node website/scripts/check-stale-claims.mjs --with-root --final && npx adlc rails-guard --base origin/main --rails "lib/lock.mjs,lib/gates.mjs,bin/hook-runner.sh,hooks/**,vendor/cache/**,scripts/rails-guard-ci.mjs,scripts/check-bundle-externals.mjs,website/scripts/**,test/hook-runner.test.mjs,package.json,package-lock.json,.adlc/config.json,.github/workflows/**" && npm test`
