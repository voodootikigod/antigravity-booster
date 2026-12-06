# Roadmap: antigravity-booster adaptation to agy 1.5.25 & ADLC 1.13.0

Delta audit since [roadmap-agy-1.5.20-adlc-1.13.0](roadmap-agy-1.5.20-adlc-1.13.0.md) and post-PR `#223` (`4008eed`). Produced by `/modernize` on 2026-12-06.

Claims marked `[probed]` were verified live on this machine. Claims marked `[registry]` come from `npm view` against the npm registry. Claims marked `[changelog]` come from `agy changelog` (`1.5.21` through `1.5.25`).

---

## 1. Probed Live Facts & Upstream Delta

### agy runtime (`1.5.20` -> `1.5.25`)
- Installed `agy` is **1.5.25** `[probed]`.
- **Live model catalog (`agy models`) post-November-30 sunset `[probed]`:**
  - On 2026-12-06 (post-sunset), live `agy models` serves **20 slugs**: all **19** `ALL_MODELS` (`gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`) plus **1** compatibility alias (`gemini-pro-orchestrator-argon`) `[probed]`.
  - The 7 retired slugs (`gemini-4-argon-{low,medium,high}`, `gemini-3.8-flash-{low,medium,high}`, `gpt-oss-120b-medium`) have been removed from live `agy models` `[probed]`. `npm run sync:models:check` passes (`Total live models: 20 | Missing: 0`) `[probed]`.
- **Quota subcommand (`agy usage --json` / `--output-format json`) `[probed]`:**
  - Added in `1.5.22` `[changelog]`: checks account quota directly without starting a print-mode conversation, emitting the identical `{ conversation_id: "", status: "SUCCESS", command: { name: "usage", data: { groups: [...] } } }` envelope as `agy -p /quota --output-format json` (`Gemini Models` + `Claude and GPT models`, each with `weekly` and `5h` buckets) `[probed]`.
- **CLI flags, subcommands & headless tool surface `[probed]`:**
  - Print & session flags verified: `--output-format {text,json,stream-json}`, `--input-format {text,stream-json}`, `--json-schema`, `--sandbox`, `--print-timeout`, `--project`, `--effort {low,medium,high,xhigh,max}`, `--mode {accept-edits,auto,plan}`, `--disable-slash-commands`, `--remote-agent`, `--remote-control`, `--settings`, and `-r` / `--resume` / `--conversation` `[probed]`.
  - Subcommands verified: `acp` (`--process-per-session`), `agent`/`agents`, `changelog`, `conversations` (`list`, `clean`, `compact`), `install`, `mcp`, `mic-serve`, `models`, `plugin`/`plugins` (`validate --strict --json`), `remote-control`, `update`, and `usage` `[probed]`.
  - Headless `init.tools` (`agy -p "Reply with only PONG." --output-format stream-json --mode plan --disable-slash-commands`) emits **60 tools** — `0` added and `0` removed vs. `test/fixtures/agy-1.5.9-init-tools.json` `[probed]`.
- **Behavioral, protocol & security changes relevant to `agb` (`1.5.21`–`1.5.25`) `[changelog]` + `[probed]`:**
  - **`1.5.25` — User/workspace `PreToolUse` fail-open on execution errors:** User and workspace `PreToolUse` hooks in `hooks.json` now fail open on missing binaries, timeouts, invalid JSON, or unrecognized decisions; safety gates must exit `0` with `{"decision": "deny"}` (while explicit policy decisions remain fail-closed). Booster's `bin/hook-runner.sh` (`WAIT_TIMEOUT=9` < `15s` timeout, `trap emit_fallback EXIT HUP INT TERM`, strict single-line `{"decision":"deny"|"force_ask"|"ask"}` + `exit 0`) already satisfies this contract `[probed]`, while custom workspace/user `hooks.json` entries relying on non-zero exits now silently fail open.
  - **`1.5.25` — Rolling 5-hour usage limit error surface:** Rolling 5-hour usage limit errors are no longer retried transiently in the CLI and surface `"5-hour usage limit reached"` (and `"Organization prepaid AI credits are empty"` for exhausted org credits).
  - **`1.5.25` — `agy acp` `autoReview` metadata & `agy plugin validate` 64-char MCP prefix enforcement:** `agy acp` advertises `agentCapabilities._meta.antigravity.autoReview: true` in `initialize` `[probed]` and attaches `autoReview` escalation metadata to `tool_call` and `session/request_permission` messages; `agy plugin validate` enforces the 64-character and charset limit on `mcp_<plugin>_<server>_` tool prefixes (`mcp_antigravity-booster_agb_` = 28 chars, max tool = 47 chars, `0` findings `[probed]`); `CLI_GRAPHICS` was replaced by `AGY_CLI_GRAPHICS`.
  - **`1.5.24` — Non-strict mode sensitive-path protection & `-p` background-resume isolation:** Fixed `default`/`accept-edits`/`auto` modes bypassing built-in protections on `.env`, `.git`, `.vscode`, `~/.gemini`, user `Ask` rules, and `force_ask` hooks; fixed `-p` print-mode launches auto-resuming unrelated interrupted conversations in the background; fixed `--remote-agent` model rejection messages (`"<model> isn't available for remote conversations yet"`).
  - **`1.5.23` — ACP `session/fork`, `-32002` unknown-session code, Agent Plugins 1.1.0 & rule `description` frontmatter:** `agy acp` advertises `sessionCapabilities.fork` `[probed]` and returns JSON-RPC `-32002` (instead of `-32602`) on unknown `sessionId`; `AGENTS.md` / rule files read YAML frontmatter `description` (or `summary`) under rule-budget pointer truncation.
  - **`1.5.22` — `agy usage`, atomic multi-edit `edit_file`, Orchestrator `run_workflow` & `--print-timeout` error preservation:** Added `agy usage --json`; `edit_file` applies `Edits: [{ Target, Replacement }]` atomically; fixed `--print-timeout` `result.error` clobbering; fixed `hooks.json` omitting `rootConversationId` and `PostToolUse.result`; fixed `run_workflow` child agents deadlocking inside Orchestrator sessions.
  - **`1.5.21` — `PostToolUse` `overwriteResult` & cross-model compaction fix:** Added `overwriteResult` + `additional_context` support on `PostToolUse` hooks; fixed false `symlink loop detected` across symlinked ancestors; fixed `HTTP 400 Invalid signature in thinking block` after mid-conversation Gemini/Claude switches; capped decoded images at 32,768 px/axis.

### ADLC (`1.13.0` -> `1.13.0`, no upstream bump)
- `@adlc/cli` (`1.13.0`), `@adlc/core` (`1.13.0`), and `@adlc/antigravity` (`1.7.0`) match the latest npm registry releases `[registry]`, `package.json`, `package-lock.json`, and `vendor/cache/adlc-antigravity-1.7.0.tgz` `[probed]`.

### Booster impact (live & static audit findings) `[probed]`
1. **[P0 / Live Runtime Bug] `AcpReviewPool` wire-protocol mismatches against live `agy acp 1.5.25` (`lib/acp-pool.mjs`) `[probed]`:**
   - **Silent empty output (`output: ""`):** Live `agy acp 1.5.25` streams model text via `session/update` notifications (`params.update.sessionUpdate === "agent_message_chunk"` -> `params.update.content.text`) and returns `{ stopReason: "end_turn", usage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } }` in the `session/prompt` response `[probed]`. `AcpWorker` dropped all `session/update` notifications and returned `{ ok: true, output: "" }`.
   - **`Unknown config option: effort` failure:** Live `agy acp 1.5.25` exposes `configId: "thought_level"` (`low | medium | high | xhigh`) and `configId: "mode"` (`default | accept-edits | plan`), rejecting `configId: "effort"` with `-32602 Unknown config option: effort` `[probed]` and ignoring `mode: "readonly"` on `session/new`.
   - **Bidirectional JSON-RPC ID collision & cross-lens context pollution:** `AcpWorker` matched `this.pending.has(msg.id)` without checking `msg.method === undefined`, letting server->client requests (`session/request_permission` with `1.5.25` `autoReview` metadata) collide with client request IDs (`1, 2, 3...`) or hang `120s`, and reused a single `sessionId` across sequential prompts instead of opening an isolated `session/new` (and `session/close`) per prompt.
2. **[P1 / Quota Failover Bug] `1.5.25` `"5-hour usage limit reached"` & remote-agent model errors miss `classifyAgyOutcome()` (`lib/agy.mjs`):**
   - `RATE_LIMIT_MSG_RE` (`lib/agy.mjs:323`) missed `"5-hour usage limit reached"` and `"Organization prepaid AI credits are empty"`, returning `rateLimited: false` and burning a build strike instead of triggering cross-pool failover / cooldown.
   - `MODEL_UNAVAILABLE_MSG_RE` (`lib/agy.mjs:321`) missed `"<model> isn't available for remote conversations yet"`.
3. **[P2 / Bleeding-Edge `1.5.25` Floor, Zero-Session Quota Probing & Hook Hygiene]:**
   - Raising both `MIN_AGY_VERSION` and `RECOMMENDED_AGY_VERSION` to `'1.5.25'` hard-enforces `1.5.24`'s sensitive-path guardrail & `-p` auto-resume fixes and lets `probeQuota()` (`lib/pools.mjs:1623`) call `agy usage --output-format json` directly with zero legacy `-p /quota` fallback branch.
   - `checkCliSettings` (`lib/doctor-settings.mjs`) does not yet warn on custom user/workspace `hooks.json` `PreToolUse` hooks that rely on non-zero exits or excessive timeouts (which silently fail open on `agy >= 1.5.25`).
   - `lib/` totals **64 `.mjs` modules, 47,515 lines (1,734.7 KB)** with **0 dead-code pruning candidates** flagged by Stage 2 `[probed]`.

---

## 2. Subsystem Delta Matrix

| Pillar | Existing (`agy 1.5.17` floor / `1.5.20` rec / `ADLC 1.13.0`) | Delta / Action (`agy 1.5.25` floor & rec / `ADLC 1.13.0`) |
| :--- | :--- | :--- |
| **1. Model Catalog & Dual-Pool Quota Routing** | 19 `ALL_MODELS` + alias/retired maps; `probeQuota` spawns `agy -p /quota --output-format json`; `RATE_LIMIT_MSG_RE` misses `usage limit reached`. | Keep 19-slug `ALL_MODELS` (`20` live post-sunset slugs, `0` missing `[probed]`); switch `probeQuota` directly to zero-session `agy usage --output-format json`; extend `RATE_LIMIT_MSG_RE` (`5-hour`/`weekly usage limit reached`, prepaid credits empty) and `MODEL_UNAVAILABLE_MSG_RE` (remote-agent model unavailability). |
| **2. Subprocess Protocol & Structured Output** | `AcpWorker` drops `session/update` notifications, sends `configId: 'effort'`, reuses one `sessionId`, and conflates server requests with client responses. | Accumulate `session/update` `agent_message_chunk` text + `res.usage`; send `configId: 'thought_level'` (`max -> xhigh`) and `configId: 'mode', value: 'plan'`; auto-cancel `session/request_permission` without `this.pending` ID collision; isolate each prompt via fresh `session/new` (+ `session/close` when advertised). |
| **3. Execution Timeouts & Watchdog Controls** | `MIN_AGY_VERSION = '1.5.17'`, `RECOMMENDED_AGY_VERSION = '1.5.20'`, `ndjson-worker` default `1.5.17`. | Raise `MIN_AGY_VERSION` and `RECOMMENDED_AGY_VERSION` to `'1.5.25'` (`lib/doctor.mjs`) and default `agyVersion = '1.5.25'` (`lib/ndjson-worker.mjs`), guaranteeing `1.5.22` `--print-timeout` error fidelity and `1.5.24` `-p` background-resume isolation. |
| **4. ADLC Deep Integration & Binary Authority** | `@adlc/*` `1.13.0`, `@adlc/antigravity` `1.7.0`. | Current with npm registry (`1.13.0` / `1.7.0`). Add `1.5.23` `description` frontmatter to distilled `.agents/rules/adlc-learned.md` (`lib/distill.mjs`). |
| **5. Platform Sandboxing & Policy Guard** | 60-tool `PreToolUse` policy guard via `bin/hook-runner.sh` (`exit 0` + `{"decision":"deny"}`). | Add `edit_file({ Path, Edits })` (`1.5.22`) regression coverage; add `checkHooksConfig` (`lib/doctor-settings.mjs`) warning on unsafe custom `hooks.json` `PreToolUse` hooks that would fail open under `1.5.25`; enforce 64-char `mcp_<plugin>_<server>_<tool>` limit in `fake-agy` and `test/plugin-layout.test.mjs`. |
| **6. Deprecation & Codeweight Pruning** | `lib/` at 47,515 LOC / 1,734.7 KB; `-p /quota` print-mode invocation; `test/modernize-skill.test.mjs` targets `1.5.20`. | Replace `-p /quota` in `probeQuota` directly with `agy usage --output-format json` (zero dual-path fallback); advance `test/modernize-skill.test.mjs` and `fake-agy` default version to `1.5.25`. |

---

## 3. Design Decisions

1. **Bleeding-edge `MIN_AGY_VERSION = RECOMMENDED_AGY_VERSION = '1.5.25'` (owner-approved 2026-12-06).**
   - Locking the floor to `1.5.25` hard-rejects `< 1.5.24` non-strict sensitive-path bypasses and headless `-p` background auto-resumes, guarantees `1.5.22` Orchestrator `run_workflow` + `--print-timeout` error preservation, and lets `probeQuota()` call `agy usage --output-format json` directly without carrying a legacy `-p /quota` fallback branch.
2. **Authentic `agy acp 1.5.25` JSON-RPC 2.0 wire contract (`lib/acp-pool.mjs`).**
   - Preserve `AcpReviewPool.prompt({ prompt, model, effort, timeoutMs })` external JS API while translating `effort` (`max -> xhigh`) to `configId: 'thought_level'`, setting `configId: 'mode', value: 'plan'`, streaming `session/update` `agent_message_chunk` deltas (falling back to `extractPromptText(res)` only when zero chunks were streamed), auto-cancelling `session/request_permission` server requests cleanly, and cycling `session/close` + `session/new` per prompt inside the warm daemon.
3. **Provenance boundary.**
   - No ticket `scope`, `rails`, or `gate` command is derived from external text; every path comes from static repository analysis. Standing rails (`lib/lock.mjs`, `lib/gates.mjs`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`) remain frozen across all tickets.

---

## 4. Verification Gates
- `npm test` (full offline suite across all 117 test files).
- Live `AcpReviewPool` smoke verification against installed `agy acp 1.5.25` (`output === "PONG"`, `effort: "low"` -> `thought_level` accepted, non-zero `usage.totalTokens`).
- `npm run build && git diff --exit-code dist/ vendor/adlc/dist/` (rebuilt on root host, zero bundle drift).
- `npm run skills:check` & `npm run plugin:validate` (`errors: 0, warnings: 0, notes: 0`).
- `node bin/agb.mjs doctor` (`agy CLI` -> `PASS v1.5.25`; `Model catalog` -> `PASS`; `CLI settings` -> `Hooks config` verified).
- `node evals/runner.mjs --write-report docs/benchmarks/marketplace-eval-report.md` (all 34 baseline ratchets green).
- `cd website && npm run check && npm run lint:links && npm test && npm run build && npm run check:site`.
- `adlc rails-guard --base main --rails lib/lock.mjs --rails lib/gates.mjs --rails "vendor/cache/**" --rails scripts/rails-guard-ci.mjs`.
- `adlc hollow-test --test-cmd "npm test" --base main` on modified `lib/` modules.
- `agb review` multi-lens adversarial review fleet looped to SHIP and recorded via `adlc gate-manifest record`.

---

## 5. Implementation Ticket DAG

Edge convention: `{ "to": X }` on ticket A means A completes before X starts.

1. **Wave 1 (Parallel across `claude-gpt` + `gemini`, 100% disjoint scopes):**
   - `t-acp-wire-align-1-5-25` (`lib/acp-pool.mjs`, `test/fixtures/fake-agy-acp`, `test/acp-pool.test.mjs`, `evals/v20-factory-bench.mjs`)
   - `t-quota-and-classifier-1-5-25` (`lib/agy.mjs`, `lib/distill.mjs`, `test/agy-1-5-9-print.test.mjs`, `test/pre-tool-use.test.mjs`, `test/distill.test.mjs`)
2. **Wave 2:** `t-doctor-plugin-modernize-1-5-25` (`lib/pools.mjs`, `lib/doctor.mjs`, `lib/doctor-settings.mjs`, `lib/ndjson-worker.mjs`, `test/fixtures/fake-agy`, `test/pools.test.mjs`, `test/cli-nextgen.test.mjs`, `test/git-sandbox-candidate-isolation.test.mjs`, `test/handoff-and-plan-delta.test.mjs`, `test/scheduler-consensus-fix.test.mjs`, `test/scheduler.test.mjs`, `test/doctor.test.mjs`, `test/doctor-settings.test.mjs`, `test/ndjson-worker.test.mjs`, `test/orchestrator-routing.test.mjs`, `test/plugin-layout.test.mjs`, `test/modernize-skill.test.mjs`, `evals/v13-enhancements-bench.mjs`, `evals/runner.mjs`)
3. **Wave 3:** `t-docs-refresh-1-5-25` (`USAGE.md`, `website/content/docs/**`, `website/env-docs.json`, `website/generated/**`)

### Canonical Machine-Readable Ticket Plan

```json
{
  "repo": "/home/voodootikigod/Projects/voodootikigod/antigravity-booster",
  "base": "feat/modernize-agy-1.5.25",
  "concurrencyCap": 3,
  "disableOrchestrator": true,
  "gate": {
    "test": "npm test"
  },
  "tickets": [
    {
      "id": "t-acp-wire-align-1-5-25",
      "title": "Align AcpReviewPool with live agy acp 1.5.25 session/update streaming, thought_level, autoReview permission cancel, and per-prompt session isolation",
      "body": "IMPORTANT HEADLESS WORKER RULE: Inside this `bwrap` worker session, run ONLY `node --test test/acp-pool.test.mjs` to verify your work (do NOT run full `npm test`, `npm run build`, or `node -e`, and NEVER emit `TICKET-BLOCKED` when targeted tests pass — the scheduler runs full `npm test` outside `bwrap` automatically after your turn).\n\nFix the 4 live `agy acp 1.5.25` JSON-RPC 2.0 wire mismatches in `lib/acp-pool.mjs`:\n1. **JSON-RPC frame multiplexing (`lib/acp-pool.mjs`):**\n   - Treat `msg` as a response to `this.pending` ONLY when `msg.id !== undefined && msg.method === undefined && this.pending.has(msg.id)`. Attach `if (msg.error?.code !== undefined) err.code = msg.error.code;` on JSON-RPC errors.\n   - Handle notifications (`typeof msg.method === 'string' && msg.id === undefined`): when `msg.method === 'session/update'` and `this.activeTurn` is active (matching `!msg.params?.sessionId || msg.params.sessionId === this.activeTurn.sessionId`), if `msg.params?.update?.sessionUpdate === 'agent_message_chunk'` and `typeof msg.params?.update?.content?.text === 'string'`, push that text onto `this.activeTurn.chunks`.\n   - Handle server-to-client requests (`typeof msg.method === 'string' && msg.id !== undefined`): NEVER look up `msg.id` in `this.pending`. If `msg.method === 'session/request_permission'` (including `1.5.25` `autoReview` escalations), immediately write `{ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } }` to `this.child.stdin`; for any other server request method, reply `{ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unsupported client method: ' + msg.method } }`.\n2. **Per-prompt trajectory isolation (`session/new` + capability-gated `session/close`):**\n   - In `start()`, record `this.canCloseSession = Boolean(initRes?.agentCapabilities?.sessionCapabilities?.close || initRes?.agentCapabilities?.session_capabilities?.close);`, `this.autoReviewSupported = Boolean(initRes?.agentCapabilities?._meta?.antigravity?.autoReview);`, and `this.promptCount = 0;`. Pass `{ cwd: this.cwd, mcpServers: [] }` to `session/new`.\n   - In `runPrompt()`, when `this.promptCount >= 1`, open a fresh session before configuring/prompting so sequential lenses on a warm daemon never leak prior conversation history: if `this.canCloseSession && this.sessionId`, await `this.sendRequest('session/close', { sessionId: this.sessionId }, Math.min(timeoutMs, this.initTimeoutMs)).catch(() => {});`, then call `session/new` with `{ cwd: this.cwd, mcpServers: [] }`, update `this.sessionId`, and reset `this.currentModel = null; this.currentEffort = null; this.currentMode = null;`. Increment `this.promptCount += 1`.\n3. **Real `agy acp 1.5.25` config option IDs (`mode: 'plan'` and `thought_level`):**\n   - In `ensureConfig({ model, effort, timeoutMs })`: first ensure `if (this.currentMode !== 'plan') { await this.sendRequest('session/set_config_option', { sessionId: this.sessionId, configId: 'mode', value: 'plan' }, timeoutMs); this.currentMode = 'plan'; }`. For `model`, send `configId: 'model'`. For `effort`, normalize `const normEffort = effort === 'max' ? 'xhigh' : effort;` and send `configId: 'thought_level', value: normEffort` (never `configId: 'effort'`).\n4. **Streamed chunk assembly & `usage` telemetry:**\n   - Set `const turn = { sessionId: this.sessionId, chunks: [] }; this.activeTurn = turn;` around `sendRequest('session/prompt', ...)` (clearing `this.activeTurn = null` in `finally`). Compute `const streamed = turn.chunks.join(''); const output = streamed.length > 0 ? streamed : extractPromptText(res);` and return `usage: res?.usage ?? null` alongside `ok`, `output`, `stopReason`, `model`, `effort`, `workerId`, `sessionId`.\n5. **Upgrade `test/fixtures/fake-agy-acp`, `test/acp-pool.test.mjs`, & `evals/v20-factory-bench.mjs`:**\n   - In `test/fixtures/fake-agy-acp`, advertise `agentCapabilities: { sessionCapabilities: { close: {}, fork: {} }, _meta: { antigravity: { autoReview: true } } }` on `initialize`; increment session counter on `session/new`; track closed sessions on `session/close` (returning `-32002` if a closed/unknown `sessionId` is prompted); accept `model`, `thought_level`, and `mode` on `session/set_config_option` while rejecting `configId === 'effort'` with `-32602 Unknown config option: effort`; stream `session/update` `agent_message_chunk` notifications and return `{ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 10, totalTokens: 130 } }` without `result.content`; and when prompt contains `'ASK_PERM_COLLIDE'`, send a server->client `{ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: params.sessionId } }` reusing the in-flight `id` and wait for the client's `cancelled` response before emitting chunks and `result`.\n   - Update `test/acp-pool.test.mjs` to test warm single-PID reuse with distinct `sessionId`s per prompt, `thought_level` + `'max' -> 'xhigh'` + `mode: 'plan'`, multi-chunk `session/update` assembly + `usage`, colliding-ID `session/request_permission` auto-cancel, crash respawn, timeout `session/cancel`, and `AGB_ACP_POOL=0`.\n   - In `evals/v20-factory-bench.mjs` (`acp-responder.mjs`, lines 584-597), advertise `agentCapabilities: { sessionCapabilities: { close: {} }, _meta: { antigravity: { autoReview: true } } }`, read `params?.configId === 'thought_level'` into `effort` (and accept `mode`), reply `{ ok: true }` on `session/close`, and emit a `session/update` `agent_message_chunk` notification before `{ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }`.",
      "scope": [
        "lib/acp-pool.mjs",
        "test/fixtures/fake-agy-acp",
        "test/acp-pool.test.mjs",
        "evals/v20-factory-bench.mjs"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs"
      ],
      "edges": [
        { "to": "t-doctor-plugin-modernize-1-5-25" },
        { "to": "t-docs-refresh-1-5-25" }
      ],
      "tier": "frontier",
      "pool_hint": "claude-gpt"
    },
    {
      "id": "t-quota-and-classifier-1-5-25",
      "title": "Classify agy 1.5.25 5-hour usage limits & remote model errors, add atomic multi-edit policy coverage, and add rule description frontmatter",
      "body": "IMPORTANT HEADLESS WORKER RULE: Inside this `bwrap` worker session, run ONLY targeted `node --test test/agy-1-5-9-print.test.mjs test/pre-tool-use.test.mjs test/distill.test.mjs` during your turn (do NOT run full `npm test`, `npm run build`, or `node -e`, and NEVER emit `TICKET-BLOCKED` when targeted tests pass — the scheduler runs full `npm test` outside `bwrap` automatically after your turn).\n\n1. **`lib/agy.mjs` & `test/agy-1-5-9-print.test.mjs`:**\n   - Update `RATE_LIMIT_MSG_RE` (`lib/agy.mjs:323`) to match `agy 1.5.25` rolling 5-hour/weekly usage limit and exhausted prepaid AI credit errors:\n     `const RATE_LIMIT_MSG_RE = /\\b429\\b|RESOURCE_EXHAUSTED|rate[ _-]?limit(?:ed)?|quota exceeded|(?:5-hour|five-hour|weekly)?\\s*usage limit reached|prepaid AI credits are empty/i;`\n   - Update `MODEL_UNAVAILABLE_MSG_RE` (`lib/agy.mjs:321`) to also match `agy 1.5.24` remote-agent unsupported model errors:\n     `const MODEL_UNAVAILABLE_MSG_RE = /^unknown model\\b|model\\s+['\"]?[a-z0-9._-]+['\"]?\\s+not (?:found|available)|\\b[a-z0-9._-]+\\s+(?:isn't|is\\s+not)\\s+available\\s+for\\s+remote\\s+conversations\\b/i;`\n   - Add unit tests in `test/agy-1-5-9-print.test.mjs` covering `\"5-hour usage limit reached\"`, `\"Weekly usage limit reached\"`, `\"Organization prepaid AI credits are empty\"` (`rateLimited: true`), and `\"gemini-4-hydrogen-low isn't available for remote conversations yet. Choose another model and try again.\"` (`kind: 'model_unavailable'`).\n2. **`test/pre-tool-use.test.mjs` (`agy 1.5.22` atomic multi-edit `edit_file`):**\n   - Add tests verifying `evaluatePayload` passes `edit_file` with `{ Path: '<in-scope file>', Edits: [{ Target: 'const p = \"/etc/passwd\";', Replacement: 'const p = \"./ok\";' }, { Target: 'a', Replacement: 'b' }] }`, denies `edit_file` with `{ Path: '<frozen rail>', Edits: [...] }`, and denies schema-violating `edit_file` (missing `Path`/`TargetFile`) when `Edits` contains a raw rail/protected path element.\n3. **`lib/distill.mjs` & `test/distill.test.mjs` (`agy 1.5.23` rule frontmatter `description`):**\n   - In `distillRunDefenses` (`lib/distill.mjs:438`), add `'description: \"Distilled ADLC recurring review and prosecution defenses generated by agb distill\"'` beneath `'trigger: always_on'` in `.agents/rules/adlc-learned.md` frontmatter, and assert its presence in `test/distill.test.mjs`.",
      "scope": [
        "lib/agy.mjs",
        "lib/distill.mjs",
        "test/agy-1-5-9-print.test.mjs",
        "test/pre-tool-use.test.mjs",
        "test/distill.test.mjs"
      ],
      "rails": [
        "lib/lock.mjs",
        "lib/gates.mjs",
        "vendor/cache/**",
        "scripts/rails-guard-ci.mjs"
      ],
      "edges": [
        { "to": "t-doctor-plugin-modernize-1-5-25" },
        { "to": "t-docs-refresh-1-5-25" }
      ],
      "tier": "mid",
      "pool_hint": "gemini"
    },
    {
      "id": "t-doctor-plugin-modernize-1-5-25",
      "title": "Raise MIN_AGY_VERSION and RECOMMENDED_AGY_VERSION to 1.5.25, switch probeQuota to agy usage, add PreToolUse hooks.json doctor check, and enforce 64-char MCP prefix",
      "body": "IMPORTANT HEADLESS WORKER RULE: Inside this `bwrap` worker session, run ONLY targeted `node --test test/pools.test.mjs test/cli-nextgen.test.mjs test/handoff-and-plan-delta.test.mjs test/scheduler-consensus-fix.test.mjs test/doctor.test.mjs test/doctor-settings.test.mjs test/ndjson-worker.test.mjs test/orchestrator-routing.test.mjs test/plugin-layout.test.mjs test/modernize-skill.test.mjs` during your turn (do NOT run full `npm test`, `npm run build`, or `node -e`, and NEVER emit `TICKET-BLOCKED` when targeted tests pass — the scheduler runs full `npm test` outside `bwrap` automatically after your turn).\n\n1. **Switch `probeQuota()` directly to `agy usage --output-format json` (`lib/pools.mjs`, `test/fixtures/fake-agy`, & inline test wrappers):**\n   - In `probeQuota()` (`lib/pools.mjs:1623`), replace `['-p', '/quota', '--output-format', 'json']` directly with `['usage', '--output-format', 'json']`.\n   - In `test/fixtures/fake-agy`, update line 163 to `if [ \"$1\" = \"usage\" ] || { [ \"$1\" = \"-p\" ] && [ \"$2\" = \"/quota\" ]; }; then` (matching both `*\" --output-format json \"*` and `*\" --json \"*` for JSON output) and include `[ \"$1\" != \"usage\" ]` on line 285 so `usage` never blocks on stdin.\n   - Update the 6 inline `agy` wrappers in tests so they also handle `usage`:\n     - `test/cli-nextgen.test.mjs:262`: `if [ \"$arg\" = \"/quota\" ] || [ \"$arg\" = \"usage\" ]; then`\n     - `test/git-sandbox-candidate-isolation.test.mjs:796`: `'  if [ \"$arg\" = \"/quota\" ] || [ \"$arg\" = \"usage\" ] || [ \"$arg\" = \"--version\" ] || [ \"$arg\" = \"models\" ]; then',`\n     - `test/handoff-and-plan-delta.test.mjs:183`: `\"if (process.argv.includes('/quota') || process.argv[2] === 'usage') {\",`\n     - `test/scheduler-consensus-fix.test.mjs:407`: `'  if [ \"$arg\" = \"/quota\" ] || [ \"$arg\" = \"usage\" ] || [ \"$arg\" = \"--version\" ] || [ \"$arg\" = \"models\" ]; then',`\n     - `test/scheduler.test.mjs:2133`: add `args[0] === 'usage' || ` to the `if (...)` condition.\n     - `test/scheduler.test.mjs:2423`: `'if [ \"$1\" = \"usage\" ] || { [ \"$1\" = \"-p\" ] && [ \"$2\" = \"/quota\" ]; }; then',`\n   - Add a test in `test/pools.test.mjs` verifying `probeQuota` passes `['usage', '--output-format', 'json']` as argv.\n2. **Raise `MIN_AGY_VERSION` & `RECOMMENDED_AGY_VERSION` to `'1.5.25'`:**\n   - In `lib/doctor.mjs`: set `export const MIN_AGY_VERSION = '1.5.25';` and `export const RECOMMENDED_AGY_VERSION = '1.5.25';`. Update the `< MIN_AGY_VERSION` `fix` text in `checkAgyBinary` to `'Upgrade agy to >= 1.5.25 (run `agy update`) for Antigravity Booster 2.0 native guardrails, agy usage quota probing, ACP stream/autoReview parity, and 5-hour usage limit classification.'`.\n   - In `lib/ndjson-worker.mjs`: update default `agyVersion = '1.5.25'` (and update `test/ndjson-worker.test.mjs:107` to `'1.5.25'`).\n   - In `test/fixtures/fake-agy` (`line 380`): update default version to `echo \"agy version ${FAKE_AGY_VERSION:-1.5.25}\"`.\n   - Update `test/doctor.test.mjs` (`checkAgyBinary`: `< 1.5.25` including `'1.5.17'`, `'1.5.20'`, `'1.5.24'` returns `level: 'fail'`; `'1.5.25'` and `'1.6.0'` return `level: 'pass'`).\n   - Update `test/orchestrator-routing.test.mjs`: `lines 313/320` reject `FAKE_AGY_VERSION: '1.5.24'` with `/required >= v1\\.5\\.25/`; `lines 331/335` newer-version stats reset uses `FAKE_AGY_VERSION: '1.5.26'`; `line 450` test description cites `1.5.25 floor`.\n   - Update `evals/v13-enhancements-bench.mjs` (`lines 1214-1215`: `MIN_AGY_VERSION === '1.5.25'`, `RECOMMENDED_AGY_VERSION === '1.5.25'`; `lines 1393/1397`: `FAKE_AGY_VERSION: '1.5.24'` rejected with `/required >= v1\\.5\\.25/`) and `evals/runner.mjs` (`lines 1072, 1080` markdown table labels `'1.5.25'`).\n3. **Custom `hooks.json` `PreToolUse` fail-open hygiene check (`agy 1.5.25`) in `lib/doctor-settings.mjs` & `lib/doctor.mjs`:**\n   - Export `checkHooksConfig({ home, repo = null, env = process.env } = {})` from `lib/doctor-settings.mjs` inspecting optional `<home>/.gemini/antigravity-cli/hooks.json` and (when `repo` is provided) `<repo>/.gemini/hooks.json`. Return `{ ok: true, warnings: [] }` when absent or clean; record a warning if any inspected `hooks.json` is a symlink, exceeds 1MB, fails JSONC parsing, or contains a `PreToolUse` command hook with missing/non-string `command`, `timeout > 60`, or an inline non-zero `exit [1-9]` shell snippet without `\"decision\"` (explaining that `agy >= 1.5.25` fails open on `PreToolUse` execution errors unless exiting `0` with `{\"decision\":\"deny\"}`).\n   - Call `checkHooksConfig({ home: resolvedHome, repo, env })` at the end of `checkCliSettings({ home, repo = null, env = process.env } = {})` (returning `level: 'warn'` on the `'CLI settings'` row if `warnings.length > 0`) and pass `repo` where `lib/doctor.mjs` calls `checkCliSettings`. Add unit tests in `test/doctor-settings.test.mjs`.\n4. **Enforce `agy 1.5.25` 64-char MCP tool-name prefix limit & update `test/modernize-skill.test.mjs`:**\n   - In `test/fixtures/fake-agy` (`plugin validate --json`) and `test/plugin-layout.test.mjs`, verify `mcp_config.json` / `mcp.json` server entries so `mcp_<plugin.name>_<serverName>_` matches `/^[A-Za-z0-9_-]+$/` and `< 64` chars, and every declared `tools` key satisfies `(`mcp_${plugin.name}_${serverName}_${toolName}`).length <= 64` (emitting `severity: 'error'` in `fake-agy` on violation).\n   - In `test/modernize-skill.test.mjs`, update `AGY_RELEASE_FIXTURE` to `roadmap-agy-1.5.25-adlc-1.13.0.md` and `AUDIT_AGY_TARGET = '1.5.25'`.",
      "scope": [
        "lib/pools.mjs",
        "lib/doctor.mjs",
        "lib/doctor-settings.mjs",
        "lib/ndjson-worker.mjs",
        "test/fixtures/fake-agy",
        "test/pools.test.mjs",
        "test/cli-nextgen.test.mjs",
        "test/git-sandbox-candidate-isolation.test.mjs",
        "test/handoff-and-plan-delta.test.mjs",
        "test/scheduler-consensus-fix.test.mjs",
        "test/scheduler.test.mjs",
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
        "scripts/rails-guard-ci.mjs"
      ],
      "edges": [
        { "to": "t-docs-refresh-1-5-25" }
      ],
      "tier": "frontier",
      "pool_hint": "gemini"
    },
    {
      "id": "t-docs-refresh-1-5-25",
      "title": "Update operational docs, website env/reference pages, and generated partials for agy 1.5.25",
      "body": "IMPORTANT HEADLESS WORKER RULE: Do NOT write internal model codenames (`neon`, `hydrogen`, `carbon`, `argon`) anywhere in `website/content/docs/**` or `website/env-docs.json` (`website/scripts/check-prose.mjs` enforces public naming). Do NOT modify historical design-history pages under `website/content/docs/project/design-history/`. Inside `bwrap`, verify with `node website/scripts/gen-reference.mjs --check` and `node --test website/scripts/test/checks.test.mjs`.\n\n1. Update `USAGE.md` (`§7`) to cite `agy >= 1.5.25` (`MIN_AGY_VERSION` / `RECOMMENDED_AGY_VERSION`) and note zero-session `agy usage --output-format json` quota probing.\n2. Update `website/env-docs.json` (`AGB_IGNORE_STATUS_QUOTA_CACHE` description) from `agy -p /quota` to `agy usage --output-format json`.\n3. Update `website/content/docs/getting-started/installation.mdx`, `website/content/docs/getting-started/verify.mdx`, and `website/content/docs/reference/agy-integration.mdx` to reflect `MIN_AGY_VERSION = RECOMMENDED_AGY_VERSION = '1.5.25'`, `agy usage --output-format json`, `5-hour usage limit reached` rate-limit classification, `CLI settings` custom `hooks.json` `PreToolUse` fail-open hygiene warnings, and warm `AcpReviewPool` `session/update` + `thought_level` wire alignment.\n4. Run `node website/scripts/gen-reference.mjs` to regenerate `website/generated/**` and confirm `node website/scripts/gen-reference.mjs --check` exits 0.",
      "scope": [
        "USAGE.md",
        "website/content/docs/**",
        "website/env-docs.json",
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
