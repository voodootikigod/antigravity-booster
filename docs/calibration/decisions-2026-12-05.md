# Decision Gemma (`gemini-decision-1`) Live Calibration — 2026-12-05

- **Provider**: `gemini-decisions` (`POST https://generativelanguage.googleapis.com/v1beta/decisions`)
- **Model**: `gemini-decision-1`
- **Probed At**: `2026-12-05T17:42:53.759Z`
- **P50 Latency**: `240ms`
- **P95 Latency**: `258ms`
- **Total Input Tokens**: `2425`
- **Total Output Tokens**: `0` (non-generative System-1 scoring invariant)

## Batch Latency & Wire Telemetry

| Batch | Primitive Mode | Questions | Status | Latency (ms) | Input Tokens | Output Tokens |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| 1-Question Fast-Ship Check | `noul (1)` | 1 | PASS | 238 | 234 | 0 |
| 5-Lens Review Pre-Gate | `noul (5)` | 5 | PASS | 261 | 419 | 0 |
| 20-Ticket Coldstart Screen | `noul (20)` | 20 | PASS | 190 | 1366 | 0 |
| 4-Question Mixed Arbiter Triage | `batch (choice+score+noul)` | 4 | PASS | 242 | 406 | 0 |

## Verified Wire Invariants

- Single-POST shared `input` amortization across `1`, `5`, and `20`-question `noul` batches.
- Single-POST mixed-primitive `batch()` (`noul` + `choice` + `choice` + `score`) with ordered `string[]` `score.criteria` and continuous `[0, L - 1]` score normalization.
- Strictly `0` System-1 output tokens across every response.
