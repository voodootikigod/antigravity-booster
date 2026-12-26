---
name: agb
description: v3.0 ADLC inverted-kernel router (/agb <description> [--yolo]) — native /swarm, Cloud VMs, /run-workflow, agb integrate, direct HTTPS fallback, and headless agb run
---

# /agb <description> [--yolo]

Routes natural-language feature requests or subcommands through the v3.0.0 **Subtract & Invert** ADLC workflow: Antigravity's native `/swarm`, Cloud VMs, and `/run-workflow` drive parallel building, while `antigravity-booster` (`agb`) enforces deterministic gates (`shape`, `plan`, `preflight`, `gate-ticket`, `integrate`, `handoff`, `accept`, `holdout`, `distill`), direct HTTPS prosecution/review fallback (`GEMINI_API_KEY` / `ANTHROPIC_API_KEY`), and headless `agb run` for unattended CI.

## Intent Routing Table (`Where am I? -> which agb command`)

| User Intent in `<description>` | Target Workflow | Command / MCP Tool to Execute |
| :--- | :--- | :--- |
| **Build or implement a feature end-to-end (interactive / native)** | **Inverted Factory** (`/agb-shape` -> `plan` -> `/swarm` or Cloud VMs or `/run-workflow` -> `gate-ticket` -> `integrate` -> `/code-review`) | 1. Shape & harden `specs/<slug>-spec.md` (`~/.local/bin/agb shape` + 5-lens Plan ARL + Sign-Off Gate unless `--yolo`).<br>2. Compile via `~/.local/bin/agb plan specs/<slug>-spec.md . --out plan.json [--emit-workflow workflow.py --workflow-harness] --force`.<br>3. Validate via `~/.local/bin/agb preflight plan.json`.<br>4. Build in parallel with native `/swarm`, Cloud VMs, or `/run-workflow` (isolated `.worktrees/agb-<ticket-id>`).<br>5. Verify and merge deterministically (zero `agy`) via `~/.local/bin/agb gate-ticket` and `~/.local/bin/agb integrate <ticket-id> . --worktree <dir> --base main --json` (or run headless `~/.local/bin/agb run plan.json` for CI / multi-hour unattended runs).<br>6. Verify with `npm test` and `~/.local/bin/agb review . <pre-run-base-sha> --five-lens --loop`. |
| **Integrate a completed candidate worktree transactionally (zero `agy`)** | **Integrate** | `~/.local/bin/agb integrate <ticket-id> [repo-path] [--base <ref>] [--worktree <dir>] [--test-cmd <cmd>] [--build-cmd <cmd>] [--skip-hollow] [--allow-breaking-tests] [--autocommit] [--no-manifest] [--json]` |
| **Shape a feature idea or analyze a spec DAG** | **Shape** (`/agb-shape`) | `~/.local/bin/agb shape <spec.md \| id> [repo-path] [--analyze] [--strict] [--sync-brain] [--max-ticket-scope <n>] [--json]` or `agb_shape` on `antigravity-booster_agb` |
| **Compile a spec or brain artifact into `plan.json` or a `/run-workflow` script** | **Plan** (`/agb-plan`) | `~/.local/bin/agb plan <id \| spec.md> [repo-path] [--delta <prev-plan.json>] [--out <file>] [--emit-workflow <file.py>] [--workflow-harness] [--estimate] [--prompt-only] [--json]` or `agb_plan` on `antigravity-booster_agb` (with `emitWorkflow`) |
| **Execute a headless `plan.json` DAG (CI) or run single-ticket P5/P6 handoff** | **Run / Gate-Ticket / Handoff** (`/agb-run`, `/agb-handoff`) | `~/.local/bin/agb run <plan.json> [-c <n>] [--resume] [--reset-rescue]` (`agb_run` on `antigravity-booster_agb`), `~/.local/bin/agb gate-ticket <ticket-id> [repo-path] [--base <ref>] [--json]`, or `~/.local/bin/agb handoff <ticket-id> [repo-path] [--base <ref>] [--prompt-only] [--json]` |
| **Pre-flight or validate a `plan.json` without running builders** | **Preflight / Validate** | `~/.local/bin/agb preflight <plan.json>` (`agb_preflight` on `antigravity-booster_agb`) or `~/.local/bin/agb validate <plan.json>` |
| **Review, prosecute, or audit a branch / diff or spec** (auto-falls back to direct HTTPS if `agy` cannot spawn and `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` is set; override with `AGB_DIRECT_LLM=1` / `0`) | **Review** (`/agb-review`, `/plan-review`, `/code-review`) | `~/.local/bin/agb review [repo-path] [ref] [--plan <spec.md>] [--five-lens] [--loop] [--prompt-only] [--json]` or `agb_review` on `antigravity-booster_agb` |
| **Distill recurring review/prosecution findings into learned ADLC defenses** | **Distill** | `~/.local/bin/agb distill [repo-path] [--apply] [--compile-checks] [--json]` or `agb_distill` on `antigravity-booster_agb` |
| **Rescue a failed ticket interactively or inspect P6 hunk acceptance** | **Rescue / Accept** | `~/.local/bin/agb rescue <ticket-id> [repo-path] [--continue] [--plan <plan.json>]` or `~/.local/bin/agb accept [repo-path] [--base <ref>] [--markdown <file>] [--json]` (`agb_accept` on `antigravity-booster_agb`) |
| **Manage sealed black-box holdouts** | **Holdout** | `~/.local/bin/agb holdout <list\|run\|clean> [repo-path]` (`agb_holdout` on `antigravity-booster_agb`) |
| **Check environment health or self-heal recoverable state** | **Doctor** (`/agb-doctor`) | `~/.local/bin/agb doctor [repo-path] [--fix]` or `mcp_antigravity-booster_agb_doctor` |
| **Check fleet run status** | **Status** (`/agb-status`) | `~/.local/bin/agb status [repo-path] [--compact] [--json]` (`mcp_antigravity-booster_agb_status`) |
| **Audit or sync live Antigravity model catalog** | **Sync Models** (`/agb-sync-models`) | `~/.local/bin/agb sync-models [--check] [--write]` |
| **Initialize a target repository for ADLC and agb (or Cloud / Automations)** | **Init** | `~/.local/bin/agb init [repo-path] [--cloud] [--automations] [--force]` or `agb_init` on `antigravity-booster_agb` |

## How to run it

Use your shell tool (`run_command`) to run the antigravity-booster terminal shim, passing the user's arguments through unchanged (quote each argument; never interpolate untrusted text into a larger shell string):

```sh
~/.local/bin/agb plan <id | spec.md> [repo-path] [--delta <prev-plan.json>] [--out <file>] [--emit-workflow <file.py>] [--workflow-harness] [--estimate] [--prompt-only] [--json] [--force] [--decompose] [--max-ticket-scope <n>] [--no-fast-path] [--no-coldstart] [--no-parallax] [--no-premortem]
~/.local/bin/agb shape <spec.md | id> [repo-path] [--analyze] [--strict] [--sync-brain] [--max-ticket-scope <n>] [--json]
~/.local/bin/agb gate-ticket <ticket-id> [repo-path] [--base <ref>] [--worktree <dir>] [--test-cmd <cmd>] [--build-cmd <cmd>] [--skip-hollow] [--autocommit] [--no-manifest] [--json]
~/.local/bin/agb integrate <ticket-id> [repo-path] [--base <ref>] [--worktree <dir>] [--test-cmd <cmd>] [--build-cmd <cmd>] [--skip-hollow] [--allow-breaking-tests] [--autocommit] [--no-manifest] [--json]
~/.local/bin/agb handoff <ticket-id> [repo-path] [--base <ref>] [--worktree <dir>] [--test-cmd <cmd>] [--build-cmd <cmd>] [--skip-hollow] [--autocommit] [--no-prosecute] [--prompt-only] [--require-prosecutor] [--no-manifest] [--json]
~/.local/bin/agb run <plan.json> [-c <n>] [--resume] [--reset-rescue]
~/.local/bin/agb rescue <ticket-id> [repo-path] [--continue] [--plan <plan.json>]
~/.local/bin/agb accept [repo-path] [--base <ref>] [--json] [--markdown <file>]
~/.local/bin/agb holdout <list | run | clean> [repo-path] [--ticket <id>] [--run-id <id>] [--json]
~/.local/bin/agb review [repo-path] [ref] [--plan <spec.md>] [--loop] [--five-lens] [--no-arbiter] [--prompt-only] [--json]
~/.local/bin/agb distill [repo-path] [--apply] [--compile-checks] [--json]
~/.local/bin/agb doctor [repo-path] [--fix]
~/.local/bin/agb status [repo-path] [--compact] [--json]
~/.local/bin/agb sync-models [--check] [--write] [--offline] [--json]
~/.local/bin/agb init [repo-path] [--cloud] [--automations] [--force]
~/.local/bin/agb pool drain [repo-path]
~/.local/bin/agb preflight <plan.json>
~/.local/bin/agb validate <plan.json>
~/.local/bin/agb bootstrap [--force] [--force-reinstall]
~/.local/bin/agb migrate [--rollback] [--force-rollback] [--force] [--break-lock]
```

If the `antigravity-booster_agb` MCP server is connected, you may instead invoke eager tools (`mcp_antigravity-booster_agb_status`, `mcp_antigravity-booster_agb_doctor`) or `call_mcp_tool(ServerName="antigravity-booster_agb", ToolName=...)` for `agb_shape`, `agb_plan`, `agb_distill`, `agb_run`, `agb_preflight`, `agb_review`, `agb_accept`, `agb_holdout`, or `agb_init`.

## If the shim is missing

If `~/.local/bin/agb` does not exist (the shell reports `No such file or directory` or `not found`), stop and tell the user that antigravity-booster has not been bootstrapped yet. They must run this once from a terminal, then retry `/agb`:

`/bin/sh "$HOME/.gemini/config/plugins/antigravity-booster/bin/node-launcher.sh" dist/agb.mjs bootstrap`

Do not try to locate or run the plugin's `bin/` or `dist/` files yourself.
