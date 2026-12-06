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

## 7. Saved CLI Conversation Maintenance (`agy >= 1.5.22` required, `>= 1.5.25` recommended)
Non-sandboxed `agb` probes (`agb plan`, `agb preflight`, `agb review`, prosecutor calls) record trajectories in Antigravity's CLI store alongside `agb brains`. `agb` requires `agy >= 1.5.22` (`MIN_AGY_VERSION`) and recommends `>= 1.5.25` (`RECOMMENDED_AGY_VERSION`). To refresh `.agents/automations/agb-quota-resume.json` selectively without touching other templates, remove it and run `agb init --automations` (or use `agb init --automations --force` to overwrite all automation templates). Reclaim disk space without affecting repository state via:
- `agy conversations list` — inspect saved CLI conversation count, sizes, and backup usage.
- `agy conversations compact --dry-run` then `agy conversations compact --yes` — preview and deduplicate turn metadata in idle conversations; compaction retains original conversation files as backups in `~/.gemini/antigravity-cli/conversations_precompact` until `agy conversations compact --delete-backups` or `agy conversations clean` runs.
- `agy conversations clean --older-than 14d --keep-recent 20 --yes` — prune aged trajectories, backups, and their subagents.
- Custom or plugin `agents/*.md` subagents must declare abstract `model` tiers (`inherit`, `pro`, `flash`, or `flash_lite`), never concrete model slugs (`agy plugin validate --strict`).
