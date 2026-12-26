# Antigravity Booster v3.0.0 — "Subtract & Invert" Architecture Spec

- **Status:** Owner-approved (`2026-12-22`)
- **Target:** `v3.0.0` (4 sequential PR waves atop `main@07d374b`)
- **Active Wave:** Wave 3 (`feat/v3-w3-invert-kernel`)

## Strategic Objective

Cut ~45–50% of `antigravity-booster`'s surface area (dead daemons, broken SDK/workflow bridges, and duplicate UIs already superseded by Antigravity App `2.42`, CLI `1.5.30`, `/swarm`, `agy agentview`, `/diff`, and built-in `Usage Indicators`) and invert the surviving deterministic governance, verification, and transactional merge kernel (`agb shape`, `agb plan`, `PreToolUse` policy guard, `agb gate-ticket`, `agb holdout`, `agb review`, `agb integrate`, `agb accept`) so it powers native `/swarm`, `/run-workflow`, and Cloud Remote VMs alongside a slimmed local headless `agb run`.

## 4-Wave Sequence

1. **Wave 1 (`feat/v3-w1-amputate`)** — Semver `3.0.0` bump, dead/broken-module amputation, duplicate UI retirement, scripts/website/bundle sync.
2. **Wave 2 (`feat/v3-w2-zero-tax-hooks`)** — Remove `PreInvocation`/`PostInvocation`, narrow `PostToolUse` matcher, bundle `hooks/lifecycle.mjs`, `<1ms` read fast path in `hooks/pre-tool-use.mjs`, sync `BOOSTER_MCP_TOOLS` in `hooks/policy/constants.mjs`.
3. **Wave 3 (`feat/v3-w3-invert-kernel`)** — Extract standalone `agb integrate` (`lib/integrate.mjs`), slim `lib/scheduler.mjs` under `2,000` LOC, fix `lib/workflow-emit.mjs` top-level `await`, invert `/agb` for native `/swarm` & Cloud VMs, add zero-`agy` direct HTTPS fallback (`lib/direct-llm.mjs`) for `agb review` & `prosecute`.
4. **Wave 4 (`feat/v3-w4-dynamic-models-evals`)** — Dynamic `agy models` discovery + semantic family/tier classifier in `lib/models.mjs`, overhaul `evals/` & `benchmarks.mdx` around real non-circular corpora and empirical calibration receipts.

## Wave 1 Tickets

### `t-v3-w1a-dead-modules` — Relocate 3 live helpers and delete 6 dead/broken modules

- **Scope:** `lib/agy.mjs`, `lib/models.mjs`, `lib/gate-ticket.mjs`, `lib/handoff.mjs`, `lib/scheduler.mjs`, `bin/agb.mjs`, `lib/acp-pool.mjs`, `lib/ndjson-worker.mjs`, `lib/stream-watchdog.mjs`, `lib/remote-sdk-worker.mjs`, `lib/browser-gate.mjs`, `lib/interactive-escalation.mjs`, `evals/**`, `test/**`
- **Rails:** `lib/lock.mjs`, `lib/gates.mjs`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `bin/hook-runner.sh`, `hooks/**`
- **Edges:** `t-v3-w1b-retire-uis`
- **Objectives:**
  - Move `extractNormalizedTokenTelemetry` and `killDaemonProcessTree` from `lib/ndjson-worker.mjs` into `lib/agy.mjs`.
  - Move `resolveDynamicEffort` from `lib/stream-watchdog.mjs` into `lib/models.mjs` (re-exporting from `lib/agy.mjs` if needed).
  - Delete `lib/acp-pool.mjs`, `lib/ndjson-worker.mjs`, `lib/stream-watchdog.mjs`, `lib/remote-sdk-worker.mjs`, `lib/browser-gate.mjs`, `lib/interactive-escalation.mjs` and their dead test fixtures/suites.
  - Remove `--driver`, `--merge`, `--interactive` from `agb run` and `--browser-url`, `--skip-browser` from `agb gate-ticket` and `agb handoff`.
  - Update `evals/runner.mjs` and `evals/v20-factory-bench.mjs` so all remaining eval checks pass cleanly.
- **Acceptance Criteria:**
  - [ ] `extractNormalizedTokenTelemetry` and `killDaemonProcessTree` are exported from `lib/agy.mjs` and `resolveDynamicEffort` is exported from `lib/models.mjs`.
  - [ ] All 6 dead/broken modules and their dead test fixtures are deleted with zero remaining imports in `lib/`, `bin/`, `mcp/`, `evals/`, or `scripts/`.
  - [ ] `agb run` drops `--driver`, `--merge`, `--interactive` and `agb gate-ticket`/`handoff` drop `--browser-url`, `--skip-browser`.

### `t-v3-w1b-retire-uis` — Bump to 3.0.0, delete sidecars and 10 UI/wrapper modules, slim survivors

- **Scope:** `package.json`, `plugin.json`, `lib/bootstrap.mjs`, `lib/migrate.mjs`, `lib/status.mjs`, `lib/accept.mjs`, `lib/handoff.mjs`, `lib/scheduler.mjs`, `lib/scheduler-verify.mjs`, `mcp/**`, `bin/agb.mjs`, `sidecars/**`, `skills/**`, `commands/**`, `.agents/skills/**`, `.claude/skills/**`, `lib/tui.mjs`, `lib/hud.mjs`, `lib/mux.mjs`, `lib/terminal-osc.mjs`, `lib/overview-pane.mjs`, `lib/control-ipc.mjs`, `lib/accept-tui.mjs`, `lib/cli-statusline.mjs`, `lib/remote-control.mjs`, `test/**`
- **Rails:** `lib/lock.mjs`, `lib/gates.mjs`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `bin/hook-runner.sh`, `hooks/**`
- **Edges:** `t-v3-w1c-build-docs-ci-sync`
- **Objectives:**
  - Bump `package.json` and `plugin.json` to `"3.0.0"` and remove `"sidecars/"` from `package.json` `files`.
  - Retain `cleanupLegacyStatusLineSettings()` in `lib/bootstrap.mjs` and `lib/migrate.mjs` before deleting `lib/cli-statusline.mjs`.
  - Delete `sidecars/`, `mcp/ui-views.mjs`, `skills/agb-sidecar/`, `skills/agb-watch/`, `commands/agb-sidecar.md`, `commands/agb-watch.md`, and the 9 retired UI/wrapper modules in `lib/`.
  - Slim `lib/status.mjs`, `lib/accept.mjs`, `lib/handoff.mjs`, `lib/scheduler.mjs`, `lib/scheduler-verify.mjs`, and restore `mcp/server.mjs` to a zero-`lib`-import CLI spawner with 11 core tools.
  - Convert `sidecar`, `watch`, `statusline`, and `remote-control` in `bin/agb.mjs` to `Removed.` exit-1 pointers.
- **Acceptance Criteria:**
  - [ ] `package.json` and `plugin.json` are both at version `3.0.0`, and `mcp/server.mjs` imports zero `lib/` modules.
  - [ ] `sidecars/` and all 10 retired UI/wrapper modules are deleted; `agb sidecar|watch|statusline|remote-control` exit `1` with migration messages.
  - [ ] `cleanupLegacyStatusLineSettings()` strips legacy `agb statusline` entries without touching custom commands.

### `t-v3-w1c-build-docs-ci-sync` — Sync scripts, website IA/reference docs, and compiled bundles

- **Scope:** `scripts/**`, `website/**`, `dist/**`, `vendor/adlc/dist/**`, `test/**`
- **Rails:** `lib/lock.mjs`, `lib/gates.mjs`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `bin/hook-runner.sh`, `hooks/**`
- **Edges:** (none)
- **Objectives:**
  - Update `scripts/stage-marketplace-plugin.mjs`, `scripts/run-tests.mjs`, and `scripts/release-audit-collect.mjs`.
  - Guard optional `sidecars` scans in `website/scripts/gen-reference.mjs`, update `website/env-docs.json`, `website/scripts/ia.json`, `website/content/docs/reference/cli/removed.mdx` (`claims: [C3, C11]`), delete retired MDX pages, fix internal doc links, and run `npm --prefix website run gen`.
  - Run `npm run build` and `node scripts/update-adlc-digests.mjs --skip-registry`.
- **Acceptance Criteria:**
  - [ ] `npm run build`, `node scripts/update-adlc-digests.mjs --skip-registry`, and `node website/scripts/gen-reference.mjs --check` all exit `0`.
  - [ ] `npm --prefix website run check` and `npm --prefix website test` pass cleanly.

## Wave 3 Tickets (`feat/v3-w3-invert-kernel`)

### `t-v3-w3a-integrate-and-slim-scheduler` — Extract merge/isolation/runtime modules, add `agb integrate`, slim scheduler `< 2,000` LOC

- Extracted pure git/worktree isolation helpers and process-tree termination into `lib/git-isolation.mjs` (`1,904` lines).
- Extracted `reconcileIntegrationJournal`, `runConfiguredGatesForRepo`, and `executeTransactionalMerge` into `lib/integrate.mjs` (`952` lines) with standalone zero-`agy` `integrateTicket()` and `formatIntegrateMarkdown()`, wired as `agb integrate <ticket-id> [repo]`.
- Extracted `authorHoldoutForTicket`, `isTransientProsecutorError`, `prosecuteBranch`, `executePostGuardAutofix`, and `runConsensusFixPipeline` into `lib/scheduler-runtime.mjs` (`668` lines).
- Slimmed `lib/scheduler.mjs` from `5,030` lines down to `1,965` lines while re-exporting all legacy symbols and keeping its single builder `runAgy({...})` call intact.
- Preserved synchronous `mergedShas` registration via `onBaseRefAdvanced` before any post-advance `await`, and added `verifyWorktreeHooksPath` (`false` in standalone `integrateTicket`, `true` in `runPlan`).

### `t-v3-w3b-direct-llm-and-workflow-invert` — Direct HTTPS LLM fallback, `workflow-emit` top-level `await`, inverted `/agb`

- Added zero-dependency `lib/direct-llm.mjs` (Node 22 `fetch`) supporting Gemini (`GEMINI_API_KEY`) and Anthropic (`ANTHROPIC_API_KEY`) with `sanitizeGeminiSchema`, `validateJsonSchema`, token telemetry, secret scrubbing (`AIza*`, `sk-ant-*`), and `validateDecisionUrl` pinning.
- Wired `lib/direct-llm.mjs` into `lib/prosecute.mjs` (1 `runAgy` site), `lib/review.mjs` (3 `runAgy` sites), and `lib/handoff.mjs` while keeping every `runAgy({...})` object literal intact for `test/agy-worker-env.test.mjs`.
- Updated `lib/workflow-emit.mjs` with `topLevelAwait`, `auto_integrate` (calling `agb integrate`), active event-loop guard on `execute_workflow()`, and `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT` syntax validation; added `--workflow-harness` to `agb plan`.
- Inverted `commands/agb.md` and `skills/agb/SKILL.md` to center native `/swarm`, Cloud VMs, `/run-workflow`, `agb gate-ticket`, `agb integrate`, and direct HTTPS fallback alongside headless `agb run`.

### `t-v3-w3c-docs-bundles-audit-sync` — Sync release-audit, CLI docs, env-docs, and compiled bundles

- Updated `scripts/release-audit-collect.mjs` (`surface:scheduler`, `surface:adlc-gates`, `COMMAND_UNITS.integrate`).
- Documented `AGB_DIRECT_LLM`, `AGB_DIRECT_LLM_URL`, `AGB_DIRECT_GEMINI_MODEL`, and `AGB_DIRECT_ANTHROPIC_MODEL` in `website/env-docs.json` and updated `GEMINI_API_KEY`.
- Added `website/content/docs/reference/cli/integrate.mdx` and registered `integrate` in `website/scripts/ia.json` and `website/content/docs/reference/cli/meta.json`.
- Regenerated website reference docs, skill mirrors, `dist/` bundles, and `vendor/adlc/dist/` digests.

