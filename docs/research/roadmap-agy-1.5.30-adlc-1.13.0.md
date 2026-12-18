# Roadmap: antigravity-booster adaptation to agy 1.5.30 & ADLC 1.13.0

Delta audit since [roadmap-agy-1.5.25-adlc-1.13.0](roadmap-agy-1.5.25-adlc-1.13.0.md) and post-PR `#225` (`5e2b6e6`). Produced by `/modernize` on 2026-12-18.

Claims marked `[changelog]` come from `https://antigravity.google/api/releases.json`, `https://antigravity.google/docs/changelog.md` (`agy` `1.5.26`–`1.5.30`, Antigravity App `2.39.0`–`2.42.0`), and `https://antigravity.google/docs/models.md`. Claims marked `[registry]` come from `npm view` against the npm registry. Claims marked `[static]` were verified directly against the local repository (`5e2b6e6`). Note: this remote devbox has no live `agy` binary installed, so runtime behavior is validated via the offline test fixtures (`test/fixtures/fake-agy`, `test/fixtures/fake-agy-acp`) and marked `[static]` rather than `[probed]`.

---

## 1. Upstream Delta & Static Audit Findings

### agy CLI (`1.5.25` -> `1.5.30`) & Antigravity App (`2.38.0` -> `2.42.0`)
- Latest published Antigravity CLI is **1.5.30** (2026-12-12) and Antigravity App is **2.42.0** (2026-12-17) `[changelog]`.
- **Model catalog (`https://antigravity.google/docs/models.md`) `[changelog]` + `[static]`:**
  - Consumer/Pro/Ultra catalog remains **19** `ALL_MODELS` (`gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `claude-sonnet-5-5-{low,medium,high}`, `claude-opus-5-5-{low,medium,high}`). Zero missing or newly retired slugs in `lib/models.mjs` `[static]`.
  - Note for future evaluation: Antigravity App `2.42.0` updated the Marketplace Gemini API plugin with `Gemini Decision 2`; `lib/decision-engine.mjs` remains on `gemini-decision-1` pending live API verification.
- **High-impact CLI changes (`1.5.26`–`1.5.30`) relevant to `agb` `[changelog]`:**
  - **`1.5.30` — `PreToolUse` `{}` PASS fix & `agy acp` `settings.json` permissions fix:** Fixed `PreToolUse` hooks exiting `0` with JSON omitting `decision` (e.g. `{}`) denying the tool call instead of defaulting to allow with normal permission checks (directly protects `hooks/pre-tool-use.mjs`, which emits `{}` on PASS); fixed `agy acp` ignoring saved `permissions` rules (`allow`/`deny`/`ask`) in `settings.json` and isolated per-field decoding.
  - **`1.5.30` — Auto-compaction-aligned `statusLine` context percentage & POSIX shell env hardening:** Aligned `context_window.used_percentage`/`remaining_percentage` in custom `statusLine` JSON payloads with the active auto-compaction ceiling (`AGY_CLI_AUTO_COMPACT_OVERRIDE`, while `context_window_size` stays raw capacity); hardened POSIX shell permission prefix matching for env-hijacking vars (`PATH`, `HOME`, `LD_*`, `DYLD_*`, `BASH_ENV`, `GIT_CONFIG*`, `GIT_SSH_COMMAND`, `GIT_EXTERNAL_DIFF`, `NODE_OPTIONS`, `PYTHONPATH`, `LESSOPEN`); fixed `agy usage` empty text output on shared-pool plans with informational-only groups; enabled live default-config fetching for `AGY_ADC_AUTH` sessions.
  - **`1.5.29` — `mcp_config.json` `0600` & `--json-schema` `$ref` hardening:** Writes `mcp_config.json` with `0600` (already matched by `lib/agy.mjs` `stageFilteredMcpConfig` `[static]`); blocks external `file://`/remote `$ref` and `$schema` loads (all schemas in `lib/schemas.mjs` use embedded draft-07 `$schema` with zero external `$ref` `[static]`); fixed headless `-p` streaming `<thought>` tag leaks and symlink-loop `deny`/`ask` bypasses.
  - **`1.5.28` — `agy login`/`agy logout`, `NON_RETRYABLE_QUOTA_EXCEEDED`, `usageIndicators`, `statusLine` approval metadata, `agy acp` startup isolation & `agy plugin validate` dot-path check:**
    - Added top-level `agy login` (`--status`, `--no-browser`) and `agy logout` subcommands.
    - Fixed `NON_RETRYABLE_QUOTA_EXCEEDED` responses being retried as transient rate limits instead of failing immediately.
    - Fixed `agy usage` and `statusLine` JSON omitting `remaining_fraction`/`remaining_amount` when absent (instead of emitting `0`).
    - Fixed custom `statusLine` and window `title` JSON payloads to include `tool_confirmation_pending: true` when child approvals (subagents, `/swarm`, `run_workflow`) are queued, `"waiting"` in `subagents[].status`, and live `conversation_title`.
    - Added `usageIndicators` setting in `settings.json` (`"off"` or subset of `["context", "quota", "reset"]`) and OSC 9;4 progress bars (`AGY_CLI_OSC94=on|off`); removed `/codesearch` (`0` references in booster `[static]`).
    - Fixed `agy acp` auto-resuming unrelated interrupted conversations on startup; fixed `force_ask` offering session/global "always allow" choices; added `agy plugin validate` warnings for plugin components or hook scripts under dot-prefixed (`.`) or `__pycache__` paths (`0` hits in staged booster bundle `[static]`).
  - **`1.5.27` — `PreToolUse` enforcement on tools without static resources & atomic OAuth token storage:** Fixed `PreToolUse` hooks returning `ask`/`force_ask`/`deny_unless_prior_grant`/`deny` being silently allowed on tools without static permission resources; fixed concurrent file-backed OAuth credential writes leaving 0-byte token files; fixed `>64` step conversation `tool call id ... not found in map` crashes.
  - **`1.5.26` — Single-process ACP HTTP MCP, lazy MCP loading & 5-min model stream idle timeout:** Added `mcpCapabilities.http` and lazy MCP tool loading in single-process `agy acp`; fixed ACP JSON-RPC EOF without trailing newline; restored 5-min model stream idle timeout; atomic `transcript.jsonl` rollback on full disk.

### ADLC (`1.13.0` -> `1.13.0`, no upstream bump)
- All 10 `@adlc/*` packages (`1.13.0`) and `@adlc/antigravity` (`1.7.0`) match the latest npm registry releases `[registry]`, `package.json`, `package-lock.json`, and `vendor/cache/adlc-antigravity-1.7.0.tgz` `[static]`.

### Booster Static Audit Findings `[static]`
1. **`lib/agy.mjs` (`RATE_LIMIT_MSG_RE`, `detectRateLimit`, `DANGEROUS_RUNTIME_ENV_VARS`):**
   - `RATE_LIMIT_MSG_RE` matches `quota exceeded` (with space) and misses `NON_RETRYABLE_QUOTA_EXCEEDED` (underscores), and `detectRateLimit()` does not check `lastAgyErr.status === 'NON_RETRYABLE_QUOTA_EXCEEDED'`.
   - `DANGEROUS_RUNTIME_ENV_VARS` can explicitly include `GIT_SSH_COMMAND`, `GIT_EXTERNAL_DIFF`, and `LESSOPEN` for defense-in-depth parity with `agy 1.5.30` POSIX shell hardening (in addition to `ENV_ALLOWLIST`).
2. **`lib/pools.mjs` (`poolsFromAgyEnvelope`):**
   - When a bucket omits `remaining_fraction` (`undefined`/`null`, per `agy 1.5.28`), `poolsFromAgyEnvelope` throws `invalid_quota_percentage` (`Invalid remaining_fraction ...: undefined`). Failing closed with `kind: 'quota_unavailable'` and a clear unavailable-quota message distinguishes absent upstream metrics from malformed numbers.
3. **`lib/cli-statusline.mjs` (`renderCliStatusLine`, `renderCliWindowTitle`):**
   - Does not yet surface `tool_confirmation_pending === true` (or waiting subagents `subagents[].status === 'waiting'`) introduced in `agy 1.5.28`.
4. **`lib/doctor.mjs`, `lib/doctor-settings.mjs`, `lib/ndjson-worker.mjs`, `test/fixtures/fake-agy`, `test/plugin-layout.test.mjs`:**
   - Raising both `MIN_AGY_VERSION` and `RECOMMENDED_AGY_VERSION` to `'1.5.30'` (owner-approved 2026-12-18) hard-enforces `1.5.27`'s `PreToolUse` enforcement fix, `1.5.28`'s `agy acp` startup-isolation + `force_ask` fixes, and `1.5.30`'s `PreToolUse` `{}` PASS + `agy acp` `settings.json` permission fixes.
   - `lib/doctor-settings.mjs` should validate `usageIndicators` (`settings.json`) when present (`'off'`, `false`, or array of `'context' | 'quota' | 'reset'`).
   - `test/fixtures/fake-agy` and `test/plugin-layout.test.mjs` should mirror `agy 1.5.28` `agy login --status` / `agy logout` and `agy plugin validate --strict --json` dot-prefixed / `__pycache__` bundle path checks.
5. **Codeweight & Ticket Hygiene:**
   - `lib/` totals **64 `.mjs` modules, 47,867 lines (1,746.9 KB)** `[static]`.
   - 9 completed `1.5.25` tickets from PR `#224` were archived via `adlc ticket archive` so `.adlc/tickets/` reflects only active work.

---

## 2. Subsystem Delta Matrix

| Pillar | Existing (`agy 1.5.25` / `ADLC 1.13.0`) | Delta / Action (`agy 1.5.30` / `ADLC 1.13.0`) |
| :--- | :--- | :--- |
| **1. Model Catalog & Dual-Pool Quota Routing** | 19 `ALL_MODELS`; `RATE_LIMIT_MSG_RE` misses `NON_RETRYABLE_QUOTA_EXCEEDED`; missing `remaining_fraction` throws `invalid_quota_percentage`. | Keep 19 `ALL_MODELS`; classify `NON_RETRYABLE_QUOTA_EXCEEDED` as rate-limited in `lib/agy.mjs`; fail closed with `quota_unavailable` when `remaining_fraction` is omitted in `lib/pools.mjs`. |
| **2. Subprocess Protocol & Structured Output** | `lib/schemas.mjs` uses embedded draft-07 `$schema`; `lib/cli-statusline.mjs` ignores `tool_confirmation_pending` and waiting subagents. | Surface `⏳ASK` / `⏳` indicator in `lib/cli-statusline.mjs` when `tool_confirmation_pending === true` or any subagent is `waiting`; keep draft-07 schemas compliant with `1.5.29` `$ref` rules. |
| **3. Execution Timeouts & Watchdog Controls** | `MIN_AGY_VERSION = '1.5.25'`, `RECOMMENDED_AGY_VERSION = '1.5.25'`, `ndjson-worker` default `'1.5.25'`. | Raise `MIN_AGY_VERSION` & `RECOMMENDED_AGY_VERSION` to `'1.5.30'` (`lib/doctor.mjs`) and default `agyVersion = '1.5.30'` (`lib/ndjson-worker.mjs`). |
| **4. ADLC Deep Integration & Binary Authority** | `@adlc/*` `1.13.0`, `@adlc/antigravity` `1.7.0`; 9 stale completed `1.5.25` shards in `.adlc/tickets/`. | `@adlc/*` current (`0` version bump); archive 9 completed `1.5.25` shards; validate `usageIndicators` in `lib/doctor-settings.mjs`. |
| **5. Platform Sandboxing & Policy Guard** | `mcp_config.json` written `0o600`; `DANGEROUS_RUNTIME_ENV_VARS` omits `GIT_SSH_COMMAND`/`GIT_EXTERNAL_DIFF`/`LESSOPEN`; `fake-agy` omits `1.5.28` dot-path/`__pycache__` plugin checks. | Add `GIT_SSH_COMMAND`, `GIT_EXTERNAL_DIFF`, `LESSOPEN` to `DANGEROUS_RUNTIME_ENV_VARS`; mirror `agy 1.5.28` `login --status`, `logout`, and dot-path/`__pycache__` `plugin validate` checks in `fake-agy` + `test/plugin-layout.test.mjs`. |
| **6. Deprecation & Codeweight Pruning** | `lib/` at 47,867 LOC / 1,746.9 KB; `0` `/codesearch` references; `test/modernize-skill.test.mjs` targets `1.5.25`. | Zero dead-code shims added; advance `test/modernize-skill.test.mjs`, `evals/`, docs, and bundles to `1.5.30`. |

---

## 3. Design Decisions

1. **Bleeding-edge `MIN_AGY_VERSION = RECOMMENDED_AGY_VERSION = '1.5.30'` (owner-approved 2026-12-18).**
   - Hard-enforces `1.5.27`'s `PreToolUse` enforcement on tools without static resources, `1.5.28`'s `agy acp` background-resume isolation and `force_ask` one-time enforcement, and `1.5.30`'s `PreToolUse` `{}` PASS fix + `agy acp` `settings.json` permission enforcement.
2. **Fail-closed absent-quota classification (`quota_unavailable`) in `lib/pools.mjs`.**
   - Preserves fail-closed safety when `agy usage --output-format json` omits `remaining_fraction` (`1.5.28`), while surfacing a clear `quota_unavailable` error kind instead of `invalid_quota_percentage`.
3. **Provenance boundary.**
   - Every ticket `scope`, `rails`, and `gate` command is derived from static repository inspection and explicitly approved by the repository owner. Standing rails (`lib/lock.mjs`, `lib/gates.mjs`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`, `bin/hook-runner.sh`, `hooks/**`) remain frozen across all tickets.

---

## 4. Verification Gates
- `npm test` (full offline test suite).
- `npm run build && git diff --exit-code dist/ vendor/adlc/dist/`.
- `npm run skills:check`.
- `adlc ticket doctor` & `adlc rails-guard --base main --rails lib/lock.mjs --rails lib/gates.mjs --rails "vendor/cache/**" --rails scripts/rails-guard-ci.mjs --rails bin/hook-runner.sh --rails "hooks/**"`.
- `adlc hollow-test --test-cmd "npm test" --base main` on modified `lib/` files.
- `cd website && npm run check && npm run lint:links && npm test && npm run build && npm run check:site`.
- Adversarial multi-lens diff audit + `adlc gate-manifest record`.

---

## 5. Implementation Ticket DAG

Edge convention: `{ "to": X }` on ticket A means A completes before X starts.

1. **Wave 1:** `t-runtime-classifier-statusline-1-5-30` (`lib/agy.mjs`, `lib/pools.mjs`, `lib/cli-statusline.mjs`, `test/agy-1-5-9-print.test.mjs`, `test/pools.test.mjs`, `test/cli-statusline.test.mjs`)
2. **Wave 2:** `t-doctor-floor-plugin-validate-1-5-30` (`lib/doctor.mjs`, `lib/doctor-settings.mjs`, `lib/ndjson-worker.mjs`, `test/fixtures/fake-agy`, `test/doctor.test.mjs`, `test/doctor-settings.test.mjs`, `test/ndjson-worker.test.mjs`, `test/orchestrator-routing.test.mjs`, `test/plugin-layout.test.mjs`, `test/modernize-skill.test.mjs`, `evals/v13-enhancements-bench.mjs`, `evals/runner.mjs`)
3. **Wave 3:** `t-docs-bundles-1-5-30` (`README.md`, `USAGE.md`, `website/content/docs/**`, `website/env-docs.json`, `website/generated/**`, `dist/**`, `vendor/adlc/dist/**`)

### Canonical Machine-Readable Ticket Plan

```json
{
  "repo": "/home/antigravity/voodootikigod/antigravity-booster",
  "base": "feat/modernize-agy-1.5.30",
  "concurrencyCap": 2,
  "disableOrchestrator": true,
  "allowBreakingTestMigration": true,
  "gate": {
    "test": "npm test"
  },
  "tickets": [
    {
      "id": "t-runtime-classifier-statusline-1-5-30",
      "title": "Classify NON_RETRYABLE_QUOTA_EXCEEDED, harden env denylist, handle omitted remaining_fraction, and surface tool_confirmation_pending in statusLine",
      "body": "Adapt runtime classification, quota envelope parsing, and CLI statusLine rendering for agy 1.5.28–1.5.30:\n1. In `lib/agy.mjs`: extend `RATE_LIMIT_MSG_RE` to match `NON_RETRYABLE_QUOTA_EXCEEDED` (and `quota[ _-]exceeded`) and update `detectRateLimit()` to return `true` when `lastAgyErr.status === 'NON_RETRYABLE_QUOTA_EXCEEDED'`. Add `'GIT_SSH_COMMAND'`, `'GIT_EXTERNAL_DIFF'`, and `'LESSOPEN'` to `DANGEROUS_RUNTIME_ENV_VARS`.\n2. In `lib/pools.mjs`: in `poolsFromAgyEnvelope()`, when `matches[0].remaining_fraction === undefined || matches[0].remaining_fraction === null`, throw `quotaParseFailure(..., 'quota_unavailable')` instead of `invalid_quota_percentage` so omitted upstream quota metrics (`agy >= 1.5.28`) fail closed with an explicit unavailable diagnostic.\n3. In `lib/cli-statusline.mjs`: inspect `validPayload?.tool_confirmation_pending === true` and `Array.isArray(validPayload?.subagents) && validPayload.subagents.some((s) => s?.status === 'waiting')`; when active, append an attention segment (`\\x1b[93m\\x1b[1m⏳ASK\\x1b[0m`) in `renderCliStatusLine()` and prefix/mark `renderCliWindowTitle()` with `⏳ ` (leaving existing output unchanged when false or absent).\n4. Add targeted unit tests in `test/agy-1-5-9-print.test.mjs`, `test/pools.test.mjs`, and `test/cli-statusline.test.mjs` covering all new branches.",
      "scope": [
        "lib/agy.mjs",
        "lib/pools.mjs",
        "lib/cli-statusline.mjs",
        "test/agy-1-5-9-print.test.mjs",
        "test/pools.test.mjs",
        "test/cli-statusline.test.mjs"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs",
        "bin/hook-runner.sh",
        "hooks/**"
      ],
      "edges": [
        {
          "to": "t-docs-bundles-1-5-30"
        }
      ],
      "tier": "mid",
      "pool_hint": "gemini"
    },
    {
      "id": "t-doctor-floor-plugin-validate-1-5-30",
      "title": "Raise agy floor to 1.5.30, validate usageIndicators, and mirror agy 1.5.28 login/plugin-validate checks",
      "body": "Raise the agy version floor and add agy 1.5.28–1.5.30 doctor and fixture parity:\n1. In `lib/doctor.mjs`: raise `MIN_AGY_VERSION` and `RECOMMENDED_AGY_VERSION` to `'1.5.30'` and update `checkAgyBinary()` fix copy to explain the `1.5.27`/`1.5.28`/`1.5.30` PreToolUse, ACP permissions, and quota fixes.\n2. In `lib/ndjson-worker.mjs`: update default `agyVersion = '1.5.30'`.\n3. In `lib/doctor-settings.mjs`: validate `parsed.usageIndicators` in `settings.json` when present (accept `'off'`, `false`, or an array of unique strings drawn from `'context' | 'quota' | 'reset'`; warn otherwise).\n4. In `test/fixtures/fake-agy`: bump default `FAKE_AGY_VERSION` to `'1.5.30'`; support `agy login --status` (exit 0 unless `FAKE_AGY_AUTH=logged-out`) and `agy logout`, listing both in `--help`; extend `plugin validate --json` to emit a warning finding if any component, hook script, or file under the staged plugin sits inside a dot-prefixed directory/file (other than `.` / `..`) or `__pycache__`.\n5. Update `test/plugin-layout.test.mjs`, `test/doctor.test.mjs`, `test/doctor-settings.test.mjs`, `test/ndjson-worker.test.mjs`, `test/orchestrator-routing.test.mjs`, `test/modernize-skill.test.mjs`, `evals/v13-enhancements-bench.mjs`, and `evals/runner.mjs` for `1.5.30`.",
      "scope": [
        "lib/doctor.mjs",
        "lib/doctor-settings.mjs",
        "lib/ndjson-worker.mjs",
        "test/fixtures/fake-agy",
        "test/doctor.test.mjs",
        "test/doctor-settings.test.mjs",
        "test/ndjson-worker.test.mjs",
        "test/orchestrator-routing.test.mjs",
        "test/plugin-layout.test.mjs",
        "test/modernize-skill.test.mjs",
        "evals/v13-enhancements-bench.mjs",
        "evals/runner.mjs"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs",
        "bin/hook-runner.sh",
        "hooks/**"
      ],
      "edges": [
        {
          "to": "t-docs-bundles-1-5-30"
        }
      ],
      "tier": "mid",
      "pool_hint": "claude-gpt"
    },
    {
      "id": "t-docs-bundles-1-5-30",
      "title": "Refresh documentation, generated reference, and dist bundles for agy 1.5.30",
      "body": "Synchronize all documentation and compiled plugin bundles with the agy 1.5.30 modernization:\n1. Update `README.md`, `USAGE.md`, and `website/content/docs/` (`getting-started/installation.mdx`, `getting-started/verify.mdx`, `reference/agy-integration.mdx`, `reference/cli/doctor.mdx`, `concepts/pools-and-tiers.mdx`) for the `agy >= 1.5.30` floor, `agy login --status`, `usageIndicators`, auto-compaction-aligned `statusLine` `context_window`, `tool_confirmation_pending`, `NON_RETRYABLE_QUOTA_EXCEEDED`, and `1.5.28` `agy plugin validate` dot-path/`__pycache__` hygiene.\n2. Run `npm run build` to rebuild `dist/` and `vendor/adlc/dist/` with zero drift.\n3. Verify `website/` checks (`npm run check`, `npm run lint:links`, `npm test`, `npm run build`, `npm run check:site`).",
      "scope": [
        "README.md",
        "USAGE.md",
        "website/content/docs/**",
        "website/env-docs.json",
        "website/generated/**",
        "dist/**",
        "vendor/adlc/dist/**"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs",
        "bin/hook-runner.sh",
        "hooks/**"
      ],
      "edges": [],
      "tier": "cheap",
      "pool_hint": "gemini"
    }
  ]
}
```
