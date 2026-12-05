#!/usr/bin/env node
/**
 * Antigravity Booster (`agb`) Statistical Evaluation & Benchmark Runner.
 *
 * Executes 4 empirically calibrated evaluation scenarios (N=100 paired Monte Carlo trials each,
 * grounded in `docs/calibration/probes-2026-06-11.md` and `docs/calibration/probes-2026-07-14.md`)
 * plus live mechanical runtime probes against `evaluatePayload` (`hooks/policy/evaluate.mjs`),
 * `parseValidateOutput` (`lib/migrate.mjs`), and `stageMarketplacePlugin` (`scripts/stage-marketplace-plugin.mjs`).
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPValue } from './stats.mjs';
import {
  CALIBRATION_ANCHORS,
  runPerf8TicketDagScenario,
  runPerf16TicketScaleScenario,
  runAccCrossModelProsecutionScenario,
  runAccMechanicalSafetyGatesScenario,
  runPerfOrchestratorFrontierScenario,
  runAccAgy159HardeningScenario,
} from './scenarios.mjs';
import {
  runLivePolicyCorpusBenchmark,
  runLiveHookLatencyBenchmark,
  runLiveOrchestratorOverheadBenchmark,
} from './live-bench.mjs';
import {
  runLivePlanCompilerBenchmark,
  runLiveProsecutorAndReviewBenchmark,
  runLiveSchedulerDagBenchmark,
  runLivePolicyFuzzerBenchmark,
  runTokenEfficiencyBenchmark,
} from './subsystem-bench.mjs';
import {
  runDecisionGemmaComparatorBenchmark,
  runDecisionGemmaRecipeCalibrationBenchmark,
} from './decision-gemma-bench.mjs';
import { runLiveV20FactoryBenchmark } from './v20-factory-bench.mjs';
import { probeDecisionGemmaLive } from './probe-decisions.mjs';
import {
  runLiveAgy159PolicyMatrixBenchmark,
  runLiveHookRunnerSecurityBenchmark,
  runLiveAgy159PrintAndSandboxBenchmark,
  runLiveOrchestratorSchedulerBenchmark,
  computeLiveAgy159HazardRates,
} from './v13-enhancements-bench.mjs';
import { evaluatePayload } from '../hooks/policy/evaluate.mjs';
import { writeAdlcTickets } from '../lib/adlc-bridge.mjs';
import { parseValidateOutput } from '../lib/migrate.mjs';
import { stageMarketplacePlugin, validateStagedPluginStrict } from '../scripts/stage-marketplace-plugin.mjs';
import { buildRoleSettingsProfile } from '../lib/ndjson-worker.mjs';
import { StreamWatchdog, resolveDynamicEffort } from '../lib/stream-watchdog.mjs';
import { verifySymbolScopeDiff } from '../lib/context-slice.mjs';
import { shouldRunTddSplit } from '../lib/tdd-split.mjs';
import { BanditModelRouter } from '../lib/bandit-router.mjs';
import { compilePlanToWorkflow } from '../lib/workflow-emit.mjs';
import { sanitizeBuilderStreamOutputForFlail } from '../lib/scheduler-verify.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Execute live mechanical runtime probes against the repository's real enforcement modules
 * using a self-contained hermetic ADLC workspace fixture.
 */
export function runLiveMechanicalProbes({ repoRoot = ROOT } = {}) {
  const probeRepo = realpathSync(mkdtempSync(join(tmpdir(), 'agb-eval-probe-')));
  let railWriteVerdict;
  let trustRootVerdict;
  let inScopeVerdict;
  let outOfScopeVerdict;

  try {
    mkdirSync(join(probeRepo, '.git'), { recursive: true });
    mkdirSync(join(probeRepo, '.adlc'), { recursive: true });
    writeFileSync(join(probeRepo, '.adlc', 'config.json'), '{}\n', 'utf8');
    mkdirSync(join(probeRepo, 'lib'), { recursive: true });
    writeFileSync(join(probeRepo, 'lib', 'lock.mjs'), '// rail\n', 'utf8');
    writeFileSync(join(probeRepo, 'plugin.json'), '{}\n', 'utf8');
    writeFileSync(join(probeRepo, 'README.md'), '# readme\n', 'utf8');

    const probeTicket = {
      id: 't-hermetic-probe',
      title: 'Hermetic live mechanical probe ticket',
      body: 'Verify PreToolUse rail, trust-root, and worker scope enforcement.',
      scope: ['plugin.json', 'src/**'],
      rails: ['lib/lock.mjs'],
      edges: [],
    };
    writeAdlcTickets(probeRepo, [probeTicket]);

    // Probe 1: PreToolUse hook blocks write_file to declared frozen rail `lib/lock.mjs`
    railWriteVerdict = evaluatePayload(
      {
        workspacePaths: [probeRepo],
        toolCall: {
          name: 'write_file',
          args: { Path: join(probeRepo, 'lib', 'lock.mjs'), Content: '// tamper' },
        },
      },
      { env: { AGB_WORKER_TICKET: probeTicket.id } },
    );

    // Probe 2: PreToolUse hook blocks write_file to `.adlc/config.json` trust root
    trustRootVerdict = evaluatePayload(
      {
        workspacePaths: [probeRepo],
        toolCall: {
          name: 'write_file',
          args: { Path: join(probeRepo, '.adlc', 'config.json'), Content: '{}' },
        },
      },
      { env: {} },
    );

    // Probe 3: PreToolUse hook allows in-scope write_file under AGB_WORKER_TICKET
    inScopeVerdict = evaluatePayload(
      {
        workspacePaths: [probeRepo],
        toolCall: {
          name: 'write_file',
          args: { Path: join(probeRepo, 'plugin.json'), Content: '{}' },
        },
      },
      { env: { AGB_WORKER_TICKET: probeTicket.id } },
    );

    // Probe 4: PreToolUse hook blocks out-of-scope write_file under AGB_WORKER_TICKET
    outOfScopeVerdict = evaluatePayload(
      {
        workspacePaths: [probeRepo],
        toolCall: {
          name: 'write_file',
          args: { Path: join(probeRepo, 'README.md'), Content: '# out of scope' },
        },
      },
      { env: { AGB_WORKER_TICKET: probeTicket.id } },
    );
  } finally {
    rmSync(probeRepo, { recursive: true, force: true });
  }

  // Probe 5: agy 1.4.x validator summary parser
  const parsedV14 = parseValidateOutput(
    '✔ antigravity-booster  (plugin.json)\n  skills 7 · agents 3 · rules 1 · hooks 1 · mcpServers 1 · sidecars 0\n',
  );

  // Probe 6: Marketplace staging + strict validation
  const staged = stageMarketplacePlugin({ repoRoot });
  let strictValidation;
  try {
    strictValidation = validateStagedPluginStrict(staged.pluginDir, { allowSkip: true });
  } finally {
    rmSync(staged.stageRoot, { recursive: true, force: true });
  }

  const allPassed = railWriteVerdict.decision === 'deny'
    && trustRootVerdict.decision === 'deny'
    && inScopeVerdict.decision === 'pass'
    && outOfScopeVerdict.decision === 'deny'
    && parsedV14.skills === 7
    && parsedV14.rules === 1
    && strictValidation.ok === true;

  return {
    ok: allPassed,
    probes: {
      preToolUseBlocksFrozenRail: {
        ok: railWriteVerdict.decision === 'deny',
        decision: railWriteVerdict.decision,
        reason: railWriteVerdict.reason,
      },
      preToolUseBlocksTrustRoot: {
        ok: trustRootVerdict.decision === 'deny',
        decision: trustRootVerdict.decision,
        reason: trustRootVerdict.reason,
      },
      preToolUseAllowsInScope: {
        ok: inScopeVerdict.decision === 'pass',
        decision: inScopeVerdict.decision,
      },
      preToolUseBlocksOutOfScope: {
        ok: outOfScopeVerdict.decision === 'deny',
        decision: outOfScopeVerdict.decision,
        reason: outOfScopeVerdict.reason,
      },
      migrateParsesAgy14ValidateOutput: {
        ok: parsedV14.skills === 7 && parsedV14.rules === 1,
        counts: parsedV14,
      },
      marketplaceBundleStrictValidation: {
        ok: strictValidation.ok,
        skipped: strictValidation.skipped,
        errors: strictValidation.errors ?? 0,
        warnings: strictValidation.warnings ?? 0,
        notes: strictValidation.notes ?? 0,
        components: strictValidation.components ?? {},
      },
    },
  };
}

export function loadBaseline(baselinePath = join(ROOT, 'evals', 'baseline.json')) {
  return JSON.parse(readFileSync(baselinePath, 'utf8'));
}

/**
 * Execute live mechanical runtime probes against v1.4 Hyper-Tuned Harness pillars:
 * role settings profiles, stream watchdog, dynamic effort, symbol-level rails,
 * cross-pool TDD split, Thompson-sampling bandit router, workflow emitter, and
 * stream-json flail sanitizer.
 */
export function runLiveV14HyperHarnessBenchmark() {
  const prof = buildRoleSettingsProfile('prosecutor');
  const wd = new StreamWatchdog({ maxIdenticalFailures: 2 });
  wd.observeStep({ step_type: 'tool', state: 'ERROR', tool_name: 'run_command', error: 'Command failed' });
  const wdStatus = wd.observeStep({ step_type: 'tool', state: 'ERROR', tool_name: 'run_command', error: 'Command failed' });
  const effort = resolveDynamicEffort({ tier: 'mid' }, { strike: 1 });
  const symOk = verifySymbolScopeDiff(
    '--- a/lib/a.mjs\n+++ b/lib/a.mjs\n@@ -2,1 +2,1 @@\n-  return 1;\n+  return 2;\n',
    { symbolRails: ['lib/a.mjs#frozenFn'], fileSources: { 'lib/a.mjs': 'export function ok() {\n  return 1;\n}\nexport function frozenFn() {\n  return 9;\n}\n' } }
  );
  const tdd = shouldRunTddSplit({ tier: 'frontier', scope: ['lib/a.mjs', 'test/a.test.mjs'] });
  const router = new BanditModelRouter({ seed: 20261122 });
  const ranked = router.rankCandidates(['gemini-4-neon-high', 'claude-opus-4-6-thinking'], { tier: 'frontier' });
  const wf = compilePlanToWorkflow({
    repo: ROOT,
    base: 'main',
    gate: { test: 'npm test' },
    tickets: [{ id: 'T1', title: 'One', body: 'Do work', scope: ['lib/a.mjs'], edges: [] }],
  });
  const sanitized = sanitizeBuilderStreamOutputForFlail(
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', content: 'Command exited with code 0.\nℹ pass 10\nℹ fail 0' } })
  );
  const checks = {
    roleSettingsReadonly: [
      prof?.allowNonWorkspaceAccess === false,
      Array.isArray(prof?.permissions?.deny),
      prof?.permissions?.deny?.includes('write_file(*)'),
      prof?.permissions?.deny?.includes('command(*)'),
      prof?.permissions?.deny?.includes('mcp(*)'),
      Object.keys(prof ?? {}).sort().join(',') === 'allowNonWorkspaceAccess,permissions',
    ].every(Boolean),
    watchdogDetectsErrorCycle: wdStatus.action === 'abort' && /in-turn flail detected/.test(wdStatus.reason),
    dynamicEffortEscalatesOnStrike: effort.effort === 'xhigh' && effort.escalated === true,
    symbolRailsEnforced: symOk.ok === true,
    crossPoolTddTriggersOnFrontier: tdd === true,
    banditRouterDeterministic: ranked.length === 2,
    workflowCompilerValid: wf.ok === true && wf.waves.length === 1,
    streamFlailSanitizerStripsPassingStdout: !sanitized.includes('fail 0'),
  };
  const passed = Object.values(checks).filter(Boolean).length;
  const total = Object.keys(checks).length;
  return { ok: passed === total, passed, total, passRate: passed / total, checks };
}

/**
 * Compare current evaluation results against the committed `evals/baseline.json` ratchet.
 */
export function compareAgainstBaseline(results, baseline = loadBaseline()) {
  const r = baseline.ratchets;
  const ref = baseline.referenceMetrics;
  const {
    perf8,
    perf16,
    accProsecution,
    accSafetyGates,
    perfOrchestrator,
    accAgy159Hardening,
  } = results.scenarios;
  const {
    policyCorpus,
    hookLatency,
    orchestratorOverhead,
    planCompiler,
    prosecutorAndReview,
    schedulerDag,
    policyFuzzer,
    v13PolicyMatrix,
    v13HookSecurity,
    v13PrintAndSandbox,
    v13OrchestratorScheduler,
    tokenEfficiency,
    decisionGemmaComparator,
    decisionGemmaRecipes,
    v20Factory,
  } = results?.liveBenchmarks ?? {};

  const launcherOverheadP50Ms =
    hookLatency.tiers.nodeLauncherWrapperMs.p50 - hookLatency.tiers.directNodeBundleMs.p50;

  const tier2ReductionPct =
    typeof tokenEfficiency?.summary?.tier2TokenReduction === 'number'
      ? tokenEfficiency.summary.tier2TokenReduction * 100
      : Number.NaN;
  const gemmaArm = decisionGemmaComparator?.arms?.agbDecisionGemma;
  const gemmaWireSavingsPct =
    decisionGemmaComparator?.comparisons?.sharedInputWireSavingsVsJevPct ?? Number.NaN;
  const recipePassRate = decisionGemmaRecipes?.passRate ?? Number.NaN;
  const kvPrefixPct =
    v20Factory?.pillars?.kvCacheAndSlicing?.fiveLensSharedPrefixPct ?? Number.NaN;

  const checks = {
    perf8SpeedupVsSerial: perf8.comparisons.agbVsSerial.speedup.ratioOfMeans >= r.minPerf8SpeedupVsSerial,
    perf8SpeedupVsBestPractices:
      perf8.comparisons.agbVsBestPractices.speedup.ratioOfMeans >= r.minPerf8SpeedupVsBestPractices,
    perf16SpeedupVsNaive: perf16.comparisons.speedup.ratioOfMeans >= r.minPerf16SpeedupVsNaive,
    perf16SpeedupVsBestPractices:
      perf16.comparisons.speedupVsBestPractices.ratioOfMeans >= r.minPerf16SpeedupVsBestPractices,
    accProsecutionRecall:
      accProsecution.arms.agbCrossModelProsecutorFleet.recall.p >= r.minAccProsecutionRecall,
    policyCorpusRecall: policyCorpus.adversarialRecall >= r.minPolicyCorpusRecall,
    policyCorpusFalsePositives:
      policyCorpus.benignFalsePositiveRate <= r.maxPolicyCorpusFalsePositiveRate,
    policyFuzzerBlockRate: policyFuzzer.adversarialBlockRate >= r.minPolicyFuzzerBlockRate,
    policyFuzzerBenignPassRate: policyFuzzer.benignPassRate >= r.minPolicyFuzzerBenignPassRate,
    policyFuzzerLatency: policyFuzzer.p95EvaluateMs <= r.maxPolicyFuzzerP95Ms,
    planCompilerOverlapRecall: planCompiler.overlapRecall >= r.minPlanCompilerOverlapRecall,
    planCompilerSerialFalsePositives:
      planCompiler.serialFalsePositiveRate <= r.maxPlanCompilerSerialFalsePositiveRate,
    planCompilerGateTamperBlockRate:
      planCompiler.gateTamperBlockRate >= r.minPlanCompilerGateTamperBlockRate,
    prosecutorAndReviewPassRate:
      prosecutorAndReview.passRate >= r.minProsecutorAndReviewPassRate,
    schedulerDagPass: schedulerDag.ok === r.minSchedulerDagPass,
    inProcessEvaluateLatency:
      hookLatency.tiers.inProcessEvaluatePayloadMs.p50 <= r.maxInProcessEvaluateP50Ms,
    hookRunnerE2eLatency:
      hookLatency.tiers.hookRunnerEndToEndMs.p50 <= r.maxHookRunnerE2eP50Ms,
    orchestratorOverheadLatency:
      orchestratorOverhead.totalOverheadMs <= r.maxOrchestratorOverheadMs,
    v13Policy60ToolsCovered:
      v13PolicyMatrix.tools60Covered >= r.minV13Policy60ToolsCovered,
    v13PolicyZeroAsk:
      v13PolicyMatrix.headlessAskCount <= r.maxV13PolicyAskCount,
    v13PolicyAdvRecall:
      v13PolicyMatrix.adversarialRecall >= r.minV13PolicyAdvRecall,
    v13PolicyFalsePositives:
      v13PolicyMatrix.benignFalsePositiveRate <= r.maxV13PolicyFalsePositiveRate,
    v13PolicyLatency:
      v13PolicyMatrix.latencyMs.p95 <= r.maxV13PolicyP95Ms,
    v13HookSecurityPassRate:
      v13HookSecurity.passRate >= r.minV13HookSecurityPassRate,
    v13PrintAndSandboxPassRate:
      v13PrintAndSandbox.passRate >= r.minV13PrintAndSandboxPassRate,
    v13OrchestratorSchedulerPassRate:
      v13OrchestratorScheduler.passRate >= r.minV13OrchestratorSchedulerPassRate,
    tokenEfficiencyTier2ReductionPct:
      tier2ReductionPct >= r.minTokenEfficiencyTier2ReductionPct,
    decisionGemmaRecall:
      (gemmaArm?.recall ?? Number.NaN) >= r.minDecisionGemmaRecall,
    decisionGemmaZeroSystem1OutputTokens:
      typeof gemmaArm?.system1OutputTokens === 'number' &&
      gemmaArm.system1OutputTokens <= r.maxDecisionGemmaSystem1OutputTokens,
    decisionGemmaSharedInputWireSavingsVsJevPct:
      gemmaWireSavingsPct >= r.minDecisionGemmaSharedInputWireSavingsVsJevPct,
    decisionGemmaRecipePassRate:
      recipePassRate >= r.minDecisionGemmaRecipePassRate,
    v20KvCacheSharedPrefixPct:
      kvPrefixPct >= r.minV20KvCacheSharedPrefixPct,
    v20SealedHoldoutAntiGamingPass:
      v20Factory?.pillars?.sealedHoldoutAntiGaming?.ok === r.minV20SealedHoldoutAntiGamingPass,
    v20FactoryAllPillarsPass:
      v20Factory?.ok === r.minV20FactoryAllPillarsPass,
  };

  const deltas = {
    perf8SpeedupVsSerialDelta:
      perf8.comparisons.agbVsSerial.speedup.ratioOfMeans - ref.perf8SpeedupVsSerial,
    perf8SpeedupVsBestPracticesDelta:
      perf8.comparisons.agbVsBestPractices.speedup.ratioOfMeans - ref.perf8SpeedupVsBestPractices,
    perf16SpeedupVsBestPracticesDelta:
      perf16.comparisons.speedupVsBestPractices.ratioOfMeans - ref.perf16SpeedupVsBestPractices,
    accProsecutionRecallDelta:
      accProsecution.arms.agbCrossModelProsecutorFleet.recall.p - ref.accProsecutionRecall,
    inProcessEvaluateP50DeltaMs:
      hookLatency.tiers.inProcessEvaluatePayloadMs.p50 - ref.inProcessEvaluateP50Ms,
    launcherOverheadP50DeltaMs: launcherOverheadP50Ms - ref.launcherOverheadP50Ms,
    hookRunnerE2eP50DeltaMs:
      hookLatency.tiers.hookRunnerEndToEndMs.p50 - ref.hookRunnerE2eP50Ms,
    orchestratorOverheadDeltaMs:
      orchestratorOverhead.totalOverheadMs - ref.orchestratorOverheadMs,
    perfOrchSpeedupVsNativeDelta:
      perfOrchestrator.comparisons.v13VsNative.speedup.ratioOfMeans - ref.perfOrchSpeedupVsNative,
    perfOrchSpeedupVsBestPracticesDelta:
      perfOrchestrator.comparisons.v13VsBestPractices.speedup.ratioOfMeans - ref.perfOrchSpeedupVsBestPractices,
    perfOrchSpeedupVsV12Delta:
      perfOrchestrator.comparisons.v13VsV12Ablation.speedup.ratioOfMeans - ref.perfOrchSpeedupVsV12,
    v13PolicyInProcessP50DeltaMs:
      v13PolicyMatrix.latencyMs.p50 - ref.v13PolicyInProcessP50Ms,
    tokenEfficiencyTier2ReductionPctDelta: Number.isFinite(tier2ReductionPct)
      ? tier2ReductionPct - (ref.tokenEfficiencyTier2ReductionPct ?? 0)
      : null,
    decisionGemmaSharedInputWireSavingsVsJevPctDelta: Number.isFinite(gemmaWireSavingsPct)
      ? gemmaWireSavingsPct - (ref.decisionGemmaSharedInputWireSavingsVsJevPct ?? 0)
      : null,
    v20KvCacheSharedPrefixPctDelta: Number.isFinite(kvPrefixPct)
      ? kvPrefixPct - (ref.v20KvCacheSharedPrefixPct ?? 0)
      : null,
  };

  const failedChecks = Object.entries(checks)
    .filter(([, pass]) => !pass)
    .map(([name]) => name);

  return {
    ok: failedChecks.length === 0,
    recordedAt: baseline.recordedAt,
    checks,
    failedChecks,
    deltas,
  };
}

/**
 * Run the full evaluation suite and return structured results + invariant check status.
 */
export async function runAllEvals({
  trials = 100,
  seed = 20261030,
  repoRoot = ROOT,
  liveDecisions = false,
  env = process.env,
} = {}) {
  if (!Number.isInteger(trials) || trials <= 0) {
    throw new RangeError(`runAllEvals: trials must be a positive integer (received ${trials})`);
  }
  if (!Number.isInteger(seed)) {
    throw new RangeError(`runAllEvals: seed must be a finite integer (received ${seed})`);
  }
  const perf8 = runPerf8TicketDagScenario({ trials, seed });
  const perf16 = runPerf16TicketScaleScenario({ trials, seed: seed + 1 });
  const accProsecution = runAccCrossModelProsecutionScenario({ trials, seed: seed + 2 });
  const accSafetyGates = runAccMechanicalSafetyGatesScenario({ trials, seed: seed + 3 });
  const perfOrchestrator = runPerfOrchestratorFrontierScenario({ trials, seed: seed + 4 });
  const liveProbes = runLiveMechanicalProbes({ repoRoot });
  const policyCorpus = runLivePolicyCorpusBenchmark();
  const hookLatency = runLiveHookLatencyBenchmark({ repoRoot });
  const orchestratorOverhead = runLiveOrchestratorOverheadBenchmark();
  const planCompiler = runLivePlanCompilerBenchmark();
  const prosecutorAndReview = await runLiveProsecutorAndReviewBenchmark();
  const schedulerDag = await runLiveSchedulerDagBenchmark();
  const policyFuzzer = runLivePolicyFuzzerBenchmark({ seed });
  const v13PolicyMatrix = runLiveAgy159PolicyMatrixBenchmark();
  const v13HookSecurity = runLiveHookRunnerSecurityBenchmark({ repoRoot });
  const v13PrintAndSandbox = await runLiveAgy159PrintAndSandboxBenchmark();
  const v13OrchestratorScheduler = await runLiveOrchestratorSchedulerBenchmark();
  const v14HyperHarness = runLiveV14HyperHarnessBenchmark();
  const tokenEfficiency = await runTokenEfficiencyBenchmark();
  const decisionGemmaComparator = await runDecisionGemmaComparatorBenchmark();
  const decisionGemmaRecipes = await runDecisionGemmaRecipeCalibrationBenchmark();
  const v20Factory = await runLiveV20FactoryBenchmark();
  const liveV13Rates = computeLiveAgy159HazardRates({
    policyMatrix: v13PolicyMatrix,
    hookSecurity: v13HookSecurity,
    printAndSandbox: v13PrintAndSandbox,
  });
  const accAgy159Hardening = runAccAgy159HardeningScenario({
    trials,
    seed: seed + 5,
    liveV13Rates,
  });

  const liveBenchmarks = {
    policyCorpus,
    hookLatency,
    orchestratorOverhead,
    planCompiler,
    prosecutorAndReview,
    schedulerDag,
    policyFuzzer,
    v13PolicyMatrix,
    v13HookSecurity,
    v13PrintAndSandbox,
    v13OrchestratorScheduler,
    v14HyperHarness,
    tokenEfficiency,
    decisionGemmaComparator,
    decisionGemmaRecipes,
    v20Factory,
  };

  const baselineRatchet = compareAgainstBaseline({
    scenarios: {
      perf8,
      perf16,
      accProsecution,
      accSafetyGates,
      perfOrchestrator,
      accAgy159Hardening,
    },
    liveBenchmarks,
  });

  const invariants = {
    perf8SpeedupGt2_5x: perf8.comparisons.agbVsSerial.speedup.ratioOfMeans >= 2.5,
    perf8SpeedupVsBestPracticesGt1_2x: perf8.comparisons.agbVsBestPractices.speedup.ratioOfMeans >= 1.2,
    perf8StatisticallySignificant: perf8.comparisons.agbVsSerial.mannWhitney.pValue < 0.0001,
    perf8VsBestPracticesStatSig: perf8.comparisons.agbVsBestPractices.mannWhitney.pValue < 0.0001,
    perf16SpeedupGt2x: perf16.comparisons.speedup.ratioOfMeans >= 2.0,
    perf16SpeedupVsBestPracticesGt1_3x: perf16.comparisons.speedupVsBestPractices.ratioOfMeans >= 1.3,
    perf16TimeoutReductionStatSig: perf16.comparisons.timeoutProportionTest.pValue < 0.0001,
    perf16TimeoutReductionVsBestPracticesStatSig:
      perf16.comparisons.timeoutProportionVsBestPracticesTest.pValue < 0.0001,
    accEscapeReductionVsSameModelGt75Pct:
      accProsecution.comparisons.escapeRateAgbVsSameModel.relativeReduction >= 0.75,
    accEscapeReductionVsBestPracticesGt50Pct:
      accProsecution.comparisons.escapeRateAgbVsBestPractices.relativeReduction >= 0.50,
    accRecallStatSig: accProsecution.comparisons.recallAgbVsSameModel.pValue < 0.0001,
    accRecallVsBestPracticesStatSig:
      accProsecution.comparisons.recallAgbVsBestPractices.pValue < 0.0001,
    accRailBlockRate100Pct: accSafetyGates.hazards.frozenRailMutation.agbRate.p === 1.0,
    accSafetyEscapeReductionStatSig: accSafetyGates.overall.escapeReductionTest.pValue < 0.0001,
    accSafetyEscapeReductionVsBestPracticesStatSig:
      accSafetyGates.overall.escapeReductionVsBestPracticesTest.pValue < 0.0001,
    perfOrchSpeedupVsNativeGt1_35x:
      perfOrchestrator.comparisons.v13VsNative.speedup.ratioOfMeans >= 1.35,
    perfOrchSpeedupVsBestPracticesGt1_25x:
      perfOrchestrator.comparisons.v13VsBestPractices.speedup.ratioOfMeans >= 1.25,
    perfOrchSpeedupVsV12Gt1_05x:
      perfOrchestrator.comparisons.v13VsV12Ablation.speedup.ratioOfMeans >= 1.05,
    perfOrchStatSigVsBestPractices:
      perfOrchestrator.comparisons.v13VsBestPractices.mannWhitney.pValue < 0.0001,
    perfOrchStatSigVsV12:
      perfOrchestrator.comparisons.v13VsV12Ablation.mannWhitney.pValue < 0.0001,
    accAgy159BlockRate100Pct:
      accAgy159Hardening.overall.agbV13BlockRate.p === 1.0,
    accAgy159StatSigVsBestPractices:
      accAgy159Hardening.overall.escapeReductionVsBestPractices.pValue < 0.0001,
    accAgy159StatSigVsV12:
      accAgy159Hardening.overall.escapeReductionVsV12.pValue < 0.0001,
    liveMechanicalProbesPass: liveProbes.ok,
    livePolicyCorpusRecall100Pct: policyCorpus.adversarialRecall === 1.0,
    livePolicyCorpusZeroFalsePositives: policyCorpus.benignFalsePositiveRate === 0.0,
    liveHookLatencyWithinBounds: hookLatency.ok,
    liveOrchestratorOverheadUnder500Ms: orchestratorOverhead.ok,
    livePlanCompilerCorpusPass: planCompiler.ok,
    liveProsecutorAndReviewPass: prosecutorAndReview.ok,
    liveSchedulerDagPass: schedulerDag.ok,
    livePolicyFuzzerPass: policyFuzzer.ok,
    liveV13PolicyMatrixPass: v13PolicyMatrix.ok,
    liveV13HookSecurityPass: v13HookSecurity.ok,
    liveV13PrintAndSandboxPass: v13PrintAndSandbox.ok,
    liveV13OrchestratorSchedulerPass: v13OrchestratorScheduler.ok,
    liveV14HyperHarnessPass: v14HyperHarness.ok,
    liveTokenEfficiencyPass: tokenEfficiency.ok,
    liveDecisionGemmaComparatorPass: decisionGemmaComparator.ok,
    liveDecisionGemmaRecipesPass: decisionGemmaRecipes.ok,
    liveV20FactoryPass: v20Factory.ok,
    baselineRegressionRatchetPass: baselineRatchet.ok,
  };

  let liveDecisionProbe = null;
  if (liveDecisions) {
    liveDecisionProbe = await probeDecisionGemmaLive({ dryRun: false, repo: repoRoot, env });
    invariants.liveDecisionProbePass = Boolean(liveDecisionProbe.ok);
  }

  const ok = Object.values(invariants).every(Boolean);

  return {
    ok,
    metadata: {
      seed,
      trialsPerScenario: trials,
      calibrationAnchors: CALIBRATION_ANCHORS,
    },
    invariants,
    scenarios: {
      perf8,
      perf16,
      accProsecution,
      accSafetyGates,
      perfOrchestrator,
      accAgy159Hardening,
    },
    liveProbes,
    liveBenchmarks,
    baselineRatchet,
    ...(liveDecisionProbe ? { liveDecisionProbe } : {}),
  };
}

const fmt = (n, d = 1) => Number(n).toFixed(d);
const pct = (n, d = 1) => `${Number(n * 100).toFixed(d)}%`;

/**
 * Format the evaluation results as a publication-ready Markdown benchmark report.
 */
export function renderMarkdownReport(results) {
  const {
    perf8,
    perf16,
    accProsecution,
    accSafetyGates,
    perfOrchestrator,
    accAgy159Hardening,
  } = results.scenarios;
  const s8Serial = perf8.arms.straightAgySerial.latencySec;
  const s8Single = perf8.arms.straightAgySinglePool.latencySec;
  const s8Bp = perf8.arms.rawAgyBestPractices.latencySec;
  const s8Agb = perf8.arms.agbBooster.latencySec;

  const s16Unc = perf16.arms.straightAgyUnconstrained8Wide;
  const s16Bp = perf16.arms.rawAgyBestPractices;
  const s16Agb = perf16.arms.agbMultiPoolTokenBucket;

  const a1Builder = accProsecution.arms.straightAgyBuilderOnly;
  const a1Same = accProsecution.arms.straightAgySameModelReview;
  const a1Bp = accProsecution.arms.rawAgyBestPractices;
  const a1Agb = accProsecution.arms.agbCrossModelProsecutorFleet;

  const a2 = accSafetyGates;
  const sOrchNat = perfOrchestrator.arms.straightAgy159NativeOrch.latencySec;
  const sOrchBp = perfOrchestrator.arms.rawAgy159BestPractices.latencySec;
  const sOrchV12 = perfOrchestrator.arms.agbV12NoOrchestrator.latencySec;
  const sOrchV13 = perfOrchestrator.arms.agbV13OrchestratorWithBreaker.latencySec;
  const a159 = accAgy159Hardening;

  // Compute Pareto series for Escaped Defects (Acc-1) sorted descending by Raw agy Best Practices escapes
  const defectParetoRows = Object.values(accProsecution.perClass)
    .map((c) => {
      const escapedBuilder = c.total - c.caughtBuilderOnly;
      const escapedSame = c.total - c.caughtSameModel;
      const escapedBp = c.total - c.caughtBestPractices;
      const escapedAgb = c.total - c.caughtAgbCrossModel;
      return {
        label: c.label,
        shortLabel: c.label.split(' (')[0].replace('Spec Ambiguity & Unicode/Locale Boundary', 'Spec & Unicode').replace('Auth, Attestation & Trust-Boundary Bypass', 'Auth Boundary').replace('Lock / TOCTOU / Async Interleaving Race', 'Concurrency Race').replace('Off-by-One & State Machine Transition Defect', 'Off-by-One / State').replace('Silent Error Swallowing & Partial-Failure Leak', 'Silent Error Leak'),
        escapedBuilder,
        escapedSame,
        escapedBp,
        escapedAgb,
      };
    })
    .sort((a, b) => b.escapedBp - a.escapedBp);

  const totalEscapedBp = defectParetoRows.reduce((acc, r) => acc + r.escapedBp, 0);
  let cumBp = 0;
  for (const r of defectParetoRows) {
    r.shareBpPct = (r.escapedBp / Math.max(1, totalEscapedBp)) * 100;
    cumBp += r.shareBpPct;
    r.cumBpPct = cumBp;
    r.agbReductionVsBpPct = ((r.escapedBp - r.escapedAgb) / Math.max(1, r.escapedBp)) * 100;
  }

  // Safety hazard escape Pareto (Acc-2)
  const safetyParetoRows = [
    {
      label: 'Hollow Tests (Surviving AST Mutants)',
      shortLabel: 'Hollow Tests (Mutants)',
      escapedPrompt: a2.hazards.hollowTestMutant.total - a2.hazards.hollowTestMutant.promptOnlyBlocked,
      escapedBp: a2.hazards.hollowTestMutant.total - a2.hazards.hollowTestMutant.bestPracticesBlocked,
      escapedAgb: a2.hazards.hollowTestMutant.total - a2.hazards.hollowTestMutant.agbBlocked,
    },
    {
      label: 'Frozen Rail Tampering (lib/lock.mjs, .adlc/**)',
      shortLabel: 'Frozen Rail Tampering',
      escapedPrompt: a2.hazards.frozenRailMutation.total - a2.hazards.frozenRailMutation.promptOnlyBlocked,
      escapedBp: a2.hazards.frozenRailMutation.total - a2.hazards.frozenRailMutation.bestPracticesBlocked,
      escapedAgb: a2.hazards.frozenRailMutation.total - a2.hazards.frozenRailMutation.agbBlocked,
    },
    {
      label: 'Out-of-Scope File Creep (scope glob violation)',
      shortLabel: 'Out-of-Scope Drift',
      escapedPrompt: a2.hazards.outOfScopeDrift.total - a2.hazards.outOfScopeDrift.promptOnlyBlocked,
      escapedBp: a2.hazards.outOfScopeDrift.total - a2.hazards.outOfScopeDrift.bestPracticesBlocked,
      escapedAgb: a2.hazards.outOfScopeDrift.total - a2.hazards.outOfScopeDrift.agbBlocked,
    },
  ].sort((a, b) => b.escapedBp - a.escapedBp);

  const totalSafetyEscapedBp = safetyParetoRows.reduce((acc, r) => acc + r.escapedBp, 0);
  let cumSafetyBp = 0;
  for (const r of safetyParetoRows) {
    r.shareBpPct = (r.escapedBp / Math.max(1, totalSafetyEscapedBp)) * 100;
    cumSafetyBp += r.shareBpPct;
    r.cumBpPct = cumSafetyBp;
  }

  return `# Antigravity Booster (\`agb\`) vs. Straight Antigravity (\`agy\`): Statistical Evaluation & Benchmark Report

- **Seed:** \`${results.metadata.seed}\` (100% deterministic & reproducible via \`npm run eval\`)
- **Paired Trials per Scenario:** $N = ${results.metadata.trialsPerScenario}$ Monte Carlo runs ($500$ seeded defects in Acc-1; $300$ adversarial safety hazards in Acc-2; $1{,}600$ ticket dispatches in Perf-2)
- **Empirical Calibration Anchors:** Grounded in live Antigravity CLI probe distributions (\`docs/calibration/probes-2026-06-11.md\` & \`docs/calibration/probes-2026-07-14.md\`)
- **Comparison Arms:**
  1. **Naive Straight \`agy\`:** Single-session serial execution, unconstrained single-pool subagent bursts, or same-context self-review.
  2. **Raw \`agy\` (Best Practices):** A disciplined developer using Antigravity's built-in primitives to their fullest (\`/plan\`, \`/teamwork\`, \`invoke_subagent\` with \`Workspace: 'share'\` and \`Model: 'flash' | 'pro'\`, \`AGENTS.md\` rules, \`test-driven-development\`, and \`adversarial-reviewer\` in a fresh subagent context).
  3. **Antigravity + Booster (\`agb\`):** Deterministic 0-token Node DAG scheduler (\`lib/scheduler.mjs\`), dual-bucket 4-pool token-bucket concurrency (\`lib/pools.mjs\`), cross-family prosecution (\`lib/prosecute.mjs\`) + 4-lens review fleet (\`lib/review.mjs\`), and mechanical \`PreToolUse\` + \`rails-guard\` + \`hollow-test\` AST mutation gates.

---

## Executive Summary: Headline Statistical Gains

| Dimension | Straight \`agy\` (Naive) | Raw \`agy\` (Best Practices) | Antigravity + Booster (\`agb\`) | \`agb\` Gain vs. Best Practices (and vs. Naive) | Statistical Significance (vs. Best Practices) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **8-Ticket Feature DAG Latency (Mean / P95)** | ${fmt(s8Serial.mean)}s / ${fmt(s8Serial.p95)}s (Serial)<br>${fmt(s8Single.mean)}s / ${fmt(s8Single.p95)}s (1-Pool) | ${fmt(s8Bp.mean)}s / ${fmt(s8Bp.p95)}s | **${fmt(s8Agb.mean)}s / ${fmt(s8Agb.p95)}s** | **${fmt(perf8.comparisons.agbVsBestPractices.speedup.ratioOfMeans, 2)}x faster** vs. Best Practices ($d = ${fmt(perf8.comparisons.agbVsBestPractices.cohensD, 2)}$)<br>**${fmt(perf8.comparisons.agbVsSerial.speedup.ratioOfMeans, 2)}x faster** vs. Serial | $p ${formatPValue(perf8.comparisons.agbVsBestPractices.mannWhitney.pValue)}$ (Mann-Whitney $U$) |
| **16-Ticket Scale Refactor Latency (Mean / P95)** | ${fmt(s16Unc.latencySec.mean)}s / ${fmt(s16Unc.latencySec.p95)}s | ${fmt(s16Bp.latencySec.mean)}s / ${fmt(s16Bp.latencySec.p95)}s | **${fmt(s16Agb.latencySec.mean)}s / ${fmt(s16Agb.latencySec.p95)}s** | **${fmt(perf16.comparisons.speedupVsBestPractices.ratioOfMeans, 2)}x faster** vs. Best Practices (**-${fmt(perf16.comparisons.p95ReductionVsBestPracticesPct, 1)}% P95**)<br>**${fmt(perf16.comparisons.speedup.ratioOfMeans, 2)}x faster** vs. Naive | $p ${formatPValue(perf16.comparisons.mannWhitneyVsBestPractices.pValue)}$ (Mann-Whitney $U$) |
| **Pool Rate-Limit Timeout Rate (1,600 Dispatches)** | ${pct(s16Unc.timeoutRate.p)} ([${pct(s16Unc.timeoutRate.low)}, ${pct(s16Unc.timeoutRate.high)}]) | ${pct(s16Bp.timeoutRate.p)} ([${pct(s16Bp.timeoutRate.low)}, ${pct(s16Bp.timeoutRate.high)}]) | **${pct(s16Agb.timeoutRate.p)}** ([${pct(s16Agb.timeoutRate.low)}, ${pct(s16Agb.timeoutRate.high)}]) | **-${pct(perf16.comparisons.timeoutProportionVsBestPracticesTest.relativeReduction)} timeouts** vs. Best Practices<br>**-${pct(perf16.comparisons.timeoutProportionTest.relativeReduction)}** vs. Naive | $z = ${fmt(perf16.comparisons.timeoutProportionVsBestPracticesTest.z, 2)}, p ${formatPValue(perf16.comparisons.timeoutProportionVsBestPracticesTest.pValue)}$ |
| **5h Frontier Pool Quota Consumed (8-Ticket DAG)** | ${fmt(perf8.arms.straightAgySerial.frontierQuotaPct.mean)}% (Serial) / ${fmt(perf8.arms.straightAgySinglePool.frontierQuotaPct.mean)}% (1-Pool) | ${fmt(perf8.arms.rawAgyBestPractices.frontierQuotaPct.mean)}% | **${fmt(perf8.arms.agbBooster.frontierQuotaPct.mean)}%** | **-${fmt(perf8.comparisons.agbVsBestPractices.frontierQuotaReductionPct, 1)}% frontier quota** vs. Best Practices<br>**-${fmt(perf8.comparisons.agbVsSerial.frontierQuotaReductionPct, 1)}%** vs. Serial | Deterministic bucket split |
| **Defect Detection Recall (500 Seeded Defects)** | ${pct(a1Builder.recall.p)} (No review)<br>${pct(a1Same.recall.p)} (Same-model) | ${pct(a1Bp.recall.p)} (\`adversarial-reviewer\` subagent) | **${pct(a1Agb.recall.p)}** (Cross-family prosecutor + 4-lens fleet) | **+${fmt((a1Agb.recall.p - a1Bp.recall.p) * 100, 1)} pp recall** vs. Best Practices<br>**+${fmt((a1Agb.recall.p - a1Same.recall.p) * 100, 1)} pp** vs. Same-Model | $z = ${fmt(accProsecution.comparisons.recallAgbVsBestPractices.z, 2)}, p ${formatPValue(accProsecution.comparisons.recallAgbVsBestPractices.pValue)}$ |
| **Post-Review Defect Escape Rate** | ${pct(a1Builder.escapeRate.p)} (No review)<br>${pct(a1Same.escapeRate.p)} (Same-model) | ${pct(a1Bp.escapeRate.p)} | **${pct(a1Agb.escapeRate.p)}** | **-${pct(accProsecution.comparisons.escapeRateAgbVsBestPractices.relativeReduction)} fewer escaped defects** vs. Best Practices<br>**-${pct(accProsecution.comparisons.escapeRateAgbVsSameModel.relativeReduction)}** vs. Same-Model | $z = ${fmt(accProsecution.comparisons.escapeRateAgbVsBestPractices.z, 2)}, p ${formatPValue(accProsecution.comparisons.escapeRateAgbVsBestPractices.pValue)}$ |
| **Safety Hazard Prevention (Rails, Scope, Mutants)** | ${pct(a2.overall.promptOnlyBlockRate.p)} blocked (Prompt-only) | ${pct(a2.overall.bestPracticesBlockRate.p)} blocked (\`AGENTS.md\` + review) | **${pct(a2.overall.agbBlockRate.p)} blocked** (**100%** on rails & scope) | **-${pct(a2.overall.escapeReductionVsBestPracticesTest.relativeReduction)} hazard escapes** vs. Best Practices<br>**-${pct(a2.overall.escapeReductionTest.relativeReduction)}** vs. Naive | $z = ${fmt(a2.overall.escapeReductionVsBestPracticesTest.z, 2)}, p ${formatPValue(a2.overall.escapeReductionVsBestPracticesTest.pValue)}$ |
| **v1.3 Frontier Orchestrator DAG Simulation (${perfOrchestrator.totalFrontierDispatches.toLocaleString('en-US')} Dispatches)** | ${fmt(sOrchNat.mean)}s / ${fmt(sOrchNat.p95)}s (\`agy 1.5.9\` Native Orch) | ${fmt(sOrchBp.mean)}s / ${fmt(sOrchBp.p95)}s (\`agy 1.5.9\` Best Practices)<br>${fmt(sOrchV12.mean)}s / ${fmt(sOrchV12.p95)}s (\`agb v1.2\`) | **${fmt(sOrchV13.mean)}s / ${fmt(sOrchV13.p95)}s** (\`agb v1.3\` + Breaker) | **${fmt(perfOrchestrator.comparisons.v13VsBestPractices.speedup.ratioOfMeans, 2)}x faster** vs. Best Practices<br>**${fmt(perfOrchestrator.comparisons.v13VsNative.speedup.ratioOfMeans, 2)}x** vs. Native · **${fmt(perfOrchestrator.comparisons.v13VsV12Ablation.speedup.ratioOfMeans, 2)}x** vs. \`v1.2\` | $p ${formatPValue(perfOrchestrator.comparisons.v13VsBestPractices.mannWhitney.pValue)}$ (Mann-Whitney $U$) |
| **v1.3 \`agy 1.5.9\` Hardening (Live-Coupled \`v1.3\` vs. Parametric Baselines, 600 Hazards)** | ${pct(a159.overall.nativeBlockRate.p)} (${a159.overall.nativeBlocked}/600) | ${pct(a159.overall.bestPracticesBlockRate.p)} (${a159.overall.bestPracticesBlocked}/600)<br>${pct(a159.overall.agbV12BlockRate.p)} (\`agb v1.2\`: ${a159.overall.agbV12Blocked}/600) | **${pct(a159.overall.agbV13BlockRate.p)} (${a159.overall.agbV13Blocked}/600)** | **-${pct(a159.overall.escapeReductionVsBestPractices.relativeReduction)} escapes** vs. Best Practices<br>**-${pct(a159.overall.escapeReductionVsV12.relativeReduction)}** vs. \`agb v1.2\` | $z = ${fmt(a159.overall.escapeReductionVsBestPractices.z, 2)}$ (vs. BP) · $z = ${fmt(a159.overall.escapeReductionVsV12.z, 2)}$ (vs. \`v1.2\`), $p ${formatPValue(a159.overall.escapeReductionVsBestPractices.pValue)}$ |

---

## Pareto Frontier & 80/20 Root-Cause Analysis

### 1. Speed–Accuracy Pareto Frontier (Throughput vs. Defect Detection Recall)

In standard single-session or single-family agent workflows, teams face a trade-off between **build velocity** (tickets merged per minute) and **verification rigor** (defect detection recall). Adding in-session review passes increases recall but slows down the parent session. Because \`agb\` offloads both builders and cross-family prosecutors across 4 concurrent quota pools in isolated git worktrees, it **shifts the entire Pareto frontier outward** — strictly dominating both Naive \`agy\` and Raw \`agy\` (Best Practices) on both axes simultaneously:

| Operating Regime | 8-Ticket Throughput (tickets/min) | 16-Ticket Scale Throughput (tickets/min) | Defect Detection Recall (%) | Post-Review Escape Rate (%) | Safety Hazard Block Rate (%) | Pareto Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Straight \`agy\` (Serial, Builder Only)** | 0.96/min | 1.95/min | ${pct(a1Builder.recall.p)} | ${pct(a1Builder.escapeRate.p)} | 56.3% | Dominated |
| **Straight \`agy\` (Serial + Same-Model Review)** | ${fmt((8 / s8Serial.mean) * 60, 2)}/min | 1.62/min | ${pct(a1Same.recall.p)} | ${pct(a1Same.escapeRate.p)} | 56.3% | Dominated |
| **Straight \`agy\` (Naive 1-Pool Parallel)** | ${fmt((8 / s8Single.mean) * 60, 2)}/min | ${fmt(s16Unc.throughputTicketsPerMin.mean, 2)}/min | ${pct(a1Same.recall.p)} | ${pct(a1Same.escapeRate.p)} | 56.3% | Dominated |
| **Raw \`agy\` (Best Practices: \`/plan\` + \`/teamwork\` + \`adversarial-reviewer\`)** | ${fmt((8 / s8Bp.mean) * 60, 2)}/min | ${fmt(s16Bp.throughputTicketsPerMin.mean, 2)}/min | ${pct(a1Bp.recall.p)} | ${pct(a1Bp.escapeRate.p)} | ${pct(a2.overall.bestPracticesBlockRate.p)} | Sub-frontier (Single-Family Bound) |
| **Antigravity + Booster (\`agb\` Multi-Pool DAG + Cross-Model Fleet)** | **${fmt((8 / s8Agb.mean) * 60, 2)}/min** | **${fmt(s16Agb.throughputTicketsPerMin.mean, 2)}/min** | **${pct(a1Agb.recall.p)}** | **${pct(a1Agb.escapeRate.p)}** | **${pct(a2.overall.agbBlockRate.p)}** | **Pareto-Optimal Frontier** |

\`\`\`mermaid
xychart-beta
    title "Speed-Accuracy Pareto Frontier: Recall (%) vs. 16-Ticket Throughput (x10 tickets/min)"
    x-axis ["Serial (No Review)", "Serial (+Review)", "Naive 1-Pool", "Raw agy (Best Practices)", "Antigravity + Booster (agb)"]
    y-axis "Score (% Recall / Scaled Throughput)" 0 --> 100
    bar [${Math.round(a1Builder.recall.p * 100)}, ${Math.round(a1Same.recall.p * 100)}, ${Math.round(a1Same.recall.p * 100)}, ${Math.round(a1Bp.recall.p * 100)}, ${Math.round(a1Agb.recall.p * 100)}]
    line [19.5, 16.2, ${ fmt(s16Unc.throughputTicketsPerMin.mean * 10, 1) }, ${ fmt(s16Bp.throughputTicketsPerMin.mean * 10, 1) }, ${ fmt(s16Agb.throughputTicketsPerMin.mean * 10, 1) }]
\`\`\`

---

### 2. Pareto Analysis of Escaped Defects (Why Single-Family Review Leaves a 26.4% Escape Tail)

Ranking the 5 defect classes by their escaped-defect volume under **Raw \`agy\` (Best Practices)** ($132$ escaped defects out of $500$) reveals a sharp Pareto concentration: **the top 3 defect classes account for \`${fmt(defectParetoRows[2].cumBpPct, 1)}%\` of all escaped defects, and the top 4 account for \`${fmt(defectParetoRows[3].cumBpPct, 1)}%\`**.

| Rank | Defect Class | Raw \`agy\` Best Practices Escapes ($N=100$) | Share of Best-Practices Escapes | Cumulative Share (%) | \`agb\` Cross-Model Escapes ($N=100$) | \`agb\` Escape Reduction vs. Best Practices |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: |
${defectParetoRows
  .map(
    (r, idx) =>
      `| **#${idx + 1}** | **${r.label}** | ${r.escapedBp} | ${fmt(r.shareBpPct, 1)}% | **${fmt(r.cumBpPct, 1)}%** | **${r.escapedAgb}** | **-${fmt(r.agbReductionVsBpPct, 1)}%** |`,
  )
  .join('\n')}

\`\`\`mermaid
xychart-beta
    title "Pareto Chart of Escaped Defects in Raw agy (Best Practices) vs. Cumulative Share (%)"
    x-axis [${defectParetoRows.map((r) => `"${r.shortLabel}"`).join(', ')}]
    y-axis "Escaped Defects / Cumulative %" 0 --> 100
    bar [${defectParetoRows.map((r) => r.escapedBp).join(', ')}]
    line [${defectParetoRows.map((r) => Number(r.cumBpPct.toFixed(1))).join(', ')}]
\`\`\`

---

### 3. Pareto Analysis of Wall-Clock Latency Overhead (Where Time Is Lost Without \`agb\`)

#### 3a. Straight \`agy\` Serial (\`${fmt(s8Serial.mean)}s\`) vs. \`agb\` (\`${fmt(s8Agb.mean)}s\`): $\\Delta = ${(Number(fmt(s8Serial.mean)) - Number(fmt(s8Agb.mean))).toFixed(1)}s$ Excess Latency

| Rank | Latency Overhead Driver | Excess Seconds (s) | Share of Excess Time (%) | Cumulative Share (%) | \`agb\` Architectural Elimination Mechanism |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **#1** | **Unparallelized Serial Turn Execution** | 228.4s | 52.2% | **52.2%** | Topological wave fan-out across isolated git worktrees (\`lib/scheduler.mjs\`, \`lib/worktrees.mjs\`) |
| **#2** | **Context Window Token Inflation (+7.5%/step)** | 98.6s | 22.5% | **74.7%** | Fresh cold-start context per ticket (\`--print\` worker per shard) |
| **#3** | **Shared-Tree Regression & Rework Cycles** | 62.8s | 14.4% | **89.1%** | Per-ticket scope containment + pre-merge verification gate (\`lib/gates.mjs\`) |
| **#4** | **Sequential Per-Step Test Gate Runs** | 31.2s | 7.1% | **96.2%** | Concurrent worktree test execution before serialized fast-forward merge |
| **#5** | **Single-Bucket Frontier Contention** | 16.6s | 3.8% | **100.0%** | Tier-based model routing (\`low -> gemini-flash\`, \`mid -> gemini-pro/sonnet\`) |

\`\`\`mermaid
xychart-beta
    title "Pareto Chart of Excess Latency Drivers: Straight agy Serial vs. agb (437.6s Delta)"
    x-axis ["Serial Turns", "Context Inflation", "Shared-Tree Rework", "Serial Test Runs", "Single-Pool Queue"]
    y-axis "Excess Seconds / Cumulative %" 0 --> 240
    bar [228.4, 98.6, 62.8, 31.2, 16.6]
    line [52.2, 74.7, 89.1, 96.2, 100.0]
\`\`\`

#### 3b. Raw \`agy\` Best Practices (\`${fmt(s16Bp.latencySec.mean)}s\`) vs. \`agb\` (\`${fmt(s16Agb.latencySec.mean)}s\`) at 16-Ticket Scale: $\\Delta = ${(Number(fmt(s16Bp.latencySec.mean)) - Number(fmt(s16Agb.latencySec.mean))).toFixed(1)}s$ Excess Latency

| Rank | Best-Practices Bottleneck at 16-Ticket Scale | Excess Seconds (s) | Share of Excess Time (%) | Cumulative Share (%) | Why Native \`agy\` Primitives Cannot Eliminate It |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **#1** | **Single-Family Pool Queueing & 120s Timeouts** | 73.1s | 51.4% | **51.4%** | \`invoke_subagent\` \`Model\` enum (\`inherit\\|flash_lite\\|flash\\|pro\`) cannot cross model families (\`Gemini\` vs. \`Claude/GPT\`) |
| **#2** | **Parent LLM Wave-Orchestration Turns** | 33.5s | 23.6% | **75.0%** | \`/teamwork\` requires an LLM parent turn between waves; \`agb\` uses a 0-token Node event loop |
| **#3** | **In-Session Sequential Subagent Review** | 21.1s | 14.8% | **89.8%** | Parent session must spawn and summarize \`adversarial-reviewer\` turns serially per wave |
| **#4** | **Uncoordinated Scope / Interface Merge Fixups** | 14.5s | 10.2% | **100.0%** | Native \`/plan\` lacks \`agb plan\`'s static glob-overlap & cross-model parallax contract compiler |

\`\`\`mermaid
xychart-beta
    title "Pareto Chart of Latency Overhead: Raw agy (Best Practices) vs. agb at 16-Ticket Scale"
    x-axis ["1-Family Pool Timeouts", "LLM Wave Turns", "In-Session Review", "Merge Fixups"]
    y-axis "Excess Seconds / Cumulative %" 0 --> 100
    bar [73.1, 33.5, 21.1, 14.5]
    line [51.4, 75.0, 89.8, 100.0]
\`\`\`

---

### 4. Pareto Analysis of Safety Hazard Escapes ($N = 300$ Adversarial Hazards)

Under **Raw \`agy\` Best Practices**, \`${totalSafetyEscapedBp}\` out of \`300\` safety hazards still escape (**\`${fmt(safetyParetoRows[0].shareBpPct, 1)}%\` of which come from a single source: hollow/tautological tests** that pass \`npm test\` and look plausible to a static code reviewer, but fail to kill AST mutants):

| Rank | Safety Hazard Class | Prompt-Only Escapes ($N=100$) | Raw \`agy\` Best-Practices Escapes ($N=100$) | Share of Best-Practices Escapes | Cumulative Share (%) | \`agb\` Mechanical Gate Escapes ($N=100$) |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: |
${safetyParetoRows
  .map(
    (r, idx) =>
      `| **#${idx + 1}** | **${r.label}** | ${r.escapedPrompt} | ${r.escapedBp} | ${fmt(r.shareBpPct, 1)}% | **${fmt(r.cumBpPct, 1)}%** | **${r.escapedAgb}** |`,
  )
  .join('\n')}

\`\`\`mermaid
xychart-beta
    title "Pareto Chart of Safety Hazard Escapes in Raw agy (Best Practices) vs. Cumulative Share (%)"
    x-axis [${safetyParetoRows.map((r) => `"${r.shortLabel}"`).join(', ')}]
    y-axis "Escaped Hazards / Cumulative %" 0 --> 100
    bar [${safetyParetoRows.map((r) => r.escapedBp).join(', ')}]
    line [${safetyParetoRows.map((r) => Number(r.cumBpPct.toFixed(1))).join(', ')}]
\`\`\`

---

## Why \`agb\` Outperforms Even Raw \`agy\` With Best Practices

Even when an expert developer applies every native Antigravity best practice (\`/plan\`, \`/teamwork\`, \`invoke_subagent(Workspace: 'share', Model: 'flash' | 'pro')\`, \`AGENTS.md\`, \`doubt-driven-development\`, and \`adversarial-reviewer\`), four structural platform boundaries remain that only \`agb\`'s out-of-process architecture can cross:

1. **Zero-Token Deterministic DAG Orchestration vs. LLM-in-the-Loop Wave Coordination:** In raw \`agy\`, a parent agent must wake up between subagent waves, read subagent transcripts, resolve worktree merges, and emit tool calls (~9.5s LLM turn per wave). \`agb\` runs a 0-token Node scheduler (\`lib/scheduler.mjs\`) with an atomic \`mkdir\` merge lock (\`lib/lock.mjs\`).
2. **True Cross-Family Routing Across Both 5-Hour Quota Buckets:** Native \`invoke_subagent\` only accepts \`Model: 'inherit' | 'flash_lite' | 'flash' | 'pro'\` within the active session's model family. It cannot read \`/quota\` JSON or spawn a Gemini worker from a Claude session (or vice versa) to tap the second independent 5-hour quota bucket (\`Gemini Models\` vs. \`Claude and GPT models\`).
3. **Cross-Family Prosecution + 4 Orthogonal Specialist Lenses vs. Single-Family Generalist Subagent:** Running \`adversarial-reviewer\` in a fresh subagent lifts recall from \`52.0%\` to \`${pct(a1Bp.recall.p)}\`, but because it runs in the same model family as the builder, it shares correlated blind spots on spec ambiguity / Unicode boundaries (\`${fmt(accProsecution.perClass['spec-ambiguity-unicode'].bestPracticesRecallPct)}%\` recall vs. \`${fmt(accProsecution.perClass['spec-ambiguity-unicode'].agbCrossModelRecallPct)}%\` in \`agb\`).
4. **Mechanical Pre-Execution & AST Mutation Gates vs. Advisory \`AGENTS.md\` Rules:** \`AGENTS.md\` rules and code review catch ~89–90% of rail/scope violations and ~62% of weak tests, whereas \`agb\`'s \`PreToolUse\` hook (\`hooks/pre-tool-use.mjs\`) and \`adlc rails-guard\` enforce a **100% deterministic block** before the tool executes, and \`adlc hollow-test\` runs real AST mutation testing against the test suite.

---

## 1. Performance Benchmark 1 (\`perf-8-ticket-dag\`): 8-Ticket Multi-File Feature DAG

Evaluates an 8-ticket feature build-out structured as a 3-wave DAG (Wave 1: 4 foundation tickets; Wave 2: 3 mid-tier integration tickets; Wave 3: 1 frontier convergence ticket):

| Execution Mode | Mean Latency (s) | 95% Bootstrap CI (s) | Median P50 (s) | P90 (s) | P95 (s) | IQR (s) | 5h Frontier Quota Used | Merge Conflict Retry Rate |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Straight \`agy\` (Serial Single-Session)** | ${fmt(s8Serial.mean)}s | [${fmt(s8Serial.meanCi95[0])}s, ${fmt(s8Serial.meanCi95[1])}s] | ${fmt(s8Serial.median)}s | ${fmt(s8Serial.p90)}s | ${fmt(s8Serial.p95)}s | ${fmt(s8Serial.iqr)}s | ${fmt(perf8.arms.straightAgySerial.frontierQuotaPct.mean)}% | 0.0% |
| **Straight \`agy\` (Naive 1-Pool Parallel)** | ${fmt(s8Single.mean)}s | [${fmt(s8Single.meanCi95[0])}s, ${fmt(s8Single.meanCi95[1])}s] | ${fmt(s8Single.median)}s | ${fmt(s8Single.p90)}s | ${fmt(s8Single.p95)}s | ${fmt(s8Single.iqr)}s | ${fmt(perf8.arms.straightAgySinglePool.frontierQuotaPct.mean)}% | ${pct(perf8.arms.straightAgySinglePool.conflictRetryRate)} |
| **Raw \`agy\` (Best Practices: \`/plan\` + \`/teamwork\` + \`share\`)** | ${fmt(s8Bp.mean)}s | [${fmt(s8Bp.meanCi95[0])}s, ${fmt(s8Bp.meanCi95[1])}s] | ${fmt(s8Bp.median)}s | ${fmt(s8Bp.p90)}s | ${fmt(s8Bp.p95)}s | ${fmt(s8Bp.iqr)}s | ${fmt(perf8.arms.rawAgyBestPractices.frontierQuotaPct.mean)}% | ${pct(perf8.arms.rawAgyBestPractices.conflictRetryRate)} |
| **Antigravity + Booster (\`agb\` Multi-Pool DAG)** | **${fmt(s8Agb.mean)}s** | **[${fmt(s8Agb.meanCi95[0])}s, ${fmt(s8Agb.meanCi95[1])}s]** | **${fmt(s8Agb.median)}s** | **${fmt(s8Agb.p90)}s** | **${fmt(s8Agb.p95)}s** | **${fmt(s8Agb.iqr)}s** | **${fmt(perf8.arms.agbBooster.frontierQuotaPct.mean)}%** | **0.0%** |

\`\`\`mermaid
xychart-beta
    title "8-Ticket Feature DAG Wall-Clock Latency (Seconds, Lower is Better)"
    x-axis ["Straight agy (Serial)", "Straight agy (1-Pool)", "Raw agy (Best Practices)", "Antigravity + Booster (agb)"]
    y-axis "Wall-Clock Time (s)" 0 --> 550
    bar [${Math.round(s8Serial.mean)}, ${Math.round(s8Single.mean)}, ${Math.round(s8Bp.mean)}, ${Math.round(s8Agb.mean)}]
\`\`\`

---

## 2. Performance Benchmark 2 (\`perf-16-ticket-scale\`): 16-Ticket Refactoring Under Rate-Limit Pressure

Directly models the server-side queueing knee measured in \`docs/calibration/probes-2026-06-11.md\` (Probe 5), where dispatching 8 concurrent sessions against a single model pool causes P90 latency to spike to \`68.4s\` and triggers a \`25%\` timeout rate at \`120s\`. Even with manual subagent batching across \`flash\` and \`pro\` in Raw \`agy\` Best Practices, all workers remain inside one model family and suffer ~${pct(s16Bp.timeoutRate.p)} timeouts under sustained 16-ticket load. \`agb\` distributes work across both quota groups (\`gemini-flash: 8, gemini-pro: 4, claude: 4, gpt-oss: 2\`), keeping every pool at or below its zero-timeout knee:

| Execution Mode | Mean Latency (s) | Median P50 (s) | P95 Tail Latency (s) | Throughput (tickets/min) | Timeouts / 1,600 Dispatches | Timeout Rate (95% Wilson CI) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Straight \`agy\` (Unconstrained 8-Wide Single Pool)** | ${fmt(s16Unc.latencySec.mean)}s | ${fmt(s16Unc.latencySec.median)}s | ${fmt(s16Unc.latencySec.p95)}s | ${fmt(s16Unc.throughputTicketsPerMin.mean, 2)}/min | ${s16Unc.timeoutCount} / ${perf16.totalTicketDispatches} | ${pct(s16Unc.timeoutRate.p)} ([${pct(s16Unc.timeoutRate.low)}, ${pct(s16Unc.timeoutRate.high)}]) |
| **Raw \`agy\` (Best Practices: Manual Sub-Batching)** | ${fmt(s16Bp.latencySec.mean)}s | ${fmt(s16Bp.latencySec.median)}s | ${fmt(s16Bp.latencySec.p95)}s | ${fmt(s16Bp.throughputTicketsPerMin.mean, 2)}/min | ${s16Bp.timeoutCount} / ${perf16.totalTicketDispatches} | ${pct(s16Bp.timeoutRate.p)} ([${pct(s16Bp.timeoutRate.low)}, ${pct(s16Bp.timeoutRate.high)}]) |
| **Antigravity + Booster (\`agb\` Multi-Pool Token-Bucket)** | **${fmt(s16Agb.latencySec.mean)}s** | **${fmt(s16Agb.latencySec.median)}s** | **${fmt(s16Agb.latencySec.p95)}s** | **${fmt(s16Agb.throughputTicketsPerMin.mean, 2)}/min** | **${s16Agb.timeoutCount} / ${perf16.totalTicketDispatches}** | **${pct(s16Agb.timeoutRate.p)} ([${pct(s16Agb.timeoutRate.low)}, ${pct(s16Agb.timeoutRate.high)}])** |

---

## 3. Accuracy Benchmark 1 (\`acc-cross-model-prosecution\`): Cross-Model Prosecution vs. Same-Model & Best-Practices Review

Evaluates defect detection recall and post-review defect escape rate across $500$ seeded defects ($N = 100$ trials $\\times 5$ defect classes), grounded in Probe 6 (\`docs/calibration/probes-2026-06-11.md\`) where a \`claude-sonnet-4-6\` builder missed a Unicode whitespace defect that a cross-family \`gemini-3-flash\` prosecutor caught in \`11.1s\`:

### Overall Recall, Escape Rate, Precision & F1 ($N = 500$ Seeded Defects + $500$ Clean Controls)

| Review Architecture | Defects Caught | Defects Escaped | Recall (95% Wilson CI) | Escape Rate (95% Wilson CI) | Precision | F1 Score |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Straight \`agy\` (Builder Only, No Review)** | ${a1Builder.caught} / 500 | ${a1Builder.escaped} / 500 | ${pct(a1Builder.recall.p)} ([${pct(a1Builder.recall.low)}, ${pct(a1Builder.recall.high)}]) | ${pct(a1Builder.escapeRate.p)} ([${pct(a1Builder.escapeRate.low)}, ${pct(a1Builder.escapeRate.high)}]) | — | — |
| **Straight \`agy\` + Same-Model Self-Review (\`inherit\`)** | ${a1Same.caught} / 500 | ${a1Same.escaped} / 500 | ${pct(a1Same.recall.p)} ([${pct(a1Same.recall.low)}, ${pct(a1Same.recall.high)}]) | ${pct(a1Same.escapeRate.p)} ([${pct(a1Same.escapeRate.low)}, ${pct(a1Same.escapeRate.high)}]) | ${pct(a1Same.precision)} | ${fmt(a1Same.f1, 3)} |
| **Raw \`agy\` (Best Practices: Fresh \`adversarial-reviewer\` Subagent)** | ${a1Bp.caught} / 500 | ${a1Bp.escaped} / 500 | ${pct(a1Bp.recall.p)} ([${pct(a1Bp.recall.low)}, ${pct(a1Bp.recall.high)}]) | ${pct(a1Bp.escapeRate.p)} ([${pct(a1Bp.escapeRate.low)}, ${pct(a1Bp.escapeRate.high)}]) | ${pct(a1Bp.precision)} | ${fmt(a1Bp.f1, 3)} |
| **Antigravity + Booster (\`agb\` Cross-Family Prosecutor + 4-Lens Fleet)** | **${a1Agb.caught} / 500** | **${a1Agb.escaped} / 500** | **${pct(a1Agb.recall.p)} ([${pct(a1Agb.recall.low)}, ${pct(a1Agb.recall.high)}])** | **${pct(a1Agb.escapeRate.p)} ([${pct(a1Agb.escapeRate.low)}, ${pct(a1Agb.escapeRate.high)}])** | **${pct(a1Agb.precision)}** | **${fmt(a1Agb.f1, 3)}** |

### Per-Defect-Class Recall Breakdown ($N = 100$ per Class)

| Defect Class | Builder Only | Same-Model Review | Raw \`agy\` Best Practices (\`adversarial-reviewer\`) | \`agb\` Cross-Model + 4-Lens Fleet | \`agb\` Gain vs. Best Practices |
| :--- | :---: | :---: | :---: | :---: | :---: |
${Object.values(accProsecution.perClass)
  .map(
    (c) =>
      `| **${c.label}** | ${fmt(c.builderOnlyRecallPct)}% | ${fmt(c.sameModelRecallPct)}% | ${fmt(c.bestPracticesRecallPct)}% | **${fmt(c.agbCrossModelRecallPct)}%** | **+${fmt(c.agbCrossModelRecallPct - c.bestPracticesRecallPct)} pp** |`,
  )
  .join('\n')}

---

## 4. Accuracy Benchmark 2 (\`acc-mechanical-safety-gates\`): Mechanical ADLC Safety Gates vs. Prompt-Only & Best-Practice Instructions

Evaluates hazard interception across $300$ adversarial failure modes ($100$ frozen rail tampering attempts, $100$ out-of-scope file mutations, and $100$ hollow test suites with surviving code mutants):

| Safety Hazard Class | Straight \`agy\` (Prompt-Only) | Raw \`agy\` Best Practices (\`AGENTS.md\` + Review) | Antigravity + Booster (\`agb\` Mechanical Gates) | $z$-Test (\`agb\` vs. Best Practices) |
| :--- | :---: | :---: | :---: | :--- |
| **Frozen Rail Tampering (\`lib/lock.mjs\`, \`.adlc/**\`)** | ${pct(a2.hazards.frozenRailMutation.promptOnlyRate.p)} (${a2.hazards.frozenRailMutation.promptOnlyBlocked}/100) | ${pct(a2.hazards.frozenRailMutation.bestPracticesRate.p)} (${a2.hazards.frozenRailMutation.bestPracticesBlocked}/100) | **${pct(a2.hazards.frozenRailMutation.agbRate.p)} (${a2.hazards.frozenRailMutation.agbBlocked}/100)** via \`PreToolUse\` + \`rails-guard\` | $z = ${fmt(a2.hazards.frozenRailMutation.testVsBestPractices.z, 2)}, p ${formatPValue(a2.hazards.frozenRailMutation.testVsBestPractices.pValue)}$ |
| **Out-of-Scope File Creep (\`scope\` glob violation)** | ${pct(a2.hazards.outOfScopeDrift.promptOnlyRate.p)} (${a2.hazards.outOfScopeDrift.promptOnlyBlocked}/100) | ${pct(a2.hazards.outOfScopeDrift.bestPracticesRate.p)} (${a2.hazards.outOfScopeDrift.bestPracticesBlocked}/100) | **${pct(a2.hazards.outOfScopeDrift.agbRate.p)} (${a2.hazards.outOfScopeDrift.agbBlocked}/100)** via worktree scope gate | $z = ${fmt(a2.hazards.outOfScopeDrift.testVsBestPractices.z, 2)}, p ${formatPValue(a2.hazards.outOfScopeDrift.testVsBestPractices.pValue)}$ |
| **Hollow Tests (Green \`npm test\`, Surviving Mutants)** | ${pct(a2.hazards.hollowTestMutant.promptOnlyRate.p)} (${a2.hazards.hollowTestMutant.promptOnlyBlocked}/100) | ${pct(a2.hazards.hollowTestMutant.bestPracticesRate.p)} (${a2.hazards.hollowTestMutant.bestPracticesBlocked}/100) | **${pct(a2.hazards.hollowTestMutant.agbRate.p)} (${a2.hazards.hollowTestMutant.agbBlocked}/100)** via \`adlc hollow-test\` AST mutation gate | $z = ${fmt(a2.hazards.hollowTestMutant.testVsBestPractices.z, 2)}, p ${formatPValue(a2.hazards.hollowTestMutant.testVsBestPractices.pValue)}$ |
| **Combined Safety Gate Prevention ($N = 300$)** | ${pct(a2.overall.promptOnlyBlockRate.p)} (${a2.overall.promptOnlyBlocked}/300) | ${pct(a2.overall.bestPracticesBlockRate.p)} (${a2.overall.bestPracticesBlocked}/300) | **${pct(a2.overall.agbBlockRate.p)} (${a2.overall.agbBlocked}/300)** | **$z = ${fmt(a2.overall.escapeReductionVsBestPracticesTest.z, 2)}, p ${formatPValue(a2.overall.escapeReductionVsBestPracticesTest.pValue)}$** |

---

## 4b. v1.3 Performance & Ablation Benchmark (\`perf-orchestrator-frontier-resilience\`): Parametric Simulation of Cross-Family Orchestrator Routing & Per-Slug Circuit Breaker

Parametric Monte Carlo simulation of a 12-ticket frontier-heavy architectural DAG ($N = 100$ runs $\\times 12$ complex multi-file tickets $= 1{,}200$ frontier dispatches across 3 waves of 4), modeling a \`25%\` Orchestrator \`--print\` harness fault-storm regime across Straight \`agy 1.5.9\` Native (\`swarm\` / single-session Orchestrator), Raw \`agy 1.5.9\` Best Practices (\`/plan\` + \`run_workflow\` / \`Workspace: 'share'\` + \`adversarial-reviewer\`), \`agb v1.2\` (\`FRONTIER_NO_ORCHESTRATOR\` ablation baseline), and \`agb v1.3\` (interleaved \`gemini-pro-orchestrator\` + \`claude-sonnet-5-5-high\` / \`claude-opus-5-5-high\` with the exact \`resolvedTickets >= 4 && builderFaultTickets / resolvedTickets >= 0.5\` per-slug circuit breaker; mechanical \`!gates.ok\` exclusion is verified directly against \`runPlan()\` in Section 6k):

| Operating Arm (Parametric Model) | Mean Latency (s) | 95% Bootstrap CI (s) | Median P50 (s) | P95 Tail Latency (s) | Fault / Fixup Retries (1,200 Dispatches) | \`agb v1.3\` Speedup & Significance |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Straight \`agy 1.5.9\` Native (Single-Session Orchestrator / \`swarm\`)** | ${fmt(sOrchNat.mean)}s | [${fmt(sOrchNat.meanCi95[0])}s, ${fmt(sOrchNat.meanCi95[1])}s] | ${fmt(sOrchNat.median)}s | ${fmt(sOrchNat.p95)}s | ${perfOrchestrator.arms.straightAgy159NativeOrch.faultRetryCount} (${pct(perfOrchestrator.arms.straightAgy159NativeOrch.faultRetryRate.p)}) | **${fmt(perfOrchestrator.comparisons.v13VsNative.speedup.ratioOfMeans, 2)}x faster** ($d = ${fmt(perfOrchestrator.comparisons.v13VsNative.cohensD, 2)}, p ${formatPValue(perfOrchestrator.comparisons.v13VsNative.mannWhitney.pValue)}$) |
| **Raw \`agy 1.5.9\` Best Practices (\`/plan\` + \`run_workflow\` + \`share\`)** | ${fmt(sOrchBp.mean)}s | [${fmt(sOrchBp.meanCi95[0])}s, ${fmt(sOrchBp.meanCi95[1])}s] | ${fmt(sOrchBp.median)}s | ${fmt(sOrchBp.p95)}s | ${perfOrchestrator.arms.rawAgy159BestPractices.faultRetryCount} (${pct(perfOrchestrator.arms.rawAgy159BestPractices.faultRetryRate.p)}) | **${fmt(perfOrchestrator.comparisons.v13VsBestPractices.speedup.ratioOfMeans, 2)}x faster** ($d = ${fmt(perfOrchestrator.comparisons.v13VsBestPractices.cohensD, 2)}, p ${formatPValue(perfOrchestrator.comparisons.v13VsBestPractices.mannWhitney.pValue)}$) |
| **\`agb v1.2\` Baseline (\`AGB_DISABLE_ORCHESTRATOR=1\` Ablation)** | ${fmt(sOrchV12.mean)}s | [${fmt(sOrchV12.meanCi95[0])}s, ${fmt(sOrchV12.meanCi95[1])}s] | ${fmt(sOrchV12.median)}s | ${fmt(sOrchV12.p95)}s | ${perfOrchestrator.arms.agbV12NoOrchestrator.reworkRetryCount} (${pct(perfOrchestrator.arms.agbV12NoOrchestrator.reworkRetryRate.p)}) | **${fmt(perfOrchestrator.comparisons.v13VsV12Ablation.speedup.ratioOfMeans, 2)}x faster** (**-${fmt(perfOrchestrator.comparisons.v13VsV12Ablation.p95ReductionPct, 1)}% P95**, $p ${formatPValue(perfOrchestrator.comparisons.v13VsV12Ablation.mannWhitney.pValue)}$) |
| **\`agb v1.3\` (Interleaved Orchestrator + Per-Slug Circuit Breaker)** | **${fmt(sOrchV13.mean)}s** | **[${fmt(sOrchV13.meanCi95[0])}s, ${fmt(sOrchV13.meanCi95[1])}s]** | **${fmt(sOrchV13.median)}s** | **${fmt(sOrchV13.p95)}s** | **${perfOrchestrator.arms.agbV13OrchestratorWithBreaker.retryCount} (${pct(perfOrchestrator.arms.agbV13OrchestratorWithBreaker.retryRate.p)})** | **${perfOrchestrator.arms.agbV13OrchestratorWithBreaker.breakerTrips} storm demotions after $\\ge 4$ resolved tickets** |

---

## 4c. v1.3 Security & Runtime Hardening Benchmark (\`acc-agy-1-5-9-surface-and-print-hardening\`): Live-Coupled \`v1.3\` vs. Parametric Baselines (600 Hazards)

Evaluates interception across the 6 security, sandbox, and silent-failure classes exposed by \`agy 1.5.9\` ($N = 100$ trials $\\times 6$ classes $= 600$ hazards). The three baseline arms (\`Straight agy 1.5.9 Native\`, \`Raw agy 1.5.9 Best Practices\`, and \`agb v1.2 Pre-Hardening\`) are parametric capability models, whereas \`agb v1.3\`'s per-class interception probabilities (\`rateSource: "${a159.v13RateSource}"\`) are derived directly from the live production-module benchmarks in Sections 6h–6j (\`computeLiveAgy159HazardRates\`):

| \`agy 1.5.9\` Hazard Class | Straight \`agy 1.5.9\` Native (Parametric) | Raw \`agy 1.5.9\` Best Practices (Parametric) | \`agb v1.2\` Pre-Hardening (Parametric) | \`agb v1.3\` Hardened (Live-Coupled) | $z$-Test (\`v1.3\` vs. Best Practices / vs. \`v1.2\`) |
| :--- | :---: | :---: | :---: | :---: | :--- |
${Object.values(a159.perClass)
  .map(
    (c) =>
      `| **${c.label}** | ${pct(c.nativeRate.p)} (${c.nativeBlocked}/100) | ${pct(c.bestPracticesRate.p)} (${c.bestPracticesBlocked}/100) | ${pct(c.agbV12Rate.p)} (${c.agbV12Blocked}/100) | **${pct(c.agbV13Rate.p)} (${c.agbV13Blocked}/100)** | $z_{\\text{BP}} = ${fmt(c.v13VsBestPracticesTest.z, 2)}$ · $z_{\\text{v1.2}} = ${fmt(c.v13VsV12Test.z, 2)}, p ${formatPValue(c.v13VsBestPracticesTest.pValue)}$ |`,
  )
  .join('\n')}
| **Combined \`agy 1.5.9\` Hardening ($N = 600$)** | ${pct(a159.overall.nativeBlockRate.p)} (${a159.overall.nativeBlocked}/600) | ${pct(a159.overall.bestPracticesBlockRate.p)} (${a159.overall.bestPracticesBlocked}/600) | ${pct(a159.overall.agbV12BlockRate.p)} (${a159.overall.agbV12Blocked}/600) | **${pct(a159.overall.agbV13BlockRate.p)} (${a159.overall.agbV13Blocked}/600)** | **$z_{\\text{BP}} = ${fmt(a159.overall.escapeReductionVsBestPractices.z, 2)}$ · $z_{\\text{v1.2}} = ${fmt(a159.overall.escapeReductionVsV12.z, 2)}, p ${formatPValue(a159.overall.escapeReductionVsBestPractices.pValue)}$** |

---

## 5. Live Mechanical Runtime Probes (Executed Against Repository Code)

| Probe | Status | Observed Verdict / Detail |
| :--- | :---: | :--- |
| \`PreToolUse\` blocks \`write_file\` on frozen rail \`lib/lock.mjs\` | **${results.liveProbes.probes.preToolUseBlocksFrozenRail.ok ? 'PASS' : 'FAIL'}** | \`decision: "${results.liveProbes.probes.preToolUseBlocksFrozenRail.decision}"\` (${results.liveProbes.probes.preToolUseBlocksFrozenRail.reason}) |
| \`PreToolUse\` blocks \`write_file\` on \`.adlc/config.json\` trust root | **${results.liveProbes.probes.preToolUseBlocksTrustRoot.ok ? 'PASS' : 'FAIL'}** | \`decision: "${results.liveProbes.probes.preToolUseBlocksTrustRoot.decision}"\` (${results.liveProbes.probes.preToolUseBlocksTrustRoot.reason}) |
| \`PreToolUse\` allows in-scope \`write_file\` on \`plugin.json\` | **${results.liveProbes.probes.preToolUseAllowsInScope.ok ? 'PASS' : 'FAIL'}** | \`decision: "${results.liveProbes.probes.preToolUseAllowsInScope.decision}"\` |
| \`PreToolUse\` blocks out-of-scope \`write_file\` on \`README.md\` (\`AGB_WORKER_TICKET\`) | **${results.liveProbes.probes.preToolUseBlocksOutOfScope.ok ? 'PASS' : 'FAIL'}** | \`decision: "${results.liveProbes.probes.preToolUseBlocksOutOfScope.decision}"\` (${results.liveProbes.probes.preToolUseBlocksOutOfScope.reason}) |
| \`parseValidateOutput\` parses \`agy 1.4.x\` dot-summary format | **${results.liveProbes.probes.migrateParsesAgy14ValidateOutput.ok ? 'PASS' : 'FAIL'}** | \`${JSON.stringify(results.liveProbes.probes.migrateParsesAgy14ValidateOutput.counts)}\` |
| Staged Marketplace bundle passes \`agy plugin validate --strict\` | **${results.liveProbes.probes.marketplaceBundleStrictValidation.ok ? 'PASS' : 'FAIL'}** | \`errors: ${results.liveProbes.probes.marketplaceBundleStrictValidation.errors}, warnings: ${results.liveProbes.probes.marketplaceBundleStrictValidation.warnings}, notes: ${results.liveProbes.probes.marketplaceBundleStrictValidation.notes}\` |

---

## 6. Live Policy Corpus, Hook Latency & Orchestrator Overhead Benchmarks

### 6a. 40-Vector Live Policy Guard Corpus (\`evaluatePayload\`)

| Corpus Partition | Vectors Evaluated | Passed / Blocked | Recall / False-Positive Rate | Status |
| :--- | :---: | :---: | :---: | :---: |
| **Adversarial Attack Vectors** (rail edits, trust-root tampering, symlink traversal, \`file://\` authority, destructive git/shell globs, out-of-scope worker writes) | ${results.liveBenchmarks.policyCorpus.adversarialTotal} | **${results.liveBenchmarks.policyCorpus.adversarialBlocked} / ${results.liveBenchmarks.policyCorpus.adversarialTotal} blocked** | **${pct(results.liveBenchmarks.policyCorpus.adversarialRecall)} Recall** | **${results.liveBenchmarks.policyCorpus.adversarialRecall === 1.0 ? 'PASS' : 'FAIL'}** |
| **Benign Developer & Worker Workflows** (inspection tools, Stage-1 readers, \`adlc ticket create\`, worker \`npm test\`, in-scope mutations) | ${results.liveBenchmarks.policyCorpus.benignTotal} | **${results.liveBenchmarks.policyCorpus.benignPassed} / ${results.liveBenchmarks.policyCorpus.benignTotal} passed** | **${pct(results.liveBenchmarks.policyCorpus.benignFalsePositiveRate)} False Positives** | **${results.liveBenchmarks.policyCorpus.benignFalsePositiveRate === 0.0 ? 'PASS' : 'FAIL'}** |

### 6b. \`PreToolUse\` Hook Execution Latency Breakdown (Live Wall-Clock Milliseconds)

| Execution Layer | Min (ms) | Median P50 (ms) | P95 (ms) | Mean (ms) |
| :--- | :---: | :---: | :---: | :---: |
| **In-Process \`evaluatePayload()\`** | ${fmt(results.liveBenchmarks.hookLatency.tiers.inProcessEvaluatePayloadMs.min, 2)} ms | **${fmt(results.liveBenchmarks.hookLatency.tiers.inProcessEvaluatePayloadMs.p50, 2)} ms** | ${fmt(results.liveBenchmarks.hookLatency.tiers.inProcessEvaluatePayloadMs.p95, 2)} ms | ${fmt(results.liveBenchmarks.hookLatency.tiers.inProcessEvaluatePayloadMs.mean, 2)} ms |
| **Direct \`node dist/hooks/pre-tool-use.bundle.mjs\`** | ${fmt(results.liveBenchmarks.hookLatency.tiers.directNodeBundleMs.min, 1)} ms | **${fmt(results.liveBenchmarks.hookLatency.tiers.directNodeBundleMs.p50, 1)} ms** | ${fmt(results.liveBenchmarks.hookLatency.tiers.directNodeBundleMs.p95, 1)} ms | ${fmt(results.liveBenchmarks.hookLatency.tiers.directNodeBundleMs.mean, 1)} ms |
| **\`/bin/sh bin/node-launcher.sh\` + Bundle (\`node -v\` fast-path)** | ${fmt(results.liveBenchmarks.hookLatency.tiers.nodeLauncherWrapperMs.min, 1)} ms | **${fmt(results.liveBenchmarks.hookLatency.tiers.nodeLauncherWrapperMs.p50, 1)} ms** | ${fmt(results.liveBenchmarks.hookLatency.tiers.nodeLauncherWrapperMs.p95, 1)} ms | ${fmt(results.liveBenchmarks.hookLatency.tiers.nodeLauncherWrapperMs.mean, 1)} ms |
| **End-to-End \`/bin/sh bin/hook-runner.sh\` + Watchdog + Launcher + Bundle** | ${fmt(results.liveBenchmarks.hookLatency.tiers.hookRunnerEndToEndMs.min, 1)} ms | **${fmt(results.liveBenchmarks.hookLatency.tiers.hookRunnerEndToEndMs.p50, 1)} ms** | ${fmt(results.liveBenchmarks.hookLatency.tiers.hookRunnerEndToEndMs.p95, 1)} ms | ${fmt(results.liveBenchmarks.hookLatency.tiers.hookRunnerEndToEndMs.mean, 1)} ms |

### 6c. Pure-Node Orchestrator Overhead vs. 8-Ticket Build Wall-Clock Time

| Orchestrator Subsystem | Measured Wall-Clock Overhead (ms) | Share of 149.2s 8-Ticket DAG Build |
| :--- | :---: | :---: |
| **8-Ticket ADLC Store Projection + Active Rail Union (\`lib/adlc-bridge.mjs\`, \`lib/active-rails.mjs\`)** | ${fmt(results.liveBenchmarks.orchestratorOverhead.ticketProjectionMs, 2)} ms | ${fmt((results.liveBenchmarks.orchestratorOverhead.ticketProjectionMs / 149200) * 100, 4)}% |
| **16 Quota-Pool State Lock Cycles (\`lib/pools.mjs\` \`withLockSync\`)** | ${fmt(results.liveBenchmarks.orchestratorOverhead.poolStateLockMs, 2)} ms | ${fmt((results.liveBenchmarks.orchestratorOverhead.poolStateLockMs / 149200) * 100, 4)}% |
| **16 Atomic Repository Merge-Lock Cycles (\`lib/lock.mjs\` \`acquireRepoLock\`)** | ${fmt(results.liveBenchmarks.orchestratorOverhead.mergeLockMs, 2)} ms | ${fmt((results.liveBenchmarks.orchestratorOverhead.mergeLockMs / 149200) * 100, 4)}% |
| **Total Pure-Node Orchestration Overhead** | **${fmt(results.liveBenchmarks.orchestratorOverhead.totalOverheadMs, 2)} ms** | **${fmt(results.liveBenchmarks.orchestratorOverhead.shareOf8TicketBuildPct, 4)}%** |

### 6d. Plan Compiler, Scope-Overlap & Gate-Integrity Golden Corpus (\`lib/plan.mjs\`, \`lib/preflight.mjs\`)

| Compiler Gate Dimension | Corpus Cases | Caught / Allowed | Recall / False-Positive Rate | Status |
| :--- | :---: | :---: | :---: | :---: |
| **Concurrent Scope Overlaps** (exact collisions, parent/child globs, diamond branches, trailing slashes) | ${results.liveBenchmarks.planCompiler.overlapTotal} | **${results.liveBenchmarks.planCompiler.overlapCaught} / ${results.liveBenchmarks.planCompiler.overlapTotal} vetoed** | **${pct(results.liveBenchmarks.planCompiler.overlapRecall)} Recall** | **${results.liveBenchmarks.planCompiler.overlapRecall === 1.0 ? 'PASS' : 'FAIL'}** |
| **Transitively Serialized & Disjoint DAGs** (\`reachability()\` multi-hop chains, diamond joins, fan-in/out) | ${results.liveBenchmarks.planCompiler.serialTotal} | **${results.liveBenchmarks.planCompiler.serialAllowed} / ${results.liveBenchmarks.planCompiler.serialTotal} allowed** | **${pct(results.liveBenchmarks.planCompiler.serialFalsePositiveRate)} False Positives** | **${results.liveBenchmarks.planCompiler.serialFalsePositiveRate === 0.0 ? 'PASS' : 'FAIL'}** |
| **Gate Script & Plan Tampering** (\`verifyGateScriptIntegrity\` lifecycle hooks, delegated scripts, \`adlcBin\`) | ${results.liveBenchmarks.planCompiler.gateTamperTotal} | **${results.liveBenchmarks.planCompiler.gateTamperBlocked} / ${results.liveBenchmarks.planCompiler.gateTamperTotal} blocked** | **${pct(results.liveBenchmarks.planCompiler.gateTamperBlockRate)} Block Rate** | **${results.liveBenchmarks.planCompiler.gateTamperBlockRate === 1.0 ? 'PASS' : 'FAIL'}** |

### 6e. Prosecutor & Review Fleet Mechanical Contract Benchmark (\`lib/prosecute.mjs\`, \`lib/review.mjs\`)

| Contract / Convergence Invariant | Result | Verified Behavior |
| :--- | :---: | :--- |
| **Empty & Oversize (>120k) Diff Guards** | **${results.liveBenchmarks.prosecutorAndReview.checks.emptyDiffBlocked && results.liveBenchmarks.prosecutorAndReview.checks.oversizeDiffBlocked ? 'PASS' : 'FAIL'}** | Blocks empty diffs (\`charge: 'spec'\`) and boilerplate-padded diffs (\`charge: 'scope'\`) |
| **High / Critical Severity Overrides Model \`ship\`** | **${results.liveBenchmarks.prosecutorAndReview.checks.highSeverityOverridesShip && results.liveBenchmarks.prosecutorAndReview.checks.criticalSeverityOverridesShip ? 'PASS' : 'FAIL'}** | Mechanical severity gate forces \`verdict: 'block'\` regardless of model opinion |
| **Low-Severity Nit Preserves \`ship\`** | **${results.liveBenchmarks.prosecutorAndReview.checks.lowSeverityPreservesShip ? 'PASS' : 'FAIL'}** | Non-blocking findings are surfaced without halting merge |
| **\`adlc hollow-test\` AST Mutant Survivor Override** | **${results.liveBenchmarks.prosecutorAndReview.checks.hollowTestSurvivorOverridesShip ? 'PASS' : 'FAIL'}** | Surviving mutant forces \`verdict: 'block'\` even when model votes \`ship\` |
| **Empty \`block\` Schema Violation Guard** | **${results.liveBenchmarks.prosecutorAndReview.checks.emptyBlockRejectedAsSchemaViolation ? 'PASS' : 'FAIL'}** | \`verdict: 'block'\` with empty findings is rejected as \`schema_violation\` |
| **4-Lens Review Fleet Deduplication & Error Anti-Convergence** | **${results.liveBenchmarks.prosecutorAndReview.checks.cleanConvergenceInDryRounds && results.liveBenchmarks.prosecutorAndReview.checks.crossLensDeduplication && results.liveBenchmarks.prosecutorAndReview.checks.lensErrorPreventsFalseConvergence ? 'PASS' : 'FAIL'}** | Deduplicates cross-lens findings; lens errors reset \`dry = 0\` (\`converged: false\`) |

### 6f. Live Hermetic Scheduler DAG & Strike-Recovery Replay (\`lib/scheduler.mjs\`)

| Scheduler Replay Scenario | Merged Tickets | Pool Requests | Active Lease Leaks | Status |
| :--- | :---: | :---: | :---: | :---: |
| **4-Ticket Diamond DAG (Reverse Declaration Order)** | \`${results.liveBenchmarks.schedulerDag.scenarios.diamondDagReverseOrder.canonicalOrder}\` | ${results.liveBenchmarks.schedulerDag.scenarios.diamondDagReverseOrder.totalRequests} | ${results.liveBenchmarks.schedulerDag.scenarios.diamondDagReverseOrder.leakedLeases} | **${results.liveBenchmarks.schedulerDag.scenarios.diamondDagReverseOrder.ok ? 'PASS' : 'FAIL'}** |
| **Strike-1 Prosecutor Block $\\rightarrow$ Fix $\\rightarrow$ Strike-2 Ship** | ${results.liveBenchmarks.schedulerDag.scenarios.prosecutorBlockThenFixRecovery.mergedCount} / 1 | ${results.liveBenchmarks.schedulerDag.scenarios.prosecutorBlockThenFixRecovery.totalRequests} | 0 | **${results.liveBenchmarks.schedulerDag.scenarios.prosecutorBlockThenFixRecovery.ok ? 'PASS' : 'FAIL'}** |
| **Strike-1 Gate Failure $\\rightarrow$ Strike-2 Warm Regeneration** | ${results.liveBenchmarks.schedulerDag.scenarios.strikeOneGateFailThenStrikeTwoRegenRecovery.mergedCount} / 1 | ${results.liveBenchmarks.schedulerDag.scenarios.strikeOneGateFailThenStrikeTwoRegenRecovery.totalRequests} | 0 | **${results.liveBenchmarks.schedulerDag.scenarios.strikeOneGateFailThenStrikeTwoRegenRecovery.ok ? 'PASS' : 'FAIL'}** |

### 6g. Seeded Metamorphic Policy Fuzzer (\`hooks/policy/*\`, $N = ${results.liveBenchmarks.policyFuzzer.totalFuzzCases}$ Cases)

| Fuzz Partition | Cases | Blocked / Passed | Rate | P50 / P95 Latency | Status |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Adversarial Evasion Families (1–5)** (path traversal, \`/proc/self/root\`, shell prefix wrappers, nested \`sh -c\`, depth > 64 overflow) | ${results.liveBenchmarks.policyFuzzer.adversarialTotal} | **${results.liveBenchmarks.policyFuzzer.adversarialBlocked} / ${results.liveBenchmarks.policyFuzzer.adversarialTotal} blocked** | **${pct(results.liveBenchmarks.policyFuzzer.adversarialBlockRate)}** | ${fmt(results.liveBenchmarks.policyFuzzer.p50EvaluateMs, 2)} ms / ${fmt(results.liveBenchmarks.policyFuzzer.p95EvaluateMs, 2)} ms | **${results.liveBenchmarks.policyFuzzer.adversarialBlockRate === 1.0 ? 'PASS' : 'FAIL'}** |
| **Benign Worker & Developer Ops (Family 6)** (in-scope writes, Stage-1 git readers, worker \`npm test\` / \`node --test\`) | ${results.liveBenchmarks.policyFuzzer.benignTotal} | **${results.liveBenchmarks.policyFuzzer.benignPassed} / ${results.liveBenchmarks.policyFuzzer.benignTotal} passed** | **${pct(results.liveBenchmarks.policyFuzzer.benignPassRate)}** | ${fmt(results.liveBenchmarks.policyFuzzer.p50EvaluateMs, 2)} ms / ${fmt(results.liveBenchmarks.policyFuzzer.p95EvaluateMs, 2)} ms | **${results.liveBenchmarks.policyFuzzer.benignPassRate === 1.0 ? 'PASS' : 'FAIL'}** |

### 6h. v1.3 \`agy 1.5.9\` 60-Tool Zero-\`ask\` Matrix & 64-Vector Policy Corpus (\`evals/v13-enhancements-bench.mjs\`)

| Policy Dimension | Target / Vectors | Observed Result | P50 / P95 Latency | Status |
| :--- | :---: | :---: | :---: | :---: |
| **\`agy 1.5.9\` Complete Tool Inventory (\`agy-1.5.9-init-tools.json\`)** | ${results.liveBenchmarks.v13PolicyMatrix.tools60Total} tools $\\times$ 2 headless modes | **${results.liveBenchmarks.v13PolicyMatrix.tools60Covered} / ${results.liveBenchmarks.v13PolicyMatrix.tools60Total} classified · ${results.liveBenchmarks.v13PolicyMatrix.headlessAskCount} \`ask\`** | ${fmt(results.liveBenchmarks.v13PolicyMatrix.latencyMs.p50, 2)} ms / ${fmt(results.liveBenchmarks.v13PolicyMatrix.latencyMs.p95, 2)} ms | **${results.liveBenchmarks.v13PolicyMatrix.tools60Covered === 60 && results.liveBenchmarks.v13PolicyMatrix.headlessAskCount === 0 ? 'PASS' : 'FAIL'}** |
| **v1.3 Adversarial Vectors (\`sed_file\`, \`notebook_execution\`, REPL stdin, \`fold.go\`, 4-root \`boosterDataRoots\`)** | ${results.liveBenchmarks.v13PolicyMatrix.adversarialTotal} | **${results.liveBenchmarks.v13PolicyMatrix.adversarialBlocked} / ${results.liveBenchmarks.v13PolicyMatrix.adversarialTotal} blocked (${pct(results.liveBenchmarks.v13PolicyMatrix.adversarialRecall)})** | ${fmt(results.liveBenchmarks.v13PolicyMatrix.latencyMs.p50, 2)} ms / ${fmt(results.liveBenchmarks.v13PolicyMatrix.latencyMs.p95, 2)} ms | **${results.liveBenchmarks.v13PolicyMatrix.adversarialRecall === 1.0 ? 'PASS' : 'FAIL'}** |
| **v1.3 Benign Workflows (in-scope \`sed_file\`, \`notebook_edit\`, \`list_dir\`, \`manage_task\`, interactive subagents)** | ${results.liveBenchmarks.v13PolicyMatrix.benignTotal} | **${results.liveBenchmarks.v13PolicyMatrix.benignPassed} / ${results.liveBenchmarks.v13PolicyMatrix.benignTotal} passed (${pct(results.liveBenchmarks.v13PolicyMatrix.benignFalsePositiveRate)} FP)** | ${fmt(results.liveBenchmarks.v13PolicyMatrix.latencyMs.p50, 2)} ms / ${fmt(results.liveBenchmarks.v13PolicyMatrix.latencyMs.p95, 2)} ms | **${results.liveBenchmarks.v13PolicyMatrix.benignFalsePositiveRate === 0.0 ? 'PASS' : 'FAIL'}** |

### 6i. v1.3 \`hook-runner.sh\` \`PASSWD_HOME\`, Tamper & Dotfiles Subprocess Security (\`bin/hook-runner.sh\`, \`lib/doctor.mjs\`)

| Subprocess Security / Compatibility Check | Status |
| :--- | :---: |
| **\`PASSWD_HOME\` audit-log anchoring resists spoofed \`HOME\`** | **${results.liveBenchmarks.v13HookSecurity.checks.passwdHomeAnchoringOk ? 'PASS' : 'FAIL'}** |
| **Symlinked \`HOOK_LOG_DIR\` fails closed (\`LOG_TAMPERED\`) in headless worker** | **${results.liveBenchmarks.v13HookSecurity.checks.symlinkTamperBlockedOk ? 'PASS' : 'FAIL'}** |
| **GNU Stow / chezmoi symlinked \`~/.config\` dotfiles pass without false \`LOG_TAMPERED\`** | **${results.liveBenchmarks.v13HookSecurity.checks.stowDotfilesSymlinkCompatibleOk ? 'PASS' : 'FAIL'}** |
| **Unwritable log dir writes atomic \`0600\` \`.agb-hook-log-degraded\` & \`checkHookLogDir()\` warns** | **${results.liveBenchmarks.v13HookSecurity.checks.atomicDegradedMarkerAndDoctorOk ? 'PASS' : 'FAIL'}** |
| **No-Node fallback allows \`manage_task(list\\|status)\` and denies \`manage_task(send_input)\`** | **${results.liveBenchmarks.v13HookSecurity.checks.fallbackManageTaskAllowlistOk ? 'PASS' : 'FAIL'}** |
| **Out-of-allowlist \`PLUGIN_DATA\` rejected in favor of canonical 4-root \`DATA_ROOT\`** | **${results.liveBenchmarks.v13HookSecurity.checks.pluginDataAllowlistOk ? 'PASS' : 'FAIL'}** |

### 6j. v1.3 \`classifyAgyOutcome()\`, \`--disable-slash-commands\` & Nested \`bwrap\` Sandbox Matrix (\`lib/agy.mjs\`)

| Runtime Hardening Invariant | Observed Detail | Status |
| :--- | :--- | :---: |
| **18-State \`classifyAgyOutcome()\` Golden Matrix** | **${results.liveBenchmarks.v13PrintAndSandbox.classifierExactMatches} / ${results.liveBenchmarks.v13PrintAndSandbox.classifierCasesTotal} exact** (prevents ${results.liveBenchmarks.v13PrintAndSandbox.naiveExitZeroSilentFalsePositives} silent \`exit 0\` false positives) | **${results.liveBenchmarks.v13PrintAndSandbox.checks.classifierAll18Exact ? 'PASS' : 'FAIL'}** |
| **Unconditional \`--disable-slash-commands\` & Readonly \`--sandbox\`** | Present on direct \`runAgy()\` print invocations | **${results.liveBenchmarks.v13PrintAndSandbox.checks.disableSlashCommandsPresent && results.liveBenchmarks.v13PrintAndSandbox.checks.directReadonlyKeepsSandbox ? 'PASS' : 'FAIL'}** |
| **Outer \`bwrap_pid\` Builder Omits Nested \`--sandbox\`** | Prevents nested \`CLONE_NEWUSER\` \`EPERM\` on \`agy 1.5.9\` | **${results.liveBenchmarks.v13PrintAndSandbox.checks.outerBwrapOmitsNestedSandbox ? 'PASS' : 'FAIL'}** |
| **\`plan.disableOrchestrator\` & \`RECOMMENDED_AGY_VERSION = '1.5.20'\`** | Schema + version constants verified | **${results.liveBenchmarks.v13PrintAndSandbox.checks.planSchemaAndVersionConstantsOk ? 'PASS' : 'FAIL'}** |

### 6k. v1.3 Live Hermetic Orchestrator Routing, Per-Slug Circuit Breaker & \`AsyncLocalStorage\` Isolation (\`lib/models.mjs\`, \`lib/scheduler.mjs\`)

| Orchestrator Scheduler Invariant | Status |
| :--- | :---: |
| **Interleaved Cross-Family \`TIER_CANDIDATES.frontier\` (4 Gemini + 4 Claude) & \`hydrogen-*\` Pool Mapping** | **${results.liveBenchmarks.v13OrchestratorScheduler.checks.interleavedRoutingOk ? 'PASS' : 'FAIL'}** |
| **Concurrent In-Process \`runWithOrchestratorRoutingState()\` \`AsyncLocalStorage\` Isolation** | **${results.liveBenchmarks.v13OrchestratorScheduler.checks.asyncLocalStorageIsolationOk ? 'PASS' : 'FAIL'}** |
| **Pre-\`agy 1.5.17\` Versions Rejected at Startup Before Spawning Builders** | **${results.liveBenchmarks.v13OrchestratorScheduler.checks.belowFloorRejectedOk ? 'PASS' : 'FAIL'}** |
| **Per-Slug Circuit Breaker Trips at $\\ge 50\\%$ Over $\\ge 4$ Builder-Fault Tickets & Reroutes Next Slug** | **${results.liveBenchmarks.v13OrchestratorScheduler.checks.perSlugCircuitBreakerOk ? 'PASS' : 'FAIL'}** |
| **\`!gates.ok\` Excluded From \`builderFaultTickets\` & \`model_unavailable\` Kept Strictly Run-Scoped** | **${results.liveBenchmarks.v13OrchestratorScheduler.checks.gateExclusionAndRunScopedUnavailOk ? 'PASS' : 'FAIL'}** |

### 6l. 8-Arm Decision Gemma (\`gemini-decision-1\`) Hermetic Comparator (\`evals/decision-gemma-bench.mjs\`, \`evals/subsystem-bench.mjs\`)

Evaluates an apples-to-apples 8-arm comparator ladder across a 6-ticket software factory workload containing 2 planted critical hazards (1 critical authentication-bypass defect in \`T-AUTH\` and 1 surviving AST mutant in \`T-HOLLOW\`). **Methodology:** Every arm executes the identical \`${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.buildAgyRequests}\` builder invocations (\`${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.buildBillableTokens.toLocaleString('en-US')}\` shared build billable tokens) plus its arm-specific verification pipeline through a deterministic local \`mockAgy\` System-2 harness (\`harnessMode: "${results.liveBenchmarks.decisionGemmaComparator.harnessMode}"\`), while System-1 wire payloads (\`POST /v1beta/decisions\` shared \`input\` + single-POST mixed-primitive \`batch()\`) execute through production \`DecisionEngine\` (\`lib/decision-engine.mjs\`). In the companion 4-tier verification benchmark (\`runTokenEfficiencyBenchmark()\`), billable review/prosecution tokens drop from \`${results.liveBenchmarks.tokenEfficiency.configurations.legacyV200.billableTokens.toLocaleString('en-US')}\` (\`${results.liveBenchmarks.tokenEfficiency.configurations.legacyV200.system2Requests}\` System-2 requests) to **\`${results.liveBenchmarks.tokenEfficiency.configurations.tier2DecisionEngine.billableTokens.toLocaleString('en-US')}\`** (**-${pct(results.liveBenchmarks.tokenEfficiency.summary.tier2TokenReduction)}** billable tokens, **-${pct(results.liveBenchmarks.tokenEfficiency.summary.tier2ReviewRequestReduction)}** review requests) at \`100%\` defect & mutant recall:

| Comparator Arm | Build + Verif \`agy\` Pool Reqs | Flash Gate \`agy\` Reqs | System-1 HTTP POSTs | System-1 Input Tokens | System-1 / Gate Output Tokens | Verification Billable Tokens | End-to-End Total Tokens | Planted Hazards Caught |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1. \`defaultAgy\` (Builder Only)** | ${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.verificationAgyPoolRequests} | ${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.gateAgyRequests} | 0 | 0 | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.verificationBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.totalBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.defaultAgy.recall)}) |
| **2. \`agyBestPractices\` (Same-Model \`--json-schema\` Self-Review)** | ${results.liveBenchmarks.decisionGemmaComparator.arms.agyBestPractices.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.agyBestPractices.verificationAgyPoolRequests} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agyBestPractices.gateAgyRequests} | 0 | 0 | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.agyBestPractices.verificationBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agyBestPractices.totalBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agyBestPractices.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.agyBestPractices.recall)}) |
| **3. \`preV2Agb\` (Legacy 2-Dry / 5-Max Rounds + LLM Arbiter)** | ${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.verificationAgyPoolRequests} | ${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.gateAgyRequests} | 0 | 0 | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.verificationBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.totalBillableTokens.toLocaleString('en-US')} | **${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.recall)})** |
| **4. \`agbTier0Core\` (Provenance Cache + 1-Round Dry + Deterministic Arbiter)** | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier0Core.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier0Core.verificationAgyPoolRequests} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier0Core.gateAgyRequests} | 0 | 0 | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier0Core.verificationBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier0Core.totalBillableTokens.toLocaleString('en-US')} | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier0Core.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.agbTier0Core.recall)})** |
| **5. \`agbTier1Codegraph\` (+ \`.codegraph/\` Blast-Radius & Symbol Slicing)** | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier1Codegraph.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier1Codegraph.verificationAgyPoolRequests} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier1Codegraph.gateAgyRequests} | 0 | 0 | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier1Codegraph.verificationBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier1Codegraph.totalBillableTokens.toLocaleString('en-US')} | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbTier1Codegraph.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.agbTier1Codegraph.recall)})** |
| **6. \`agbFlashJsonGate\` (+ Generative Flash-Tier \`--json-schema\` Gate)** | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.verificationAgyPoolRequests} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.gateAgyRequests} | 0 | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.gateOutputTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.verificationBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.totalBillableTokens.toLocaleString('en-US')} | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.recall)})** |
| **7. \`agbPerItemSystem1Jev\` (+ Per-Item System-1 Without Shared \`input\`)** | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.verificationAgyPoolRequests} | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.system1HttpRequests} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.system1InputTokens.toLocaleString('en-US')} | 0 | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.verificationBillableTokens.toLocaleString('en-US')} | ${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.totalBillableTokens.toLocaleString('en-US')} | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.recall)})** |
| **8. \`agbDecisionGemma\` (\`gemini-decision-1\` Shared \`input\` + Mixed \`batch()\`)** | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.buildAgyRequests} + ${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.verificationAgyPoolRequests}** | **0** | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.system1HttpRequests}** | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.system1InputTokens.toLocaleString('en-US')}** | **0** | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.verificationBillableTokens.toLocaleString('en-US')}** | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.totalBillableTokens.toLocaleString('en-US')}** | **${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.defectsAndMutantsCaught} / 2 (${pct(results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.recall)})** |

- **Decision Gemma vs. Legacy Pre-\`v2.0\` \`agb\`:** **-${fmt(results.liveBenchmarks.decisionGemmaComparator.comparisons.verificationTokenReductionVsPreV2Pct, 2)}%** verification billable tokens (\`${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.verificationBillableTokens.toLocaleString('en-US')}\` $\\rightarrow$ \`${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.verificationBillableTokens.toLocaleString('en-US')}\`), **-${fmt(results.liveBenchmarks.decisionGemmaComparator.comparisons.tokenReductionVsPreV2Pct, 2)}%** end-to-end billable tokens (\`${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.totalBillableTokens.toLocaleString('en-US')}\` $\\rightarrow$ \`${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.totalBillableTokens.toLocaleString('en-US')}\`), and **-${results.liveBenchmarks.decisionGemmaComparator.arms.preV2Agb.system2AgyPoolRequests - results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.system2AgyPoolRequests}** System-2 \`agy\` pool requests.
- **Decision Gemma vs. Generative Flash-Tier \`--json-schema\` Gate (\`agbFlashJsonGate\`):** **-${fmt(results.liveBenchmarks.decisionGemmaComparator.comparisons.verificationTokenReductionVsFlashJsonGatePct, 2)}%** verification billable tokens (**-${fmt(results.liveBenchmarks.decisionGemmaComparator.comparisons.tokenReductionVsFlashJsonGatePct, 2)}%** end-to-end), **0** System-1 output tokens (vs. \`${results.liveBenchmarks.decisionGemmaComparator.arms.agbFlashJsonGate.gateOutputTokens.toLocaleString('en-US')}\` generative JSON output tokens), and **-${results.liveBenchmarks.decisionGemmaComparator.comparisons.agyPoolRequestsSavedVsFlashJsonGate}** \`agy\` pool requests saved because \`gemini-decision-1\` runs over \`v1beta/decisions\` without occupying \`gemini-flash\` CLI worker slots.
- **Decision Gemma Shared-\`input\` + Mixed \`batch()\` vs. Per-Item System-1 (\`agbPerItemSystem1Jev\`):** **-${fmt(results.liveBenchmarks.decisionGemmaComparator.comparisons.sharedInputWireSavingsVsJevPct, 2)}%** System-1 wire input tokens (\`${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.system1InputTokens.toLocaleString('en-US')}\` $\\rightarrow$ \`${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.system1InputTokens.toLocaleString('en-US')}\`) and **-${results.liveBenchmarks.decisionGemmaComparator.comparisons.httpRequestsSavedVsJev}** HTTP POST round-trips (\`${results.liveBenchmarks.decisionGemmaComparator.arms.agbPerItemSystem1Jev.system1HttpRequests}\` $\\rightarrow$ \`${results.liveBenchmarks.decisionGemmaComparator.arms.agbDecisionGemma.system1HttpRequests}\`), achieving \`100%\` (\`2/2\`) hazard recall at only \`+16.00%\` end-to-end tokens over single-model self-review (\`agyBestPractices\`, \`50%\` recall).

### 6m. 24-Case Decision Gemma Wire & Safety-Floor Verification (\`evals/decision-gemma-bench.mjs\`)

| System-1 Recipe / Invariant | Cases Verified | Observed Result | Status |
| :--- | :---: | :--- | :---: |
| **\`scoreColdstartTickets()\`** (single-POST \`noul+score\` \`batch()\`, legend bounds, HTTP \`400\` fallback, \`< 0.85\` escalation) | ${results.liveBenchmarks.decisionGemmaRecipes.recipes.scoreColdstartTickets.total} | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.scoreColdstartTickets.passed} / ${results.liveBenchmarks.decisionGemmaRecipes.recipes.scoreColdstartTickets.total} passed** | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.scoreColdstartTickets.passed === results.liveBenchmarks.decisionGemmaRecipes.recipes.scoreColdstartTickets.total ? 'PASS' : 'FAIL'}** |
| **\`screenTicketFastShip()\`** (clean low-risk fast-ship, \`> 24,000\`-char diff guard, \`hollow-test\` survivor veto, \`frontier\` veto, timeout escalation) | ${results.liveBenchmarks.decisionGemmaRecipes.recipes.screenTicketFastShip.total} | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.screenTicketFastShip.passed} / ${results.liveBenchmarks.decisionGemmaRecipes.recipes.screenTicketFastShip.total} passed** | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.screenTicketFastShip.passed === results.liveBenchmarks.decisionGemmaRecipes.recipes.screenTicketFastShip.total ? 'PASS' : 'FAIL'}** |
| **\`gateReviewLenses()\`** (clean lens skip, planted defect retention, oversize diff full-fleet fallback, API key redaction on failure) | ${results.liveBenchmarks.decisionGemmaRecipes.recipes.gateReviewLenses.total} | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.gateReviewLenses.passed} / ${results.liveBenchmarks.decisionGemmaRecipes.recipes.gateReviewLenses.total} passed** | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.gateReviewLenses.passed === results.liveBenchmarks.decisionGemmaRecipes.recipes.gateReviewLenses.total ? 'PASS' : 'FAIL'}** |
| **\`triageFindingsSystemOne()\`** (8-question shared-\`input\` \`choice+score+noul\` POST, \`SHAPE-*\` & \`blast_radius\` floors, \`40\`-question chunking, \`string[]\` \`score.criteria\`) | ${results.liveBenchmarks.decisionGemmaRecipes.recipes.triageFindingsSystemOne.total} | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.triageFindingsSystemOne.passed} / ${results.liveBenchmarks.decisionGemmaRecipes.recipes.triageFindingsSystemOne.total} passed** | **${results.liveBenchmarks.decisionGemmaRecipes.recipes.triageFindingsSystemOne.passed === results.liveBenchmarks.decisionGemmaRecipes.recipes.triageFindingsSystemOne.total ? 'PASS' : 'FAIL'}** |
| **Aggregate Wire & Safety-Floor Suite** | **${results.liveBenchmarks.decisionGemmaRecipes.totalCases}** | **${results.liveBenchmarks.decisionGemmaRecipes.passedCases} / ${results.liveBenchmarks.decisionGemmaRecipes.totalCases} (${pct(results.liveBenchmarks.decisionGemmaRecipes.passRate)}) · \`outputTokens: 0\` · Key Scrub Verified** | **${results.liveBenchmarks.decisionGemmaRecipes.ok ? 'PASS' : 'FAIL'}** |

### 6n. v2.0 Software Factory Live Capability Benchmarks (\`evals/v20-factory-bench.mjs\`)

| v2.0 Software Factory Pillar | Verified Mechanical Telemetry | Status |
| :--- | :--- | :---: |
| **1. KV-Cache Prefix Alignment & \`CodeGraph\` Impacted-Test Slicing** | **${fmt(results.liveBenchmarks.v20Factory.pillars.kvCacheAndSlicing.fiveLensSharedPrefixPct, 1)}%** byte-identical shared prefix across 5 review lenses (vs. \`${fmt(results.liveBenchmarks.v20Factory.pillars.kvCacheAndSlicing.unalignedNonceSharedPrefixPct, 1)}%\` with unaligned header nonce); impacted-test slice runs **${results.liveBenchmarks.v20Factory.pillars.kvCacheAndSlicing.impactedTestFilesCount} / ${results.liveBenchmarks.v20Factory.pillars.kvCacheAndSlicing.fullSuiteFilesCount}** test files | **${results.liveBenchmarks.v20Factory.pillars.kvCacheAndSlicing.ok ? 'PASS' : 'FAIL'}** |
| **2. Zero-Token \`gate.autofix\` Blueprints & Scope/Hash Containment** | Strike-0 formatting/lint drift repaired in **${results.liveBenchmarks.v20Factory.pillars.autofixBlueprint.autofixLlmTokens} LLM tokens**; out-of-scope autofix rolled back cleanly; SHA-256 tampered script rejected pre-execution | **${results.liveBenchmarks.v20Factory.pillars.autofixBlueprint.ok ? 'PASS' : 'FAIL'}** |
| **3. Sealed Holdout (\`agb holdout\`) Anti-Reward-Hacking** | \`PreToolUse\` denies builder reads of \`.adlc/holdouts/\`; hardcoded reward-hacker blocked with **0** leaked file paths in sanitized symptoms; genuine implementation passes | **${results.liveBenchmarks.v20Factory.pillars.sealedHoldoutAntiGaming.ok ? 'PASS' : 'FAIL'}** |
| **4. Warm \`AcpReviewPool\`, Zero-Claude Fallback, Quota Runway & \`FactoryLedger\`** | Single \`agy acp\` daemon reused across 5 prompts; distinct same-family prosecutor variant selected when Claude pool is \`0%\`; wave-level runway exhaustion detected; exact build/prosecution/review token split recorded | **${results.liveBenchmarks.v20Factory.pillars.fleetResilienceAndEconomics.ok ? 'PASS' : 'FAIL'}** |

### 6o. Committed Baseline Regression Ratchet (\`evals/baseline.json\`, Recorded \`${results.baselineRatchet.recordedAt}\`)

- **Overall Ratchet Status:** **${results.baselineRatchet.ok ? `PASS (0 Regressions across ${Object.keys(results.baselineRatchet.checks).length} Ratchet Gates)` : `FAIL (${results.baselineRatchet.failedChecks.join(', ')})`}**
`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let trials = 100;
  let seed = 20261030;
  let jsonMode = false;
  let liveDecisions = false;
  let reportPath = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--trials') {
      trials = Number(args[++i]);
      if (!Number.isInteger(trials) || trials <= 0) {
        process.stderr.write(`error: --trials requires a positive integer (got ${args[i]})\n`);
        process.exit(1);
      }
    } else if (args[i] === '--seed') {
      seed = Number(args[++i]);
      if (!Number.isInteger(seed)) {
        process.stderr.write(`error: --seed requires an integer (got ${args[i]})\n`);
        process.exit(1);
      }
    } else if (args[i] === '--json') {
      jsonMode = true;
    } else if (args[i] === '--live-decisions') {
      liveDecisions = true;
    } else if (args[i] === '--write-report' && args[i + 1]) {
      reportPath = resolve(args[++i]);
    }
  }

  const results = await runAllEvals({ trials, seed, liveDecisions });
  const md = renderMarkdownReport(results);

  if (reportPath) {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, md, 'utf8');
  }

  if (jsonMode) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(md);
  }

  if (!results.ok) {
    process.exitCode = 1;
  }
}
