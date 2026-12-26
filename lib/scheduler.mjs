// The orchestrator loop (ADLC D0: control flow is code, judgment is models).
// Slimmed in v3.0.0 Wave 3: git/worktree isolation lives in lib/git-isolation.mjs,
// standalone transactional merge lives in lib/integrate.mjs, and ticket runtime
// pipelines live in lib/scheduler-runtime.mjs.

import { existsSync, readFileSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path, { join, resolve, isAbsolute, basename } from 'node:path';
import crypto from 'node:crypto';
import { topoSort } from '@adlc/core/tickets';
import { runAgy } from './agy.mjs';
import {
  PoolSet,
  reconcileLeases,
  tierCandidates,
  poolOf,
  upstreamPoolOf,
  estimatePlanQuotaRunway,
  readFreshStatusLineQuotaCache,
} from './pools.mjs';
import { ORCHESTRATOR_MODELS, runWithOrchestratorRoutingState, selectCliEffortFlag, resolveDynamicEffort } from './models.mjs';
import { resolveAgyBinary } from './plugin-paths.mjs';
import { builderAgentsMd, builderPrompt, regenPrompt, warmRegenPrompt } from './charters.mjs';
import { formatHydratedBuilderAppendix } from './context-slice.mjs';
import { checkAgyBinary } from './doctor.mjs';
import { blockingFindings } from './prosecute.mjs';
import { verifyGateScriptIntegrity, TICKET_ID_RE } from './plan.mjs';
import { planTicketToRailTicket, writeAdlcTickets, assertNoLegacyTicketStore, resolveAdlcBinary, IS_BUNDLED } from './adlc-bridge.mjs';
import {
  ensureGitignore, createWorktree, removeWorktree, pruneWorktrees,
  branchDiff, commitAll, isDirty, deleteBranch, currentBranch, resetToBase,
  cleanEmptyNodeModules, discardProjection, forceRemoveTree,
  assertSafeAttemptGitBaseDir, stashWorktreeAgbHome, restoreWorktreeAgbHome,
  purgeWorktreeAgbHomeStash, reapIntegrationWorktrees,
} from './worktrees.mjs';
import { RunStatus } from './status.mjs';
import { saveRescueSnapshot, hasProtectedRescueWorktree, clearRescueWorktreeLock } from './rescue.mjs';
import { unionActiveRails, loadActiveRails } from './active-rails.mjs';
import { enforcementGate, sanitizedGitEnv, snapshotRunIntegrity, verifyRunIntegrity } from './run-integrity.mjs';
import { acquireRepoLock } from './lock.mjs';
import { FactoryLedger, computeRunEconomics } from './factory-ledger.mjs';
import {
  verifyScopeAndAntiNoOp,
  checkFlailDetector,
  sanitizeBuilderStreamOutputForFlail,
  runConsensusFix,
  wrapConsensusGateCommand,
  buildSandboxCommandWrapper,
  recordGate,
  checkRailsGuard,
  checkEnforcementAvailable,
  runSymbolScopeVerification,
  prepareTicketContextAndTdd,
  resolveTicketGateConfig,
  executeSpeculativeMergeBatch,
  deriveImpactedTests,
  runDeterministicAutofixNode,
  BanditModelRouter,
  executePostGateDarkFactoryChecks,
  selectRiskTieredProsecutor,
  selectPreLeaseProsecutor,
} from './scheduler-verify.mjs';
import {
  NULL_HOOKS_PATH,
  terminateProcessTree,
  GIT_MAX_BUFFER,
  getGitCommonDir,
  getGitIndexPath,
  snapshotRootGit,
  verifyRootGitIntegrity,
  safeWriteWorktreeFile,
  setupAttemptGitDatabase,
  assertBaselineGitlinksOnly,
  verifyWorktreeGitPointer,
  hostMediatedFetch,
  readLiveWorktreeDiff,
  computeTicketResumeHash,
  isCommitAncestorAndUnreverted,
  verifyTicketLandedOnBase,
  findNearestNodeModules,
  restoreWorktreeCommittedState,
  currentHead,
} from './git-isolation.mjs';
import {
  reconcileIntegrationJournal,
  runConfiguredGatesForRepo,
  executeTransactionalMerge,
} from './integrate.mjs';
import {
  authorHoldoutForTicket as _authorHoldoutForTicket,
  prosecuteBranch as _prosecuteBranch,
  executePostGuardAutofix as _executePostGuardAutofix,
  runConsensusFixPipeline,
} from './scheduler-runtime.mjs';

export {
  warmRegenPrompt,
  verifyScopeAndAntiNoOp,
  checkFlailDetector,
  sanitizeBuilderStreamOutputForFlail,
  runConsensusFix,
  wrapConsensusGateCommand,
  buildSandboxCommandWrapper,
  recordGate,
  checkRailsGuard,
  checkEnforcementAvailable,
  runSymbolScopeVerification,
  prepareTicketContextAndTdd,
  resolveTicketGateConfig,
  executeSpeculativeMergeBatch,
  deriveImpactedTests,
  runDeterministicAutofixNode,
  BanditModelRouter,
  selectRiskTieredProsecutor,
  selectPreLeaseProsecutor,
  terminateProcessTree,
  GIT_MAX_BUFFER,
  getGitCommonDir,
  getGitIndexPath,
  snapshotRootGit,
  verifyRootGitIntegrity,
  safeWriteWorktreeFile,
  setupAttemptGitDatabase,
  assertBaselineGitlinksOnly,
  verifyWorktreeGitPointer,
  hostMediatedFetch,
  reconcileIntegrationJournal,
  readLiveWorktreeDiff,
};

const BUILD_TIMEOUT = process.env.AGB_BUILD_TIMEOUT ?? '15m';

/**
 * Run a full plan. plan = { repo, base?, gate, caps?, tickets } where
 * tickets use the adlc schema (+ tier, pool_hint extensions).
 * Returns the final report; exit-code policy belongs to the caller.
 */
export async function runPlan(
  plan,
  {
    log: callerLog, project, concurrency, resume = false, resetRescue = false,
  } = {}
) {
  const log = callerLog ?? ((msg) => console.error(msg));
  const { repo, gate } = plan;
  const base = plan.base ?? 'main';
  const tickets = plan.tickets;
  const { cycle } = topoSort(tickets);
  if (cycle) throw new Error(`cycle in ticket DAG: ${cycle.join(', ')}`);

  const agyBin = process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy";
  const agyCheck = await checkAgyBinary({ env: process.env });
  if (agyCheck.level === 'fail') {
    throw new Error(`agy binary '${agyBin}' is not spawnable: ${agyCheck.detail}\nFix: ${agyCheck.fix}`);
  }

  const resolvedAdlc = resolveAdlcBinary({ repo });
  const runAdlcBin = resolvedAdlc.ok ? resolvedAdlc.binary : undefined;

  // Reject structurally broken plans before the lock is taken or the repo
  // touched: duplicate ids collide on one worktree/branch across concurrent
  // builders, and an edge to an unknown id would TypeError mid-run after
  // ensureGitignore already committed (adversarial-review MEDIUM). Callers
  // that bypass `agb validate` (programmatic runPlan, sweep) get the same
  // guarantee.
  const ticketIds = new Set();
  const normalized = new Map();
  for (const t of tickets) {
    if (!t || typeof t.id !== 'string' || !TICKET_ID_RE.test(t.id)) {
      throw new Error(`invalid ticket id '${t?.id}' — must match ${TICKET_ID_RE}`);
    }
    if (ticketIds.has(t.id)) throw new Error(`duplicate ticket id: ${t.id}`);
    const key = t.id.toLowerCase();
    const clash = normalized.get(key);
    if (clash !== undefined && clash !== t.id) {
      throw new Error(`ticket id '${t.id}' collides with '${clash}' — both resolve to worktree agb-${key} and branch agb/${key}`);
    }
    normalized.set(key, t.id);
    ticketIds.add(t.id);
  }
  for (const t of tickets) {
    for (const e of t.edges ?? []) {
      if (!ticketIds.has(e?.to)) throw new Error(`${t.id}: edge to unknown ticket '${e?.to}'`);
    }
  }

  const NPM_GATE_RE = /^npm (test|run [a-zA-Z0-9_:-]+)$/;
  const basePkgPath = join(repo, 'package.json');
  if (existsSync(basePkgPath) || process.env.AGB_STRICT_GATES === '1') {
    for (const cmd of [gate?.autofix, gate?.build, gate?.test].filter(Boolean)) {
      if (!NPM_GATE_RE.test(cmd)) {
        throw new Error(`gate command must match ${NPM_GATE_RE} (got '${cmd}')`);
      }
    }
  }

  // Retired single-file ticket store: refuse before any mutation (fail closed).
  assertNoLegacyTicketStore(repo);

  // The main repo must be ON the base branch: merges advance the base by ref
  // update (rollbacks run in agb's worktrees), so a different checked-out
  // branch would leave the checkout out of step with the base being advanced.
  const onBranch = currentBranch(repo);
  if (onBranch !== base) {
    throw new Error(`repo ${repo} is on '${onBranch}', not the plan's base '${base}'. ` +
      `Checkout ${base} before running (agb advances ${base} by ref update; the checkout must match the base being advanced).`);
  }

  // Plugin contract handshake (B12) — a run-level fact resolved ONCE, here,
  // BEFORE the lock / .gitignore commit / any worktree, so an incompatible
  // installed plugin aborts with the repo untouched (no partial mutation to
  // clean up). An incompatible contract is a hard stop; a missing field or
  // unreadable manifest degrades to enforcement-unavailable with a non-silent
  // warning (callers must not have to dig through logs to learn the run had no
  // live in-session protection — AC3).
  const enforcement = checkEnforcementAvailable(repo);
  if (enforcement.abort) {
    throw new Error(enforcement.reason);
  }
  if (!enforcement.available) {
    log(`⚠ live rail enforcement unavailable: ${enforcement.reason}`);
  }

  // §4.2 enforcement gate + A.6 item 14 baseline, both before the repo is
  // touched: an untrustworthy rails engine or an unverifiable baseline stops
  // the run with nothing dispatched.
  const activeRails = unionActiveRails(repo);
  const railGate = enforcementGate({
    activeRails,
    planRails: tickets.some((t) => Array.isArray(t.rails) && t.rails.length > 0),
    adlc: resolvedAdlc,
    rails: [...tickets.flatMap((t) => t.rails ?? []), ...(activeRails.ok ? activeRails.rails : [])],
  });
  if (!railGate.ok) throw new Error(railGate.reason);
  const integrityBaseline = snapshotRunIntegrity({ cwd: repo });
  if (!integrityBaseline.ok) throw new Error(`enforcement gate: ${integrityBaseline.error}`);
  let runCompromised = null;

  if (isDirty(repo)) {
    if (process.env.AGB_ALLOW_DIRTY !== '1') {
      throw new Error(`repo ${repo} has uncommitted changes — commit or stash first ` +
        `(uncommitted changes are left untouched, but they are not part of the run's base: ` +
        `builders and gates see only the committed ${base} HEAD). ` +
        `Set AGB_ALLOW_DIRTY=1 to override.`);
    }
    log(`WARNING: repo ${repo} has uncommitted changes and AGB_ALLOW_DIRTY=1 is enabled. ` +
      `They are left untouched (merges and rollbacks run in agb's worktrees and ${base} advances by ref update), ` +
      `but they are not part of the run's base: builders and gates see only the committed ${base} HEAD.`);
  }

  let priorRunJson = null;
  let priorReportJson = null;
  const priorBoosterDir = join(repo, '.booster');
  try {
    const bSt = lstatSync(priorBoosterDir);
    if (bSt.isDirectory() && !bSt.isSymbolicLink()) {
      const runJsonPath = join(priorBoosterDir, 'run.json');
      try {
        const rjSt = lstatSync(runJsonPath);
        if (rjSt.isFile() && !rjSt.isSymbolicLink()) {
          priorRunJson = JSON.parse(readFileSync(runJsonPath, 'utf8'));
        }
      } catch {}
      const reportJsonPath = join(priorBoosterDir, 'report.json');
      try {
        const repSt = lstatSync(reportJsonPath);
        if (repSt.isFile() && !repSt.isSymbolicLink()) {
          priorReportJson = JSON.parse(readFileSync(reportJsonPath, 'utf8'));
        }
      } catch {}
    }
  } catch {}

  const agyVersion = agyCheck.version ?? null;
  const planHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify(
        [...tickets]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((t) => ({
            id: t.id,
            scope: [...(t.scope ?? [])].sort(),
            edges: [...(t.edges ?? [])].map((e) => e.to).sort(),
          })),
      ),
    )
    .digest('hex');
  const disableOrchestrator = Boolean(plan.disableOrchestrator);

  const pools = plan.pools ?? new PoolSet(plan.caps, { repo });
  const runId = `run-${Date.now().toString(36)}`;
  const runSeed = crypto.randomBytes(24).toString('hex');
  const resolveScopedPlanStatsFile = () => {
    if (!plan.statsFile || IS_BUNDLED) return null;
    const repoRoot = resolve(repo);
    const resolvedStats = resolve(repoRoot, String(plan.statsFile));
    const rel = path.relative(repoRoot, resolvedStats);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing out-of-repo plan.statsFile: ${plan.statsFile}`);
    }
    return resolvedStats;
  };
  const scopedStatsFile = resolveScopedPlanStatsFile();
  const banditRouter = new BanditModelRouter(
    scopedStatsFile
      ? { statsFile: scopedStatsFile }
      : (!IS_BUNDLED && (process.env.AGB_MODEL_STATS_FILE || process.env.AGB_HOME_DIR)) || !process.env.NODE_TEST_CONTEXT
      ? {}
      : { statsFile: join(repo, '.booster', 'model_stats.jsonl') }
  );
  const poolEpoch = { gemini: 0, claude_gpt: 0 };
  const poolInFlightWorkers = { gemini: 0, claude_gpt: 0 };
  const runStartedMs = Date.now();
  let resumedMergedCount = 0;
  let strike0MergedCount = 0;
  let autofixAppliedCount = 0;
  let runUncachedInputTokens = 0;
  let runCachedTokens = 0;
  let runOutputTokens = 0;
  let runBuildTokens = 0;
  let runProsecutionTokens = 0;
  let runReviewTokens = 0;
  let runSystem1Calls = 0;
  let runHollowShortCircuits = 0;
  const runSkippedLenses = [];
  const toNonNegTelemetryInt = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  const computeBillableTokens = (uncached, cached, output) =>
    Math.round(toNonNegTelemetryInt(uncached) + 0.1 * toNonNegTelemetryInt(cached) + 3 * toNonNegTelemetryInt(output));
  const getRunTelemetrySnapshot = () => {
    const inputTokens = runUncachedInputTokens + runCachedTokens;
    const billableTokens = computeBillableTokens(runUncachedInputTokens, runCachedTokens, runOutputTokens);
    return {
      buildTokens: runBuildTokens,
      prosecutionTokens: runProsecutionTokens,
      reviewTokens: runReviewTokens,
      uncachedInputTokens: runUncachedInputTokens,
      cachedTokens: runCachedTokens,
      outputTokens: runOutputTokens,
      inputTokens,
      billableTokens: billableTokens > 0 ? billableTokens : runBuildTokens + runProsecutionTokens + runReviewTokens,
      system1Calls: runSystem1Calls,
      hollowShortCircuits: runHollowShortCircuits,
      skippedLenses: [...runSkippedLenses],
    };
  };
  const emitTelemetrySnapshot = (meta = {}) => {
    if (!status || typeof status.telemetry !== 'function') return;
    try {
      status.telemetry({ ...getRunTelemetrySnapshot(), ...meta });
    } catch {}
  };
  const readFreshCachePoolSnapshot = (upPool) => {
    const cached = readFreshStatusLineQuotaCache();
    if (!cached?.quota || !Number.isFinite(cached.updatedAt)) return null;
    const qObj = upPool === 'gemini'
      ? cached.quota.gemini
      : (cached.quota.claude_gpt ?? cached.quota['claude-gpt']);
    if (!qObj || typeof qObj !== 'object') return null;
    const fh = typeof qObj.fiveHourRemainingPercent === 'number' ? qObj.fiveHourRemainingPercent : NaN;
    const wk = typeof qObj.weeklyRemainingPercent === 'number' ? qObj.weeklyRemainingPercent : NaN;
    const vals = [fh, wk].filter((v) => Number.isFinite(v) && v >= 0 && v <= 100);
    if (vals.length === 0) return null;
    return { pct: Math.min(...vals), updatedAt: cached.updatedAt };
  };
  const finalProject = project ?? `agb-${runId}`;
  const safeRunId = runId.replace(/[\/\\]/g, '_');
  const logDir = join(repo, '.booster', 'logs', safeRunId);
  let status = null;
  let breakerDemotedModels = new Set();
  let activeDisabledModels = new Set();

  const merged = new Set();
  const mergedShas = new Set();
  const resumedMergeShas = new Map();
  const failed = new Map(); // id → reason
  const started = new Set();
  const running = [];
  const rawConcurrency = concurrency ?? plan.concurrencyCap ?? plan.concurrency;
  const concurrencyCap = Number.isInteger(rawConcurrency) && rawConcurrency > 0
    ? rawConcurrency
    : Infinity;
  let activeCount = 0;
  const activeChildren = new Set();
  let fleetAborted = false;
  let fleetAbortReason = null;
  const ticketGitDirs = new Map();

  const resolveCanonicalTicketId = (rawId) => {
    if (typeof rawId !== 'string' || !rawId) return null;
    if (ticketIds.has(rawId)) return rawId;
    return normalized.get(rawId.toLowerCase()) ?? null;
  };

  // Serialize orchestrator runs per repo — concurrent merges + reverts on
  // one checkout corrupt state. Released in the finally below.
  const releaseLock = acquireRepoLock(repo, { runId });
  try {
    // Startup crash reconciliation MUST execute before ensureGitignore() can
    // create a commit on the base branch, otherwise a .gitignore commit would
    // advance refs/heads/<base> past preMergeSha and trigger false
    // external_ref_divergence during journal recovery (#167).
    await reconcileIntegrationJournal(repo, base);

    for (const t of tickets) {
      if (hasProtectedRescueWorktree(repo, t.id)) {
        if (resetRescue === true) {
          clearRescueWorktreeLock(repo, t.id);
        } else {
          throw new Error(
            `Refusing to clobber active or preserved rescue worktree .worktrees/agb-${t.id.toLowerCase()}; complete 'agb rescue ${t.id}' or pass '--reset-rescue' first`
          );
        }
      }
    }

    ensureGitignore(repo);
    reapIntegrationWorktrees(repo);
    try { await reconcileLeases(repo); } catch {}

    if (resume === true) {
      const resumeCandidates = new Map(); // canonId -> mergeSha | null
      if (Array.isArray(priorReportJson?.merged)) {
        for (const mId of priorReportJson.merged) {
          const canon = resolveCanonicalTicketId(mId);
          if (canon && !resumeCandidates.has(canon)) resumeCandidates.set(canon, null);
        }
      }
      if (priorRunJson?.tickets && typeof priorRunJson.tickets === 'object') {
        for (const [k, v] of Object.entries(priorRunJson.tickets)) {
          if (v?.phase === 'merged') {
            const canon = resolveCanonicalTicketId(k);
            if (canon) resumeCandidates.set(canon, typeof v.mergeSha === 'string' ? v.mergeSha : null);
          }
        }
      }
      for (const [candId, recordedSha] of resumeCandidates.entries()) {
        const tObj = tickets.find((x) => x.id === candId);
        if (!tObj) continue;
        const priorEntry = priorRunJson?.tickets?.[candId];
        const ticketHashMatches =
          !priorEntry?.ticketHash || priorEntry.ticketHash === computeTicketResumeHash(tObj);
        if (!ticketHashMatches) continue;
        if (verifyTicketLandedOnBase(repo, base, candId, { mergeSha: recordedSha })) {
          merged.add(candId);
          started.add(candId);
          resumedMergedCount += 1;
          if (recordedSha) resumedMergeShas.set(candId, recordedSha);
        }
      }
    }

    const quotaInit = await pools.refreshQuota(process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy");
    if (!quotaInit.ok) {
      throw new Error(`Cannot start run: quota telemetry unavailable from agy: ${quotaInit.error}`);
    }

    // Instantiate RunStatus only AFTER lock, rescue-lock check, and quota probe succeed
    // so a refused or failed pre-run check never wipes prior .booster/run.json or report.json!
    status = new RunStatus(repo, runId);
    breakerDemotedModels = status.initModelStats({ planHash, agyVersion }, priorRunJson);
    activeDisabledModels = new Set(breakerDemotedModels);

    for (const t of tickets) {
      if (merged.has(t.id)) continue;
      const wtPath = join(repo, '.worktrees', `agb-${t.id.toLowerCase()}`);
      if (existsSync(wtPath)) {
        try { removeWorktree(repo, wtPath, { force: true }); } catch {
          try { forceRemoveTree(wtPath); } catch {}
        }
      }
      try { purgeWorktreeAgbHomeStash(repo, t.id); } catch {}
    }
    pruneWorktrees(repo);
    for (const t of tickets) {
      if (merged.has(t.id)) continue;
      deleteBranch(repo, t.id);
    }

  const preds = Object.fromEntries(tickets.map((t) => [t.id, []]));
  for (const t of tickets) for (const e of t.edges ?? []) preds[e.to].push(t.id);

  function refreshPendingRunway() {
    if (!status) return;
    try {
      const unreachable = new Set(failed.keys());
      for (let changedBlock = true; changedBlock; ) {
        changedBlock = false;
        for (const tk of tickets) {
          if (!unreachable.has(tk.id) && (preds[tk.id] ?? []).some((p) => unreachable.has(p))) {
            unreachable.add(tk.id);
            changedBlock = true;
          }
        }
      }
      const pendingReachableIds = new Set(
        tickets
          .filter((tk) => !merged.has(tk.id) && !unreachable.has(tk.id) && !started.has(tk.id))
          .map((tk) => tk.id)
      );
      const pendingTickets = tickets
        .filter((tk) => pendingReachableIds.has(tk.id))
        .map((tk) => ({
          ...tk,
          edges: (tk.edges ?? []).filter((e) => pendingReachableIds.has(e?.to)),
        }));
      let records = [];
      try {
        records = banditRouter.readRecords();
      } catch {}
      const runwayEst = estimatePlanQuotaRunway(
        { ...plan, tickets: pendingTickets },
        { quota: pools.quota ?? null, records }
      );
      status.runway(runwayEst);
    } catch {}
  }

  refreshPendingRunway();

  // Merges serialize (integrator lane). A simple promise chain is the lock.
  let mergeLock = Promise.resolve();

  const activeAttemptNamespaces = new Set();
  const knownAttemptNamespaces = new Set();
  const attemptRefsToClean = new Set();
  const authoredHoldoutCache = new Map();
  let fleetCliFailures = 0;

  function persistProsecutionFindingsForDistill(ticketId, findingsList) {
    if (!Array.isArray(findingsList) || findingsList.length === 0) return;
    try {
      const bDir = join(repo, '.booster');
      if (lstatSync(bDir).isSymbolicLink()) return;
      const runsDir = join(bDir, 'runs');
      mkdirSync(runsDir, { recursive: true, mode: 0o700 });
      if (lstatSync(runsDir).isSymbolicLink()) return;
      const safeTid = String(ticketId || 'ticket').toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
      const targetFile = join(runsDir, `${safeRunId}-prosecution-${safeTid}.json`);
      if (existsSync(targetFile) && lstatSync(targetFile).isSymbolicLink()) return;
      let existing = [];
      if (existsSync(targetFile)) {
        try {
          const prev = JSON.parse(readFileSync(targetFile, 'utf8'));
          if (Array.isArray(prev?.findings)) existing = prev.findings;
        } catch {}
      }
      writeFileSync(
        targetFile,
        JSON.stringify({ runId: safeRunId, ticketId, findings: [...existing, ...findingsList] }, null, 2) + '\n',
        { mode: 0o600 }
      );
    } catch {}
  }

  function checkOrchestratorBreaker(modelSlug, stats) {
    if (
      ORCHESTRATOR_MODELS.has(modelSlug) &&
      stats &&
      stats.resolvedTickets >= 4 &&
      stats.builderFaultTickets / stats.resolvedTickets >= 0.5 &&
      !breakerDemotedModels.has(modelSlug)
    ) {
      breakerDemotedModels.add(modelSlug);
      activeDisabledModels.add(modelSlug);
      status.updateModelStats(null, { disabledModels: breakerDemotedModels });
      log(
        `[agb] warning: demoting ${modelSlug} after ${stats.builderFaultTickets}/${stats.resolvedTickets} builder-fault tickets (>= 50%)`,
      );
    }
  }

  function pickAlternateModel(t, current, { crossPool = false } = {}) {
    return selectAlternateModel(tierCandidates(t.tier ?? 'mid', t.pool_hint), current, {
      crossPool,
      poolOfFn: poolOf,
      upstreamPoolOfFn: upstreamPoolOf,
      caps: pools.caps,
      familyCap: (fam) => pools.familyCap(fam),
    });
  }

  function compromiseRun(reason) {
    const message = `run compromised: ${reason}`;
    runCompromised ??= reason;
    abortFleet(message);
    return message;
  }

  function abortFleet(reason) {
    if (fleetAborted) return;
    fleetAborted = true;
    fleetAbortReason = reason;
    log(`✗ Fleet aborted: ${reason}`);

    for (const child of activeChildren) {
      terminateProcessTree(child, 'SIGKILL');
    }
    activeChildren.clear();

    for (const t of tickets) {
      if (!started.has(t.id)) {
        started.add(t.id);
        failed.set(t.id, `fleet aborted: ${reason}`);
        status.ticket(t.id, { phase: 'failed', detail: `fleet aborted: ${reason}`.slice(0, 200) });
      }
    }
  }

  for (const t of tickets) {
    if (merged.has(t.id)) {
      const prevSha = resumedMergeShas.get(t.id);
      status.ticket(t.id, {
        phase: 'merged',
        detail: 'resumed (already merged)',
        ...(prevSha ? { mergeSha: prevSha } : {}),
        ticketHash: computeTicketResumeHash(t),
      });
    } else {
      status.ticket(t.id, { phase: 'pending' });
    }
  }

  const isReady = (t) =>
    !started.has(t.id) &&
    preds[t.id].every((p) => merged.has(p)) &&
    preds[t.id].every((p) => !failed.has(p));

  async function acquireWithQuotaHandling(initialModel, { role, tier, poolHint, builderModel, repo: targetRepo, ticketId, canReroute = true, onReroute }) {
    let currentModel = initialModel;
    let acquired = false;

    try {
      while (true) {
        if (fleetAborted) throw new Error(`fleet aborted: ${fleetAbortReason}`);
        try {
          const release = await pools.acquire(currentModel, { repo: targetRepo ?? repo, ticketId });
          acquired = true;
          return { model: currentModel, release };
        } catch (err) {
          if (err.kind === 'capacity_exhausted' || /capacity exhausted/i.test(err.message)) {
            if (fleetAborted) throw new Error(`fleet aborted: ${fleetAbortReason}`);
            await new Promise((r) => setTimeout(r, 100 + Math.random() * 150));
            continue;
          }
          if (err.kind !== 'quota_depleted') throw err;

          // 1. Try to reroute to an alternate available model
          if (canReroute) {
            let altCandidates = [];
            if (role === 'builder') {
              altCandidates = tierCandidates(tier ?? 'mid', poolHint).filter((m) => m !== currentModel);
              if (!altCandidates.some((m) => (pools.caps[poolOf(m)] ?? 0) > 0 && pools.familyCap(upstreamPoolOf(m)) > 0)) {
                altCandidates = tierCandidates(tier ?? 'mid', null).filter((m) => m !== currentModel);
              }
            } else if (role === 'prosecutor') {
              altCandidates = pools
                .prosecutorsFor(builderModel, { includeSameFamilyFallback: true })
                .filter((m) => m !== currentModel);
            }

            const viable = altCandidates.find((m) => {
              const p = poolOf(m);
              const u = upstreamPoolOf(m);
              return (pools.caps[p] ?? 0) > 0 && pools.familyCap(u) > 0;
            });

            if (viable) {
              if (role === 'builder') {
                pools.unroute(currentModel);
                pools.reserved[poolOf(viable)] += 1;
                onReroute?.(viable);
              }
              currentModel = viable;
              continue;
            }
          }

          // 2. If depleted until resumesAt (or no alternate available), pause and wait for resumption and refresh quota
          let waitMs = 5000;
          const resumesAtStr = err.resumesAt || pools.quota?.resumesAt;
          if (resumesAtStr) {
            const resumeTime = new Date(resumesAtStr).getTime();
            if (!Number.isNaN(resumeTime) && resumeTime > Date.now()) {
              waitMs = resumeTime - Date.now() + 500;
            }
          }

          const quotaTimeoutMs = process.env.AGB_QUOTA_TIMEOUT_MS ? parseInt(process.env.AGB_QUOTA_TIMEOUT_MS, 10) : null;
          if (quotaTimeoutMs && Date.now() + waitMs > Date.now() + quotaTimeoutMs) {
            throw err;
          }

          status.ticket(ticketId, {
            phase: 'paused',
            reason: `quota depleted for ${currentModel}; waiting ${Math.round(waitMs / 1000)}s for capacity`,
          });

          const targetResume = Date.now() + waitMs;
          while (Date.now() < targetResume) {
            if (fleetAborted) throw new Error(`fleet aborted: ${fleetAbortReason}`);
            const chunkMs = Math.min(1000, targetResume - Date.now());
            await new Promise((r) => setTimeout(r, chunkMs));
          }

          try {
            const q = await pools.refreshQuota(process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy");
            if (!q?.ok) {
              throw new Error(`Quota refresh failed: ${q?.error || 'probe failed'}`);
            }
          } catch (refreshErr) {
            throw err;
          }
        }
      }
    } finally {
      if (!acquired && role === 'builder' && currentModel !== initialModel && !onReroute) {
        pools.unroute(currentModel);
        pools.reserved[poolOf(initialModel)] += 1;
      }
    }
  }


  const runtimeCtx = {
    repo,
    base,
    plan,
    gate,
    finalProject,
    logDir,
    runAdlcBin,
    runSeed,
    safeRunId,
    pools,
    status,
    poolEpoch,
    poolInFlightWorkers,
    activeChildren,
    authoredHoldoutCache,
    isFleetAborted: () => fleetAborted,
    terminateProcessTree,
    acquireWithQuotaHandling,
    onTelemetry: ({ ticketId, role, model, telemetry }) => {
      const unc = toNonNegTelemetryInt(telemetry.uncachedInputTokens);
      const cac = toNonNegTelemetryInt(telemetry.cachedTokens);
      const outTok = toNonNegTelemetryInt(telemetry.outputTokens);
      if (unc > 0 || cac > 0 || outTok > 0) {
        runUncachedInputTokens += unc;
        runCachedTokens += cac;
        runOutputTokens += outTok;
        runProsecutionTokens += computeBillableTokens(unc, cac, outTok);
        emitTelemetrySnapshot({ ticketId, role, model });
      }
    },
    onProsecutionTelemetry: (ticketId, verdict, prosModelLabel, builderModel) => {
      const tel = verdict?.telemetry;
      const unc = toNonNegTelemetryInt(tel?.uncachedInputTokens);
      const cac = toNonNegTelemetryInt(tel?.cachedTokens);
      const outTok = toNonNegTelemetryInt(tel?.outputTokens);
      const s1 = toNonNegTelemetryInt(tel?.system1Calls);
      const isHollow = verdict?.shortCircuited === 'hollow-test';
      runUncachedInputTokens += unc;
      runCachedTokens += cac;
      runOutputTokens += outTok;
      runProsecutionTokens += computeBillableTokens(unc, cac, outTok);
      runSystem1Calls += s1;
      if (isHollow) runHollowShortCircuits += 1;
      emitTelemetrySnapshot({ ticketId, role: 'prosecutor', model: verdict?.model ?? prosModelLabel ?? builderModel });
    },
    log,
  };
  const runConfiguredGates = (gatesObj, cwd, opts) =>
    runConfiguredGatesForRepo({ repo, gate, runAdlcBin }, gatesObj, cwd, opts);
  const authorHoldoutForTicket = (t, builderModel) =>
    _authorHoldoutForTicket(t, builderModel, runtimeCtx);
  const prosecuteBranch = (t, worktree, builderModel, baseRef = base, opts = {}) =>
    _prosecuteBranch(t, worktree, builderModel, baseRef, runtimeCtx, opts);
  const executePostGuardAutofix = (t, worktree, baseRefSha, currentChanged, unionedRails) =>
    _executePostGuardAutofix(t, worktree, baseRefSha, currentChanged, unionedRails, runtimeCtx);

  async function integrate(t, worktree, { verdict: lastVerdict = null } = {}) {
    status.ticket(t.id, { phase: 'merging' });
    const turn = mergeLock.then(async () => {
      const res = await executeTransactionalMerge({
        repo,
        base,
        ticket: t,
        worktree,
        gate,
        plan,
        runAdlcBin,
        safeRunId,
        releaseLock,
        integrityBaseline,
        storeRails: railGate.storeRails,
        expectedIntegrateGitDir: ticketGitDirs.get(t.id) ?? null,
        authoredHoldoutCache,
        lastVerdict,
        isFleetAborted: () => fleetAborted,
        getFleetAbortReason: () => fleetAbortReason,
        onCompromise: compromiseRun,
        onBaseRefAdvanced: (sha) => {
          merged.add(t.id);
          mergedShas.add(sha);
          ticketGitDirs.delete(t.id);
        },
        log,
      });
      status.ticket(t.id, {
        phase: 'merged',
        mergeSha: res.mergeSha,
        ticketHash: res.ticketHash,
      });
      refreshPendingRunway();
      log(`✓ ${t.id} merged`);
    });
    mergeLock = turn.catch(() => {});
    await turn;
  }

  async function buildOnce(t, worktree, model, prompt, strike, { ticketId, token, repo: targetRepo, baseRefSha, conversation, warmResume, onBeforeWarmFallbackReset, onReroute } = {}) {
    const { model: activeModel, release } = await acquireWithQuotaHandling(model, {
      role: 'builder',
      tier: t.tier,
      poolHint: t.pool_hint,
      repo: targetRepo ?? repo,
      ticketId: ticketId ?? t.id,
      onReroute,
    });
    status.pools(pools.snapshot());
    const safeId = t.id.replace(/[\/\\]/g, '_');
    if (release.isActive && !release.isActive()) {
      await release();
      status.pools(pools.snapshot());
      const err = new Error(`Cannot spawn builder for ticket ${t.id}: lease is no longer active (pool is draining)`);
      err.kind = 'lease_revoked';
      throw err;
    }
    const useWarmResume = Boolean(warmResume && warmResume.conversationId && activeModel === warmResume.model);
    const effectivePrompt = useWarmResume ? warmResume.prompt : prompt;
    const effectiveConversation = useWarmResume ? warmResume.conversationId : conversation;
    const coldCliEffort = selectCliEffortFlag({
      model: activeModel,
      tier: t.tier,
      strike: Math.max(0, Number(strike ?? 1) - 1),
      explicitEffort: t.effort ?? null,
    });
    let effectiveCliEffort = useWarmResume
      ? selectCliEffortFlag({
          model: activeModel,
          tier: t.tier,
          strike: 0,
          explicitEffort: t.effort ?? null,
        })
      : coldCliEffort;
    let upPool = 'gemini';
    try {
      upPool = upstreamPoolOf(activeModel);
    } catch {}
    poolEpoch[upPool] = (poolEpoch[upPool] ?? 0) + 1;
    poolInFlightWorkers[upPool] = (poolInFlightWorkers[upPool] ?? 0) + 1;
    const startEpoch = poolEpoch[upPool];
    const wasSoloAtStart = poolInFlightWorkers[upPool] === 1;
    const preQuotaSnap = wasSoloAtStart ? readFreshCachePoolSnapshot(upPool) : null;
    const buildStartedMs = Date.now();
    let spawnSeq = 0;
    let workerPidChain = Promise.resolve();
    const invokeBuilderAgy = ({ promptArg, conversationArg, effortArg }) => {
      const mySeq = ++spawnSeq;
      return runAgy({
        model: activeModel, prompt: promptArg, cwd: worktree, sandbox: true, timeout: BUILD_TIMEOUT,
        outputFormat: 'stream-json',
        logFile: join(logDir, `${safeId}.jsonl`),
        // Scoped to THIS spawn only (runAgy merges onto process.env, never
        // mutates it) — concurrent tickets building in the same booster
        // process must not see each other's active-ticket signal.
        env: enforcement.available ? { ADLC_P4_ENFORCEMENT: '1', ADLC_TICKET: t.id } : undefined,
        project: finalProject,
        strike,
        role: 'builder',
        useRoleSettings: true,
        rails: t.rails,
        effort: effortArg ?? undefined,
        worker: { ticket: ticketId ?? t.id, buildCmd: gate?.build },
        repo: targetRepo ?? repo,
        ticketId: ticketId ?? t.id,
        token,
        conversation: conversationArg,
        onSpawn: (child) => {
          const tid = ticketId ?? t.id;
          if (child) {
            activeChildren.add(child);
            child.once('exit', () => {
              activeChildren.delete(child);
            });
            if (fleetAborted) {
              terminateProcessTree(child, 'SIGKILL');
            }
          }
          if (child?.pid && typeof release.registerWorkerPid === 'function') {
            const childPid = child.pid;
            workerPidChain = workerPidChain.then(() => {
              if (mySeq !== spawnSeq || child.exitCode !== null || child.signalCode !== null) {
                return true;
              }
              return Promise.resolve(release.registerWorkerPid(childPid)).then((ok) => {
                if (ok === false && mySeq === spawnSeq) {
                  terminateProcessTree(child, 'SIGKILL');
                }
                return ok;
              });
            }).catch(() => {});
          }
        },
      });
    };
    try {
      let res = await invokeBuilderAgy({
        promptArg: effectivePrompt,
        conversationArg: effectiveConversation,
        effortArg: effectiveCliEffort,
      });
      await workerPidChain;
      let warmFallbackToCold = false;
      if (
        !res.ok &&
        res.kind === 'conversation_not_found' &&
        useWarmResume &&
        !fleetAborted
      ) {
        let canFallback = true;
        if (typeof onBeforeWarmFallbackReset === 'function') {
          const resetCheck = onBeforeWarmFallbackReset();
          if (resetCheck && resetCheck.ok === false) {
            res = { ok: false, kind: 'containment_unavailable', rateLimited: false, error: resetCheck.error };
            canFallback = false;
          }
        }
        if (canFallback) {
          log(`${ticketId ?? t.id}: warm-resume conversation '${effectiveConversation}' not found on agy >= 1.5.20; falling back to cold Strike-${strike} prompt in same lease`);
          effectiveCliEffort = coldCliEffort;
          warmFallbackToCold = true;
          res = await invokeBuilderAgy({
            promptArg: prompt,
            conversationArg: undefined,
            effortArg: effectiveCliEffort,
          });
          await workerPidChain;
        }
      }
      const latencyMs = Math.max(0, Date.now() - buildStartedMs);
      const uncontested =
        wasSoloAtStart &&
        poolEpoch[upPool] === startEpoch &&
        poolInFlightWorkers[upPool] === 1;
      let quotaDeltaPct = null;
      if (uncontested && preQuotaSnap !== null) {
        const postQuotaSnap = readFreshCachePoolSnapshot(upPool);
        if (
          postQuotaSnap !== null &&
          postQuotaSnap.updatedAt > preQuotaSnap.updatedAt &&
          postQuotaSnap.pct < preQuotaSnap.pct
        ) {
          quotaDeltaPct = Math.round((preQuotaSnap.pct - postQuotaSnap.pct) * 1000) / 1000;
        }
      }
      return { ...res, model: activeModel, effort: effectiveCliEffort, warmFallbackToCold, latencyMs, quotaDeltaPct };
    } finally {
      poolInFlightWorkers[upPool] = Math.max(0, (poolInFlightWorkers[upPool] ?? 1) - 1);
      await release();
      status.pools(pools.snapshot());
    }
  }
  async function runTicket(t) {
    started.add(t.id);
    if (fleetAborted) {
      failed.set(t.id, `fleet aborted: ${fleetAbortReason}`);
      status.ticket(t.id, { phase: 'failed', detail: `fleet aborted: ${fleetAbortReason}`.slice(0, 200) });
      return;
    }
    // route() can throw (no candidate for tier+pool_hint) — it must do so
    // INSIDE the try so the ticket lands in `failed` instead of vanishing
    // from the report while the run exits 0 (adversarial-review HIGH).
    let model;
    let worktree;
    let finalSnapshotCaptured = false;
    const captureTicketRescueSnapshot = () => {
      if (!worktree || !existsSync(worktree)) return;
      try {
        saveRescueSnapshot(repo, t, worktree, { runId: status.runId, baselineRoot: repo });
        finalSnapshotCaptured = true;
      } catch {}
    };
    const ticketModelsUsed = new Set();
    const ticketFaultModels = new Set();
    let banditRecorded = false;
    let lastUsedBuilderModel = null;
    let hadProsecutionBlock = false;
    let totalLatencyMs = 0;
    let lastEffortUsed = null;
    let observedQuotaDeltaPct = null;
    let quotaSampleCount = 0;
    const accTelemetry = {
      uncachedInputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      inputTokens: 0,
    };
    const resetModelTelemetryFor = (newModel) => {
      if (lastUsedBuilderModel && lastUsedBuilderModel !== newModel) {
        totalLatencyMs = 0;
        quotaSampleCount = 0;
        observedQuotaDeltaPct = null;
        accTelemetry.uncachedInputTokens = 0;
        accTelemetry.cachedTokens = 0;
        accTelemetry.outputTokens = 0;
        accTelemetry.inputTokens = 0;
      }
      lastUsedBuilderModel = newModel;
    };
    const recordBuilderBanditOutcome = (strike0Pass, { failedTicket = false } = {}) => {
      const targetModel = lastUsedBuilderModel ?? model;
      if (banditRecorded || !targetModel) return;
      banditRecorded = true;
      try {
        banditRouter.recordOutcome({
          model: targetModel,
          role: 'builder',
          tier: t.tier ?? 'mid',
          strike0Pass: Boolean(strike0Pass),
          hollowTestKilled: !failedTicket,
          prosecutorPrecision: failedTicket ? 0.0 : (hadProsecutionBlock ? 0.5 : 1.0),
          latencyMs: totalLatencyMs,
          effort: lastEffortUsed,
          uncachedInputTokens: accTelemetry.uncachedInputTokens,
          cachedTokens: accTelemetry.cachedTokens,
          outputTokens: accTelemetry.outputTokens,
          inputTokens: accTelemetry.inputTokens,
          quotaDeltaPct: quotaSampleCount === 1 ? observedQuotaDeltaPct : null,
        });
      } catch {}
    };
    try {
      model = pools.route(t.tier ?? 'mid', t.pool_hint);
      const q = await pools.refreshQuota(process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy");
      if (!q.ok) {
        throw new Error(`Quota telemetry check failed: ${q.error}`);
      }
      worktree = createWorktree(repo, t.id, base, { allowResetRescue: Boolean(resetRescue) });
      let strikes = 0;
      let flailSignals = [];
      let attempts = 0;
      let prompt = builderPrompt(t);
      let lastFailure = '';
      let lastConversationId = null;
      let lastStrikeModel = null;
      let rateLimitRerouteStrike = -1;
      let failoverModelSwitched = false;
      let lastAutofixApplied = false;
      const safeId = t.id.replace(/[\/\\]/g, '_');
      const buildLogFile = join(logDir, `${safeId}.jsonl`);

      while (strikes < 2) {
        if (fleetAborted) {
          throw new Error(`fleet aborted: ${fleetAbortReason}`);
        }
        attempts += 1;
        const strikeNum = strikes + 1;
        const ownerToken = crypto.randomUUID();
        const attemptSlug = `attempts/${t.id.toLowerCase()}/${attempts}/${ownerToken.slice(0, 8)}`;
        const attemptRef = `refs/namespaces/${attemptSlug}/refs/heads/candidate`;
        activeAttemptNamespaces.add(attemptSlug);
        knownAttemptNamespaces.add(attemptSlug);
        attemptRefsToClean.add(attemptRef);
        let strikeError = null;
        let agbHomeStashedForStrike = false;
        let safeResetToBase = () => {
          try { resetToBase(worktree, base); } catch {}
        };
        let recordStrikeSession = () => {};
        const priorAutofixNote = lastAutofixApplied
          ? 'Deterministic gate.autofix modified files prior to the failing gate; worktree was reset to base HEAD.'
          : '';
        lastAutofixApplied = false;

        try {
        // Pre-dispatch root Git snapshot
        const preSnapshot = snapshotRootGit(repo);

        // Setup isolated per-attempt Git database
        let { baseSha: baseRefSha, gitDir: expectedGitDir } = setupAttemptGitDatabase(repo, worktree, base);
        ticketGitDirs.set(t.id, expectedGitDir);
        let hydratedAppendix = '';
        const hasSymbolConstraintsForSlice =
          (Array.isArray(t.symbol_scope) && t.symbol_scope.length > 0) ||
          (Array.isArray(t.symbol_rails) && t.symbol_rails.length > 0);
        if ((t.contextSlice !== false && plan.contextSlice !== false) || hasSymbolConstraintsForSlice) {
          try {
            const prep = prepareTicketContextAndTdd(t, plan, {
              repo: worktree,
              rootRepo: repo,
              builderModel: model,
              writeArtifact: false,
              enabled: plan.codegraph !== false && t.codegraph !== false,
            });
            const impact = deriveImpactedTests(t.scope ?? [], {
              repo: worktree,
              rootRepo: repo,
              fallbackTestCmd: gate?.test || 'npm test',
              enabled: plan.codegraph !== false && t.codegraph !== false,
            });
            if ((prep?.contextSlice?.ok && prep.contextSlice.files?.length > 0) || impact?.fast) {
              hydratedAppendix = formatHydratedBuilderAppendix({
                slice: prep?.contextSlice ?? null,
                impactedTests: impact,
              });
            }
          } catch {}
        }
        const charterMd = builderAgentsMd(t, gate, { hydratedAppendix });
        safeWriteWorktreeFile(join(worktree, 'AGENTS.md'), charterMd);

        const restoreWorktreeBaseRef = () => {
          try {
            execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'update-ref', `refs/heads/${base}`, baseRefSha], { cwd: worktree, env: sanitizedGitEnv() });
          } catch {}
        };

        safeResetToBase = ({ purgeHome = false } = {}) => {
          const isTerminalReset = strikes >= 2 || fleetAborted;
          const shouldPurgeHome = Boolean(purgeHome) || isTerminalReset;
          if (!finalSnapshotCaptured && isTerminalReset) {
            captureTicketRescueSnapshot();
          }
          if (
            !shouldPurgeHome &&
            !agbHomeStashedForStrike &&
            lstatSync(join(worktree, '.agb_home'), { throwIfNoEntry: false })
          ) {
            try { stashWorktreeAgbHome(repo, worktree, t.id); } catch {}
            agbHomeStashedForStrike = true;
          }
          try { forceRemoveTree(join(worktree, '.agb_home')); } catch {}
          try {
            verifyWorktreeGitPointer(worktree, expectedGitDir);
            restoreWorktreeBaseRef();
          } catch {
            ({ baseSha: baseRefSha, gitDir: expectedGitDir } = setupAttemptGitDatabase(repo, worktree, base));
            ticketGitDirs.set(t.id, expectedGitDir);
          }
          resetToBase(worktree, baseRefSha);
          if (shouldPurgeHome) {
            try { forceRemoveTree(join(worktree, '.agb_home')); } catch {}
            try { purgeWorktreeAgbHomeStash(repo, t.id); } catch {}
            agbHomeStashedForStrike = false;
          } else {
            try { restoreWorktreeAgbHome(repo, worktree, t.id); } catch {}
            agbHomeStashedForStrike = false;
          }
          try { safeWriteWorktreeFile(join(worktree, 'AGENTS.md'), charterMd); } catch {}
          if (enforcement.available) {
            try { writeAdlcTickets(worktree, [planTicketToRailTicket(t)]); } catch {}
          }
        };

        // Materialize this ticket into the plugin's expected shape so its
        // PreToolUse hook (ADLC_P4_ENFORCEMENT + ADLC_TICKET, set on the
        // builder's agy invocation below) can resolve the same rails this
        // scheduler enforces post-hoc.
        if (enforcement.available) {
          writeAdlcTickets(worktree, [planTicketToRailTicket(t)]);
        }
        if (strikes > 0) {
          const resolvedAdlc = runAdlcBin ? { ok: true, binary: runAdlcBin } : resolveAdlcBinary({ repo: worktree });
          const adlcBin = resolvedAdlc.ok ? resolvedAdlc.binary : undefined;
          const flail = await checkFlailDetector({ logFile: buildLogFile, scope: t.scope, cwd: worktree, adlcBin });
          if (flail.error) {
            console.warn(`[agb] advisory audit gate flail-detector degraded for ${t.id}: ${flail.error}`);
          }
          if (flail.detected) {
            flailSignals = flail.signals ?? [];
            lastFailure = `flail detected (adlc flail-detector): ` +
              flail.signals.map((s) => s.type).join(', ') +
              ` — not attempting another strike`;
            strikeError = lastFailure;
            strikes = 2;
            throw new Error(lastFailure);
          }
        }
        const warmResume = strikes > 0 && lastConversationId && process.env.AGB_WARM_STRIKES !== '0'
          ? {
              conversationId: lastConversationId,
              model: lastStrikeModel,
              prompt: warmRegenPrompt(t, lastFailure, undefined, { seed: runSeed, autofixNote: priorAutofixNote }),
            }
          : undefined;
        const effortDecision = resolveDynamicEffort(t, {
          model,
          strike: strikes,
          warmDaemonAlive: Boolean(warmResume),
        });
        if (
          strikes > 0 &&
          !warmResume &&
          !failoverModelSwitched &&
          effortDecision.resolvedModel &&
          effortDecision.resolvedModel !== model &&
          !activeDisabledModels.has(effortDecision.resolvedModel) &&
          (pools.caps[poolOf(effortDecision.resolvedModel)] ?? 0) > 0 &&
          pools.familyCap(upstreamPoolOf(effortDecision.resolvedModel)) > 0
        ) {
          pools.unroute(model);
          pools.reserved[poolOf(effortDecision.resolvedModel)] += 1;
          model = effortDecision.resolvedModel;
        }
        status.ticket(t.id, { phase: 'building', model, strikes: strikeNum, attempts });
        if (strikes > 0) {
          prompt = regenPrompt(t, lastFailure, undefined, { seed: runSeed, autofixNote: priorAutofixNote });
        }
        const build = await buildOnce(t, worktree, model, prompt, strikeNum, {
          ticketId: t.id,
          token: ownerToken,
          repo,
          baseRefSha,
          warmResume,
          onBeforeWarmFallbackReset: () => {
            try {
              verifyWorktreeGitPointer(worktree, expectedGitDir);
            } catch (err) {
              try { safeWriteWorktreeFile(join(worktree, '.git'), `gitdir: ${expectedGitDir}\n`); } catch {}
              return { ok: false, error: `worktree gitdir tampering before warm fallback: ${err.message}` };
            }
            ({ baseSha: baseRefSha, gitDir: expectedGitDir } = setupAttemptGitDatabase(repo, worktree, base));
            ticketGitDirs.set(t.id, expectedGitDir);
            resetToBase(worktree, baseRefSha);
            try { forceRemoveTree(join(worktree, '.agb_home')); } catch {}
            try { purgeWorktreeAgbHomeStash(repo, t.id); } catch {}
            try { safeWriteWorktreeFile(join(worktree, 'AGENTS.md'), charterMd); } catch {}
            if (enforcement.available) {
              try { writeAdlcTickets(worktree, [planTicketToRailTicket(t)]); } catch {}
            }
            return { ok: true };
          },
          onReroute: (newModel) => {
            if (newModel && newModel !== model) failoverModelSwitched = true;
            model = newModel;
          },
        });
        if (build.model && build.model !== model) {
          failoverModelSwitched = true;
          model = build.model;
        }
        resetModelTelemetryFor(model);
        totalLatencyMs += Number(build.latencyMs ?? 0);
        lastEffortUsed = build.effort ?? effortDecision.effort ?? null;
        if (build.telemetry && typeof build.telemetry === 'object') {
          const unc = toNonNegTelemetryInt(build.telemetry.uncachedInputTokens);
          const cac = toNonNegTelemetryInt(build.telemetry.cachedTokens);
          const outTok = toNonNegTelemetryInt(build.telemetry.outputTokens);
          const inTok = toNonNegTelemetryInt(build.telemetry.inputTokens) || (unc + cac);
          accTelemetry.uncachedInputTokens += unc;
          accTelemetry.cachedTokens += cac;
          accTelemetry.outputTokens += outTok;
          accTelemetry.inputTokens += inTok;
          runUncachedInputTokens += unc;
          runCachedTokens += cac;
          runOutputTokens += outTok;
          runBuildTokens += computeBillableTokens(unc, cac, outTok);
          emitTelemetrySnapshot({ ticketId: t.id, role: 'builder', model });
        }
        quotaSampleCount += 1;
        observedQuotaDeltaPct = quotaSampleCount === 1 ? (build.quotaDeltaPct ?? null) : null;
        recordStrikeSession = () => {
          lastConversationId = build.kind === 'conversation_not_found' ? null : (build.conversationId ?? null);
          lastStrikeModel = lastConversationId ? model : null;
        };

        strikeError = null;

        // Verify worktree .git pointer before ANY host-side Git operations:
        let gitPointerOk = false;
        try {
          verifyWorktreeGitPointer(worktree, expectedGitDir);
          gitPointerOk = true;
        } catch (err) {
          strikeError = `worktree gitdir tampering: ${err.message}`;
          try {
            safeWriteWorktreeFile(join(worktree, '.git'), `gitdir: ${expectedGitDir}\n`);
          } catch {}
        }

        if (gitPointerOk) {
          restoreWorktreeBaseRef();
        }

        const responseText = Array.isArray(build.events)
          ? [
              build.terminalResult?.response,
              ...build.events
                .filter((e) => e?.type === 'assistant' || e?.type === 'message' || e?.type === 'text')
                .map((e) => e.response ?? e.content ?? e.text ?? ''),
            ]
              .filter((s) => typeof s === 'string' && s.length > 0)
              .join('\n')
          : String(build.output ?? '');
        const isBlocked = /TICKET-BLOCKED/.test(responseText) ||
          build.events?.some((e) => e.action === 'blocked' || (e.type === 'step_update' && /blocked/i.test(String(e.action ?? ''))));

        // Post-reap host-mediated ref fetch (skipped when the worker emitted TICKET-BLOCKED so
        // partial worktree edits on a blocked attempt are never committed or ingested):
        let candidateSha = null;
        if (build.ok && !isBlocked && gitPointerOk) {
          commitAll(worktree, `${t.id}: ${t.title} (strike ${strikeNum})`);
          try {
            candidateSha = hostMediatedFetch(repo, worktree, attemptSlug, expectedGitDir);
          } catch (err) {
            strikeError = `host-mediated fetch failed: ${err.message}`;
          }
        }

        if (fleetAborted) {
          throw new Error(`fleet aborted: ${fleetAbortReason}`);
        }

        // Comprehensive root Git integrity verification:
        const rootCheck = verifyRootGitIntegrity(repo, preSnapshot, {
          ticketId: t.id,
          attemptNamespace: attemptSlug,
          activeAttemptNamespaces,
          knownAttemptNamespaces,
          candidateSha,
          mergedShas,
          mergedTickets: merged,
          base,
          knownTickets: plan.tickets,
        });

        if (!rootCheck.ok) {
          // Non-recoverable root integrity violation! Consumes all strikes immediately and halts fleet
          strikes = 2;
          strikeError = `root integrity violation: ${rootCheck.error}`;
          lastFailure = strikeError;
          status.strike(t.id, { model, error: strikeError, strikes });
          abortFleet(strikeError);
          compromiseRun(strikeError);
          throw new Error(strikeError);
        }

        const integrity = verifyRunIntegrity(integrityBaseline.snapshot, { cwd: repo, worktree, worktreeHooksPath: NULL_HOOKS_PATH });
        if (!integrity.ok) {
          strikes = 2;
          strikeError = compromiseRun(integrity.reasons.join('; '));
          lastFailure = strikeError;
          status.strike(t.id, { model, error: strikeError, strikes });
          throw new Error(strikeError);
        }

        if (isBlocked) {
          ticketModelsUsed.add(model);
          ticketFaultModels.add(model);
          strikes += 1;
          const match = responseText.match(/TICKET-BLOCKED:?\s*(.*)/)?.[1];
          strikeError = `agent blocked: ${match || 'cannot proceed'}`;
          safeResetToBase();
        } else if (!build.ok) {
          if (['stream_overflow', 'stream_corruption', 'containment_unavailable'].includes(build.kind)) {
            ticketModelsUsed.add(model);
            ticketFaultModels.add(model);
            strikes = 2;
            strikeError = `non-recoverable violation (${build.kind}): ${build.error}`;
            lastFailure = strikeError;
            status.strike(t.id, { model, error: strikeError, strikes });
            throw new Error(strikeError);
          }

          if (build.kind === 'model_unavailable') {
            // Run-scoped demotion: the slug is gone for every ticket in this run
            // (never persisted across runs), and no strike is consumed.
            activeDisabledModels.add(model);
            lastConversationId = null;
            lastStrikeModel = null;
            const alt = pickAlternateModel(t, model);
            if (alt) {
              failoverModelSwitched = true;
              log(`${t.id}: model ${model} unavailable; demoting to ${alt} (no strike consumed)`);
              pools.unroute(model);
              pools.reserved[poolOf(alt)] += 1;
              model = alt;
              safeResetToBase({ purgeHome: true });
              continue;
            }
            strikes += 1;
            strikeError = `model unavailable (${model}) and no alternate candidates remain: ${build.error}`;
            lastFailure = strikeError;
            status.strike(t.id, { model, error: strikeError, strikes });
            throw new Error(strikeError);
          }

          let refreshedPostDispatch = false;
          if (build.rateLimited === true) {
            status.updateModelStats(model, { rateLimited: true, disabledModels: breakerDemotedModels });
            refreshedPostDispatch = true;
            try {
              await pools.refreshQuota(process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy");
            } catch {}
            if (strikes < 2 && rateLimitRerouteStrike !== strikes) {
              const alt = pickAlternateModel(t, model, { crossPool: true });
              if (alt) {
                failoverModelSwitched = true;
                rateLimitRerouteStrike = strikes;
                lastConversationId = null;
                lastStrikeModel = null;
                log(`${t.id}: ${model} rate limited; rerouting cross-pool to ${alt} (no strike consumed)`);
                pools.unroute(model);
                pools.reserved[poolOf(alt)] += 1;
                model = alt;
                safeResetToBase({ purgeHome: true });
                continue;
              }
            }
          }

          // Reclassify post-dispatch failures through quota handling before strike accounting:
          if (pools) {
            if (!refreshedPostDispatch) {
              try {
                await pools.refreshQuota(process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy");
              } catch {}
            }
            const currentPool = poolOf(model);
            const currentUpstream = upstreamPoolOf(model);
            const currentFamilyDepleted = (pools.caps[currentPool] ?? 0) <= 0 || pools.familyCap(currentUpstream) <= 0;
            if (
              currentFamilyDepleted ||
              pools.isCircuitBreakerTripped()
            ) {
              safeResetToBase();
              status.ticket(t.id, {
                phase: 'paused',
                reason: `quota depleted for ${model} post-dispatch; re-acquiring with quota handling`,
              });
              continue;
            }
          }

          if (!build.rateLimited) {
            ticketModelsUsed.add(model);
            ticketFaultModels.add(model);
          }
          if (build.kind === 'cli') {
            fleetCliFailures += 1;
            strikes += 1;
            strikeError = `agent CLI error: ${build.error}`;
            lastFailure = strikeError;
            status.strike(t.id, { model, error: strikeError, strikes });
            safeResetToBase();
            recordStrikeSession();
            if (fleetCliFailures >= 3) {
              lastFailure = `fleet CLI failure budget exceeded (3 failures)`;
              throw new Error(lastFailure);
            }
            continue;
          } else if (['signal', 'timeout', 'interrupted', 'spawn'].includes(build.kind)) {
            // Transport/lifecycle failures: cost a strike but never count
            // against the fleet CLI budget, and their (partial) session is not
            // worth warm-resuming.
            strikes += 1;
            strikeError = `agent ${build.kind}: ${build.error}`;
            lastConversationId = null;
            lastStrikeModel = null;
            recordStrikeSession = () => {};
            safeResetToBase({ purgeHome: true });
          } else {
            strikes += 1;
            strikeError = `agent error: ${build.error}`;
            safeResetToBase();
          }
        } else if (strikeError) {
          ticketModelsUsed.add(model);
          ticketFaultModels.add(model);
          strikes += 1;
          safeResetToBase();
        } else {
          ticketModelsUsed.add(model);
          // Authoritative Scope & Anti-No-Op Verification
          const scopeCheck = verifyScopeAndAntiNoOp(repo, worktree, baseRefSha, t);
          if (!scopeCheck.ok) {
            ticketFaultModels.add(model);
            if (scopeCheck.kind === 'empty_diff') {
              strikes += 1;
              strikeError = `anti-no-op gate failed: ${scopeCheck.error}`;
              safeResetToBase();
            } else if (scopeCheck.kind === 'rail_violation') {
              strikes += 1;
              strikeError = scopeCheck.error;
              safeResetToBase();
            } else if (scopeCheck.kind === 'scope_violation' && !scopeCheck.error.startsWith('Physical containment escape')) {
              strikes += 1;
              strikeError = scopeCheck.error;
              safeResetToBase();
            } else {
              strikes = 2;
              strikeError = `${scopeCheck.kind}: ${scopeCheck.error}`;
              lastFailure = strikeError;
              status.strike(t.id, { model, error: strikeError, strikes });
              throw new Error(strikeError);
            }
          } else {
            const hasSymbolConstraints =
              (Array.isArray(t.symbol_scope) && t.symbol_scope.length > 0) ||
              (Array.isArray(t.symbol_rails) && t.symbol_rails.length > 0);
            if (hasSymbolConstraints) {
              const symCheck = runSymbolScopeVerification(t, branchDiff(worktree, baseRefSha), { repo: worktree });
              if (!symCheck.ok) {
                ticketFaultModels.add(model);
                strikes += 1;
                strikeError = `symbol scope/rail violation: ${symCheck.violations.join('; ')}`;
                lastFailure = strikeError;
                status.strike(t.id, { model, error: strikeError, strikes });
                safeResetToBase();
                recordStrikeSession();
                prompt = regenPrompt(t, lastFailure, undefined, { seed: runSeed });
                continue;
              }
            }
            let changed = scopeCheck.changedFiles;
            const activeRailsNow = loadActiveRails(repo);
            if (!activeRailsNow.ok) {
              strikes = 2;
              strikeError = compromiseRun(`ticket store unreadable (${activeRailsNow.error})`);
              lastFailure = strikeError;
              status.strike(t.id, { model, error: strikeError, strikes });
              throw new Error(strikeError);
            }
            // Stash .agb_home outside <worktree> (preserving Strike-1 saved conversations
            // for agy >= 1.5.20 Strike-2 warmResume) and restore committed AGENTS.md and
            // .adlc/tickets before running rails-guard and worktree gates.
            try { stashWorktreeAgbHome(repo, worktree, t.id); } catch {}
            agbHomeStashedForStrike = true;
            discardProjection(worktree, 'HEAD');
            restoreWorktreeBaseRef();
            const rails = [...new Set([...(t.rails ?? []), ...railGate.storeRails, ...(activeRailsNow.rails ?? [])])];
            const railCheck = rails.length ? await checkRailsGuard({ worktree, base, rails, adlcBin: runAdlcBin }) : { violations: [] };
            if (railCheck.operationalError) {
              strikes = 2;
              strikeError = compromiseRun(railCheck.violations.join(', '));
              lastFailure = strikeError;
              status.strike(t.id, { model, error: strikeError, strikes });
              throw new Error(strikeError);
            }
            if (railCheck.violations.length) {
              ticketFaultModels.add(model);
              strikes += 1;
              strikeError = `rail violation (read-only paths edited, per adlc rails-guard): ${railCheck.violations.join(', ')}`;
              safeResetToBase();
            } else {

            // Verify gate script integrity before running worktree gates
            let gateIntegrityError = null;
            try {
              const basePkgPath = join(repo, 'package.json');
              const candPkgPath = join(worktree, 'package.json');
              if (existsSync(basePkgPath)) {
                if (!existsSync(candPkgPath)) {
                  throw new Error('candidate deleted package.json while baseline repository requires it');
                }
                const basePkg = JSON.parse(readFileSync(basePkgPath, 'utf8'));
                const candPkg = JSON.parse(readFileSync(candPkgPath, 'utf8'));
                for (const cmd of [gate?.autofix, gate?.build, gate?.test].filter(Boolean)) {
                  verifyGateScriptIntegrity(candPkg, basePkg, cmd);
                }
              }
            } catch (err) {
              gateIntegrityError = err;
            }

            if (gateIntegrityError) {
              ticketFaultModels.add(model);
              strikes += 1;
              strikeError = `gate script tampering: ${gateIntegrityError.message}`;
              lastFailure = strikeError;
              status.strike(t.id, { model, error: strikeError, strikes });
              safeResetToBase();
              recordStrikeSession();
              continue;
            }

            if (gate?.autofix) {
              const autofixOut = await executePostGuardAutofix(t, worktree, baseRefSha, changed, rails);
              if (autofixOut.fatalRollbackError || autofixOut.operationalError) {
                strikes = 2;
                strikeError = compromiseRun(autofixOut.error || 'autofix rollback failed');
                lastFailure = strikeError;
                status.strike(t.id, { model, error: strikeError, strikes });
                throw new Error(strikeError);
              }
              if (autofixOut.tampered) {
                ticketFaultModels.add(model);
                strikes += 1;
                strikeError = `gate script tampering: ${autofixOut.error}`;
                lastFailure = strikeError;
                status.strike(t.id, { model, error: strikeError, strikes });
                safeResetToBase();
                recordStrikeSession();
                continue;
              }
              if (autofixOut.applied) {
                changed = autofixOut.changedFiles;
                lastAutofixApplied = true;
              }
            }

            status.ticket(t.id, { phase: 'gating' });
            // Sandbox worktree gates: the script being run lives in the
            // (untrusted) worktree and could have been rewritten by the
            // builder. The post-merge gate below runs on trusted main.
            const gates = await runConfiguredGates(gate, worktree, { sandbox: true, ticketId: t.id });
            cleanEmptyNodeModules(worktree);
            restoreWorktreeCommittedState(worktree);
            await recordGate({ repo, gateName: 'build', ticketId: t.id, data: { ok: gates.ok, strikes }, adlcBin: runAdlcBin });
            if (!gates.ok) {
              strikes += 1;
              const g = gates.results.at(-1);
              strikeError = `gate ${g.name} failed:\n${g.output}`;
              safeResetToBase();
            } else {
              const darkFactoryCheck = await executePostGateDarkFactoryChecks({
                repo,
                worktree,
                ticket: t,
                plan,
                runId: safeRunId,
                changedFiles: changed,
                runAdlcBin,
                authoredHoldoutCache,
                authorHoldoutFn: (tk) => authorHoldoutForTicket(tk, model),
                sandbox: true,
              });

              if (!darkFactoryCheck.ok) {
                ticketFaultModels.add(model);
                if (darkFactoryCheck.tampered) {
                  strikes = 2;
                  strikeError = compromiseRun(darkFactoryCheck.error);
                  lastFailure = strikeError;
                  status.strike(t.id, { model, error: strikeError, strikes });
                  throw new Error(strikeError);
                }
                strikes += 1;
                strikeError = darkFactoryCheck.error;
                safeResetToBase();
              } else {
              // Loop-until-dry (ADLC F6): a single clean pass is a model
              // prior, not a coverage certificate.
              const dryNeeded = plan.prosecution?.dryPasses ?? 1;
              let dry = 0;
              let verdict;
              while (dry < dryNeeded) {
                status.ticket(t.id, { phase: 'prosecuting', detail: `dry ${dry}/${dryNeeded}` });
                verdict = await prosecuteBranch(t, worktree, model, baseRefSha, { changedFiles: changed });
                if (verdict.verdict !== 'ship') break;
                dry += 1;
              }
              await recordGate({
                repo, gateName: 'prosecution', ticketId: t.id,
                data: {
                  verdict: verdict.verdict,
                  prosecutorModel: verdict.model,
                  prosecutionMode: verdict.prosecutionMode ?? 'cross-family',
                  findings: verdict.findings?.length ?? 0,
                  dryPasses: dry,
                  ...(verdict.shortCircuited ? { shortCircuited: verdict.shortCircuited } : {}),
                  ...(verdict.fastShipped ? { fastShipped: verdict.fastShipped } : {}),
                },
                adlcBin: runAdlcBin,
              });
              if (dry >= dryNeeded) {
                status.strike(t.id, { model, error: null, strikes });
                await integrate(t, worktree, { verdict });
                if (strikes === 0) strike0MergedCount += 1;
                if (lastAutofixApplied) autofixAppliedCount += 1;
                recordBuilderBanditOutcome(strikes === 0);
                return;
              }
              if (verdict.verdict === 'error') {
                strikes += 1;
                strikeError = `prosecution error: ${verdict.error}`;
                safeResetToBase();
              } else {
                hadProsecutionBlock = true;
                strikes += 1;
                const blocking = blockingFindings(verdict.findings);
                persistProsecutionFindingsForDistill(t.id, blocking);
                strikeError = `prosecution block (findings):\n${JSON.stringify(blocking, null, 2)}`;
                status.ticket(t.id, { phase: 'fixing', detail: `${blocking.length} findings` });
                // Fan out candidates via consensus-fix before trusting one single-attempt regeneration.
                const cfRails = [...new Set([...(t.rails ?? []), ...(railGate?.storeRails ?? []), ...(activeRailsNow.rails ?? [])])];
                const cfOut = await runConsensusFixPipeline({
                  t,
                  worktree,
                  baseRefSha,
                  expectedGitDir,
                  changed,
                  cfRails,
                  hasSymbolConstraints,
                  strikes,
                  dryNeeded,
                  model,
                  lastAutofixApplied,
                  safeResetToBase,
                  restoreWorktreeBaseRef,
                  compromiseRun,
                  prosecuteFn: prosecuteBranch,
                  authorHoldoutFn: (tk) => authorHoldoutForTicket(tk, model),
                  ctx: runtimeCtx,
                });
                lastAutofixApplied = cfOut.autofixApplied;
                if (cfOut.fatal) {
                  strikes = 2;
                  strikeError = cfOut.error;
                  lastFailure = strikeError;
                  status.strike(t.id, { model, error: strikeError, strikes });
                  throw new Error(strikeError);
                }
                if (cfOut.shipped) {
                  status.strike(t.id, { model, error: null, strikes });
                  await integrate(t, worktree, { verdict: cfOut.verdict });
                  if (lastAutofixApplied) autofixAppliedCount += 1;
                  recordBuilderBanditOutcome(false);
                  return;
                }
                strikeError = strikeError + '\n' + cfOut.note;
                lastFailure = strikeError;
                status.strike(t.id, { model, error: strikeError, strikes });
                safeResetToBase();
                recordStrikeSession();
                prompt = regenPrompt(t, lastFailure, undefined, { seed: runSeed, autofixNote: lastAutofixApplied ? 'Deterministic gate.autofix modified files prior to the failing gate; worktree was reset to base HEAD.' : '' });
                continue; // fix round consumes a strike
              }
              }
            }
          }
        }
        }
        } finally {
          activeAttemptNamespaces.delete(attemptSlug);
        }

        lastFailure = strikeError;
        status.strike(t.id, { model, error: strikeError, strikes });
        safeResetToBase();
        recordStrikeSession();

        // Regeneration: fresh prompt with known dead-ends appended
        if (strikes >= 2) {
          break;
        }
        prompt = regenPrompt(t, lastFailure, undefined, { seed: runSeed, autofixNote: lastAutofixApplied ? 'Deterministic gate.autofix modified files prior to the failing gate; worktree was reset to base HEAD.' : '' });
      }
      throw new Error(lastFailure ?? 'two strikes exhausted');
    } catch (err) {
      const ownCompromise = /^(root integrity violation|run compromised):/.test(String(err.message ?? ''));
      if (
        !banditRecorded &&
        !fleetAborted &&
        !ownCompromise &&
        lastUsedBuilderModel &&
        (ticketFaultModels.has(lastUsedBuilderModel) || err?.kind === 'post_merge_gate_failure' || err?.kind === 'merge_conflict')
      ) {
        recordBuilderBanditOutcome(false, { failedTicket: true });
      }
      const ownReason = ownCompromise;
      const reason = fleetAborted && !ownReason
        ? `fleet aborted: ${fleetAbortReason}`
        : String(err.message ?? err);
      failed.set(t.id, reason);
      status.ticket(t.id, { phase: 'failed', detail: reason.slice(0, 200) });
      refreshPendingRunway();
      log(`✗ ${t.id}: ${reason}`);
    } finally {
      for (const m of ticketModelsUsed) {
        const isMergedModel = merged.has(t.id) && m === model;
        const isFault = !isMergedModel && ticketFaultModels.has(m);
        const st = status.updateModelStats(m, {
          resolved: true,
          builderFault: isFault,
          merged: isMergedModel,
          disabledModels: breakerDemotedModels,
        });
        checkOrchestratorBreaker(m, st);
      }
      if (model) pools.unroute(model); // release the builder pool assignment for this ticket
      if (worktree && !merged.has(t.id)) {
        if (!finalSnapshotCaptured) {
          captureTicketRescueSnapshot();
        }
        ticketGitDirs.delete(t.id);
        try { removeWorktree(repo, worktree, { force: true }); } catch {
          try { forceRemoveTree(worktree); } catch {}
        }
        try {
          const { attemptGitBase, exists: hasAttemptBase } = assertSafeAttemptGitBaseDir(repo);
          if (hasAttemptBase) forceRemoveTree(join(attemptGitBase, basename(worktree)));
        } catch {}
        try { purgeWorktreeAgbHomeStash(repo, t.id); } catch {}
      } else {
        ticketGitDirs.delete(t.id);
        try { purgeWorktreeAgbHomeStash(repo, t.id); } catch {}
      }
      activeCount = Math.max(0, activeCount - 1);
      dispatch();
    }
  }
  function dispatch() {
    if (fleetAborted) return;
    // Tickets whose predecessors failed can never run — fail them through first
    // across all transitive edges regardless of plan.tickets array order.
    for (let progressed = true; progressed; ) {
      progressed = false;
      for (const t of tickets) {
        if (!started.has(t.id) && preds[t.id].some((p) => failed.has(p))) {
          started.add(t.id);
          failed.set(t.id, `blocked by failed predecessor`);
          status.ticket(t.id, { phase: 'blocked' });
          progressed = true;
        }
      }
    }
    for (const t of tickets) {
      if (activeCount >= concurrencyCap) break;
      if (isReady(t)) {
        activeCount += 1;
        running.push(runTicket(t));
      }
    }
    // Tickets whose predecessors failed can never run — fail them through.
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of tickets) {
        if (!started.has(t.id) && preds[t.id].some((p) => failed.has(p))) {
          started.add(t.id);
          failed.set(t.id, `blocked by failed predecessor`);
          status.ticket(t.id, { phase: 'blocked' });
          changed = true;
        }
      }
    }
  }

    await runWithOrchestratorRoutingState(
      { disableOrchestrator, disabledModels: activeDisabledModels },
      async () => {
        dispatch();
        // Drain: new work is appended to `running` by dispatch() inside finally.
        let settled = 0;
        while (true) {
          if (settled < running.length) {
            const batch = running.slice(settled);
            settled += batch.length;
            await Promise.allSettled(batch);
            continue;
          }
          break;
        }
      },
    );
    try { pruneWorktrees(repo); } catch {}
    for (const t of tickets) {
      if (!merged.has(t.id)) deleteBranch(repo, t.id);
    }
    for (const ref of attemptRefsToClean) {
      try {
        execFileSync('git', ['update-ref', '-d', ref], { cwd: repo, env: sanitizedGitEnv() });
      } catch {}
    }
  } finally {
    for (const child of activeChildren) {
      terminateProcessTree(child, 'SIGKILL');
    }
    activeChildren.clear();
    releaseLock();
  }

  // L2: a tamper during a failed attempt that no later check observed must
  // still be reported (no merge could have followed it: integrate re-checks).
  if (!runCompromised) {
    const final = verifyRunIntegrity(integrityBaseline.snapshot, { cwd: repo });
    if (!final.ok) {
      runCompromised = final.reasons.join('; ');
      log(`✗ run compromised: ${runCompromised}`);
    }
  }

  emitTelemetrySnapshot();

  const economics = computeRunEconomics({
    runId,
    repo,
    totalTickets: Math.max(0, tickets.length - resumedMergedCount),
    mergedCount: Math.max(0, merged.size - resumedMergedCount),
    failedCount: failed.size,
    strike0MergedCount,
    autofixAppliedCount,
    uncachedInputTokens: runUncachedInputTokens,
    cachedTokens: runCachedTokens,
    outputTokens: runOutputTokens,
    buildTokens: runBuildTokens,
    prosecutionTokens: runProsecutionTokens,
    reviewTokens: runReviewTokens,
    system1Calls: runSystem1Calls,
    hollowShortCircuits: runHollowShortCircuits,
    skippedLenses: runSkippedLenses,
    requestsByPool: pools.snapshot().requests,
    durationMs: Math.max(0, Date.now() - runStartedMs),
    compromised: runCompromised,
  });

  const report = {
    runId,
    merged: [...merged],
    failed: Object.fromEntries(failed),
    requests: pools.snapshot().requests,
    economics,
    telemetry: getRunTelemetrySnapshot(),
    enforcementAvailable: enforcement.available,
    enforcementReason: enforcement.reason,
    compromised: runCompromised,
  };
  try {
    const ledger = new FactoryLedger(
      plan.ledgerFile ? { ledgerFile: plan.ledgerFile, repo } : { repo }
    );
    ledger.appendRunSummary({ ...economics, repo });
  } catch {}
  status.report(report);
  await status.flushEvents();
  return report;
}

/**
 * Pure alternate-model selection helper for retry/escalation.
 * When `crossPool` is true, prefers a candidate from a different upstream
 * quota family (`upstreamPoolOfFn(m) !== upstreamPoolOfFn(current)`) and only
 * falls back to a different local pool (`poolOfFn(m) !== poolOfFn(current)`)
 * if no cross-family candidate is available.
 */
export function selectAlternateModel(candidates, current, {
  crossPool = false,
  poolOfFn = poolOf,
  upstreamPoolOfFn = upstreamPoolOf,
  caps = {},
  familyCap = () => 1,
} = {}) {
  const eligible = candidates.filter((m) =>
    m !== current &&
    (caps[poolOfFn(m)] ?? 0) > 0 &&
    familyCap(upstreamPoolOfFn(m)) > 0);
  if (!crossPool) return eligible[0];
  return (
    eligible.find((m) => upstreamPoolOfFn(m) !== upstreamPoolOfFn(current)) ??
    eligible.find((m) => poolOfFn(m) !== poolOfFn(current))
  );
}
