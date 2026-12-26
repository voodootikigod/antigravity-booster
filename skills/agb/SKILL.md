---
name: agb
description: End-to-end ADLC v3.0 inverted-kernel router (/agb <description> [--yolo]). Shapes specs (/agb-shape), compiles ticket DAGs and /run-workflow scripts (agb plan --emit-workflow --workflow-harness), verifies/merges native /swarm and Cloud VM worktrees via zero-agy agb gate-ticket and agb integrate, runs direct HTTPS fallback for prosecution/review, or dispatches headless agb run for CI.
---

# /agb <description of feature or subcommand> [--yolo]

Orchestrates the v3.0.0 **Subtract & Invert** ADLC workflow: Antigravity's native
`/swarm`, Cloud VMs, and `/run-workflow` handle interactive parallel building,
while `antigravity-booster` (`agb`) supplies deterministic gates (`shape`, `plan`,
`preflight`, `gate-ticket`, `integrate`, `handoff`, `accept`, `holdout`,
`distill`), direct HTTPS prosecution/review fallback (`GEMINI_API_KEY` /
`ANTHROPIC_API_KEY`), and optional headless `agb run` for unattended CI.

Routed subcommands: `shape`, `plan`, `preflight`, `gate-ticket`, `integrate`,
`handoff`, `run`, `rescue`, `accept`, `holdout`, `review`, `distill`, `status`,
`doctor`, `sync-models`, `init`, `bootstrap`, `migrate`, `pool`, `brains`,
`sweep`.

## Inverted Execution Paths (Pick the Right Runtime)

1.  **Native `/swarm` or Cloud VMs (Default interactive parallel build)**:
    -   Shape and compile the ticket DAG (`agb shape` -> `agb plan`).
    -   Dispatch parallel builders with native `/swarm` or Cloud VMs inside
        `.worktrees/agb-<ticket-id>` branches.
    -   Verify and merge each candidate deterministically with zero `agy` spawns:
        `~/.local/bin/agb gate-ticket <ticket-id> [repo-path] --worktree <dir> --base main --json`
        then `~/.local/bin/agb integrate <ticket-id> [repo-path] --worktree <dir> --base main --json`
        (or single-ticket `~/.local/bin/agb handoff <ticket-id>`).
2.  **In-Harness `/run-workflow` (DAG wave orchestration)**:
    -   Emit a top-level-`await` Python workflow script:
        `~/.local/bin/agb plan specs/<slug>-spec.md . --out plan.json --emit-workflow workflow.py --workflow-harness --force`
    -   Execute `workflow.py` in Antigravity `/run-workflow`; each wave calls
        `agb gate-ticket` and `agb integrate` automatically when `auto_integrate=True`.
3.  **Headless `agb run` (CI / multi-hour unattended orchestration)**:
    -   Capture `PRE_RUN_BASE_SHA=$(git rev-parse HEAD)` and execute
        `~/.local/bin/agb run plan.json [-c <n>] [--resume] [--reset-rescue]`.
    -   `agb run` delegates transactional merges to the same `lib/integrate.mjs`
        engine (`executeTransactionalMerge`) used by `agb integrate`.

## 5-Phase ADLC Pipeline

### Phase 1: Spec Shaping, DAG Pre-Analysis & Plan ARL (`/agb-shape`)

1.  **Reconnaissance & `/grill-me` Alignment**: Inspect related files, tests, and
    frozen rails (`lib/lock.mjs`, `lib/gates.mjs`). Interview one decision
    branch at a time via `/grill-me` (`ask_question`) until requirements are
    unambiguous.
2.  **Structured Spec & `agb shape`**: Author `specs/<feature-slug>-spec.md`
    (`Scope`, `Rails`, `Edges`, `Tier`, `Pool Hint`, `Objectives`, `Acceptance
    Criteria`, Mermaid `graph TD`) and run
    `~/.local/bin/agb shape specs/<feature-slug>-spec.md --analyze --json` (or
    `agb_shape` on `antigravity-booster_agb`) to verify `ok: true`.
3.  **5-Lens Plan ARL (`/plan-review --loop`)**: Review with `devils_advocate`,
    `requirements_fidelity`, `simplicity`, `evidence_strategy`, `dag_topology` +
    `arbiter` (max 3 rounds). Direct HTTPS fallback activates automatically if
    `agy` cannot spawn and `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` is set
    (override with `AGB_DIRECT_LLM=1` / disable with `AGB_DIRECT_LLM=0`).
4.  **Sign-Off Gate vs. `--yolo`**: Pause for explicit human approval after
    `SHIP` unless `--yolo` authorizes continuing through Phases 2–5.

### Phase 2: Gated Plan Compilation (`agb plan`)

```sh
~/.local/bin/agb plan specs/<feature-slug>-spec.md . --out plan.json --force
```

-   Uses the **Structured Spec Fast-Path** (0 Stage A LLM conversion calls) when
    `preAnalysis.ok === true`.
-   Pass `--delta plan.json` to preserve untouched tickets and cached
    `coldstartHashes` when revising inline review comments.
-   Pass `--emit-workflow <file.py> [--workflow-harness]` (or `emitWorkflow` via `agb_plan` on `antigravity-booster_agb`) to emit an async
    `/run-workflow` Python script (`--workflow-harness` emits top-level `await`
    with `manage_worktrees=True, auto_integrate=True`, verified via Python's
    `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT`).

### Phase 3: Preflight Validation (`agb preflight`)

```sh
~/.local/bin/agb preflight plan.json [--force-coldstart]
```

### Phase 4: Build, Verify & Transactional Merge

-   **Native `/swarm` / Cloud VM path**: run parallel builders in
    `.worktrees/agb-<ticket-id>`, verify each with `agb gate-ticket`, and land
    via `~/.local/bin/agb integrate <ticket-id> . --worktree <dir> --base main --json`
    (4-phase crash-recovery journal, Pass 1 + Pass 2, scope/rail/oracle checks,
    atomic CAS advance, quarantine on conflict/failure, worktree cleanup).
-   **Single-ticket interactive path**: `~/.local/bin/agb handoff <ticket-id>`
    runs `gate-ticket`, cross-model prosecution (falling back to direct HTTPS when
    `GEMINI_API_KEY`/`ANTHROPIC_API_KEY` is configured and `agy` is unavailable),
    and emits the P6 sign-off dossier.
-   **Headless CI path**: `PRE_RUN_BASE_SHA=$(git rev-parse HEAD)` then
    `~/.local/bin/agb run plan.json`.

### Phase 5: Final Review & Delivery

1.  Run the project's test gate (e.g. `npm test`) on `main`.
2.  Run `~/.local/bin/agb review . <pre-run-base-sha> --seams-only --plan-file plan.json`
    (when every merged commit passed per-ticket System-2 prosecution) or
    `~/.local/bin/agb review . <pre-run-base-sha> --five-lens --loop` (pass
    `--delta` + `--prior-findings` on fix rounds).
3.  Optionally run `~/.local/bin/agb distill . [--apply]` to capture recurring
    findings as learned ADLC rules in `.agents/rules/adlc-learned.md`.
4.  Report merged tickets, test output, split telemetry, and gate evidence.

## Subcommand Routing Reference

```sh
~/.local/bin/agb shape <spec.md | id> [repo-path] [--analyze] [--strict] [--sync-brain] [--max-ticket-scope <n>] [--json]
~/.local/bin/agb plan <id | spec.md> [repo-path] [--delta <prev-plan.json>] [--out <file>] [--emit-workflow <file.py>] [--workflow-harness] [--estimate] [--prompt-only] [--json] [--force] [--decompose] [--max-ticket-scope <n>] [--no-fast-path] [--no-coldstart] [--no-parallax] [--no-premortem]
~/.local/bin/agb preflight [plan.json] [--no-coldstart] [--force-coldstart]
~/.local/bin/agb gate-ticket <ticket-id> [repo-path] [--base <ref>] [--worktree <dir>] [--test-cmd <cmd>] [--build-cmd <cmd>] [--skip-hollow] [--autocommit] [--no-manifest] [--json]
~/.local/bin/agb integrate <ticket-id> [repo-path] [--base <ref>] [--worktree <dir>] [--test-cmd <cmd>] [--build-cmd <cmd>] [--skip-hollow] [--allow-breaking-tests] [--autocommit] [--no-manifest] [--json]
~/.local/bin/agb handoff <ticket-id> [repo-path] [--base <ref>] [--worktree <dir>] [--test-cmd <cmd>] [--build-cmd <cmd>] [--skip-hollow] [--autocommit] [--no-prosecute] [--prompt-only] [--require-prosecutor] [--no-manifest] [--json]
~/.local/bin/agb run <plan.json> [-c <n>] [--resume] [--reset-rescue]
~/.local/bin/agb rescue <ticket-id> [repo-path] [--continue] [--plan <plan.json>]
~/.local/bin/agb accept [repo-path] [--base <ref>] [--json] [--markdown <file>]
~/.local/bin/agb holdout <list | run | clean> [repo-path] [--ticket <id>] [--run-id <id>] [--json]
~/.local/bin/agb review [repo-path] [ref] [--plan <spec.md>] [--loop] [--five-lens] [--no-arbiter] [--prompt-only] [--thorough] [--dry-rounds <n>] [--seams-only] [--plan-file <plan.json>] [--delta <base-ref>] [--prior-findings <path>] [--no-codegraph] [--no-decision-engine]
~/.local/bin/agb distill [repo-path] [--apply] [--compile-checks] [--json]
~/.local/bin/agb status [repo-path] [--json] [--compact]
~/.local/bin/agb doctor [repo-path] [--fix]
~/.local/bin/agb sync-models [--check] [--write] [--offline] [--json]
~/.local/bin/agb init [repo-path] [--cloud] [--automations] [--force] [--with-codegraph] [--decision-provider <jev|gemini-decisions|kev>]
~/.local/bin/agb bootstrap [--force] [--force-reinstall]
~/.local/bin/agb migrate [--rollback] [--force-rollback] [--force] [--break-lock]
```

If the `antigravity-booster_agb` MCP server is connected, you may instead invoke eager tools (`mcp_antigravity-booster_agb_status`, `mcp_antigravity-booster_agb_doctor`) or `call_mcp_tool(ServerName="antigravity-booster_agb", ToolName=...)` for `agb_shape`, `agb_plan`, `agb_preflight`, `agb_run`, `agb_review`, `agb_distill`, `agb_accept`, `agb_holdout`, or `agb_init`.

## If the shim is missing

If `~/.local/bin/agb` does not exist (the shell reports `No such file or directory` or `not found`), stop and tell the user that antigravity-booster has not been bootstrapped yet. They must run this once from a terminal, then retry `/agb`:

`/bin/sh "$HOME/.gemini/config/plugins/antigravity-booster/bin/node-launcher.sh" dist/agb.mjs bootstrap`

Do not try to locate or run the plugin's `bin/` or `dist/` files yourself.
