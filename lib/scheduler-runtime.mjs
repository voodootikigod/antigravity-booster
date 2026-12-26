// Extracted scheduler ticket runtime helpers: holdout authoring, prosecution loop,
// post-guard deterministic autofix, and consensus-fix verification pipeline.
// Extracted from lib/scheduler.mjs for Wave 3 (t-v3-w3a-integrate-and-slim-scheduler).

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import crypto from 'node:crypto';
import { createReadonlyRuntimeScratch } from './agy.mjs';
import { scrubDeterministicAdlcEnv } from './adlc-tool.mjs';
import { tierCandidates, upstreamPoolOf } from './pools.mjs';
import { gateSandboxEnabled } from './gates.mjs';
import { verifyGateScriptIntegrity } from './plan.mjs';
import { prepareProsecutionPrecheck, prosecute } from './prosecute.mjs';
import { sanitizedGitEnv } from './run-integrity.mjs';
import { loadActiveRails } from './active-rails.mjs';
import {
  verifyScopeAndAntiNoOp,
  runConsensusFix,
  checkRailsGuard,
  runSymbolScopeVerification,
  recordGate,
  runDeterministicAutofixNode,
  executePostGateDarkFactoryChecks,
  selectPreLeaseProsecutor,
} from './scheduler-verify.mjs';
import {
  runMaskedWorktreeGate,
  selectOppositeHoldoutPool,
  extractHoldoutCodeBlock,
  invokeHoldoutAuthor,
  stageHoldoutScenarios,
  cleanHoldoutScenarios,
  verifyHoldoutRedPhase,
} from './holdout.mjs';
import { startDigitalTwins, wrapTestCmdWithTwinEnv } from './twins.mjs';
import {
  createIntegrationWorktree,
  removeWorktree,
  branchDiff,
  commitPaths,
  changedFiles,
  materializeWorktreeNodeModules,
  removeMaterializedNodeModules,
  discardProjection,
  cleanEmptyNodeModules,
  forceRemoveTree,
  purgeNestedGitAndRestoreWritePerms,
} from './worktrees.mjs';
import {
  NULL_HOOKS_PATH,
  verifyWorktreeGitPointer,
  safeWriteWorktreeFile,
  findNearestNodeModules,
  restoreWorktreeCommittedState,
} from './git-isolation.mjs';
import { runConfiguredGatesForRepo } from './integrate.mjs';

export function isTransientProsecutorError(verdict) {
  if (!verdict || verdict.verdict !== 'error') return false;
  if (verdict.rateLimited === true || verdict.kind === 'model_unavailable' || verdict.kind === 'timeout') {
    return true;
  }
  const msg = String(verdict.error ?? '');
  return /\b(?:503|429|502|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|No capacity available|experiencing high traffic|rate[ _-]?limit|overloaded/i.test(msg);
}

export async function authorHoldoutForTicket(t, builderModel, ctx) {
  const {
    repo,
    base,
    gate,
    finalProject,
    runSeed,
    safeRunId,
    pools,
    status,
    acquireWithQuotaHandling,
    activeChildren,
    onTelemetry,
  } = ctx;
  const agyBinPath = String(process.env.AGB_AGY_BIN || '');
  if (agyBinPath.includes('fake-agy') && process.env.FAKE_HOLDOUT_AUTHOR !== '1') {
    return { ok: false, reason: 'skipped_under_fake_agy' };
  }
  const oppositeHint = selectOppositeHoldoutPool(t.pool_hint, builderModel);
  const authorCandidates = tierCandidates('mid', oppositeHint);
  const initialAuthorModel = authorCandidates[0] ?? builderModel;
  if (!initialAuthorModel) return { ok: false, reason: 'no_holdout_author_model' };

  let release = null;
  let scratch = null;
  let baseCheckWt = null;
  let redTwinHandle = null;
  try {
    const acq = await acquireWithQuotaHandling(initialAuthorModel, {
      role: 'prosecutor',
      builderModel,
      repo,
      ticketId: t.id,
    });
    release = acq.release;
    status.pools(pools.snapshot());
    scratch = createReadonlyRuntimeScratch('agb-holdout-author-');
    const res = await invokeHoldoutAuthor({
      ticket: t,
      model: acq.model,
      cwd: scratch,
      project: finalProject,
      repo,
      seed: runSeed,
      onSpawn: (child) => {
        if (child) {
          activeChildren.add(child);
          child.once('exit', () => activeChildren.delete(child));
        }
      },
    });
    if (res?.telemetry && typeof res.telemetry === 'object') {
      onTelemetry?.({ ticketId: t.id, role: 'holdout-author', model: acq.model, telemetry: res.telemetry });
    }
    if (!res.ok) return { ok: false, reason: res.error || 'author_failed' };
    const code = extractHoldoutCodeBlock(res.output);
    if (!code) return { ok: false, reason: 'no_holdout_code_block' };
    const staged = stageHoldoutScenarios({
      repo,
      runId: safeRunId,
      ticketId: t.id,
      scenarios: [{ name: 'authored', code }],
      requireStaticTitles: true,
    });
    if (!staged.ok) return { ok: false, reason: staged.error };

    baseCheckWt = createIntegrationWorktree(repo, crypto.randomUUID(), base);
    const materialized = materializeWorktreeNodeModules(baseCheckWt, findNearestNodeModules(repo));
    let redRes;
    try {
      if (Array.isArray(gate?.twins) && gate.twins.length > 0) {
        redTwinHandle = await startDigitalTwins(gate.twins);
      }
      redRes = await verifyHoldoutRedPhase(staged.files, {
        baseWorktree: baseCheckWt,
        sandbox: true,
        twinHandle: redTwinHandle,
      });
    } finally {
      if (redTwinHandle) {
        try { await redTwinHandle.stop(); } catch {}
        redTwinHandle = null;
      }
      if (materialized) removeMaterializedNodeModules(baseCheckWt);
    }
    if (!redRes.ok) {
      cleanHoldoutScenarios({ repo, runId: safeRunId, ticketId: t.id });
      return { ok: false, reason: redRes.reason };
    }
    return { ok: true, files: staged.files };
  } catch (err) {
    try { cleanHoldoutScenarios({ repo, runId: safeRunId, ticketId: t.id }); } catch {}
    return { ok: false, reason: err.message };
  } finally {
    if (release) {
      try { await release(); status.pools(pools.snapshot()); } catch {}
    }
    if (scratch) {
      try { forceRemoveTree(scratch); } catch {}
    }
    if (baseCheckWt) {
      try { removeWorktree(repo, baseCheckWt, { force: true }); } catch {
        try { rmSync(baseCheckWt, { recursive: true, force: true }); } catch {}
      }
    }
  }
}

export async function prosecuteBranch(t, worktree, builderModel, baseRef, ctx, { changedFiles: passedChangedFiles = null } = {}) {
  const {
    repo,
    plan,
    gate,
    finalProject,
    logDir,
    runAdlcBin,
    runSeed,
    pools,
    status,
    poolEpoch,
    poolInFlightWorkers,
    activeChildren,
    isFleetAborted,
    terminateProcessTree,
    acquireWithQuotaHandling,
    onProsecutionTelemetry,
    log,
  } = ctx;
  const diff = branchDiff(worktree, baseRef);
  const resolvedChangedFiles = Array.isArray(passedChangedFiles)
    ? passedChangedFiles
    : changedFiles(worktree, baseRef);
  const shortCircuitHollowTest = plan.prosecution?.shortCircuitHollowTest;
  const codegraphEnabled = plan.codegraph !== false && t.codegraph !== false;

  let precheck = null;
  let prosTwinHandle = null;
  let prosMaterializedNm = false;
  try {
    if (worktree && worktree !== repo) {
      purgeNestedGitAndRestoreWritePerms(worktree, {
        purgeRootNodeModules: true,
        unlinkEscapingSymlinks: true,
        purgeAtomicTemps: true,
        trustedRepoRoot: repo,
      });
      prosMaterializedNm = materializeWorktreeNodeModules(worktree, findNearestNodeModules(repo));
    }
    let effectiveProsTestCmd = gate?.test;
    if (effectiveProsTestCmd && Array.isArray(gate?.twins) && gate.twins.length > 0) {
      prosTwinHandle = await startDigitalTwins(gate.twins);
      effectiveProsTestCmd = wrapTestCmdWithTwinEnv(effectiveProsTestCmd, prosTwinHandle, {
        sandboxed: gateSandboxEnabled(process.env),
        baseEnv: scrubDeterministicAdlcEnv(process.env),
      });
    }
    precheck = await prepareProsecutionPrecheck({
      ticket: t,
      diff,
      worktree,
      rootRepo: repo,
      testCmd: effectiveProsTestCmd,
      base: baseRef,
      adlcBin: runAdlcBin,
      changedFiles: resolvedChangedFiles,
      decisionEngine: plan.decisionEngine,
      shortCircuitHollowTest,
      codegraph: codegraphEnabled,
      seed: runSeed,
      purgeRootNodeModules: false,
    });
  } finally {
    if (prosTwinHandle) {
      try { await prosTwinHandle.stop(); } catch {}
      prosTwinHandle = null;
    }
    if (prosMaterializedNm) {
      try { removeMaterializedNodeModules(worktree); } catch {}
    }
  }

  if (precheck?.shortCircuited === 'hollow-test' || precheck?.fastShipped === 'system1') {
    const precheckModel = precheck?.fastShipped === 'system1'
      ? (precheck?.decisionRes?.model ?? 'system1')
      : 'hollow-test';
    const fastVerdict = await prosecute({
      ticket: t,
      diff,
      model: precheckModel,
      worktree,
      rootRepo: repo,
      base: baseRef,
      project: finalProject,
      adlcBin: runAdlcBin,
      changedFiles: resolvedChangedFiles,
      precheck,
      shortCircuitHollowTest,
      codegraph: codegraphEnabled,
      seed: runSeed,
    });
    onProsecutionTelemetry?.(t.id, fastVerdict, precheckModel, builderModel);
    return fastVerdict;
  }

  const primary = selectPreLeaseProsecutor(builderModel, {
    precheck,
    ticket: t,
    pools,
  });
  const allCandidates = typeof pools.prosecutorsFor === 'function'
    ? pools.prosecutorsFor(builderModel, { includeSameFamilyFallback: true })
    : [];
  const viableCandidates = typeof pools.isPoolViable === 'function'
    ? allCandidates.filter((m) => pools.isPoolViable(m) && m !== primary)
    : allCandidates.filter((m) => m !== primary);
  const candidates = [primary, ...viableCandidates];
  const tried = new Set();
  let lastVerdict = null;

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const candidate = candidates[idx];
    if (tried.has(candidate)) continue;
    const { model: activeProsecutor, release } = await acquireWithQuotaHandling(candidate, {
      role: 'prosecutor',
      builderModel,
      repo,
      ticketId: t.id,
      canReroute: idx === 0,
    });
    tried.add(activeProsecutor);
    status.pools(pools.snapshot());
    const safeId = t.id.replace(/[\/\\]/g, '_');
    if (release.isActive && !release.isActive()) {
      await release();
      status.pools(pools.snapshot());
      const err = new Error(`Cannot spawn prosecutor for ticket ${t.id}: lease is no longer active (pool is draining)`);
      err.kind = 'lease_revoked';
      throw err;
    }
    let scratch = null;
    try {
      scratch = createReadonlyRuntimeScratch('agb-prosecute-');
    } catch (err) {
      await release();
      status.pools(pools.snapshot());
      return {
        verdict: 'error',
        model: activeProsecutor,
        kind: 'containment_unavailable',
        findings: [],
        error: `Readonly runtime scratch failed: ${err?.message ?? err}`,
      };
    }
    let prosPool = 'gemini';
    try {
      prosPool = upstreamPoolOf(activeProsecutor);
    } catch {}
    poolEpoch[prosPool] = (poolEpoch[prosPool] ?? 0) + 1;
    poolInFlightWorkers[prosPool] = (poolInFlightWorkers[prosPool] ?? 0) + 1;
    try {
      lastVerdict = await prosecute({
        ticket: t,
        diff,
        model: activeProsecutor,
        builderModel,
        cwd: scratch,
        logFile: join(logDir, `${safeId}.jsonl`),
        worktree,
        rootRepo: repo,
        base: baseRef,
        project: finalProject,
        adlcBin: runAdlcBin,
        seed: runSeed,
        changedFiles: resolvedChangedFiles,
        precheck,
        shortCircuitHollowTest,
        codegraph: codegraphEnabled,
        onSpawn: (child) => {
          if (child) {
            activeChildren.add(child);
            child.once('exit', () => activeChildren.delete(child));
            if (isFleetAborted()) {
              terminateProcessTree(child, 'SIGKILL');
            }
          }
          if (child?.pid) {
            Promise.resolve(release.registerWorkerPid?.(child.pid)).then((ok) => {
              if (ok === false) {
                terminateProcessTree(child, 'SIGKILL');
              }
            }).catch(() => {});
          }
        },
      });
      onProsecutionTelemetry?.(t.id, lastVerdict, activeProsecutor, builderModel);
    } finally {
      poolInFlightWorkers[prosPool] = Math.max(0, (poolInFlightWorkers[prosPool] ?? 1) - 1);
      await release();
      status.pools(pools.snapshot());
      if (scratch) {
        try { forceRemoveTree(scratch); } catch {}
      }
    }
    const hasRemaining = candidates.some((m) => !tried.has(m));
    if (!isTransientProsecutorError(lastVerdict) || !hasRemaining) {
      return lastVerdict;
    }
    log(`${t.id}: prosecutor ${activeProsecutor} transient error (${String(lastVerdict.error ?? '').slice(0, 120)}); failing over to alternate cross-family prosecutor`);
  }
  return lastVerdict;
}

export async function executePostGuardAutofix(t, worktree, baseRefSha, currentChanged, unionedRails, ctx) {
  const { repo, base, gate, runAdlcBin, log } = ctx;
  if (!gate?.autofix || !worktree || resolve(worktree) === resolve(repo)) {
    return { ok: true, applied: false, changedFiles: currentChanged };
  }
  const preAutofixSha = execFileSync(
    'git',
    ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'rev-parse', 'HEAD'],
    { cwd: worktree, encoding: 'utf8', env: sanitizedGitEnv() }
  ).trim();
  const basePkgPath = join(repo, 'package.json');
  const baselinePkg = existsSync(basePkgPath)
    ? JSON.parse(readFileSync(basePkgPath, 'utf8'))
    : null;
  const rawTimeout = Number(process.env.AGB_GATE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 1_800_000;
  const materialized = materializeWorktreeNodeModules(worktree, findNearestNodeModules(repo));
  let autofixRes;
  try {
    const ticketForAutofix = { ...t, rails: unionedRails };
    autofixRes = await runDeterministicAutofixNode({
      repo,
      worktreePath: worktree,
      baseRefSha,
      preAutofixSha,
      builderChangedFiles: currentChanged,
      baselinePkg,
      ticket: ticketForAutofix,
      gate,
      runSandboxedCmd: (cmd, cwd) =>
        runMaskedWorktreeGate('autofix', cmd, cwd, {
          timeoutMs,
          sandbox: true,
          repo,
          env: scrubDeterministicAdlcEnv(process.env),
        }),
    });
  } finally {
    if (materialized) removeMaterializedNodeModules(worktree);
  }
  discardProjection(worktree, 'HEAD');
  cleanEmptyNodeModules(worktree);
  if (autofixRes.fatalRollbackError) {
    return autofixRes;
  }
  if (autofixRes.tampered) {
    return {
      ok: false,
      tampered: true,
      error: autofixRes.error || 'autofix gate script tampered',
      changedFiles: currentChanged,
    };
  }
  if (!autofixRes.ok) {
    log(`[agb] ${t.id}: gate.autofix rolled back to pre-autofix commit (${autofixRes.reason || autofixRes.error || 'failed'})`);
    return { ok: false, rolledBack: true, changedFiles: currentChanged };
  }
  if (autofixRes.applied) {
    const hasSym =
      (Array.isArray(t.symbol_scope) && t.symbol_scope.length > 0) ||
      (Array.isArray(t.symbol_rails) && t.symbol_rails.length > 0);
    if (hasSym) {
      const symAfter = runSymbolScopeVerification(t, branchDiff(worktree, baseRefSha), { repo: worktree });
      if (!symAfter.ok) {
        execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'reset', '--hard', preAutofixSha], { cwd: worktree, env: sanitizedGitEnv() });
        return { ok: false, rolledBack: true, changedFiles: currentChanged };
      }
    }
    if (unionedRails.length > 0) {
      const postRailCheck = await checkRailsGuard({ worktree, base, rails: unionedRails, adlcBin: runAdlcBin });
      if (postRailCheck.operationalError) {
        return { ok: false, operationalError: true, error: postRailCheck.violations.join(', ') };
      }
      if (postRailCheck.violations.length > 0) {
        execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'reset', '--hard', preAutofixSha], { cwd: worktree, env: sanitizedGitEnv() });
        return { ok: false, rolledBack: true, changedFiles: currentChanged };
      }
    }
    if (baselinePkg) {
      try {
        const candPkgPath = join(worktree, 'package.json');
        if (!existsSync(candPkgPath)) {
          throw new Error('autofix deleted package.json');
        }
        const candPkg = JSON.parse(readFileSync(candPkgPath, 'utf8'));
        for (const cmd of [gate?.autofix, gate?.build, gate?.test].filter(Boolean)) {
          verifyGateScriptIntegrity(candPkg, baselinePkg, cmd);
        }
      } catch {
        execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'reset', '--hard', preAutofixSha], { cwd: worktree, env: sanitizedGitEnv() });
        return { ok: false, rolledBack: true, changedFiles: currentChanged };
      }
    }
    return { ok: true, applied: true, changedFiles: autofixRes.changedFiles };
  }
  return { ok: true, applied: false, changedFiles: currentChanged };
}

export async function runConsensusFixPipeline({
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
  prosecuteFn,
  authorHoldoutFn,
  ctx,
}) {
  const { repo, base, gate, plan, safeRunId, runAdlcBin, authoredHoldoutCache, status } = ctx;
  let cfTwinHandle = null;
  let cf;
  try {
    let cfTestCmd = gate?.test;
    if (cfTestCmd && Array.isArray(gate?.twins) && gate.twins.length > 0) {
      cfTwinHandle = await startDigitalTwins(gate.twins);
      cfTestCmd = wrapTestCmdWithTwinEnv(cfTestCmd, cfTwinHandle, {
        sandboxed: gateSandboxEnabled(process.env),
        baseEnv: scrubDeterministicAdlcEnv(process.env),
      });
    }
    cf = await runConsensusFix({ worktree, testCmd: cfTestCmd, railsCmd: gate?.build, files: changed, rails: cfRails, adlcBin: runAdlcBin });
  } finally {
    if (cfTwinHandle) {
      try { await cfTwinHandle.stop(); } catch {}
    }
  }
  let cfFailureReason = null;
  let autofixApplied = lastAutofixApplied;
  if (cf.ok && cf.applied) {
    let cfGitPointerOk = false;
    try {
      verifyWorktreeGitPointer(worktree, expectedGitDir);
      cfGitPointerOk = true;
    } catch (err) {
      cfFailureReason = `consensus-fix worktree gitdir tampering: ${err.message}`;
      try { safeWriteWorktreeFile(join(worktree, '.git'), `gitdir: ${expectedGitDir}\n`); } catch {}
    }
    if (cfGitPointerOk) {
      restoreWorktreeBaseRef();
      commitPaths(worktree, cf.modifiedFiles?.length ? cf.modifiedFiles : changed, `${t.id}: ${t.title} (consensus-fix)`);
      const cfScope = verifyScopeAndAntiNoOp(repo, worktree, baseRefSha, t, { commitUnstaged: false });
      if (!cfScope.ok) {
        safeResetToBase();
        cfFailureReason = `consensus-fix candidate violated scope: ${cfScope.error}`;
      } else {
        const cfSymCheck = hasSymbolConstraints
          ? runSymbolScopeVerification(t, branchDiff(worktree, baseRefSha), { repo: worktree })
          : { ok: true, violations: [] };
        if (!cfSymCheck.ok) {
          safeResetToBase();
          cfFailureReason = `consensus-fix candidate violated symbol constraints: ${cfSymCheck.violations.join('; ')}`;
        } else {
          const activeRailsRes = loadActiveRails(repo);
          if (!activeRailsRes.ok) {
            safeResetToBase();
            const msg = compromiseRun(`ticket store unreadable (${activeRailsRes.error})`);
            return { fatal: true, error: msg, autofixApplied };
          }
          const cfRailsList = [...new Set([...cfRails, ...(activeRailsRes.rails ?? [])])];
          const cfRailsCheck = cfRailsList.length ? await checkRailsGuard({ worktree, base, rails: cfRailsList, adlcBin: runAdlcBin }) : { violations: [] };
          if (cfRailsCheck.operationalError) {
            const msg = compromiseRun(cfRailsCheck.violations.join(', '));
            return { fatal: true, error: msg, autofixApplied };
          }
          if (cfRailsCheck.violations.length) {
            safeResetToBase();
            cfFailureReason = `consensus-fix candidate violated rails (${cfRailsCheck.violations.join(', ')})`;
          } else {
            let cfGateIntegrityError = null;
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
              cfGateIntegrityError = err;
            }

            if (cfGateIntegrityError) {
              safeResetToBase();
              cfFailureReason = `consensus-fix candidate tampered with gate script: ${cfGateIntegrityError.message}`;
            } else {
              let cfAutofixTampered = false;
              let cfChangedFiles = cfScope.changedFiles;
              if (gate?.autofix) {
                const cfAutofix = await executePostGuardAutofix(t, worktree, baseRefSha, cfScope.changedFiles, cfRailsList, ctx);
                if (cfAutofix.fatalRollbackError || cfAutofix.operationalError) {
                  const msg = compromiseRun(cfAutofix.error || 'autofix rollback failed');
                  return { fatal: true, error: msg, autofixApplied };
                }
                if (cfAutofix.tampered) {
                  cfAutofixTampered = true;
                  safeResetToBase();
                  cfFailureReason = `consensus-fix candidate tampered with gate script: ${cfAutofix.error}`;
                } else if (cfAutofix.applied) {
                  autofixApplied = true;
                  cfChangedFiles = cfAutofix.changedFiles;
                }
              }
              if (!cfAutofixTampered) {
                status.ticket(t.id, { phase: 'gating' });
                const cfGates = await runConfiguredGatesForRepo({ repo, gate, runAdlcBin }, gate, worktree, { sandbox: true, ticketId: t.id });
                cleanEmptyNodeModules(worktree);
                restoreWorktreeCommittedState(worktree);
                await recordGate({ repo, gateName: 'build', ticketId: t.id, data: { ok: cfGates.ok, strikes, consensusFix: true }, adlcBin: runAdlcBin });
                if (cfGates.ok) {
                  const cfDarkCheck = await executePostGateDarkFactoryChecks({
                    repo,
                    worktree,
                    ticket: t,
                    plan,
                    runId: safeRunId,
                    changedFiles: cfChangedFiles,
                    runAdlcBin,
                    authoredHoldoutCache,
                    authorHoldoutFn,
                    sandbox: true,
                  });
                  if (!cfDarkCheck.ok) {
                    safeResetToBase();
                    if (cfDarkCheck.tampered) {
                      const msg = compromiseRun(cfDarkCheck.error);
                      return { fatal: true, error: msg, autofixApplied };
                    }
                    cfFailureReason = `consensus-fix applied a candidate but it failed dark-factory checks: ${cfDarkCheck.error}`;
                  } else {
                    let cfDry = 0;
                    let cfVerdict;
                    while (cfDry < dryNeeded) {
                      status.ticket(t.id, { phase: 'prosecuting', detail: `consensus-fix dry ${cfDry}/${dryNeeded}` });
                      cfVerdict = await prosecuteFn(t, worktree, model, baseRefSha, { changedFiles: cfChangedFiles });
                      if (cfVerdict.verdict !== 'ship') break;
                      cfDry += 1;
                    }
                    await recordGate({
                      repo, gateName: 'prosecution', ticketId: t.id,
                      data: {
                        verdict: cfVerdict.verdict,
                        prosecutorModel: cfVerdict.model,
                        prosecutionMode: cfVerdict.prosecutionMode ?? 'cross-family',
                        findings: cfVerdict.findings?.length ?? 0,
                        dryPasses: cfDry,
                        consensusFix: true,
                        ...(cfVerdict.shortCircuited ? { shortCircuited: cfVerdict.shortCircuited } : {}),
                        ...(cfVerdict.fastShipped ? { fastShipped: cfVerdict.fastShipped } : {}),
                      },
                      adlcBin: runAdlcBin,
                    });
                    if (cfDry >= dryNeeded) {
                      return { shipped: true, verdict: cfVerdict, autofixApplied };
                    }
                    safeResetToBase();
                    cfFailureReason = 'consensus-fix applied a candidate but it still failed prosecution';
                  }
                } else {
                  safeResetToBase();
                  cfFailureReason = 'consensus-fix applied a candidate but it still failed gates';
                }
              }
            }
          }
        }
      }
    }
  }
  const note = cf.ok
    ? (cf.applied
      ? `${cfFailureReason || 'consensus-fix applied a candidate but it still failed verification'} — falling back to single-attempt regeneration`
      : `consensus-fix found no converging candidate (${cf.allDivergent ? 'all divergent' : `${cf.survivors} survivor(s)`}) — falling back to single-attempt regeneration`)
    : `consensus-fix unavailable (${cf.error}) — falling back to single-attempt regeneration`;
  return { shipped: false, fatal: false, note, autofixApplied };
}
