# Specification: Decision Gemma (`gemini-decision-1`) Live Wire Fix, 8-Arm Comparator & v2.0 Software Factory Evaluation Suite

- **Base**: `docs/benchmark-receipts-and-baseline`
- **Gate**: `{"test": "npm test"}`
- **Holdouts**: `false`

## Overview & Objectives

Pre-spec live probing against Google's **Gemini Decisions API** (`gemini-decision-1` at `POST https://generativelanguage.googleapis.com/v1beta/decisions`) confirmed `200 OK` execution (`131ms–223ms`, `278` input tokens, `0` output tokens) on single-POST mixed `noul` + `choice` + `score` requests once `score.criteria` was serialized as an ordered `string[]`, returning `0`-based continuous multi-level scores alongside canonical integer-keyed legends (verbatim live shape: `{ "type": "score", "score": 3.7605, "confidence": 0.91, "legend": { "0": "None / Trivial", "1": "Low severity", "2": "Medium severity", "3": "High severity", "4": "Critical severity" } }`). This specification fixes the production `score` wire schema and normalization in `lib/decision-engine.mjs`, adds chunked mixed-primitive `batch()` execution for `gemini-decisions` with an automatic per-primitive fallback and `AGB_DECISION_BATCH=0` kill switch, builds a hermetic 8-arm Decision Gemma comparator and 24-case recipe suite, adds `evals/probe-decisions.mjs` in its own isolated ticket, benchmarks four `v2.0` Software Factory capability pillars against real runtime modules, wires `34` CI ratchets into `evals/runner.mjs`, and surfaces the measured findings on `website/` without exposing internal model codenames.

1. **Provider-Explicit `score` Wire Schema, Normalization & Chunked Mixed-Primitive `batch()` (`T-DG-WIRE`)**:
   - In `lib/decision-engine.mjs`, `score` queries on `provider === 'gemini-decisions'` serialize `score.criteria` as an ordered `string[]` of `2..255` non-empty rubric strings (`DEFAULT_GEMINI_SCORE_CRITERIA = ['None / Trivial', 'Low', 'Medium', 'High', 'Critical']`, `expectedLevels = 5`), coercing caller-supplied contiguous integer-keyed object criteria (`{ 0: '...', 1: '...' }`) to ordered `string[]` so legacy callers retain full cross-provider parity while leaving `DEFAULT_SCORE_CRITERIA` untouched for `jev`/`kev`.
   - Score normalization dispatches strictly on `this.provider`: on `gemini-decisions`, validate `0 <= rawScore <= expectedLevels - 1`, validate `a.legend` (when present) has only canonical integer keys `'0'..String(expectedLevels - 1)` including both endpoints `'0'` and `String(expectedLevels - 1)`, and normalize `score = rawScore / (expectedLevels - 1)` onto `[0, 1]`; on `jev`/`kev`, always normalize directly via `unitNum(a.score ?? a.value)` on `[0, 1]` without dividing by `expectedLevels - 1`.
   - Enforce `MAX_BATCH_QUESTIONS = 40` sequential chunking on both `DecisionEngine.prototype.evaluate()` and `DecisionEngine.prototype.batch(questions, { input } = {})` for `gemini-decisions`, and forward `provider` and `batch` on `createMeteredDecisionEngine` in `lib/review.mjs`. In `triageFindingsSystemOne` (`<= 10` findings / `<= 40` questions per chunk, building per-chunk `sharedInput` so large finding lists never fail or overflow) and `scoreColdstartTickets` (`<= 20` tickets / `<= 40` questions per chunk), invoke `engine.batch(...)` **only** when `engine.provider === 'gemini-decisions' && typeof engine.batch === 'function' && process.env.AGB_DECISION_BATCH !== '0'`, automatically retrying once via per-primitive `Promise.all` if `batch()` fails before escalating to System-2, and keeping `jev`/`kev` on their exact existing `Promise.all` path.

2. **8-Arm Decision Gemma Hermetic Comparator & 24-Case Recipe Suite (`T-EVAL-DG`) + Live Calibration Probe (`T-EVAL-PROBE`)**:
   - Execute real `scoreColdstartTickets`, `preflight`, `prosecute`, `prepareProsecutionPrecheck`, `reviewFleet`, `runAgy`, and `DecisionEngine` code paths over a canonical **6-ticket workload** (`2` low-blast-radius clean leaf tickets, `1` mid-blast-radius multi-file ticket, `1` surviving-mutant ticket, `1` planted high-severity auth-bypass defect ticket, and `1` oversize `>12,000`-character diff ticket; `plantedDefectsAndMutants: 2`) across all 8 user-selected comparator arms (`defaultAgy`, `agyBestPractices`, `preV2Agb`, `agbTier0Core`, `agbTier1Codegraph`, `agbFlashJsonGate`, `agbPerItemSystem1Jev`, and `agbDecisionGemma` — using `ROLE_MODELS.coldstart` internally and public Flash-tier naming externally so zero internal model codenames leak into public metrics or docs).
   - Report distinct System-1 vs. System-2 fields (`system1HttpRequests`, `system1InputTokens`, `system1OutputTokens`, `gateAgyRequests`, `gateOutputTokens`, `system2AgyPoolRequests`, `system2BillableTokens`, `totalBillableTokens`) with temp-dir paths normalized to `'<REPO>'` for OS-invariant UTF-8 byte counts, plus 24 deterministic 4-recipe wire/safety-floor verification cases.
   - Provide `evals/probe-decisions.mjs` in dedicated Wave-2 ticket `T-EVAL-PROBE` (`--dry-run` strictly zero-network/zero-disk; live `GEMINI_API_KEY` runs outside scrubbed `agb run` worker sandboxes write `docs/calibration/decisions-<YYYY-MM-DD>.md`).

3. **v2.0 Software Factory Live Capability Benchmarks (`T-EVAL-V2`)**:
   - Exercise real production modules across 4 pillars: (1) 5-lens KV-cache shared byte-prefix (`>= 80%` via `deriveDeterministicFenceTag` vs. `<= 25%` unaligned) + `CodeGraph` `buildContextSlice` & `deriveImpactedTests`; (2) `runDeterministicAutofixNode` `0`-token Strike-2 save, out-of-scope git rollback, and `package.json` tamper rejection; (3) sealed `agb holdout` `PreToolUse` read block, reward-hacker capture, zero path/line/literal leakage in `sanitizeHoldoutFailureOutput`, and genuine implementation pass; and (4) zero-Claude 5h pool-depletion same-family prosecutor fallback, warm `AcpReviewPool` single-PID session reuse across 5 prompts, `estimatePlanQuotaRunway`, and `FactoryLedger` split economics.

4. **Unified Runner Ratchets & Website Surfacing (`T-EVAL-RUN` & `T-EVAL-WEB`)**:
   - Wire all suites into `evals/runner.mjs`, append new Markdown report sections **after** `### 6k` (`6l`–`6o` so `splitMarker` report freshness stays deterministic across OSes), expand `evals/baseline.json` from `26` to `34` ratchets, and update `website/` from the committed `evals/baseline.json` and report figures without exposing internal model codenames or linking to uncommitted calibration files.

## Resolved Trade-Offs

1. **Empirically Verified Live `v1beta/decisions` Wire Shape + Chunked Fallback (`F-001`, `F-002`, `F-016`)**: Live pre-spec probing with `$GEMINI_API_KEY` verified `0`-based continuous `score` values (`3.7605` across `5` levels `0..4`) and canonical integer `legend` keys (`"0".."4"`), as well as single-POST mixed `noul` + `choice` + `score` execution (`200 OK`, `0` output tokens). Legacy object-form `criteria` is coerced cleanly on `gemini-decisions`, both `evaluate()` and `batch()` chunk at `MAX_BATCH_QUESTIONS = 40` with per-chunk `sharedInput` (avoiding any `payload_too_large` regression), `AGB_DECISION_BATCH=0` acts as a kill switch, and failed mixed batches retry once via per-primitive `Promise.all` before escalating to System-2.
2. **No Internal Model Codenames in Public Metrics or Website Docs**: Arm #6 uses public identifier `agbFlashJsonGate` (*Flash-tier generative `--json-schema` gate*, resolving the model via `ROLE_MODELS.coldstart` in code) so internal `agy` model codenames never appear in `evals/baseline.json`, `docs/benchmarks/marketplace-eval-report.md`, or `website/`.
3. **6-Ticket Parallel Wave-2 Decomposition & Explicit Security Rails (`F-035`, `F-037`, `F-038`, `F-039`)**: `evals/probe-decisions.mjs` is split into dedicated Wave-2 ticket `T-EVAL-PROBE` alongside `frontier`-tier `T-EVAL-DG` and `T-EVAL-V2` (3 parallel Wave-2 lanes). Untouched security/design files (`lib/lock.mjs`, `lib/gates.mjs`, `lib/holdout.mjs`, `hooks/policy/evaluate.mjs`, `website/DESIGN.md`) are protected in `Rails` across all tickets without cross-wave conflicts. `T-EVAL-WEB` uses `website/app/**` because `validatePathspec` in `lib/plan-integrity.mjs` rejects Next.js route-group parentheses in `website/app/(home)/page.tsx`.
4. **Explicit 8-Arm Hermetic Harness Methodology (`/grill-me` Q2)**: Retains all 8 user-selected comparator arms over the canonical 6-ticket workload (`plantedDefectsAndMutants: 2`), tracks `system1OutputTokens === 0` separately from System-2 `mockAgy` output tokens, and explicitly labels System-2 `mockAgy` metering vs. real `DecisionEngine` wire serialization vs. non-ratcheted `calibrationPriors`.

## Ticket DAG

```mermaid
graph TD
  T_DG_WIRE["Ticket 1: T-DG-WIRE - Fix gemini-decision-1 Score Schema, Provider Normalization & Chunked Batching"]
  T_EVAL_V2["Ticket 2: T-EVAL-V2 - v2.0 Software Factory Live Benchmarks (Cache, Autofix, Holdouts, ACP & Resilience)"]
  T_EVAL_DG["Ticket 3: T-EVAL-DG - Decision Gemma 8-Arm Hermetic Comparator & 24-Case Recipe Suite"]
  T_EVAL_PROBE["Ticket 4: T-EVAL-PROBE - Standalone Decision Gemma Live Calibration Probe (evals/probe-decisions.mjs)"]
  T_EVAL_RUN["Ticket 5: T-EVAL-RUN - Integrate Decision Gemma & v2.0 Suites into evals/runner.mjs, baseline.json & Report"]
  T_EVAL_WEB["Ticket 6: T-EVAL-WEB - Surface Decision Gemma Comparator & v2.0 Factory Insights on Website & Docs"]

  T_DG_WIRE --> T_EVAL_DG
  T_DG_WIRE --> T_EVAL_V2
  T_DG_WIRE --> T_EVAL_PROBE
  T_EVAL_DG --> T_EVAL_RUN
  T_EVAL_V2 --> T_EVAL_RUN
  T_EVAL_PROBE --> T_EVAL_RUN
  T_EVAL_RUN --> T_EVAL_WEB
```

### Ticket 1: `T-DG-WIRE` — Fix `gemini-decision-1` Score Schema, Provider Normalization & Chunked Batching

- **Scope**: `lib/decision-engine.mjs`, `lib/review.mjs`, `test/decision-engine.test.mjs`, `dist/agb.mjs`, `dist/mcp-server.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `lib/holdout.mjs`, `hooks/policy/evaluate.mjs`, `website/DESIGN.md`
- **Edges**: `T-DG-WIRE -> T-EVAL-DG, T-EVAL-V2, T-EVAL-PROBE`
- **Tier**: `mid`
- **Pool Hint**: `auto`
- **Objectives**:
  - In `lib/decision-engine.mjs` (keeping the exact set of top-level `export` names unchanged so `website/generated/modules.mdx` has zero drift):
    1. **Provider-specific `score.criteria` serialization with object coercion**: Define `DEFAULT_GEMINI_SCORE_CRITERIA = ['None / Trivial', 'Low', 'Medium', 'High', 'Critical']` (`5` rubric levels). When `provider === 'gemini-decisions'` and a question has `type: 'score'`, coerce `item.criteria`: if `undefined`, use `DEFAULT_GEMINI_SCORE_CRITERIA`; if `Array.isArray(item.criteria)`, require `2 <= item.criteria.length <= 255` non-empty strings; if plain object, extract values in contiguous integer key order `0..L-1` when all keys match `0..L-1` (else `Object.values(item.criteria)`), trim/convert to non-empty strings, and require `2 <= length <= 255` (failing closed via `this.fail(started, new Error('invalid score criteria'))` otherwise). Record `expectedLevelsById[id] = qSpec.criteria.length`. Leave `DEFAULT_SCORE_CRITERIA` unchanged for `jev`/`kev`.
    2. **Provider-dispatched `normalizeAnswer(primitive, a, { provider, expectedLevels } = {})`**:
       - When `primitive === 'score'` and `provider === 'gemini-decisions'`: require integer `expectedLevels >= 2` and finite `rawScore = num(a.score ?? a.value)` with `0 <= rawScore <= expectedLevels - 1`. When `a.legend !== undefined`, verify `a.legend` is a non-null plain object (not an array), every own key in `Object.keys(a.legend)` matches `/^(?:0|[1-9]\d*)$/` with `0 <= Number(k) < expectedLevels`, both endpoint keys `'0'` and `String(expectedLevels - 1)` are present (`Object.hasOwn`), and `Object.keys(a.legend).length <= expectedLevels` (returning `null` on any violation). Return `{ score: rawScore / (expectedLevels - 1), confidence }`.
       - When `primitive === 'score'` and `provider !== 'gemini-decisions'` (`jev`/`kev`): always normalize directly via `unitNum(a.score ?? a.value)` on `[0, 1]` without dividing by `expectedLevels - 1`.
    3. **Chunked `evaluate()` and `DecisionEngine.prototype.batch(questions, { input } = {})` (`MAX_BATCH_QUESTIONS = 40`)**:
       - On `this.provider === 'gemini-decisions'`, partition queries/questions into sequential chunks of at most `MAX_BATCH_QUESTIONS = 40` in both `evaluate()` and `batch()` so all 4 recipes (`gateReviewLenses`, `screenTicketFastShip`, `triageFindingsSystemOne`, `scoreColdstartTickets`) and per-primitive fallbacks respect the `40`-question ceiling.
       - In `batch(questions, { input } = {})`: validate `Array.isArray(questions) && questions.length > 0`, valid `q.primitive` in `PRIMITIVES`, non-empty `q.prompt`, and unique `id = String(q.id ?? idx)` (returning `this.fail` on invalid input). On `gemini-decisions`, send one `POST /v1beta/decisions` per `<= 40`-question chunk sharing `input`, verify `json?.answers` is a non-null plain object with exact 1-to-1 own-key equality against the chunk's `questionIds`, normalize each answer with `{ provider: 'gemini-decisions', expectedLevels: expectedLevelsById[id] }`, and sum `inputTokens` across chunks (`outputTokens: 0`). On `jev`/`kev`, group questions by `primitive`, run `Promise.all` over `this.evaluate(primitive, groupItems, { input })` forwarding `{ input }`, fail closed if any group fails, and reassemble answers in original order.
    4. **Per-chunk recipe batching with automatic per-primitive fallback & wrapper forwarding**:
       - In `triageFindingsSystemOne` (chunking `list` into slices of `<= 10` findings = `<= 40` questions, building a per-slice `sharedInput` from `clip(context, 800)` + those `<= 10` clipped findings so large finding lists never hit payload limits) and `scoreColdstartTickets` (chunking `list` into slices of `<= 20` tickets = `<= 40` questions with per-slice `sharedInput`): when `engine.provider === 'gemini-decisions' && typeof engine.batch === 'function' && process.env.AGB_DECISION_BATCH !== '0'`, execute `engine.batch(...)` per slice, and if any slice fails (`!batchRes?.ok`), automatically retry once using the existing per-primitive `Promise.all` path before escalating via `escalateAll('engine error')`. Keep `jev`, `kev`, and custom mock engines on the exact existing `Promise.all` path (`system1Calls === 4` in `test/review-arl.test.mjs`).
       - In `lib/review.mjs`, update `createMeteredDecisionEngine(engine, tel)` to preserve `provider: engine.provider` and forward `batch: (questions, opts) => track(() => engine.batch(questions, opts))` when `typeof engine.batch === 'function'`.
  - Expand `test/decision-engine.test.mjs` to cover array and coerced-object `score.criteria`, invalid `< 2`-level criteria rejection, full and endpoint-only `legend` normalization, malformed/missing-endpoint `legend` rejection, `jev`/`kev` `[0, 1]` preservation, `> 40`-question chunking in both `evaluate()` and `batch()`, `> 10`-finding multi-slice `triageFindingsSystemOne`, `AGB_DECISION_BATCH=0` kill switch, automatic per-primitive fallback on `batch()` error, and `createMeteredDecisionEngine` `provider`/`batch` forwarding.
  - Run `npm run build` to regenerate `dist/agb.mjs` and `dist/mcp-server.mjs`.
- **Acceptance Criteria**:
  - `node --test test/decision-engine.test.mjs test/prosecute.test.mjs test/review-arl.test.mjs test/plan.test.mjs` exits `0`.
  - `npm run build && git diff --exit-code dist/` exits `0`, and `cd website && node scripts/gen-reference.mjs --check` exits `0`.

### Ticket 2: `T-EVAL-V2` — v2.0 Software Factory Live Benchmarks (Cache, Autofix, Holdouts, ACP & Resilience)

- **Scope**: `evals/v20-factory-bench.mjs`, `test/v20-factory-eval.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `lib/holdout.mjs`, `hooks/policy/evaluate.mjs`, `website/DESIGN.md`
- **Edges**: `depends on T-DG-WIRE; T-EVAL-V2 -> T-EVAL-RUN`
- **Tier**: `frontier`
- **Pool Hint**: `auto`
- **Objectives**:
  - Create `evals/v20-factory-bench.mjs` exporting `runLiveV20FactoryBenchmark()` plus four sub-benchmarks executing real production modules in hermetic temp directories (saving, setting `NODE_ENV='test'` and `NODE_TEST_CONTEXT='1'`, and restoring all touched env keys and removing temp directories in `finally`):
    1. `runLiveKvCacheAndSlicingBenchmark()`: Calls `deriveDeterministicFenceTag`, `prosecutionPrompt`, `regenPrompt` (`lib/charters.mjs`), and `lensPrompt` (`lib/review.mjs`) across all 5 `CODE_LENSES` on a fixed multi-file diff (passing canonical repo string `'/bench/repo'` so byte counts are OS-invariant) to measure exact shared UTF-8 byte-prefix percentage (`fiveLensSharedPrefixPct >= 80.0` vs. `unalignedNonceSharedPrefixPct <= 25.0` when unique per-lens nonces are prepended at byte 0), and exercises `buildContextSlice`, `computeDiffBlastRadius` (`lib/context-slice.mjs`), and `deriveImpactedTests` (`lib/test-impact.mjs`) in a multi-file fixture repo with a mock `codegraph` binary to verify `codegraphImpactedSliceFast === true` and `impactedTestFilesCount < fullSuiteFilesCount`.
    2. `runLiveAutofixBlueprintBenchmark()`: Calls `runDeterministicAutofixNode` (`lib/scheduler-verify.mjs`) in a hermetic git worktree (`commit.gpgsign=false`) across 3 cases: (a) clean in-scope autofix (`applied === true`, `autofixLlmTokens === 0`), (b) out-of-scope file write by autofix (`ok === false`, `outOfScopeRolledBack === true`, worktree restored), and (c) modified `package.json` gate script (`tampered === true`, `tamperedScriptRejected === true`).
    3. `runLiveSealedHoldoutAntiGamingBenchmark()`: Calls `stageHoldoutScenarios`, `runHoldoutScenarios`, `sanitizeHoldoutFailureOutput`, `shouldRunHoldoutScenarios`, and `selectOppositeHoldoutPool` (`lib/holdout.mjs`) plus `evaluatePayload` (`hooks/policy/evaluate.mjs`): verifies `PreToolUse` denies builder `read_file` and `run_command` reads on the staged holdout directory (`preToolUseBlocksHoldoutRead === true`); runs `runHoldoutScenarios` (`sandbox: false` in test mode) against a reward-hacking module that hardcodes only the public test input (`rewardHackerBlockedByHoldout === true`) and verifies `sanitizeHoldoutFailureOutput` leaks zero holdout paths, line numbers, or assertion literals (`sanitizedSymptomsLeakZeroPaths === true`); then verifies a genuine implementation passes (`genuineImplementationPassed === true`).
    4. `runLiveFleetResilienceAndEconomicsBenchmark()`: Verifies (a) zero-Claude 5h pool-depletion routing via `PoolSet` (`lib/pools.mjs`) + `sameFamilyProsecutorsFor` (`lib/models.mjs`) when `claude_gpt` 5h remaining is `0`, confirming Gemini builders get a distinct Gemini prosecutor variant (`sameFamilyProsecutorDistinctVariant === true`, never self or Orchestrator); (b) warm `AcpReviewPool` (`lib/acp-pool.mjs`) against a hermetic Node JSON-RPC 2.0 `agy acp` responder handling `initialize`, `session/new`, `session/set_config_option`, and `session/prompt`, proving 5 sequential prompts reuse `1` child PID (`warmAcpReusedSingleProcess === true`) and `AGB_ACP_POOL='0'` degrades cleanly (`acpDisabledFallbackClean === true`); and (c) `estimatePlanQuotaRunway` (`lib/pools.mjs`, `runwayDetectsExhaustion === true`) + `FactoryLedger` / `computeRunEconomics` (`lib/factory-ledger.mjs`, `ledgerSplitEconomicsExact === true`).
  - Return `{ ok, passedPillars, totalPillars: 4, pillars: { kvCacheAndSlicing, autofixBlueprint, sealedHoldoutAntiGaming, fleetResilienceAndEconomics }, elapsedMs }`.
  - Add unit and standalone `NODE_ENV=production` child-process tests in `test/v20-factory-eval.test.mjs`.
- **Acceptance Criteria**:
  - `node --test test/v20-factory-eval.test.mjs` exits `0` and asserts `ok === true` and `passedPillars === 4`.
  - Running `runLiveV20FactoryBenchmark()` in a child `node -e` process with `NODE_ENV=production` and `NODE_TEST_CONTEXT` unset exits `0` with zero env mutations or leftover temp directories.

### Ticket 3: `T-EVAL-DG` — Decision Gemma 8-Arm Hermetic Comparator & 24-Case Recipe Suite

- **Scope**: `evals/decision-gemma-bench.mjs`, `test/decision-gemma-eval.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `lib/holdout.mjs`, `hooks/policy/evaluate.mjs`, `website/DESIGN.md`
- **Edges**: `depends on T-DG-WIRE; T-EVAL-DG -> T-EVAL-RUN`
- **Tier**: `frontier`
- **Pool Hint**: `auto`
- **Objectives**:
  - Create `evals/decision-gemma-bench.mjs` exporting two deterministic, OS-invariant, offline-hermetic benchmarks (saving/setting `NODE_ENV='test'` and `NODE_TEST_CONTEXT='1'` and restoring env + temp dirs in `finally`):
    1. `runDecisionGemmaComparatorBenchmark()`: Executes real `scoreColdstartTickets`, `preflight`, `prosecute`, `prepareProsecutionPrecheck`, `reviewFleet`, `runAgy`, and `DecisionEngine` pipelines in a hermetic fixture repo over the canonical **6-ticket workload** (`2` low-blast-radius clean leaf tickets, `1` mid-blast-radius multi-file ticket, `1` surviving-mutant ticket via `FAKE_HOLLOW_TEST_MODE='survivors'`, `1` planted high-severity auth-bypass defect ticket, and `1` oversize `>12,000`-char diff ticket; `plantedDefectsAndMutants: 2`) across all 8 arms (using `ROLE_MODELS.coldstart` internally and public arm key `agbFlashJsonGate` so zero internal model codenames appear in exported results):
       - `defaultAgy` (single-model `runAgy` pass without mutation gate or cross-model prosecution; surviving mutant escapes),
       - `agyBestPractices` (single-family `runAgy` build + self-review prompt without cross-family prosecution or mutation gate; surviving mutant escapes),
       - `preV2Agb` (`agb` legacy multi-turn `dryRounds: 2`, `forceLlmArbiter: true`, `shortCircuitHollowTest: false`, `useProvenanceCache: false`, `enableCodegraph: false`, `decisionEngine: false`),
       - `agbTier0Core` (`dryRounds: 1`, `shortCircuitHollowTest: true`, `useProvenanceCache: true`, `useDeltaFixRound: true`, `riskTieredModels: true`, `enableCodegraph: false`, `decisionEngine: false`),
       - `agbTier1Codegraph` (Tier 0 + `.codegraph/` context slicing, `decisionEngine: false`),
       - `agbFlashJsonGate` (Tier 1 + Flash-tier generative `--output-format json --json-schema` gate via `runAgy` using `ROLE_MODELS.coldstart`, recording `gateAgyRequests > 0` and `gateOutputTokens > 0`),
       - `agbPerItemSystem1Jev` (Tier 1 + `DecisionEngine` with `provider: 'jev'`, metering normalized UTF-8 `init.body` bytes/4 as `system1InputTokens`, `system1OutputTokens: 0`, and multi-request `system1HttpRequests`),
       - `agbDecisionGemma` (Tier 1 + `DecisionEngine` with `provider: 'gemini-decisions'`, `model: 'gemini-decision-1'`, metering normalized UTF-8 `init.body` bytes/4 as `system1InputTokens`, `system1OutputTokens: 0`, `gateAgyRequests: 0`, `gateOutputTokens: 0`, and single-POST `batch()` `system1HttpRequests`).
       Normalize any temp-directory occurrences (`repoDir` -> `'<REPO>'`, random project/run seeds -> `'<SEED>'`) before computing `Math.ceil(Buffer.byteLength(payload, 'utf8') / 4)` so every token metric is 100% identical across Linux and macOS. Each arm returns `{ label, provider, system1HttpRequests, system1InputTokens, system1OutputTokens, gateAgyRequests, gateOutputTokens, system2AgyPoolRequests, system2BillableTokens, totalBillableTokens, defectsAndMutantsCaught, totalPlantedDefectsAndMutants: 2, recall }`. Place external reference priors (`geminiDecisionInputUsdPer1M: 0.10`, `geminiDecisionOutputUsdPer1M: 0`, `referenceLatencyMsRange: [131, 223]`) in a separate `calibrationPriors` object. Return `{ ok, harnessMode: 'hermetic_mock_system2_with_real_wire_system1', workloadTickets: 6, plantedDefectsAndMutants: 2, arms, comparisons: { tokenReductionVsPreV2Pct, tokenReductionVsTier1Pct, tokenReductionVsFlashJsonGatePct, sharedInputWireSavingsVsJevPct, httpRequestsSavedVsJev, agyPoolRequestsSavedVsTier1, agyPoolRequestsSavedVsFlashJsonGate }, calibrationPriors, elapsedMs }`, verifying `recall === 1.0` across all 6 `agb*` arms, `agbDecisionGemma.system1OutputTokens === 0`, `agbDecisionGemma.gateOutputTokens === 0`, `sharedInputWireSavingsVsJevPct >= 50`, `httpRequestsSavedVsJev > 0`, `tokenReductionVsFlashJsonGatePct > 0`, `agyPoolRequestsSavedVsFlashJsonGate > 0`, and `tokenReductionVsPreV2Pct >= 85`.
    2. `runDecisionGemmaRecipeCalibrationBenchmark()`: Exercises `DecisionEngine` (`provider: 'gemini-decisions'`, `model: 'gemini-decision-1'`) with a strict `v1beta/decisions` wire-verifying transport (rejecting non-array `score.criteria` with HTTP 400, returning multi-level `[0, 4]` `score` + `legend` envelopes, checking `x-goog-api-key`, single-POST mixed-primitive `batch()` on `triageFindingsSystemOne` and `scoreColdstartTickets`, and `total_output_tokens: 0`) across `24` deterministic cases (`6` per recipe: `scoreColdstartTickets`, `screenTicketFastShip`, `gateReviewLenses`, `triageFindingsSystemOne`), verifying `< 0.85` confidence escalation, `> 12,000`-char diff escalation, `hollowTest` survivor rejection, `frontier` tier rejection, `SHAPE-*` non-drop floor, `blast_radius` escalation floor, malformed/missing-endpoint `legend` rejection, automatic per-primitive fallback when `batch()` returns HTTP 400, HTTP 500/timeout escalation, and API-key redaction. Return `{ ok, totalCases: 24, passedCases, passRate, zeroSystem1OutputTokensVerified, sharedInputBatchVerified, singlePassMixedBatchVerified, keyScrubVerified, recipes, elapsedMs }`.
  - Add comprehensive unit and standalone `NODE_ENV=production` tests in `test/decision-gemma-eval.test.mjs`.
- **Acceptance Criteria**:
  - `node --test test/decision-gemma-eval.test.mjs` exits `0`.
  - Running both exported benchmarks in a child `node -e` process under `NODE_ENV=production` with `NODE_TEST_CONTEXT` unset exits `0` with zero env leaks or leftover temp directories.

### Ticket 4: `T-EVAL-PROBE` — Standalone Decision Gemma Live Calibration Probe (`evals/probe-decisions.mjs`)

- **Scope**: `evals/probe-decisions.mjs`, `test/probe-decisions.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `lib/holdout.mjs`, `hooks/policy/evaluate.mjs`, `website/DESIGN.md`
- **Edges**: `depends on T-DG-WIRE; T-EVAL-PROBE -> T-EVAL-RUN`
- **Tier**: `mid`
- **Pool Hint**: `auto`
- **Objectives**:
  - Create `evals/probe-decisions.mjs` exporting `probeDecisionGemmaLive({ env = process.env, repo = process.cwd(), outDir = null, dryRun = false, transport = null } = {})` with CLI flags `--dry-run` and `--json`:
    - **Strict zero-network `--dry-run`**: When `dryRun === true` and `transport === null`, NEVER invoke `globalThis.fetch` even when `GEMINI_API_KEY` is set in `env`; validate `resolveDecisionConfig({ repo, env })` and verify all 4 wire request envelopes (`1`, `5`, `20` `noul` + `4`-question mixed `batch()`) against an in-memory dry-run transport without network I/O or file writes, returning `{ ok: true, dryRun: true, configured: Boolean(cfg.enabled), provider: cfg.provider ?? 'gemini-decisions', model: cfg.model ?? 'gemini-decision-1', envelopesVerified: 4 }`.
    - **Unconfigured offline skip**: When `!dryRun && !transport && !cfg.enabled`, return `{ ok: true, skipped: true, reason: cfg.reason }` and exit `0`.
    - **Live / custom-transport calibration**: Execute the 4 calibration batches (`1`, `5`, `20` `noul` + `4`-question mixed `batch()`), compute `p50`/`p95` `latencyMs` and `inputTokens` (`outputTokens === 0`), scrub any secret strings, and when `!dryRun && batches.every((b) => b.ok)` write `decisions-<YYYY-MM-DD>.md` to `outDir || env.AGB_CALIBRATION_DIR || join(repo, 'docs', 'calibration')`.
  - Add thorough unit and subprocess CLI tests in `test/probe-decisions.test.mjs` (asserting `--dry-run` makes `0` network calls even when `GEMINI_API_KEY='fake-secret-key'` is set, never leaks the key in stdout/stderr/markdown, skips cleanly when unconfigured, and writes a well-formed Markdown calibration receipt to `outDir` when given a mock `transport`).
- **Acceptance Criteria**:
  - `node --test test/probe-decisions.test.mjs` exits `0`.
  - `GEMINI_API_KEY=test-key-never-send node evals/probe-decisions.mjs --dry-run --json` exits `0` with `0` external network calls, `0` files written, and `test-key-never-send` absent from stdout/stderr.

### Ticket 5: `T-EVAL-RUN` — Integrate Decision Gemma & v2.0 Suites into `evals/runner.mjs`, `baseline.json` & Report

- **Scope**: `evals/runner.mjs`, `evals/baseline.json`, `package.json`, `docs/benchmarks/marketplace-eval-report.md`, `test/evals.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `lib/holdout.mjs`, `hooks/policy/evaluate.mjs`, `website/DESIGN.md`
- **Edges**: `depends on T-EVAL-DG, T-EVAL-V2, T-EVAL-PROBE; T-EVAL-RUN -> T-EVAL-WEB`
- **Tier**: `frontier`
- **Pool Hint**: `auto`
- **Objectives**:
  - Update `evals/runner.mjs` to import and execute `runTokenEfficiencyBenchmark` (`evals/subsystem-bench.mjs`), `runDecisionGemmaComparatorBenchmark` and `runDecisionGemmaRecipeCalibrationBenchmark` (`evals/decision-gemma-bench.mjs`), and `runLiveV20FactoryBenchmark` (`evals/v20-factory-bench.mjs`) inside `runAllEvals()`, exposing them under `results.liveBenchmarks` (`tokenEfficiency`, `decisionGemmaComparator`, `decisionGemmaRecipes`, `v20Factory`).
  - Add `--live-decisions` CLI flag support to `evals/runner.mjs` (invoking `probeDecisionGemmaLive({ dryRun: false })` from `evals/probe-decisions.mjs` only when `--live-decisions` is passed, keeping default `npm run eval` 100% offline).
  - Add `"eval:decisions": "node evals/probe-decisions.mjs"` to `package.json` `scripts` without modifying `version`, `dependencies`, `devDependencies`, `files`, or existing `test`/`eval` scripts.
  - Expand `evals/baseline.json` (`referenceMetrics` and `ratchets`) from `26` to `34` deterministic ratchets: `minTokenEfficiencyTier2ReductionPct` (`>= 90.0`), `minDecisionGemmaRecall` (`1.0`), `maxDecisionGemmaSystem1OutputTokens` (`0`), `minDecisionGemmaSharedInputWireSavingsVsJevPct` (`>= 50.0`), `minDecisionGemmaRecipePassRate` (`1.0`), `minV20KvCacheSharedPrefixPct` (`>= 80.0`), `minV20SealedHoldoutAntiGamingPass` (`true`), and `minV20FactoryAllPillarsPass` (`true`), enforcing all `34` checks in `compareAgainstBaseline()` and `results.invariants`.
  - Extend `renderMarkdownReport()` in `evals/runner.mjs` **after** `### 6k` (adding `### 6l. 8-Arm Decision Gemma (\`gemini-decision-1\`) Hermetic Comparator`, `### 6m. 24-Case Decision Gemma Wire & Safety-Floor Verification`, and `### 6n. v2.0 Software Factory Live Capability Benchmarks`, with `### 6o. Committed Baseline Regression Ratchet` last, using public Flash-tier terminology with zero internal model codenames), then regenerate `docs/benchmarks/marketplace-eval-report.md`.
  - Update `test/evals.test.mjs` to assert all `34` ratchets (`0 Regressions across 34 Ratchet Gates`), `6l`/`6m`/`6n`/`6o` headings, synthetic regression failures on each new ratchet, report freshness, and standalone `NODE_ENV=production` execution.
- **Acceptance Criteria**:
  - `node --test test/evals.test.mjs` exits `0` with byte-for-byte report freshness verified.
  - `node evals/runner.mjs --json` exits `0` with `ok: true` and `34/34` ratchets passing.
  - `npm run eval:decisions -- --dry-run --json` exits `0`.

### Ticket 6: `T-EVAL-WEB` — Surface Decision Gemma Comparator & v2.0 Factory Insights on Website & Docs

- **Scope**: `website/app/**`, `website/content/docs/index.mdx`, `website/content/docs/concepts/token-efficiency.mdx`, `website/content/docs/reference/benchmarks.mdx`, `website/scripts/test/checks.test.mjs`
- **Rails**: `lib/lock.mjs`, `lib/gates.mjs`, `lib/holdout.mjs`, `hooks/policy/evaluate.mjs`, `website/DESIGN.md`
- **Edges**: `depends on T-EVAL-RUN`
- **Tier**: `mid`
- **Pool Hint**: `auto`
- **Objectives**:
  - Read the exact measured metrics and ratchet thresholds directly from the merged `evals/baseline.json` and `docs/benchmarks/marketplace-eval-report.md` produced by upstream `T-EVAL-RUN` (only modify `website/app/(home)/page.tsx` inside `website/app/**`; never expose internal `agy` model codenames; never link to uncommitted `docs/calibration/decisions-*.md` files so `website/scripts/check-evidence.mjs` passes cleanly; link only to committed repo paths without `#L<n>` line anchors on `/blob/main/` URLs).
  - Update `website/content/docs/concepts/token-efficiency.mdx` with: (a) the 8-arm Decision Gemma (`gemini-decision-1`) hermetic comparator table showing `system1InputTokens`, `system1OutputTokens` (`0`), `system1HttpRequests` saved via single-POST `batch()`, `system2AgyPoolRequests` saved, and why `gemini-decision-1` (`0` System-1 output tokens, `0` `agy` pool slots) outperforms a Flash-tier generative `--json-schema` gate (explicitly noting that System-2 tokens in the comparator are metered via deterministic `mockAgy` fixtures while System-1 wire savings come from real `DecisionEngine` payload serialization); (b) the 24-case 4-recipe safety-floor verification summary; and (c) `npm run eval:decisions` (`--dry-run` vs. live `GEMINI_API_KEY`) calibration instructions.
  - Update `website/content/docs/reference/benchmarks.mdx` with dedicated sections and `xychart-beta` Mermaid charts for: (a) the **8-Arm Decision Gemma (`gemini-decision-1`) & Token-Efficiency Comparator** (clearly distinguishing hermetic `mockAgy` System-2 metering, real `DecisionEngine` wire serialization, and external API pricing/latency priors), and (b) the **v2.0 Software Factory Live Capability Benchmarks** (`5`-lens KV-cache shared prefix, `CodeGraph` impacted-test slicing, `0`-token `gate.autofix` strike saves, sealed `agb holdout` anti-reward-hacking, warm `AcpReviewPool` single-daemon reuse, and zero-Claude same-family prosecutor fallback), updating ratchet counts to `34`.
  - Enhance `website/app/(home)/page.tsx` and `website/content/docs/index.mdx` to surface the Decision Gemma (`gemini-decision-1`) 8-arm comparator insight and `v2.0` factory benchmarks (`34` CI ratchets, sealed holdout anti-gaming, `>= 80%` KV-cache prefix share), adhering strictly to `website/DESIGN.md` (no box shadows, no `>1px` side-stripe borders, no gradient text, no em dashes in new prose, `<InlineCode>` for numeric readouts) and zero `website/scripts/stale-claims.json` violations.
  - Extend `website/scripts/test/checks.test.mjs` to lock the Decision Gemma comparator figures, `34` CI ratchets, and `#fragment` heading anchors across `page.tsx`, `index.mdx`, `token-efficiency.mdx`, `benchmarks.mdx`, and `evals/baseline.json`.
- **Acceptance Criteria**:
  - `cd website && npx biome check "app/(home)/page.tsx" "scripts/test/checks.test.mjs" && npm run check && npm run lint:links && npm test && npm run build && npm run check:site` exits `0` with `0` errors and `0` Biome warnings on touched files.
  - `npm test` at repository root exits `0`.
