// Standalone transactional merge engine & 4-phase crash-recovery journal (`agb integrate`).
// Zero-agy: powers native /swarm, /run-workflow, Cloud VMs, and headless `agb run`.
// Extracted from lib/scheduler.mjs for Wave 3 (t-v3-w3a-integrate-and-slim-scheduler).

import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path, { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { createReadonlyRuntimeScratch } from './agy.mjs';
import { resolveTicket, loadActiveRails, unionActiveRails } from './active-rails.mjs';
import { assertNoLegacyTicketStore, resolveAdlcBinary, execFileAuthenticatedAdlc } from './adlc-bridge.mjs';
import { scrubDeterministicAdlcEnv } from './adlc-tool.mjs';
import { hasCodegraphIndex } from './context-slice.mjs';
import { gateSandboxEnabled } from './gates.mjs';
import { runMaskedWorktreeGate } from './holdout.mjs';
import { acquireRepoLock } from './lock.mjs';
import { verifyGateScriptIntegrity, TICKET_ID_RE } from './plan.mjs';
import { resolveHollowTestCommand } from './prosecute.mjs';
import { enforcementGate, sanitizedGitEnv, snapshotRunIntegrity, verifyRunIntegrity } from './run-integrity.mjs';
import {
  verifyScopeAndAntiNoOp,
  wrapConsensusGateCommand,
  recordGate,
  executePostGateDarkFactoryChecks,
} from './scheduler-verify.mjs';
import { startDigitalTwins, buildTwinGateEnv, wrapTestCmdWithTwinEnv } from './twins.mjs';
import {
  removeWorktree,
  commitAll,
  isDirty,
  currentBranch,
  materializeWorktreeNodeModules,
  removeMaterializedNodeModules,
  discardProjection,
  forceRemoveTree,
  assertSafeAttemptGitBaseDir,
  cleanupAdlcInflightAndRestoreHead,
  syncCodegraphIndex,
  JOURNAL_PHASES,
  createIntegrationWorktree,
  reapIntegrationWorktrees,
  writeIntegrationJournal,
  readIntegrationJournal,
  quarantineIntegrationJournal,
  unlinkIntegrationJournal,
  assertSafeAdlcDir,
} from './worktrees.mjs';
import {
  NULL_HOOKS_PATH,
  verifyWorktreeGitPointer,
  computeTicketResumeHash,
  findNearestNodeModules,
  restoreWorktreeCommittedState,
  currentHead,
} from './git-isolation.mjs';

/**
 * Startup crash reconciliation & provenance-safe ref recovery across all 4 phases.
 * Validates integration journal, isolates corrupt journals to quarantine, checks
 * transaction provenance markers, prevents data loss on external divergence, and
 * guarantees atomic CAS forward progress or clean rollback.
 */
export async function reconcileIntegrationJournal(repo, base = 'main') {
  assertSafeAdlcDir(repo);
  const gitEnv = sanitizedGitEnv();
  const readRes = readIntegrationJournal(repo);
  const currentBaseSha = (() => {
    try {
      return execFileSync('git', ['rev-parse', `refs/heads/${base}`], { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();
    } catch {
      return null;
    }
  })();

  if (!readRes.exists) {
    // Scan for any orphan transaction markers in refs/transactions/
    let orphanMarkerRef = null;
    let orphanMarkerSha = null;
    let orphanTicketId = null;
    try {
      const showRef = execFileSync('git', ['show-ref'], { cwd: repo, encoding: 'utf8', env: gitEnv });
      for (const line of showRef.split('\n').filter(Boolean)) {
        const [sha, ref] = line.trim().split(/\s+/);
        if (ref.startsWith('refs/transactions/')) {
          orphanMarkerRef = ref;
          orphanMarkerSha = sha;
          const parts = ref.replace('refs/transactions/', '').split('/');
          orphanTicketId = parts[0];
          break;
        }
      }
    } catch {}

    if (orphanMarkerRef) {
      if (currentBaseSha && currentBaseSha === orphanMarkerSha) {
        // Base was already advanced
        try { execFileSync('git', ['update-ref', '-d', orphanMarkerRef], { cwd: repo, env: gitEnv }); } catch {}
        reapIntegrationWorktrees(repo);
        return { ok: true, status: 'reconciled', action: 'finalized_orphan_marker' };
      } else {
        // Not advanced: quarantine candidate
        try {
          execFileSync('git', ['update-ref', `refs/quarantine/agb-${orphanTicketId || 'unknown'}-failed-crash`, orphanMarkerSha], { cwd: repo, env: gitEnv });
        } catch {}
        try { execFileSync('git', ['update-ref', '-d', orphanMarkerRef], { cwd: repo, env: gitEnv }); } catch {}
        reapIntegrationWorktrees(repo);
        return { ok: true, status: 'reconciled', action: 'rolled_back_orphan_marker' };
      }
    }
    reapIntegrationWorktrees(repo);
    return { ok: true, status: 'clean' };
  }

  if (readRes.corrupted) {
    quarantineIntegrationJournal(repo, 'corrupt');
    // Scan for any outstanding transaction marker
    let markerRef = null;
    let markerSha = null;
    let markerTicketId = null;
    try {
      const showRef = execFileSync('git', ['show-ref'], { cwd: repo, encoding: 'utf8', env: gitEnv });
      for (const line of showRef.split('\n').filter(Boolean)) {
        const [sha, ref] = line.trim().split(/\s+/);
        if (ref.startsWith('refs/transactions/')) {
          markerRef = ref;
          markerSha = sha;
          const parts = ref.replace('refs/transactions/', '').split('/');
          markerTicketId = parts[0];
          break;
        }
      }
    } catch {}

    if (markerRef) {
      if (currentBaseSha && currentBaseSha === markerSha) {
        try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
        reapIntegrationWorktrees(repo);
        return { ok: true, status: 'reconciled', action: 'finalized_corrupt_journal' };
      } else {
        try {
          execFileSync('git', ['update-ref', `refs/quarantine/agb-${markerTicketId || 'unknown'}-failed-crash`, markerSha], { cwd: repo, env: gitEnv });
        } catch {}
        try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
        reapIntegrationWorktrees(repo);
        return { ok: true, status: 'reconciled', action: 'rolled_back_corrupt_journal' };
      }
    }
    reapIntegrationWorktrees(repo);
    return { ok: true, status: 'reconciled', action: 'corrupt_quarantined_no_marker' };
  }

  const { ticketId, transactionToken, preMergeSha, candidateSha, phase } = readRes.journal;
  const markerRef = `refs/transactions/${ticketId}/${transactionToken}`;
  let markerSha = null;
  try {
    markerSha = execFileSync('git', ['rev-parse', '--verify', markerRef], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv }).trim();
  } catch {}

  if (!Object.values(JOURNAL_PHASES).includes(phase)) {
    quarantineIntegrationJournal(repo, 'unsupported_phase');
    if (markerSha) {
      try {
        execFileSync('git', ['update-ref', `refs/quarantine/agb-${(ticketId || 'unknown').toLowerCase()}-unsupported-phase`, markerSha], { cwd: repo, env: gitEnv });
      } catch {}
      try {
        execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv });
      } catch {}
    }
    const err = new Error(`Unsupported integration journal phase '${phase}' for ticket '${ticketId}'. Journal quarantined for operator review.`);
    err.kind = 'unsupported_journal_phase';
    throw err;
  }

  if (phase === JOURNAL_PHASES.PREPARED) {
    if (currentBaseSha !== preMergeSha) {
      quarantineIntegrationJournal(repo, 'conflict');
      const err = new Error(`External ref divergence detected: base branch '${base}' moved from ${preMergeSha} to ${currentBaseSha} while transaction ${ticketId} was in PREPARED phase.`);
      err.kind = 'external_ref_divergence';
      throw err;
    }
    if (candidateSha) {
      try {
        execFileSync('git', ['update-ref', `refs/quarantine/agb-${ticketId.toLowerCase()}-failed-crash`, candidateSha], { cwd: repo, env: gitEnv });
      } catch {}
    }
    if (markerSha) {
      try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
    }
    unlinkIntegrationJournal(repo);
    reapIntegrationWorktrees(repo);
    return { ok: true, status: 'rolled_back', phase: JOURNAL_PHASES.PREPARED };
  }

  if (phase === JOURNAL_PHASES.GATES_PASSED) {
    if (markerSha && markerSha === candidateSha) {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', preMergeSha, candidateSha], { cwd: repo, env: gitEnv });
      } catch {
        quarantineIntegrationJournal(repo, 'unproven_candidate');
        const err = new Error(`Cannot recover journal: candidate ${candidateSha} is not a valid descendant of preMergeSha ${preMergeSha}.`);
        err.kind = 'unproven_candidate_requires_operator';
        throw err;
      }

      if (currentBaseSha === candidateSha) {
        writeIntegrationJournal(repo, { ...readRes.journal, phase: JOURNAL_PHASES.FINALIZED, timestamp: Date.now() });
        try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
        unlinkIntegrationJournal(repo);
        reapIntegrationWorktrees(repo);
        return { ok: true, status: 'reconciled', action: 'finalized_gates_passed', ticketId };
      }
      if (currentBaseSha === preMergeSha) {
        execFileSync('git', ['update-ref', `refs/heads/${base}`, candidateSha, preMergeSha], { cwd: repo, env: gitEnv });
        writeIntegrationJournal(repo, { ...readRes.journal, phase: JOURNAL_PHASES.FINALIZED, timestamp: Date.now() });
        try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
        unlinkIntegrationJournal(repo);
        reapIntegrationWorktrees(repo);
        return { ok: true, status: 'reconciled', action: 'advanced_and_finalized', ticketId };
      }
      const err = new Error(`Unexpected base ref mutation detected: base branch '${base}' is at ${currentBaseSha}, expected ${preMergeSha} or ${candidateSha}.`);
      err.kind = 'unexpected_base_ref_mutation';
      throw err;
    } else {
      quarantineIntegrationJournal(repo, 'unproven_candidate');
      const err = new Error(`Unproven ref advancement requires operator: marker ref ${markerRef} is missing or does not match candidateSha ${candidateSha}. Refusing to advance base branch '${base}'.`);
      err.kind = 'unproven_ref_advancement_requires_operator';
      throw err;
    }
  }

  if (phase === JOURNAL_PHASES.REF_ADVANCED) {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', preMergeSha, candidateSha], { cwd: repo, env: gitEnv });
    } catch {
      quarantineIntegrationJournal(repo, 'unproven_candidate');
      const err = new Error(`Cannot recover journal: candidate ${candidateSha} is not a valid descendant of preMergeSha ${preMergeSha}.`);
      err.kind = 'unproven_candidate_requires_operator';
      throw err;
    }
    if (currentBaseSha === candidateSha) {
      writeIntegrationJournal(repo, { ...readRes.journal, phase: JOURNAL_PHASES.FINALIZED, timestamp: Date.now() });
      if (markerSha) {
        try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
      }
      unlinkIntegrationJournal(repo);
      reapIntegrationWorktrees(repo);
      return { ok: true, status: 'reconciled', action: 'finalized_from_ref_advanced', ticketId };
    }
    if (currentBaseSha === preMergeSha) {
      if (markerSha !== candidateSha) {
        quarantineIntegrationJournal(repo, 'unproven_candidate');
        const err = new Error(`Unproven ref advancement requires operator: journal phase is REF_ADVANCED but base branch '${base}' is at preMergeSha and marker ref ${markerRef} is missing or does not match candidateSha ${candidateSha}. Refusing to advance base branch.`);
        err.kind = 'unproven_ref_advancement_requires_operator';
        throw err;
      }
      execFileSync('git', ['update-ref', `refs/heads/${base}`, candidateSha, preMergeSha], { cwd: repo, env: gitEnv });
      writeIntegrationJournal(repo, { ...readRes.journal, phase: JOURNAL_PHASES.FINALIZED, timestamp: Date.now() });
      if (markerSha) {
        try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
      }
      unlinkIntegrationJournal(repo);
      reapIntegrationWorktrees(repo);
      return { ok: true, status: 'reconciled', action: 'advanced_and_finalized_from_ref_advanced', ticketId };
    }
    const err = new Error(`Unexpected base ref mutation detected: base branch '${base}' is at ${currentBaseSha}, expected ${preMergeSha} or ${candidateSha}.`);
    err.kind = 'unexpected_base_ref_mutation';
    throw err;
  }

  if (phase === JOURNAL_PHASES.FINALIZED) {
    if (markerSha) {
      try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
    }
    unlinkIntegrationJournal(repo);
    reapIntegrationWorktrees(repo);
    return { ok: true, status: 'clean', phase: JOURNAL_PHASES.FINALIZED };
  }

  quarantineIntegrationJournal(repo, 'unsupported_phase');
  const err = new Error(`Unsupported integration journal phase '${phase}' for ticket '${ticketId}'. Journal quarantined for operator review.`);
  err.kind = 'unsupported_journal_phase';
  throw err;
}

export async function runConfiguredGatesForRepo(
  { repo, gate = null, runAdlcBin },
  gatesObj,
  cwd,
  { sandbox = false, twinHandle: callerTwinHandle = null, ticketId = 'run-gate' } = {}
) {
  const rawTimeout = Number(process.env.AGB_GATE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 1_800_000;
  const materialized = cwd !== repo
    ? materializeWorktreeNodeModules(cwd, findNearestNodeModules(repo))
    : false;
  const twinsSpec = Array.isArray(gatesObj?.twins)
    ? gatesObj.twins
    : (Array.isArray(gate?.twins) ? gate.twins : null);
  let ownedTwinHandle = null;
  try {
    const activeTwinHandle =
      callerTwinHandle ??
      (twinsSpec && twinsSpec.length > 0 ? (ownedTwinHandle = await startDigitalTwins(twinsSpec)) : null);
    const isSandboxedGate = Boolean(sandbox && gateSandboxEnabled(process.env));
    const baseGateEnv = scrubDeterministicAdlcEnv(process.env);
    const gateEnv = activeTwinHandle
      ? buildTwinGateEnv(baseGateEnv, activeTwinHandle, { sandboxed: isSandboxedGate })
      : baseGateEnv;
    const trustedEnvKeys = activeTwinHandle
      ? new Set([
          ...Object.keys(activeTwinHandle.env ?? {}),
          ...(isSandboxedGate && gateEnv.NODE_OPTIONS ? ['NODE_OPTIONS'] : []),
        ])
      : null;
    const results = [];
    for (const [name, cmd] of Object.entries(gatesObj ?? {})) {
      if (!cmd || (name !== 'build' && name !== 'test')) continue;
      const r = await runMaskedWorktreeGate(name, cmd, cwd, {
        timeoutMs,
        sandbox,
        repo,
        env: gateEnv,
        trustedEnvKeys,
      });
      results.push(r);
      if (!r.ok) return { ok: false, results };
    }
    if (ownedTwinHandle) {
      await recordGate({
        repo,
        gateName: 'twins',
        ticketId,
        data: { twins: ownedTwinHandle.twins.map((tw) => tw.name), requests: ownedTwinHandle.requests.length },
        adlcBin: runAdlcBin,
      });
    }
    return { ok: true, results };
  } finally {
    if (ownedTwinHandle) {
      try { await ownedTwinHandle.stop(); } catch {}
    }
    if (materialized) removeMaterializedNodeModules(cwd);
  }
}

/**
 * 4-phase journaled rebase, scope/rail/oracle verification, CAS ref advance,
 * rollback/quarantine, advisory root-tree sync, and manifest recording.
 */
export async function executeTransactionalMerge({
  repo,
  base = 'main',
  ticket: t,
  worktree,
  gate = null,
  plan = {},
  runAdlcBin,
  safeRunId,
  releaseLock,
  integrityBaseline,
  storeRails = [],
  expectedIntegrateGitDir = null,
  authoredHoldoutCache = new Map(),
  lastVerdict = null,
  skipHollow = false,
  allowBreakingTests = false,
  recordManifest = true,
  isFleetAborted = () => false,
  getFleetAbortReason = () => null,
  onCompromise = (reason) => `run compromised: ${reason}`,
  onBaseRefAdvanced = null,
  verifyWorktreeHooksPath = true,
  removeWorktreeOnSuccess = true,
  log = () => {},
}) {
  const gitEnv = { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' };
  const makeCompromiseError = (reason) => {
    const err = new Error(onCompromise(reason));
    err.kind = 'compromised';
    return err;
  };
  const recordIfEnabled = async (payload) => {
    if (!recordManifest) return;
    await recordGate(payload);
  };

  // A.6 item 14: re-verify at merge time, under the lock — gates,
  // prosecutors and concurrent builders all run after the post-build check.
  const atMerge = verifyRunIntegrity(
    integrityBaseline.snapshot,
    verifyWorktreeHooksPath
      ? { cwd: repo, worktree, worktreeHooksPath: NULL_HOOKS_PATH }
      : { cwd: repo }
  );
  if (!atMerge.ok) throw makeCompromiseError(atMerge.reasons.join('; '));
  if (isFleetAborted()) {
    throw new Error(`fleet aborted: ${getFleetAbortReason()}`);
  }
  releaseLock.assertStillHeld();
  const onBranch = currentBranch(repo);
  if (onBranch !== base) {
    throw new Error(`repo left base branch mid-run (now on '${onBranch}', expected '${base}') — skipping ${t.id} to avoid merging/resetting the wrong branch`);
  }
  if (process.env.AGB_ALLOW_DIRTY !== '1' && isDirty(repo)) {
    throw new Error(`repo became dirty mid-run — skipping ${t.id} — uncommitted changes are left untouched, but advancing ${base} by ref update under an edited checkout would leave those edits against a moved HEAD; commit or stash them (or set AGB_ALLOW_DIRTY=1)`);
  }
  const headBefore = currentHead(repo);

  if (expectedIntegrateGitDir) {
    verifyWorktreeGitPointer(worktree, expectedIntegrateGitDir);
  }
  discardProjection(worktree);
  restoreWorktreeCommittedState(worktree);
  execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'update-ref', `refs/heads/${base}`, headBefore], { cwd: worktree, env: gitEnv });
  try {
    execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'rebase', `refs/heads/${base}`], { cwd: worktree, env: gitEnv });
  } catch (err) {
    try { execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'rebase', '--abort'], { cwd: worktree, env: gitEnv }); } catch {}
    try {
      const candSha = execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', 'rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8', env: gitEnv }).trim();
      if (candSha) {
        execFileSync('git', ['update-ref', `refs/quarantine/agb-${t.id.toLowerCase()}-failed-conflict`, candSha], { cwd: repo, env: gitEnv });
      }
    } catch {}
    const conflictErr = new Error(`rebase conflict for ${t.id}: ${String(err.stderr ?? err.message).slice(-300)}`);
    conflictErr.kind = 'merge_conflict';
    throw conflictErr;
  }
  const tempRef = `refs/namespaces/attempts/${t.id.toLowerCase()}/rebased`;
  execFileSync(
    'git',
    [
      '-c',
      `core.hooksPath=${NULL_HOOKS_PATH}`,
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      pathToFileURL(join(worktree, '.git')).href,
      `+HEAD:${tempRef}`,
    ],
    { cwd: repo, env: gitEnv }
  );
  const rebasedSha = execFileSync('git', ['rev-parse', tempRef], { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', headBefore, rebasedSha], { cwd: repo, env: gitEnv });
  } catch {
    const ancestorErr = new Error(`rebase ancestry check failed for ${t.id}: ${rebasedSha} does not descend from ${headBefore}`);
    ancestorErr.kind = 'post_merge_gate_failure';
    throw ancestorErr;
  }

  // Authoritative anti-no-op baseline diff check
  if (rebasedSha === headBefore) {
    const emptyErr = new Error(`anti-no-op gate failed: zero changes against baseline commit ${headBefore}`);
    emptyErr.kind = 'empty_diff';
    throw emptyErr;
  }
  const diffTree = execFileSync('git', ['diff-tree', '-r', '--name-status', '-M', '-C', '-z', headBefore, rebasedSha], { cwd: repo, env: gitEnv }).toString('utf8');
  if (!diffTree.trim()) {
    const emptyErr = new Error(`anti-no-op gate failed: zero changes against baseline commit ${headBefore}`);
    emptyErr.kind = 'empty_diff';
    throw emptyErr;
  }

  const canAdvisorySync = (
    currentBranch(repo) === base &&
    !isDirty(repo) &&
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', env: gitEnv }).trim() === headBefore
  );

  const transactionToken = crypto.randomUUID();
  const markerRef = `refs/transactions/${t.id}/${transactionToken}`;
  let integrationPath = null;
  let journalWritten = false;
  let baseRefAdvanced = false;
  const journalData = {
    ticketId: t.id,
    transactionToken,
    preMergeSha: headBefore,
    candidateSha: rebasedSha,
    phase: JOURNAL_PHASES.PREPARED,
    timestamp: Date.now(),
  };

  try {
    integrationPath = createIntegrationWorktree(repo, transactionToken, base);
    execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'reset', '--hard', rebasedSha], { cwd: integrationPath, env: gitEnv });
    const mergeActiveRails = loadActiveRails(repo);
    if (!mergeActiveRails.ok) {
      throw makeCompromiseError(`ticket store unreadable at merge (${mergeActiveRails.error})`);
    }
    const mergeRails = [...new Set([...(t.rails ?? []), ...storeRails, ...(mergeActiveRails.rails ?? [])])];
    const postFetchScope = verifyScopeAndAntiNoOp(repo, integrationPath, headBefore, { ...t, rails: mergeRails }, { commitUnstaged: false });
    if (!postFetchScope.ok) {
      const scopeErr = new Error(`post-rebase scope/containment verification failed: ${postFetchScope.error}`);
      scopeErr.kind = 'post_merge_gate_failure';
      throw scopeErr;
    }

    // Phase 1: PREPARED
    writeIntegrationJournal(repo, journalData);
    journalWritten = true;

    let hasBaselineTests = false;
    try {
      execFileSync('git', ['cat-file', '-e', `${headBefore}:test`], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv });
      hasBaselineTests = true;
    } catch {}

    const basePkgPath = join(repo, 'package.json');
    const candPkgPath = join(integrationPath, 'package.json');
    if (existsSync(basePkgPath)) {
      if (!existsSync(candPkgPath)) {
        const err = new Error('candidate deleted package.json while baseline repository requires it');
        err.kind = 'post_merge_gate_failure';
        throw err;
      }
      const basePkg = JSON.parse(readFileSync(basePkgPath, 'utf8'));
      const candPkg = JSON.parse(readFileSync(candPkgPath, 'utf8'));
      for (const cmd of [gate?.autofix, gate?.build, gate?.test].filter(Boolean)) {
        verifyGateScriptIntegrity(candPkg, basePkg, cmd);
      }
    }

    const skipBaseline =
      Boolean(allowBreakingTests) || plan.allowBreakingTestMigration === true || t.allowBreakingTestMigration === true;
    if (hasBaselineTests && gate?.test && !skipBaseline) {
      execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'checkout', headBefore, '--', 'test'], { cwd: integrationPath, env: gitEnv });
      const pass1 = await runConfiguredGatesForRepo({ repo, gate, runAdlcBin }, { test: gate.test }, integrationPath, { sandbox: true, ticketId: t.id });
      if (!pass1.ok) {
        const g = pass1.results.at(-1);
        const pass1Err = new Error(`Pass 1 (baseline regression) failed: gate ${g?.name ?? 'test'} failed:\n${g?.output?.slice(0, 300)}`);
        pass1Err.kind = 'post_merge_gate_failure';
        throw pass1Err;
      }
      execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'reset', '--hard', rebasedSha], { cwd: integrationPath, env: gitEnv });
    }

    const post = await runConfiguredGatesForRepo({ repo, gate, runAdlcBin }, gate, integrationPath, { sandbox: true, ticketId: t.id });
    await recordIfEnabled({ repo, gateName: 'post-merge-build', ticketId: t.id, data: { ok: post.ok }, adlcBin: runAdlcBin });
    if (!post.ok) {
      const g = post.results.at(-1);
      const postErr = new Error(`post-merge gate ${g?.name} failed:\n${g?.output?.slice(0, 300)}`);
      postErr.kind = 'post_merge_gate_failure';
      throw postErr;
    }
    restoreWorktreeCommittedState(integrationPath, { purgeRootNodeModules: false });

    const diffFiles = execFileSync('git', ['diff-tree', '-r', '--name-only', '-z', headBefore, rebasedSha], { cwd: repo, env: gitEnv }).toString('utf8').split('\0').filter(Boolean);
    const postDarkCheck = await executePostGateDarkFactoryChecks({
      repo,
      worktree: integrationPath,
      ticket: t,
      plan,
      runId: safeRunId,
      changedFiles: diffFiles,
      runAdlcBin,
      authoredHoldoutCache,
      authorHoldoutFn: null,
      sandbox: true,
    });
    if (!postDarkCheck.ok) {
      if (postDarkCheck.tampered) {
        throw makeCompromiseError(postDarkCheck.error);
      }
      const darkErr = new Error(`post-merge dark-factory gate failed:\n${postDarkCheck.error}`);
      darkErr.kind = 'post_merge_gate_failure';
      throw darkErr;
    }
    restoreWorktreeCommittedState(integrationPath, { purgeRootNodeModules: false });

    const modifiedTests = diffFiles.filter((p) => p.startsWith('test/'));
    if (!skipHollow && modifiedTests.length > 0 && gate?.test) {
      let hollowSandboxDir = null;
      let htTwinHandle = null;
      try {
        if (process.env.AGB_SANDBOX_GATES !== '0') {
          hollowSandboxDir = createReadonlyRuntimeScratch('agb-ht-sbx-');
        }
        const effectiveHollowCmd = resolveHollowTestCommand(diffFiles, {
          repo: integrationPath,
          fallbackTestCmd: gate.test,
        });
        let baseTestCmd = effectiveHollowCmd;
        if (Array.isArray(gate?.twins) && gate.twins.length > 0) {
          htTwinHandle = await startDigitalTwins(gate.twins);
          baseTestCmd = wrapTestCmdWithTwinEnv(baseTestCmd, htTwinHandle, {
            sandboxed: gateSandboxEnabled(process.env),
            baseEnv: scrubDeterministicAdlcEnv(process.env),
          });
        }
        cleanupAdlcInflightAndRestoreHead(integrationPath, { resetTrackedHead: true });
        let hollowTestCmd = baseTestCmd;
        if (process.env.AGB_SANDBOX_GATES !== '0') {
          const wrapped = wrapConsensusGateCommand(baseTestCmd, integrationPath, {
            repo,
            env: scrubDeterministicAdlcEnv(process.env),
            sandboxTmpDir: hollowSandboxDir,
            sanitizePostRunWorktree: true,
          });
          if (!wrapped.ok) {
            const sandboxErr = new Error(
              `hollow-test mutation verification failed: gate sandbox unavailable (${wrapped.error ?? 'OS sandbox required unless AGB_SANDBOX_GATES=0'})`
            );
            sandboxErr.kind = 'post_merge_gate_failure';
            throw sandboxErr;
          }
          hollowTestCmd = wrapped.cmd;
        }
        await execFileAuthenticatedAdlc(
          runAdlcBin,
          ['hollow-test', '--test-cmd', hollowTestCmd, '--base', headBefore, '--test-glob', 'dist/**'],
          { cwd: integrationPath, env: scrubDeterministicAdlcEnv(process.env), maxBuffer: 10 * 1024 * 1024, timeout: 300_000 },
          { repo }
        );
      } catch (err) {
        if (err.kind === 'post_merge_gate_failure') throw err;
        const isAuth = err.code === 'EAUTH' || /Authenticated ADLC binary verification failed/i.test(err.message);
        const rawDetail = String(err.stderr || err.stdout || err.message);
        let isAddedTestsOnlyNoMutableSource = false;
        if (!isAuth && /nothing to mutate — the diff contains no eligible source files/.test(rawDetail)) {
          const mdTests = execFileSync(
            'git',
            ['diff-tree', '-r', '--diff-filter=MD', '--name-only', '-z', headBefore, rebasedSha],
            { cwd: repo, env: gitEnv },
          )
            .toString('utf8')
            .split('\0')
            .filter((p) => p.startsWith('test/'));
          isAddedTestsOnlyNoMutableSource = mdTests.length === 0;
        }
        if (!isAddedTestsOnlyNoMutableSource) {
          const hollowErr = new Error(
            isAuth
              ? `hollow-test mutation verification failed: authenticated adlc binary is unavailable or failed revalidation to verify modified tests (${modifiedTests.join(', ')}): ${err.message}`
              : `hollow-test mutation verification failed: ${rawDetail.slice(0, 300)}`
          );
          hollowErr.kind = 'post_merge_gate_failure';
          throw hollowErr;
        }
      } finally {
        cleanupAdlcInflightAndRestoreHead(integrationPath, { resetTrackedHead: true });
        if (htTwinHandle) {
          try { await htTwinHandle.stop(); } catch {}
        }
        if (hollowSandboxDir) {
          try { forceRemoveTree(hollowSandboxDir); } catch {}
        }
      }
    }

    // Phase 2: GATES_PASSED
    journalData.phase = JOURNAL_PHASES.GATES_PASSED;
    journalData.timestamp = Date.now();
    writeIntegrationJournal(repo, journalData);

    // Durable Transaction Marker:
    execFileSync('git', ['update-ref', markerRef, rebasedSha], { cwd: repo, env: gitEnv });

    // Atomic CAS advance on refs/heads/${base}:
    execFileSync('git', ['update-ref', `refs/heads/${base}`, rebasedSha, headBefore], { cwd: repo, env: gitEnv });
    baseRefAdvanced = true;

    // Phase 3: REF_ADVANCED
    journalData.phase = JOURNAL_PHASES.REF_ADVANCED;
    journalData.timestamp = Date.now();
    writeIntegrationJournal(repo, journalData);

    // Phase 4: FINALIZED
    journalData.phase = JOURNAL_PHASES.FINALIZED;
    journalData.timestamp = Date.now();
    writeIntegrationJournal(repo, journalData);

    try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
    try { execFileSync('git', ['update-ref', '-d', tempRef], { cwd: repo, env: gitEnv }); } catch {}
    try { removeWorktree(repo, integrationPath, { force: true }); } catch {
      try { rmSync(integrationPath, { recursive: true, force: true }); } catch {}
    }
    integrationPath = null;
    unlinkIntegrationJournal(repo);
  } catch (err) {
    if (!baseRefAdvanced) {
      await recordIfEnabled({ repo, gateName: 'rollback', ticketId: t.id, data: { reason: String(err.message ?? err).slice(0, 300) }, adlcBin: runAdlcBin });
      try {
        execFileSync('git', ['update-ref', `refs/quarantine/agb-${t.id.toLowerCase()}-failed-post-merge`, rebasedSha], { cwd: repo, env: gitEnv });
      } catch {}
      try { execFileSync('git', ['update-ref', '-d', markerRef], { cwd: repo, env: gitEnv }); } catch {}
      try { execFileSync('git', ['update-ref', '-d', tempRef], { cwd: repo, env: gitEnv }); } catch {}
      if (journalWritten) {
        unlinkIntegrationJournal(repo);
      }
      if (integrationPath) {
        try { removeWorktree(repo, integrationPath, { force: true }); } catch {
          try { rmSync(integrationPath, { recursive: true, force: true }); } catch {}
        }
      }
      throw err;
    } else {
      log(`⚠ Error during integration finalization after base ref advance: ${err.message}`);
      if (integrationPath) {
        try { removeWorktree(repo, integrationPath, { force: true }); } catch {
          try { rmSync(integrationPath, { recursive: true, force: true }); } catch {}
        }
        integrationPath = null;
      }
      const finalizationErr = new Error(`Integration finalization failed after base ref advance for ticket ${t.id}: ${err.message}`);
      finalizationErr.cause = err;
      finalizationErr.baseRefAdvanced = true;
      finalizationErr.kind = 'integration_finalization_failure';
      throw finalizationErr;
    }
  }

  try {
    execFileSync('git', ['update-ref', `refs/heads/agb/${t.id.toLowerCase()}`, rebasedSha], { cwd: repo, env: gitEnv });
  } catch {}

  if (typeof onBaseRefAdvanced === 'function') onBaseRefAdvanced(rebasedSha);

  if (removeWorktreeOnSuccess) {
    const wtBase = join(repo, '.worktrees');
    const isManagedWt = resolve(worktree).startsWith(resolve(wtBase) + path.sep);
    try {
      removeWorktree(repo, worktree, { force: true });
    } catch {
      if (isManagedWt) {
        try { forceRemoveTree(worktree); } catch {}
      }
    }
    try {
      const { attemptGitBase, exists: hasAttemptBase } = assertSafeAttemptGitBaseDir(repo);
      if (hasAttemptBase) forceRemoveTree(join(attemptGitBase, path.basename(worktree)));
    } catch {}
  }

  // Decoupled Non-Transactional Root Working Tree Advisory Sync
  let rootTreeUpdated = false;
  try {
    let isCleanNow = false;
    try {
      if (canAdvisorySync && currentBranch(repo) === base) {
        execFileSync('git', ['diff-files', '--quiet'], { cwd: repo, stdio: 'ignore', env: gitEnv });
        execFileSync('git', ['diff-index', '--cached', '--quiet', headBefore], { cwd: repo, stdio: 'ignore', env: gitEnv });
        isCleanNow = true;
      }
    } catch {
      isCleanNow = false;
    }

    if (isCleanNow) {
      execFileSync('git', ['read-tree', '-u', '-m', headBefore, rebasedSha], { cwd: repo, env: gitEnv });
      rootTreeUpdated = true;
    } else {
      const curBranch = currentBranch(repo);
      log(`Notice: baseRef advanced to ${rebasedSha}. Root working tree was not updated (uncommitted changes or active branch '${curBranch}'). Run 'git checkout ${base} && git merge --ff-only' when ready.`);
    }
  } catch (err) {
    log(`Notice: root working tree advisory sync skipped: ${err.message}`);
  }

  let ticketMergedShas = [rebasedSha];
  try {
    const revListOut = execFileSync(
      'git',
      ['rev-list', `${headBefore}..${rebasedSha}`],
      { cwd: repo, encoding: 'utf8', env: gitEnv }
    ).trim();
    const parsedShas = revListOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (parsedShas.length > 0) ticketMergedShas = parsedShas;
  } catch {}
  await recordIfEnabled({
    repo,
    gateName: 'merge-prosecution',
    ticketId: t.id,
    data: {
      verdict: 'ship',
      mergedShas: ticketMergedShas,
      fastShipped: Boolean(lastVerdict?.fastShipped),
      scope: t.scope ?? [],
    },
    adlcBin: runAdlcBin,
  });

  if (
    rootTreeUpdated &&
    process.env.AGB_ALLOW_DIRTY !== '1' &&
    hasCodegraphIndex({ rootRepo: repo, enabled: plan.codegraph === false ? false : undefined })
  ) {
    try {
      syncCodegraphIndex(repo, {
        codegraphBin: plan.codegraphBin,
        enabled: plan.codegraph === false ? false : undefined,
      });
    } catch {}
  }

  return {
    headBefore,
    mergeSha: rebasedSha,
    mergedShas: ticketMergedShas,
    rootTreeUpdated,
    ticketHash: computeTicketResumeHash(t),
    tempRef,
  };
}

/**
 * Standalone zero-agy transactional merge entry point for /swarm, /run-workflow,
 * Cloud VMs, and `agb integrate <ticket-id> [repo]`.
 */
export async function integrateTicket(repo, ticketId, opts = {}) {
  const base = opts.base ?? 'main';
  if (!ticketId || typeof ticketId !== 'string' || !TICKET_ID_RE.test(ticketId)) {
    return { ok: false, ticketId: ticketId ?? null, base, kind: 'invalid_ticket_id', error: `Invalid ticket id '${ticketId}' — must match ${TICKET_ID_RE}` };
  }
  let realRepo;
  try {
    realRepo = realpathSync(resolve(repo));
  } catch (err) {
    return { ok: false, ticketId, base, kind: 'repo_not_found', error: `Cannot resolve repository '${repo}': ${err.message}` };
  }
  try {
    assertNoLegacyTicketStore(realRepo);
  } catch (err) {
    return { ok: false, ticketId, base, kind: 'legacy_store', error: err.message };
  }

  let ticket = opts.ticket ?? null;
  if (!ticket) {
    const found = resolveTicket(realRepo, ticketId);
    if (!found.ok) {
      return { ok: false, ticketId, base, kind: 'ticket_not_found', error: found.error || `Ticket '${ticketId}' not found in .adlc/tickets/` };
    }
    ticket = found.ticket;
  }

  const wtPath = opts.worktree
    ? resolve(opts.worktree)
    : join(realRepo, '.worktrees', `agb-${ticketId.toLowerCase()}`);
  if (!existsSync(wtPath)) {
    return { ok: false, ticketId, base, kind: 'worktree_not_found', error: `Candidate worktree not found: ${wtPath}` };
  }
  let realWt;
  try {
    realWt = realpathSync(wtPath);
  } catch (err) {
    return { ok: false, ticketId, base, kind: 'worktree_not_found', error: `Cannot resolve worktree '${wtPath}': ${err.message}` };
  }
  if (realWt === realRepo) {
    return { ok: false, ticketId, base, kind: 'invalid_worktree', error: 'Candidate worktree must be distinct from the root repository' };
  }

  const runId = `integrate-${Date.now().toString(36)}`;
  const safeRunId = runId.replace(/[\/\\]/g, '_');
  let releaseLock;
  try {
    releaseLock = acquireRepoLock(realRepo, { runId });
  } catch (err) {
    return { ok: false, ticketId, base, kind: 'lock_unavailable', error: err.message };
  }

  try {
    await reconcileIntegrationJournal(realRepo, base);
    reapIntegrationWorktrees(realRepo);
    const onBranch = currentBranch(realRepo);
    if (onBranch !== base) {
      return { ok: false, ticketId, base, kind: 'wrong_branch', error: `Repository is on '${onBranch}', expected '${base}'` };
    }
    if (process.env.AGB_ALLOW_DIRTY !== '1' && isDirty(realRepo)) {
      return { ok: false, ticketId, base, kind: 'dirty_repo', error: `Repository has uncommitted changes on '${base}' (commit/stash or set AGB_ALLOW_DIRTY=1)` };
    }

    const resolvedAdlc = resolveAdlcBinary({ repo: realRepo });
    const runAdlcBin = resolvedAdlc.ok ? resolvedAdlc.binary : undefined;
    const activeRails = unionActiveRails(realRepo);
    const railGate = enforcementGate({
      activeRails,
      planRails: Array.isArray(ticket.rails) && ticket.rails.length > 0,
      adlc: resolvedAdlc,
      rails: [...(ticket.rails ?? []), ...(activeRails.ok ? activeRails.rails : [])],
    });
    if (!railGate.ok) {
      return { ok: false, ticketId, base, kind: 'enforcement_gate', error: railGate.reason };
    }
    const integrityBaseline = snapshotRunIntegrity({ cwd: realRepo });
    if (!integrityBaseline.ok) {
      return { ok: false, ticketId, base, kind: 'integrity_snapshot', error: integrityBaseline.error };
    }

    if (opts.autocommit && isDirty(realWt)) {
      commitAll(realWt, `${ticket.id}: ${ticket.title ?? ticket.id}`);
    }

    const merged = await executeTransactionalMerge({
      repo: realRepo,
      base,
      ticket,
      worktree: realWt,
      gate: {
        build: opts.buildCmd ?? null,
        test: opts.testCmd === undefined ? 'npm test' : opts.testCmd,
      },
      plan: opts.plan ?? {},
      runAdlcBin,
      safeRunId,
      releaseLock,
      integrityBaseline,
      storeRails: railGate.storeRails ?? [],
      skipHollow: Boolean(opts.skipHollow),
      allowBreakingTests: Boolean(opts.allowBreakingTests),
      recordManifest: opts.recordManifest !== false,
      verifyWorktreeHooksPath: false,
      removeWorktreeOnSuccess: opts.removeWorktree !== false,
      log: opts.log ?? (() => {}),
    });
    return {
      ok: true,
      ticketId: ticket.id,
      base,
      headBefore: merged.headBefore,
      mergeSha: merged.mergeSha,
      mergedShas: merged.mergedShas,
      rootTreeUpdated: merged.rootTreeUpdated,
    };
  } catch (err) {
    return {
      ok: false,
      ticketId: ticket.id,
      base,
      kind: err?.kind ?? 'integrate_failed',
      error: String(err?.message ?? err),
    };
  } finally {
    try { releaseLock(); } catch {}
  }
}

export function formatIntegrateMarkdown(res = {}) {
  if (res.ok) {
    return [
      `# agb integrate: ${res.ticketId} — MERGED`,
      `- **Base:** \`${res.base}\``,
      `- **Pre-merge SHA:** \`${res.headBefore}\``,
      `- **Merge SHA:** \`${res.mergeSha}\``,
      `- **Root working tree synced:** ${res.rootTreeUpdated ? 'yes' : 'no'}`,
      '',
    ].join('\n');
  }
  return [
    `# agb integrate: ${res.ticketId ?? '(unknown)'} — FAIL`,
    `- **Kind:** \`${res.kind ?? 'error'}\``,
    `- **Error:** ${res.error ?? 'unknown error'}`,
    '',
  ].join('\n');
}
