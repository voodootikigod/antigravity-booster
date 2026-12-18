# Roadmap: antigravity-booster adaptation to Gemini Helium (agy 1.5.30 & ADLC 1.13.0)

Delta audit since [roadmap-agy-1.5.30-adlc-1.13.0](roadmap-agy-1.5.30-adlc-1.13.0.md) and post-PR `#229` (`2ff6be7`). Produced by `/modernize` on 2026-12-18.

Claims marked `[changelog]` come from `https://antigravity.google/api/releases.json`, `https://antigravity.google/docs/models.md`, `https://antigravity.google/docs/business/models.md`, `https://antigravity.google/docs/changelog.md`, and `https://antigravity.google/blog/gemini-helium-in-google-antigravity/`. Claims marked `[registry]` come from `npm view` against the npm registry. Claims marked `[static]` were verified directly against the local repository (`2ff6be7`).

---

## 1. Upstream Delta & Static Audit Findings

### Model Release (`2026-12-18`): **Gemini Helium (`gemini-helium`)** `[changelog]`
- **New model family launched 2026-12-18 across all plans** (Free, Plus, Pro trials & paid, Ultra, Team, Workspace PAYG, Enterprise) `[changelog]`:
  - Base CLI ID: `gemini-helium` (no `-4-` infix) `[changelog]`.
  - Effort variants (4 slugs): `gemini-helium-low`, `gemini-helium-medium`, `gemini-helium-high` (default), `gemini-helium-xhigh` (`Extra` in UI) `[changelog]`.
  - Context window: up to 512K tokens `[changelog]`.
  - Performance profile: matches Gemini Hydrogen's top intelligence score at `High` using **>40% fewer output tokens**, runs up to **2x faster** at `Extra High`, improves SWE-sweep to **18.9%** at `Extra High` (vs Hydrogen's 13.5%), reduces repeat file reads by **54%**, and supports Orchestrator executor & parallel subagent workloads `[changelog]`.
  - Gemini Hydrogen (`gemini-4-hydrogen-{low,medium,high,xhigh}`) remains live across all plans `[changelog]`.
- **CLI, App & ADLC versions (unchanged since PR `#229`):**
  - `agy` CLI: `1.5.30` (2026-12-12) `[changelog]`.
  - Antigravity App: `2.42.0` (2026-12-17) `[changelog]`.
  - `@adlc/*` (`1.13.0`) & `@adlc/antigravity` (`1.7.0`) match latest npm registry `[registry]`.

### Booster Impact `[static]`
1. **`lib/models.mjs` (`MODELS`, `MODEL_ALIASES`, `DYNAMIC_EFFORT_BASE_MODELS`, `poolOf`, routing tiers & roles):**
   - `MODELS['gemini-flash']` has 4 Hydrogen slugs (`19` total `ALL_MODELS`) and does not yet include `gemini-helium-{low,medium,high,xhigh}` (`23` total `ALL_MODELS`).
   - `poolOf()` fallback only checks `flash` and `hydrogen` for `gemini-flash`, so unknown `helium-*` preview slugs would misroute to `gemini-pro`.
   - `DYNAMIC_EFFORT_BASE_MODELS` omits `'gemini-helium'`.
   - `sameFamilyProsecutorsFor()` checks `norm.includes('hydrogen')` but not `norm.includes('helium')`, which could allow a Helium builder to self-prosecute if Helium were ever in the fallback list.
   - Owner-approved routing promotion (2026-12-18): promote `gemini-helium` as the primary fast/efficiency tier model across `TIER_CANDIDATES` (`cheap`/`mid`), `ROLE_MODELS` (`coldstart`, `parallaxReader`, `probeDefault`, `reviewFleetAlternates`), fast `ARL_LENS_MODELS` (`evidence_runner`, `evidence_strategy`, `simplicity` fallback, `anti_slop` fallback), `RISK_TIERED_PROSECUTOR_CANDIDATES`, and `selectRiskTieredLensModel()`, retaining `gemini-4-hydrogen-*` as live fallbacks.
2. **Fixtures, Generated Reference & Docs:**
   - `test/fixtures/fake-agy` `models` output needs the 4 `gemini-helium-*` rows (`23` live models + `1` compat alias).
   - `skills/adversarial-review/references/models.json` needs regeneration via `node scripts/sync-models.mjs --offline --write`.
   - `website/content/docs/` (`concepts/pools-and-tiers.mdx`, `concepts/prosecution.mdx`, `reference/agy-integration.mdx`) and compiled bundles (`dist/agb.mjs`, `dist/mcp-server.mjs`) need sync.
3. **Ticket Store Hygiene:**
   - Archived the 3 completed `1.5.30` tickets from merged PR `#229` into `.adlc/ticket-archive/`.

---

## 2. Subsystem Delta Matrix

| Pillar | Existing (`2ff6be7`, `19` models) | Delta / Action (`Gemini Helium`, `23` models) |
| :--- | :--- | :--- |
| **1. Model Catalog & Dual-Pool Quota Routing** | `MODELS['gemini-flash']` holds 4 `gemini-4-hydrogen-*` slugs; `cheap`/`mid`, fast ARL lenses, and low-risk prosecutors default to Hydrogen. | Add `gemini-helium-{low,medium,high,xhigh}` to `MODELS['gemini-flash']`, `MODEL_ALIASES`, `DYNAMIC_EFFORT_BASE_MODELS`, and `poolOf()`; promote Helium ahead of Hydrogen across `cheap`/`mid`, `ROLE_MODELS`, fast ARL lenses, and risk-tiered prosecutors, keeping Hydrogen as live fallback. |
| **2. Subprocess Protocol & Structured Output** | `selectCliEffortFlag()` supports `DYNAMIC_EFFORT_BASE_MODELS` (`neon`, `hydrogen`, `carbon`). | Add `'gemini-helium'` to `DYNAMIC_EFFORT_BASE_MODELS` and verify `escalateModelSlugInFamily()` ladders `gemini-helium-low -> medium -> high -> xhigh`. |
| **3. Execution Timeouts & Watchdog Controls** | `MIN_AGY_VERSION = '1.5.30'` (`agy 1.5.30` current). | No change needed. |
| **4. ADLC Deep Integration & Binary Authority** | `@adlc/*` `1.13.0`, `@adlc/antigravity` `1.7.0` current; 3 completed `1.5.30` tickets in `.adlc/tickets/`. | Archive 3 completed `1.5.30` tickets; author & verify 2-ticket Gemini Helium DAG. |
| **5. Platform Sandboxing & Policy Guard** | Frozen rails (`lib/lock.mjs`, `lib/gates.mjs`, `hooks/**`, `bin/hook-runner.sh`, `vendor/cache/**`, `scripts/rails-guard-ci.mjs`). | Untouched; verified via `adlc rails-guard`. |
| **6. Deprecation & Codeweight Pruning** | `skills/adversarial-review/references/models.json` at `19` slugs. | Regenerate `models.json` to `23` slugs via `scripts/sync-models.mjs --offline --write`; keep `fake-agy` aligned. |

---

## 3. Verification Gates
- `npm test` (full offline test suite).
- `adlc hollow-test --base main` on `lib/models.mjs` (`0` survivors).
- `adlc rails-guard --base main --rails lib/lock.mjs --rails lib/gates.mjs --rails "vendor/cache/**" --rails scripts/rails-guard-ci.mjs --rails bin/hook-runner.sh --rails "hooks/**"`.
- `npm run build && npm run skills:check`.
- `npm --prefix website run check && npm --prefix website test`.
- `adlc ticket doctor` & `adlc gate-manifest verify --allow-legacy-unsigned`.

---

## 4. Implementation Ticket DAG

### Canonical Machine-Readable Ticket Plan

```json
{
  "repo": "/home/antigravity/voodootikigod/antigravity-booster",
  "base": "feat/modernize-gemini-helium",
  "concurrencyCap": 2,
  "disableOrchestrator": true,
  "allowBreakingTestMigration": true,
  "gate": {
    "test": "npm test"
  },
  "tickets": [
    {
      "id": "t-gemini-helium-catalog-routing",
      "title": "Add Gemini Helium to model catalog and promote it as primary fast/efficiency tier model",
      "body": "Integrate Gemini Helium (`gemini-helium-{low,medium,high,xhigh}`, launched 2026-12-18) into booster's model registry, routing tables, fixtures, and tests:\n1. In `lib/models.mjs`: add `gemini-helium-{low,medium,high,xhigh}` to `MODELS['gemini-flash']` ahead of Hydrogen (`ALL_MODELS` = 23); add `gemini helium (low|medium|high|xhigh)` to `MODEL_ALIASES`; add `'gemini-helium'` to `DYNAMIC_EFFORT_BASE_MODELS`; include `normalized.includes('helium')` in `poolOf()` -> `'gemini-flash'`; handle `norm.includes('helium')` in `sameFamilyProsecutorsFor()`; promote `gemini-helium-*` ahead of `gemini-4-hydrogen-*` in `TIER_CANDIDATES` (`cheap`, `mid`), `PROSECUTOR_CANDIDATES`, `ARL_LENS_MODELS` (`simplicity` fallback, `evidence_runner` primary, `anti_slop` fallback, `evidence_strategy` primary), `ROLE_MODELS` (`coldstart`, `parallaxReader`, `probeDefault`, `reviewFleetAlternates`), `RISK_TIERED_PROSECUTOR_CANDIDATES`, and `selectRiskTieredLensModel()` while keeping `gemini-4-hydrogen-*` as live fallbacks.\n2. Update `test/fixtures/fake-agy` `models` output with the 4 `gemini-helium-*` entries and regenerate `skills/adversarial-review/references/models.json` via `node scripts/sync-models.mjs --offline --write`.\n3. Update and extend tests & evals (`test/models-registry.test.mjs`, `test/models-live-catalog.test.mjs`, `test/sync-models.test.mjs`, `test/orchestrator-routing.test.mjs`, `test/review-arl.test.mjs`, `test/workflow-emit.test.mjs`, `test/pools.test.mjs`, `test/unit.test.mjs`, `test/agy-json-schema.test.mjs`, `test/agy-1-5-9-print.test.mjs`, `test/remote-control-and-mobile.test.mjs`, `evals/v13-enhancements-bench.mjs`).",
      "scope": [
        "lib/models.mjs",
        "skills/adversarial-review/references/models.json",
        "test/fixtures/fake-agy",
        "test/models-registry.test.mjs",
        "test/models-live-catalog.test.mjs",
        "test/sync-models.test.mjs",
        "test/orchestrator-routing.test.mjs",
        "test/review-arl.test.mjs",
        "test/workflow-emit.test.mjs",
        "test/pools.test.mjs",
        "test/unit.test.mjs",
        "test/agy-json-schema.test.mjs",
        "test/agy-1-5-9-print.test.mjs",
        "test/remote-control-and-mobile.test.mjs",
        "evals/v13-enhancements-bench.mjs"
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
          "to": "t-gemini-helium-docs-bundles"
        }
      ],
      "tier": "mid",
      "pool_hint": "gemini"
    },
    {
      "id": "t-gemini-helium-docs-bundles",
      "title": "Refresh docs and rebuild dist bundles for Gemini Helium",
      "body": "Synchronize documentation and compiled bundles with Gemini Helium:\n1. Update `website/content/docs/concepts/pools-and-tiers.mdx`, `website/content/docs/concepts/prosecution.mdx`, and `website/content/docs/reference/agy-integration.mdx` to document Gemini Helium (`gemini-helium-{low,medium,high,xhigh}`) as the primary `gemini-flash` fast/efficiency model with Hydrogen as fallback.\n2. Run `npm run build` and `npm --prefix website run check && npm --prefix website test` to confirm zero bundle or reference drift.",
      "scope": [
        "website/content/docs/**",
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
