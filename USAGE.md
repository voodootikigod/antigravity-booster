# Antigravity Booster Usage Guide

This content moved to the Getting started section on the antigravity-booster docs site.

Read it at <https://www.agybooster.com/docs/getting-started/installation>.

## 1. Quickstart & Workflow Overview
Now covered by <https://www.agybooster.com/docs/getting-started/quickstart>.

## 2. Installation & Environment Integration
Now covered by <https://www.agybooster.com/docs/getting-started/installation>.

## 3. Command Reference (`agb shape`, `agb plan`, `agb run`, `agb watch`, `agb review`, `agb sync-models`, `agb init`)
Now covered by <https://www.agybooster.com/docs/reference/cli>.

## 4. Schemas & Configuration Formats
Now covered by <https://www.agybooster.com/docs/reference/plan-schema>.

## 5. Environment Variables Reference
Now covered by <https://www.agybooster.com/docs/reference/environment> (including `AGB_DISABLE_ORCHESTRATOR=1` to opt out of `gemini-pro-orchestrator*` frontier builder routing; per-plan opt-out is also available via `"disableOrchestrator": true` in `plan.json`).

## 6. Antigravity Booster (`agb`) vs. Built-in `/boost`
Now covered by <https://www.agybooster.com/docs/concepts/agb-vs-boost>.

## 7. Saved CLI Conversation Maintenance & Quota Probing (`agy >= 1.5.30`)
Quota checks run via zero-session `agy usage --output-format json` without opening a print-mode conversation, and authentication status can be checked headlessly with `agy login --status` (or cleared via `agy logout`). Non-sandboxed `agb` probes (`agb plan`, `agb preflight`, `agb review`, prosecutor calls) record trajectories in Antigravity's CLI store alongside `agb brains`. On `agy >= 1.5.30` (`MIN_AGY_VERSION`), reclaim disk space without affecting repository state via:
- `agy conversations list` — inspect saved CLI conversation count, sizes, and backup usage.
- `agy conversations compact --yes` — deduplicate turn metadata in idle conversations (with `--undo` / `--delete-backups`).
- `agy conversations clean --older-than 14d --keep-recent 20 --yes` — prune aged trajectories and their subagents.
- Custom or plugin `agents/*.md` subagents must declare abstract `model` tiers (`inherit`, `pro`, `flash`, or `flash_lite`), never concrete model slugs (`agy plugin validate --strict`), MCP tool identifiers (`mcp_<plugin>_<server>_<tool>`) must fit within 64 characters, and staged plugin files must not sit under dot-prefixed (`.`) or `__pycache__` directories.
