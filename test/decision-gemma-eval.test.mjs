import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runDecisionGemmaComparatorBenchmark,
  runDecisionGemmaRecipeCalibrationBenchmark,
} from '../evals/decision-gemma-bench.mjs';
import { ROLE_MODELS } from '../lib/models.mjs';

const BENCH_URL = new URL('../evals/decision-gemma-bench.mjs', import.meta.url).href;
const ARM_KEYS = [
  'defaultAgy',
  'agyBestPractices',
  'preV2Agb',
  'agbTier0Core',
  'agbTier1Codegraph',
  'agbFlashJsonGate',
  'agbPerItemSystem1Jev',
  'agbDecisionGemma',
];
const AGB_ARM_KEYS = ARM_KEYS.slice(2);
const ENV_KEYS = ['NODE_ENV', 'NODE_TEST_CONTEXT', 'AGB_AGY_BIN', 'AGB_DECISION_BATCH', 'FAKE_HOLLOW_TEST_MODE', 'GEMINI_API_KEY'];

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
}

let comparatorPromise;
const comparator = () => (comparatorPromise ??= runDecisionGemmaComparatorBenchmark());

test('comparator: hermetic 8-arm harness shape and acceptance checks', { timeout: 240_000 }, async () => {
  const before = snapshotEnv();
  const r = await comparator();
  assert.deepEqual(snapshotEnv(), before, 'env restored');
  assert.equal(r.harnessMode, 'hermetic_mock_system2_with_real_wire_system1');
  assert.equal(r.workloadTickets, 6);
  assert.equal(r.plantedDefectsAndMutants, 2);
  assert.deepEqual(Object.keys(r.arms), ARM_KEYS);
  for (const key of ARM_KEYS) {
    const arm = r.arms[key];
    assert.equal(arm.totalPlantedDefectsAndMutants, 2);
    for (const f of [
      'label',
      'provider',
      'buildAgyRequests',
      'buildBillableTokens',
      'verificationAgyPoolRequests',
      'verificationBillableTokens',
      'system1HttpRequests',
      'system1InputTokens',
      'system1OutputTokens',
      'gateAgyRequests',
      'gateOutputTokens',
      'system2AgyPoolRequests',
      'system2BillableTokens',
      'totalBillableTokens',
      'defectsAndMutantsCaught',
      'recall',
    ]) {
      assert.ok(f in arm, `${key}.${f}`);
    }
    assert.equal(arm.buildAgyRequests, 6, `${key} meters all 6 builder turns`);
    assert.equal(arm.buildBillableTokens, r.arms.defaultAgy.buildBillableTokens, `${key} shares identical build baseline`);
    assert.equal(arm.totalBillableTokens, arm.buildBillableTokens + arm.verificationBillableTokens);
    assert.equal(arm.system1OutputTokens, 0);
    assert.equal(arm.recall, arm.defectsAndMutantsCaught / 2);
  }
  for (const key of AGB_ARM_KEYS) assert.equal(r.arms[key].recall, 1.0, `${key} recall`);
  assert.ok(r.arms.defaultAgy.recall < 1);
  assert.ok(r.arms.agyBestPractices.recall < 1);
  assert.ok(r.arms.agyBestPractices.recall >= r.arms.defaultAgy.recall);

  const gemma = r.arms.agbDecisionGemma;
  const flash = r.arms.agbFlashJsonGate;
  const jev = r.arms.agbPerItemSystem1Jev;
  assert.equal(gemma.provider, 'gemini-decisions');
  assert.equal(jev.provider, 'jev');
  assert.equal(gemma.gateAgyRequests, 0);
  assert.equal(gemma.gateOutputTokens, 0);
  assert.ok(flash.gateAgyRequests > 0);
  assert.ok(flash.gateOutputTokens > 0);
  assert.equal(flash.system1HttpRequests, 0);
  assert.ok(gemma.system1HttpRequests > 0);
  assert.ok(jev.system1HttpRequests > gemma.system1HttpRequests);
  const diag = JSON.stringify({ comparisons: r.comparisons, arms: r.arms });
  assert.ok(r.comparisons.sharedInputWireSavingsVsJevPct >= 50, diag);
  assert.ok(r.comparisons.httpRequestsSavedVsJev > 0, diag);
  assert.ok(r.comparisons.verificationTokenReductionVsFlashJsonGatePct > 0, diag);
  assert.ok(r.comparisons.tokenReductionVsFlashJsonGatePct > 0, diag);
  assert.ok(r.comparisons.agyPoolRequestsSavedVsFlashJsonGate > 0, diag);
  assert.ok(r.comparisons.verificationTokenReductionVsPreV2Pct >= 85, diag);
  assert.ok(r.comparisons.tokenReductionVsPreV2Pct >= 75, diag);
  assert.ok(r.arms.agbTier1Codegraph.verificationBillableTokens < r.arms.agbTier0Core.verificationBillableTokens);
  assert.ok(r.arms.agbDecisionGemma.verificationBillableTokens < r.arms.agbFlashJsonGate.verificationBillableTokens);
  assert.ok(r.arms.agbFlashJsonGate.verificationBillableTokens < r.arms.agbPerItemSystem1Jev.verificationBillableTokens);
  assert.ok(r.arms.agbPerItemSystem1Jev.verificationBillableTokens < r.arms.agbTier1Codegraph.verificationBillableTokens);
  assert.ok(r.arms.agbTier0Core.verificationBillableTokens < r.arms.preV2Agb.verificationBillableTokens);
  assert.equal(r.ok, true, diag);

  assert.deepEqual(r.calibrationPriors, {
    geminiDecisionInputUsdPer1M: 0.1,
    geminiDecisionOutputUsdPer1M: 0,
    referenceLatencyMsRange: [131, 223],
  });
  for (const k of Object.keys(r.comparisons)) assert.ok(Number.isFinite(r.comparisons[k]), k);
});

test('comparator: no internal model codenames or temp paths leak into exported results', async () => {
  const r = await comparator();
  const json = JSON.stringify(r);
  assert.ok(!json.includes(ROLE_MODELS.coldstart));
  assert.ok(!/hydrogen|argon|neon|carbon/i.test(json));
  assert.ok(!json.includes(tmpdir()));
  assert.ok(!/agb-eval-dg-/.test(json));
});

test('comparator: token metrics are deterministic across runs', { timeout: 240_000 }, async () => {
  const a = await comparator();
  const b = await runDecisionGemmaComparatorBenchmark();
  assert.deepEqual(b.arms, a.arms);
  assert.deepEqual(b.comparisons, a.comparisons);
});

test('recipe calibration: 24 deterministic wire/safety-floor cases pass', async () => {
  const before = snapshotEnv();
  const r = await runDecisionGemmaRecipeCalibrationBenchmark();
  assert.deepEqual(snapshotEnv(), before, 'env restored');
  const failed = Object.entries(r.recipes).flatMap(([recipe, v]) =>
    v.cases.filter((c) => !c.ok).map((c) => `${recipe}:${c.name}`),
  );
  assert.deepEqual(failed, []);
  assert.equal(r.totalCases, 24);
  assert.equal(r.passedCases, 24);
  assert.equal(r.passRate, 1);
  assert.deepEqual(Object.keys(r.recipes), [
    'scoreColdstartTickets',
    'screenTicketFastShip',
    'gateReviewLenses',
    'triageFindingsSystemOne',
  ]);
  for (const v of Object.values(r.recipes)) assert.equal(v.total, 6);
  assert.equal(r.zeroSystem1OutputTokensVerified, true);
  assert.equal(r.sharedInputBatchVerified, true);
  assert.equal(r.singlePassMixedBatchVerified, true);
  assert.equal(r.keyScrubVerified, true);
  assert.equal(r.ok, true);
  assert.ok(!JSON.stringify(r).includes('AIza'));
});

test('benchmarks restore env and temp dirs under NODE_ENV=production', { timeout: 300_000 }, () => {
  const scratchTmp = mkdtempSync(join(tmpdir(), 'agb-dg-prod-tmp-'));
  try {
    const script = `
      import { runDecisionGemmaComparatorBenchmark, runDecisionGemmaRecipeCalibrationBenchmark } from ${JSON.stringify(BENCH_URL)};
      const keys = ['NODE_ENV','NODE_TEST_CONTEXT','AGB_AGY_BIN','AGB_ADLC_BIN','AGB_DECISION_BATCH','FAKE_HOLLOW_TEST_MODE','FAKE_STATE_DIR','GEMINI_API_KEY','PATH'];
      const snap = () => Object.fromEntries(keys.map((k) => [k, process.env[k]]));
      const before = snap();
      const comparator = await runDecisionGemmaComparatorBenchmark();
      const recipes = await runDecisionGemmaRecipeCalibrationBenchmark();
      const after = snap();
      console.log(JSON.stringify({ before, after, comparatorOk: comparator.ok, recipesOk: recipes.ok, passed: recipes.passedCases }));
    `;
    const env = { ...process.env, NODE_ENV: 'production', TMPDIR: scratchTmp };
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env,
      encoding: 'utf8',
      timeout: 280_000,
      cwd: fileURLToPath(new URL('..', import.meta.url)),
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split('\n').at(-1));
    assert.equal(out.comparatorOk, true);
    assert.equal(out.recipesOk, true);
    assert.equal(out.passed, 24);
    assert.deepEqual(out.after, out.before);
    assert.equal(out.after.NODE_ENV, 'production');
    assert.equal(out.after.NODE_TEST_CONTEXT, undefined);
    assert.deepEqual(readdirSync(scratchTmp), [], 'no leftover temp directories');
  } finally {
    rmSync(scratchTmp, { recursive: true, force: true });
  }
});
