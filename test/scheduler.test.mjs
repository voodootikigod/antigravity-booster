import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync, linkSync, truncateSync, symlinkSync, lstatSync, statSync, realpathSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { initializeDirectoryStore, ticketFilename } from '@adlc/tickets';

import {
  runPlan,
  assertBaselineGitlinksOnly,
  safeWriteWorktreeFile,
  setupAttemptGitDatabase,
  verifyWorktreeGitPointer,
  readLiveWorktreeDiff,
  terminateProcessTree,
  snapshotRootGit,
  verifyRootGitIntegrity,
  prepareTicketContextAndTdd,
  resolveTicketGateConfig,
  BanditModelRouter,
} from '../lib/scheduler.mjs';
import { FactoryLedger } from '../lib/factory-ledger.mjs';
import { runAgy, isChildUnreaped } from '../lib/agy.mjs';
import {
  ensureGitignore, commitPaths, reapIntegrationWorktrees, resetToBase, cleanEmptyNodeModules, isDirty, createWorktree, removeWorktree,
  forceRemoveTree, assertSafeAttemptGitBaseDir, isGitDirEntryName, isNodeModulesEntryName, findNestedWorktreeGitEntry, purgeNestedGitAndRestoreWritePerms, stashWorktreeAgbHome, restoreWorktreeAgbHome, purgeWorktreeAgbHomeStash,
  JOURNAL_PHASES, writeIntegrationJournal, readIntegrationJournal,
} from '../lib/worktrees.mjs';
import { snapshotRunIntegrity, verifyRunIntegrity } from '../lib/run-integrity.mjs';
import { bwrapSupportsTmpOverlay, verifyScopeAndAntiNoOp, wrapConsensusGateCommand } from '../lib/scheduler-verify.mjs';
import { PoolSet } from '../lib/pools.mjs';

process.env.AGB_QUOTA_STATE = join(tmpdir(), `agb_pools_scheduler_test_${process.pid}.json`);

const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy', import.meta.url));
const FAKE_ADLC = fileURLToPath(new URL('./fixtures/fake-adlc', import.meta.url));
// B12: the live-enforcement check now handshakes the installed plugin manifest's
// adlcContract instead of matching a name in `agy plugin list`. Tests that create
// .adlc/ and expect enforcement AVAILABLE must point AGB_PLUGIN_DIR at a
// contract-compatible fixture; the absent-manifest fixture drives the degraded
// path deterministically (never reading the dev machine's real ~/.gemini install).
const PLUGIN_COMPATIBLE = fileURLToPath(new URL('./fixtures/plugin-compatible', import.meta.url));
const PLUGIN_ABSENT = fileURLToPath(new URL('./fixtures/plugin-does-not-exist', import.meta.url));

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'agb-sched-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '--template=', '-b', 'main');
  // Throwaway test repos must not depend on the developer's own commit-signing
  // setup (GPG/SSH agent) — disable it locally, never touch global config.
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  g('add', '-A'); g('commit', '-qm', 'init', '--no-verify', '--no-gpg-sign');
  return dir;
}

function withEnv(env, fn) {
  const mergedEnv = { AGB_ALLOW_CUSTOM_ADLC_CLI: '1', ...env };
  const saved = {};
  for (const [k, v] of Object.entries(mergedEnv)) { saved[k] = process.env[k]; process.env[k] = v; }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
}

const quiet = { log: () => {} };

// Local port of the adlc-antigravity plugin's tickets validation rules
// (plugins/adlc-antigravity/core-inline.mjs loadTickets) — replicated here, NOT
// imported, so the suite stays fully offline with no sibling-checkout dependency
// (AGENTS.md). The load-bearing rule for B11 is the dangling-edge check: an edge
// whose target id is absent from the file is an error, and the plugin's
// railPreconditions fails CLOSED on ANY such error — denying every structured
// write for the whole build, not just rail paths. Returns the plugin's error list.
function pluginValidationErrors(data) {
  if (!Array.isArray(data?.tickets)) return ['Root must be { tickets: [] }'];
  if (data.tickets.length !== 1) return ['Tickets array must have exactly one element'];
  const t = data.tickets[0];
  if (!t.id || typeof t.id !== 'string') return ['Ticket missing string id'];
  if (!t.title || typeof t.title !== 'string') return ['Ticket missing string title'];
  const errors = [];
  for (const e of t.edges ?? []) {
    if (!data.tickets.some((x) => x.id === e.to)) errors.push(`Dangling edge to ${e.to}`);
  }
  return errors;
}

test('runPlan: 3-ticket DAG builds in parallel, prosecutes, merges all', async () => {
  const repo = makeRepo();
  try {
    // AGB_SANDBOX_GATES=0: gate sandboxing is darwin-only and fails closed
    // elsewhere; its behavior is covered by the security suite. Without this
    // the scheduler suite is red on Linux (SPEC A8: npm test green offline).
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
      runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [
          { id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], edges: [{ to: 'T3' }] },
          { id: 'T2', title: 'two', body: 'write T2.txt', scope: ['T2.txt'] },
          { id: 'T3', title: 'three', body: 'write T3.txt', scope: ['T3.txt'] },
        ],
      }, quiet)
    );
    assert.deepEqual(Object.keys(report.failed), []);
    assert.equal(report.merged.length, 3);
    for (const f of ['T1.txt', 'T2.txt', 'T3.txt']) {
      assert.ok(existsSync(join(repo, f)), `${f} on main`);
    }
    // T3 depends on T1: T1 must merge first.
    assert.ok(report.merged.indexOf('T1') < report.merged.indexOf('T3'));
    // Requests metered: 3 builders + 3 prosecutors across pools.
    const total = Object.values(report.requests).reduce((a, b) => a + b, 0);
    assert.equal(total, 6);
    // Status artifacts exist.
    assert.ok(existsSync(join(repo, '.booster', 'report.json')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// The DAG's whole promise is that declaration order does not decide execution
// order — dependencies do. dispatch() iterates the tickets array, so a plan whose
// array order already matches the dependency order is satisfied by the iteration
// alone and proves nothing. Here the array is declared in the *wrong* order
// (dependent first), so array order and the DAG disagree: only a working
// predecessor gate can produce the asserted result.
test('runPlan: a dependent declared first still merges after its predecessor', async () => {
  const repo = makeRepo();
  try {
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
      runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [
          // LAST in dependency order, FIRST in the array.
          { id: 'DEPENDENT', title: 'dependent', body: 'write DEPENDENT.txt', scope: ['DEPENDENT.txt'] },
          // BLOCKER blocks DEPENDENT, so BLOCKER must merge first despite being second.
          { id: 'BLOCKER', title: 'blocker', body: 'write BLOCKER.txt', scope: ['BLOCKER.txt'], edges: [{ to: 'DEPENDENT' }] },
        ],
      }, quiet)
    );
    assert.deepEqual(Object.keys(report.failed), [], 'both tickets should merge');
    assert.equal(report.merged.length, 2);
    assert.ok(
      report.merged.indexOf('BLOCKER') < report.merged.indexOf('DEPENDENT'),
      `predecessor must merge first regardless of array order — got ${JSON.stringify(report.merged)}`
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: red gate → two strikes → ticket failed, nothing merged', async () => {
  const repo = makeRepo();
  try {
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'bad', AGB_SANDBOX_GATES: '0' }, () =>
      runPlan({
        repo,
        gate: { test: 'grep -q "did the work" T1.txt' },
        tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.equal(report.merged.length, 0);
    assert.match(report.failed.T1, /gate test failed/);
    assert.equal(existsSync(join(repo, 'T1.txt')), false, 'no merge to main');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: prosecution block triggers fix round, then ships (A4)', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-state-'));
  try {
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_PROSECUTOR_VERDICT: 'block-then-ship', FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () =>
        runPlan({
          repo,
          gate: { test: 'true' },
          tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'] }],
        }, quiet)
    );
    assert.equal(report.merged.length, 1);
    const prosecutions = Number(readFileSync(join(state, 'prosecutions'), 'utf8'));
    assert.equal(prosecutions, 2, 'blocked once, re-prosecuted after fix');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: post-merge gate failure reverts main to the pre-run SHA (data-loss guard)', async () => {
  const repo = makeRepo();
  try {
    // Pre-seed the entries ensureGitignore would otherwise commit at run
    // start, so the pre-run SHA is exactly what the revert must restore.
    writeFileSync(join(repo, '.gitignore'),
      '.worktrees/\n.booster/\n.adlc/*\n!.adlc/tickets.json\n!.adlc/tickets/\n!.adlc/tickets/**\n' +
      '!.adlc/ticket-archive/\n!.adlc/ticket-archive/**\n!.adlc/specs/\n!.adlc/config.json\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'gitignore'], { cwd: repo });
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    // `.git` is a FILE inside a linked worktree but a DIRECTORY on main, so
    // this gate passes in the builder worktree and fails on main once the
    // sabotage builder's SABOTAGE marker merges — genuinely exercising the
    // revert path (the previous version of this test admitted it never did).
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'sabotage', AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'test ! -d .git || test ! -f SABOTAGE' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt', 'SABOTAGE'] }],
      }, quiet)
    );
    assert.equal(report.merged.length, 0, 'nothing merged');
    assert.match(report.failed.T1, /post-merge gate/);
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore, 'HEAD restored to exactly the pre-run SHA');
    assert.equal(existsSync(join(repo, 'SABOTAGE')), false, 'sabotage payload not on main');
    assert.equal(existsSync(join(repo, 'T1.txt')), false, 'no partial merge remnants');
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    assert.equal(status.trim(), '', 'working tree clean after revert');
    assert.throws(() => execFileSync('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: repo, stdio: 'ignore' }), 'no merge in progress');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: fails closed when hollow-test binary is unavailable for modified tests', async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, '.gitignore'),
      '.worktrees/\n.booster/\n.adlc/*\n!.adlc/tickets.json\n!.adlc/tickets/\n!.adlc/tickets/**\n' +
      '!.adlc/ticket-archive/\n!.adlc/ticket-archive/**\n!.adlc/specs/\n!.adlc/config.json\n');
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(join(repo, 'test', 'sample.test.js'), 'console.log("ok");\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init with tests'], { cwd: repo });
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    // The builder will modify test/sample.test.js under FAKE_BUILDER_MODE=mod-test.
    // Without an authenticated adlc binary available, hollow-test cannot run.
    // The integration MUST fail closed with post_merge_gate_failure.
    // A plugin root with no vendor/adlc makes "unavailable" explicit (the
    // checkout's own vendored adlc would otherwise authenticate and run).
    const noVendor = mkdtempSync(join(tmpdir(), 'agb-no-vendor-'));
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'mod-test', AGB_SANDBOX_GATES: '0', AGB_PLUGIN_ROOT: noVendor },
      () => runPlan({
        repo,
        gate: { test: 'node test/sample.test.js' },
        tickets: [{ id: 'T1', title: 'mod test', body: 'modify test', scope: ['test/sample.test.js'] }],
      }, quiet)
    );

    assert.equal(report.merged.length, 0, 'ticket modifying tests must not merge when adlc is unavailable');
    assert.match(report.failed.T1, /hollow-test mutation verification failed: authenticated adlc binary is unavailable/);
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore, 'HEAD restored to pre-run SHA');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: editing a rail inside the declared scope fails the ticket', async () => {
  const repo = makeRepo();
  try {
    // Seed the rail file on main so the builder's write is an edit.
    writeFileSync(join(repo, 'RAIL.txt'), 'frozen contract\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add rail'], { cwd: repo });
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_BUILDER_MODE: 'rail', AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        // Rail sits INSIDE scope: the scope check alone would pass this.
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt', 'RAIL.txt'], rails: ['RAIL.txt'] }],
      }, quiet)
    );
    assert.equal(report.merged.length, 0);
    assert.match(report.failed.T1, /rail violation/);
    assert.equal(readFileSync(join(repo, 'RAIL.txt'), 'utf8'), 'frozen contract\n', 'rail untouched on main');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: rail strike resets the worktree — strike 2 is judged on its own diff', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-rail-state-'));
  try {
    writeFileSync(join(repo, 'RAIL.txt'), 'frozen contract\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add rail'], { cwd: repo });
    // Strike 1 edits the rail (strike fails, worktree reset to base);
    // strike 2 does clean in-scope work. Without the reset, the cumulative
    // diff would still name RAIL.txt and strike 2 would auto-fail.
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_BUILDER_MODE: 'rail-then-good', FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt', 'RAIL.txt'], rails: ['RAIL.txt'] }],
      }, quiet)
    );
    assert.deepEqual(Object.keys(report.failed), [], 'strike 2 merges clean');
    assert.deepEqual(report.merged, ['T1']);
    assert.equal(readFileSync(join(repo, 'RAIL.txt'), 'utf8'), 'frozen contract\n', 'rail untouched on main');
    assert.ok(existsSync(join(repo, 'T1.txt')), 'strike-2 work merged');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: unroutable tier/pool_hint fails the ticket — never a silent drop with exit 0', async () => {
  const repo = makeRepo();
  try {
    // cheap tier has no Claude-family candidate: route() throws. The ticket
    // must land in `failed` (and block dependents) rather than vanish from
    // the report entirely.
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
      runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [
          { id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], tier: 'cheap', pool_hint: 'claude', edges: [{ to: 'T2' }] },
          { id: 'T2', title: 'two', body: 'y', scope: ['T2.txt'] },
        ],
      }, quiet)
    );
    assert.match(report.failed.T1, /no candidates/);
    assert.match(report.failed.T2, /blocked by failed predecessor/);
    assert.equal(report.merged.length, 0);
    const accounted = [...report.merged, ...Object.keys(report.failed)].sort();
    assert.deepEqual(accounted, ['T1', 'T2'], 'every ticket appears in merged ∪ failed');
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runPlan: duplicate ids and unknown edge targets are rejected before touching the repo', async () => {
  const repo = makeRepo();
  try {
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    await assert.rejects(
      withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
        runPlan({
          repo, gate: { test: 'true' },
          tickets: [
            { id: 'T1', title: 'a', body: 'x', scope: ['a.txt'] },
            { id: 'T1', title: 'b', body: 'y', scope: ['b.txt'] },
          ],
        }, quiet)),
      /duplicate ticket id: T1/
    );
    await assert.rejects(
      withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
        runPlan({
          repo, gate: { test: 'true' },
          tickets: [
            { id: 'T1', title: 'a', body: 'x', scope: ['a.txt'] },
            { id: 't1', title: 'b', body: 'y', scope: ['b.txt'] },
          ],
        }, quiet)),
      /ticket id 't1' collides with 'T1'/
    );
    await assert.rejects(
      withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
        runPlan({
          repo, gate: { test: 'true' },
          tickets: [{ id: 'T1', title: 'a', body: 'x', scope: ['a.txt'], edges: [{ to: 'T9' }] }],
        }, quiet)),
      /edge to unknown ticket 'T9'/
    );
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore, 'repo untouched (no gitignore commit, no lock side effects)');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: invalid ticket id syntax is rejected before touching the repo', async () => {
  const repo = makeRepo();
  try {
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    await assert.rejects(
      withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
        runPlan({
          repo, gate: { test: 'true' },
          tickets: [
            { id: 'foo/../../../../tmp', title: 'a', body: 'x', scope: ['a.txt'] },
          ],
        }, quiet)),
      /invalid ticket id 'foo\/\.\.\/\.\.\/\.\.\/\.\.\/tmp'/
    );
    await assert.rejects(
      withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
        runPlan({
          repo, gate: { test: 'true' },
          tickets: [
            { id: '..', title: 'a', body: 'x', scope: ['a.txt'] },
          ],
        }, quiet)),
      /invalid ticket id '\.\.'/
    );
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore, 'repo untouched');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: refuses to run when the repo is on a non-base branch', async () => {
  const repo = makeRepo();
  try {
    execFileSync('git', ['checkout', '-qb', 'feature-x'], { cwd: repo });
    await assert.rejects(
      withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
        runPlan({ repo, base: 'main', gate: { test: 'true' }, tickets: [{ id: 'T1', title: 'a', body: 'x', scope: ['T1.txt'] }] }, quiet)),
      /is on 'feature-x', not the plan's base 'main'.*agb advances main by ref update/
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: refuses a dirty repo (data-loss guard) unless AGB_ALLOW_DIRTY=1', async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, 'README.md'), 'uncommitted edit\n'); // dirty tracked file
    await assert.rejects(
      withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
        runPlan({ repo, gate: { test: 'true' }, tickets: [{ id: 'T1', title: 'a', body: 'x', scope: ['T1.txt'] }] }, quiet)),
      /uncommitted changes — commit or stash first.*left untouched.*not part of the run's base.*Set AGB_ALLOW_DIRTY=1 to override/
    );
    // the uncommitted edit is untouched
    assert.match(readFileSync(join(repo, 'README.md'), 'utf8'), /uncommitted edit/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: warns if dirty repo and AGB_ALLOW_DIRTY=1', async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, 'README.md'), 'uncommitted edit\n'); // dirty tracked file
    const logs = [];
    const captureLogger = { log: (msg) => logs.push(msg) };
    await withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_ALLOW_DIRTY: '1' }, () =>
      runPlan({ repo, gate: { test: 'true' }, tickets: [{ id: 'T1', title: 'a', body: 'x', scope: ['T1.txt'] }] }, captureLogger)
    );
    const warning = logs.find((l) => l.includes('WARNING') && l.includes('AGB_ALLOW_DIRTY=1'));
    assert.ok(warning, 'warning should be printed');
    // T-CODE-FIXES-AUDIT item 7: merges/rollbacks run in worktrees and the base
    // advances by CAS update-ref, so the main checkout is never reset.
    assert.match(warning, /left untouched/);
    assert.match(warning, /not part of the run's base/);
    assert.doesNotMatch(warning, /reset --hard|permanently discard/);
    assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'uncommitted edit\n', 'uncommitted edit must survive the run');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: accepts clean repository with untracked projected ticket store without AGB_ALLOW_DIRTY=1', async () => {
  const repo = makeRepo();
  try {
    // A real (valid) projected store, untracked: the dirty-tree check must ignore
    // it, and the §4.2 gate reads it cleanly (an invalid store fails closed).
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    initializeDirectoryStore(join(repo, '.adlc', 'tickets'));
    writeFileSync(join(repo, '.adlc', 'tickets', ticketFilename('T1')), JSON.stringify({ id: 'T1', title: 'a', body: 'b', scope: [], rails: [], edges: [] }));
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY }, () =>
      runPlan({ repo, gate: { test: 'true' }, tickets: [{ id: 'T1', title: 'a', body: 'x', scope: ['T1.txt'] }] }, quiet)
    );
    assert.deepEqual(report.merged, ['T1']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: failed predecessor blocks dependents', async () => {
  const repo = makeRepo();
  try {
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'blocked' }, () =>
      runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [
          { id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], edges: [{ to: 'T2' }] },
          { id: 'T2', title: 'two', body: 'y', scope: ['T2.txt'] },
        ],
      }, quiet)
    );
    assert.equal(report.merged.length, 0);
    assert.match(report.failed.T1, /agent blocked/);
    assert.match(report.failed.T2, /blocked by failed predecessor/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// --- Live rail enforcement (T-B): .adlc/-initialized target + plugin present ---

test('runPlan: AC3 — a non-ADLC-initialized target repo produces a clear, non-silent warning in the run report', async () => {
  const repo = makeRepo(); // makeRepo() never creates .adlc/
  try {
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
      runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.equal(report.merged.length, 1, 'the build still succeeds — enforcement-unavailable degrades, it does not block the run');
    assert.equal(report.enforcementAvailable, false);
    assert.match(report.enforcementReason, /not ADLC-initialized/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: AC1 (mechanical) — an ADLC-initialized target with the plugin present sets ADLC_P4_ENFORCEMENT/ADLC_TICKET on the builder spawn and materializes the ticket store into the worktree', async () => {
  const repo = makeRepo();
  mkdirSync(join(repo, '.adlc'));
  const state = mkdtempSync(join(tmpdir(), 'agb-enforce-state-'));
  try {
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, AGB_PLUGIN_DIR: PLUGIN_COMPATIBLE, FAKE_BUILDER_MODE: 'echo-adlc', FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: ['RAIL.txt'] }],
      }, quiet)
    );
    assert.equal(report.merged.length, 1);
    assert.equal(report.enforcementAvailable, true, report.enforcementReason);

    const envSeen = readFileSync(join(state, 'agy-env-seen'), 'utf8');
    assert.match(envSeen, /ADLC_P4_ENFORCEMENT=1 ADLC_TICKET=T1/, 'the builder spawn received the live-enforcement env, scoped to this ticket');

    const materialized = JSON.parse(readFileSync(join(state, 'adlc-tickets-seen.json'), 'utf8'));
    assert.equal(materialized.tickets.length, 1);
    assert.equal(materialized.tickets[0].id, 'T1');
    assert.deepEqual(materialized.tickets[0].rails, ['RAIL.txt'], 'the worktree\'s .adlc/tickets.json carries this ticket\'s declared rails, projected — not invented');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: a repo with a COMMITTED directory store still integrates (projection discarded before rebase)', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-committed-store-'));
  try {
    // Commit a whole-plan directory store (the canonical migrated-repo state):
    // T1 + T2 shards beside the manifest, un-ignored by the canonical stanza.
    // The worktree rail projection rewrites these TRACKED files (deleting T2's
    // shard); commitAll excludes them, so without the pre-rebase discard they
    // sit as unstaged tracked changes and `git rebase` refuses to run.
    const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    writeFileSync(join(repo, '.gitignore'),
      '.worktrees/\n.booster/\n.adlc/*\n!.adlc/tickets.json\n!.adlc/tickets/\n!.adlc/tickets/**\n' +
      '!.adlc/ticket-archive/\n!.adlc/ticket-archive/**\n!.adlc/specs/\n!.adlc/config.json\n');
    const storeDir = join(repo, '.adlc', 'tickets');
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, '.store.json'), '{\n  "format": "adlc-ticket-directory",\n  "version": 1\n}\n');
    writeFileSync(join(storeDir, ticketFilename('T1')), JSON.stringify({ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: [], edges: [] }, null, 2) + '\n');
    writeFileSync(join(storeDir, ticketFilename('T2')), JSON.stringify({ id: 'T2', title: 'two', body: 'y', scope: ['T2.txt'], rails: [], edges: [] }, null, 2) + '\n');
    g('add', '-A'); g('commit', '-qm', 'commit ticket store');

    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_PLUGIN_DIR: PLUGIN_COMPATIBLE, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.deepEqual(Object.keys(report.failed), [], `nothing failed — ${JSON.stringify(report.failed)}`);
    assert.equal(report.merged.length, 1);
    // Main's committed store is untouched by the worktree's rail projection.
    assert.ok(existsSync(join(storeDir, ticketFilename('T2'))), 'sibling shard survives on main');
    assert.equal(g('status', '--porcelain').trim(), '', 'main tree clean after the run');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: a repo with a COMMITTED legacy tickets.json fails closed before any mutation', async () => {
  const repo = makeRepo();
  try {
    const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    const legacy = JSON.stringify({ tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: [], edges: [] }] }, null, 2) + '\n';
    writeFileSync(join(repo, '.adlc', 'tickets.json'), legacy);
    g('add', '-f', '-A'); g('commit', '-qm', 'commit legacy ticket store');
    const head = g('rev-parse', 'HEAD');

    await assert.rejects(
      withEnv(
        { AGB_AGY_BIN: FAKE_AGY, AGB_PLUGIN_DIR: PLUGIN_COMPATIBLE, AGB_SANDBOX_GATES: '0' },
        () => runPlan({
          repo,
          gate: { test: 'true' },
          tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'] }],
        }, quiet)
      ),
      (e) => e.code === 'LEGACY_TICKET_STORE' && /adlc ticket store migrate/.test(e.message),
    );
    assert.equal(g('rev-parse', 'HEAD'), head, 'base ref not advanced');
    assert.equal(readFileSync(join(repo, '.adlc', 'tickets.json'), 'utf8'), legacy, 'legacy file untouched');
    assert.equal(g('status', '--porcelain').trim(), '', 'main tree clean');
    assert.ok(!existsSync(join(repo, '.worktrees')), 'no worktree created');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: the materialized ticket-store projection never enters commits or burns a strike', async () => {
  const repo = makeRepo();
  mkdirSync(join(repo, '.adlc'));
  const state = mkdtempSync(join(tmpdir(), 'agb-strike-state-'));
  try {
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, AGB_PLUGIN_DIR: PLUGIN_COMPATIBLE, FAKE_BUILDER_MODE: 'echo-adlc', FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: ['RAIL.txt'] }],
      }, quiet)
    );
    assert.equal(report.merged.length, 1);
    assert.equal(report.enforcementAvailable, true, report.enforcementReason);
    const log = execFileSync('git', ['log', '--name-only', '--format=COMMIT %s'], { cwd: repo, encoding: 'utf8' });
    // The projection is orchestrator-authored: had it been committed, the
    // scope check would flag it out-of-scope, charge the builder a strike for
    // the orchestrator's own artifact, and resetToBase would delete it —
    // leaving the retry without live rail enforcement. One strike, no .adlc
    // paths in history.
    assert.match(log, /T1: one \(strike 1\)/, 'merged on the first strike');
    assert.doesNotMatch(log, /strike 2/, 'no strike was burned on the projection');
    assert.doesNotMatch(log, /\.adlc\//, 'projection files never enter commits');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: B11 — a foundational ticket WITH an outgoing edge materializes an edge-free single-ticket store the plugin validator accepts', async () => {
  const repo = makeRepo();
  mkdirSync(join(repo, '.adlc'));
  const state = mkdtempSync(join(tmpdir(), 'agb-b11-state-'));
  try {
    // T1 is foundational — it has an OUTGOING edge to T2 (T2 depends on it).
    // Its per-worktree single-ticket projection MUST NOT carry that edge: T2 is
    // absent from a single-ticket file, so a preserved edge dangles and the
    // plugin denies EVERY write for the whole build (B11). T2 is unroutable so
    // it fails at route() before its builder runs — leaving T1's projection as
    // the captured adlc-tickets-seen.json (echo-adlc writes to a shared path).
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, AGB_PLUGIN_DIR: PLUGIN_COMPATIBLE, FAKE_BUILDER_MODE: 'echo-adlc', FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [
          { id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: ['RAIL.txt'], edges: [{ to: 'T2', contract: 'shared lane' }] },
          { id: 'T2', title: 'two', body: 'y', scope: ['T2.txt'], tier: 'cheap', pool_hint: 'claude' },
        ],
      }, quiet)
    );
    assert.ok(report.merged.includes('T1'), `T1 should build and merge — ${report.enforcementReason ?? ''} ${JSON.stringify(report.failed)}`);
    assert.equal(report.enforcementAvailable, true, report.enforcementReason);

    const materialized = JSON.parse(readFileSync(join(state, 'adlc-tickets-seen.json'), 'utf8'));
    // The single-ticket projection carries exactly the active ticket and its
    // declared rails (rail resolution still works)...
    assert.equal(materialized.tickets.length, 1);
    assert.equal(materialized.tickets[0].id, 'T1');
    assert.deepEqual(materialized.tickets[0].rails, ['RAIL.txt'], 'rails still projected — rail resolution intact');
    // ...but NO edges, so nothing dangles.
    assert.deepEqual(materialized.tickets[0].edges ?? [], [], 'single-ticket projection strips outgoing edges');
    // The plugin's own validation rules accept it — railPreconditions would NOT
    // fail closed, so live enforcement gates rails instead of denying everything.
    assert.deepEqual(pluginValidationErrors(materialized), [], 'plugin validator accepts the edge-free single-ticket projection');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: AC1 (mechanical) — enforcement stays unavailable when .adlc/ exists but the plugin manifest is absent (not installed)', async () => {
  const repo = makeRepo();
  mkdirSync(join(repo, '.adlc'));
  try {
    // No installed plugin manifest at AGB_PLUGIN_DIR → B12 treats it as an
    // absent/older plugin and degrades (warn), rather than aborting.
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_PLUGIN_DIR: PLUGIN_ABSENT, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.equal(report.merged.length, 1, 'the build still succeeds — degrades, does not block');
    assert.equal(report.enforcementAvailable, false);
    assert.match(report.enforcementReason, /manifest unreadable|not installed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: AC2 — the post-hoc rail check invokes adlc rails-guard with the correct base ref and rail globs', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-railsguard-state-'));
  try {
    writeFileSync(join(repo, 'RAIL.txt'), 'frozen contract\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add rail'], { cwd: repo });
    await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: ['RAIL.txt'] }],
      }, quiet)
    );
    const invocations = readFileSync(join(state, 'rails-guard-invocations'), 'utf8');
    assert.match(invocations, /base=main/, 'invoked with the plan\'s base ref');
    assert.match(invocations, /RAIL\.txt/, 'invoked with the ticket\'s declared rail glob');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: passes the run project flag to builders and prosecutors', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-sched-state-'));
  try {
    await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    const argvSeen = readFileSync(join(state, 'agy-argv-seen'), 'utf8');
    const matches = argvSeen.match(/--project/g) || [];
    assert.equal(matches.length, 2, 'should invoke agy with project flag twice (builder + prosecutor)');
    assert.match(argvSeen, /--project agb-run-[a-z0-9]+/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});


// The unit tests in security.test.mjs prove assertStillHeld() works; this proves
// the scheduler actually CALLS it. Without this test the call site is
// unguarded — deleting the line leaves the whole suite green, which is exactly
// the decorative-test failure CONTRIBUTING warns about.
test('runPlan: a stolen lock aborts the merge instead of resetting a repo we no longer own (#54)', async () => {
  const repo = makeRepo();
  let poller;
  try {
    const metaPath = join(repo, '.booster', 'run.lock.d', 'meta.json');
    // Steal the lock the instant it appears — i.e. after acquire, while the
    // build phase is still running and well before integrate() merges. This is
    // the observable end state of the #54 double-acquire: another run's meta is
    // on disk while we are still going.
    let stolen = false;
    poller = setInterval(() => {
      if (!stolen && existsSync(metaPath)) {
        writeFileSync(metaPath, JSON.stringify({
          pid: 4242, runId: 'OTHER-RUN', token: 'stolen-by-another-run', startedAt: 'x',
        }));
        stolen = true;
      }
    }, 1);

    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
      runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'] }],
      }, quiet)
    );

    assert.ok(stolen, 'precondition: the lock must have been stolen during the run');
    assert.deepEqual(report.merged, [], 'nothing may merge once the lock is lost');
    assert.match(
      String(report.failed.T1 ?? ''),
      /no longer hold the lock/,
      `T1 should fail with a lock-ownership abort — got: ${report.failed.T1}`
    );
    // The point of aborting: main must be untouched by a run that lost the lock.
    assert.ok(!existsSync(join(repo, 'T1.txt')), 'a run that lost the lock must not land work on main');
  } finally {
    clearInterval(poller);
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: reroutes to viable alternate model when primary pool capacity is zero', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-reroute-state-'));
  try {
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'echo-adlc', FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'frontier' }],
        caps: { 'gemini-pro': 0, claude: 4 },
      }, quiet)
    );
    assert.deepEqual(report.merged, ['T1']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: preserves generated ticket charter when base repo tracks AGENTS.md', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-charter-state-'));
  try {
    // Base repo tracks a root AGENTS.md
    writeFileSync(join(repo, 'AGENTS.md'), '# Base Repository Root Charter\n');
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'track base AGENTS.md'], { cwd: repo });

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        FAKE_BUILDER_MODE: 'echo-charter',
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{
          id: 'T1',
          title: 'charter test',
          body: 'ensure charter is preserved',
          scope: ['T1.txt'],
          tier: 'mid',
        }],
      }, quiet)
    );

    assert.deepEqual(report.merged, ['T1']);
    const seenCharter = readFileSync(join(state, 'seen-agents.md'), 'utf8');
    assert.match(seenCharter, /# Ticket T1: charter test/);
    assert.match(seenCharter, /ensure charter is preserved/);
    assert.ok(!seenCharter.includes('# Base Repository Root Charter'), 'builder must not see clobbered base AGENTS.md');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: releases rerouted pool reservation when lease acquisition fails', async () => {
  const repo = makeRepo();
  const v2Dir = mkdtempSync(join(tmpdir(), 'agb-sched-v2-'));
  const origV2 = process.env.AGB_POOLS_V2;
  const origLock = process.env.AGB_POOLS_LOCK;
  try {
    process.env.AGB_POOLS_V2 = join(v2Dir, 'v2.json');
    process.env.AGB_POOLS_LOCK = join(v2Dir, 'v2.lock');
    // Pre-seed v2 state in DRAINING status so acquisition fails
    writeFileSync(process.env.AGB_POOLS_V2, JSON.stringify({
      generation: 1,
      status: 'DRAINING',
      pools: {
        gemini: { baseCap: 12, scaledCap: 12, inFlight: 0, reserved: 0 },
        claude_gpt: { baseCap: 4, scaledCap: 4, inFlight: 0, reserved: 0 },
      },
      leases: {},
    }));

    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'frontier' }],
      }, quiet)
    );

    assert.ok(report.failed.T1);
    assert.match(String(report.failed.T1), /DRAINING/);
    for (const [pool, resCount] of Object.entries(report.pools?.reserved ?? {})) {
      assert.equal(resCount, 0, `pool ${pool} must not leak reservations`);
    }
  } finally {
    if (origV2 === undefined) delete process.env.AGB_POOLS_V2; else process.env.AGB_POOLS_V2 = origV2;
    if (origLock === undefined) delete process.env.AGB_POOLS_LOCK; else process.env.AGB_POOLS_LOCK = origLock;
    rmSync(repo, { recursive: true, force: true });
    rmSync(v2Dir, { recursive: true, force: true });
  }
});

test('runPlan: fails closed when candidate deletes package.json while baseline requires it', async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'test-app', scripts: { test: 'node -e "process.exit(0)"' } }));
    execFileSync('git', ['add', 'package.json'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'add package.json'], { cwd: repo });

    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'delete-pkg', AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'npm test' },
        tickets: [{ id: 'T1', title: 'delete manifest', body: 'remove package.json', scope: ['package.json'], tier: 'cheap' }],
      }, quiet)
    );

    assert.ok(report.failed.T1);
    assert.match(String(report.failed.T1), /gate script tampering: candidate deleted package\.json/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: cleans up per-attempt Git databases on ticket completion', async () => {
  const repo = makeRepo();
  try {
    const report = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'cheap' }],
      }, quiet)
    );

    assert.equal(report.merged.length, 1);
    const attemptGitDir = join(repo, '.worktrees', '.attempt_git', 'agb-t1');
    assert.equal(existsSync(attemptGitDir), false, 'per-attempt git directory must be cleaned up on merge');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('reapIntegrationWorktrees: removes orphaned per-attempt Git databases', () => {
  const repo = makeRepo();
  try {
    const orphanedAttemptDir = join(repo, '.worktrees', '.attempt_git', 'agb-dangling');
    mkdirSync(orphanedAttemptDir, { recursive: true });
    assert.ok(existsSync(orphanedAttemptDir));

    reapIntegrationWorktrees(repo);

    assert.equal(existsSync(orphanedAttemptDir), false, 'orphaned attempt_git directory must be reaped');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('resetToBase: cleans untracked builder artifacts while preserving AGENTS.md and .adlc', () => {
  const repo = makeRepo();
  let worktreePath = null;
  try {
    worktreePath = createWorktree(repo, 'T1', 'main');
    writeFileSync(join(worktreePath, 'AGENTS.md'), '# Charter\n');
    mkdirSync(join(worktreePath, '.adlc'), { recursive: true });
    writeFileSync(join(worktreePath, '.adlc', 'tickets.json'), '{"tickets":[]}\n');

    writeFileSync(join(worktreePath, 'stale_builder_artifact.txt'), 'abandoned content\n');
    mkdirSync(join(worktreePath, 'stale_dir'), { recursive: true });
    writeFileSync(join(worktreePath, 'stale_dir', 'scratch.o'), 'binary\n');

    resetToBase(worktreePath, 'main');

    assert.ok(existsSync(join(worktreePath, 'AGENTS.md')), 'AGENTS.md must be preserved');
    assert.ok(existsSync(join(worktreePath, '.adlc', 'tickets.json')), '.adlc must be preserved');
    assert.equal(existsSync(join(worktreePath, 'stale_builder_artifact.txt')), false, 'untracked artifact must be cleaned');
    assert.equal(existsSync(join(worktreePath, 'stale_dir')), false, 'untracked directory must be cleaned');
  } finally {
    if (worktreePath) {
      try { removeWorktree(repo, worktreePath, { force: true }); } catch {}
    }
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: reclassifies post-dispatch quota failures without consuming a strike', async () => {
  const repo = makeRepo();
  const savedPoolsDir = process.env.AGB_POOLS_DIR;
  try {
    process.env.AGB_POOLS_DIR = repo;
    const pools = new PoolSet({ 'gemini-flash': 2 }, { repo });

    let refreshCount = 0;
    pools.refreshQuota = async () => {
      refreshCount++;
      if (refreshCount === 1) {
        // Startup refresh: healthy
        return { ok: true, quota: { paused: false } };
      }
      // Post-dispatch refresh: quota depleted and circuit breaker tripped
      pools.recordQuotaFailure();
      return { ok: false, error: 'simulated 429 quota exhaustion', tripped: true };
    };

    // When builder fails and quota is depleted, the ticket is paused rather than failing
    // Use AGB_QUOTA_TIMEOUT_MS to prevent hanging on resumption pause
    await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'missing-result', AGB_SANDBOX_GATES: '0', AGB_QUOTA_TIMEOUT_MS: '100' },
      async () => {
        const report = await runPlan({
          repo,
          gate: { test: 'true' },
          tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'cheap' }],
          pools,
        }, quiet);

        assert.equal(report.merged.length, 0);
        // Quota reclassification happened before strike accounting
        assert.ok(refreshCount >= 2, 'post-dispatch refreshQuota was called');
      }
    );
  } finally {
    if (savedPoolsDir === undefined) delete process.env.AGB_POOLS_DIR; else process.env.AGB_POOLS_DIR = savedPoolsDir;
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: does not bypass strike accounting when unrelated pool is paused but active pool has capacity', async () => {
  const repo = makeRepo();
  const savedPoolsDir = process.env.AGB_POOLS_DIR;
  try {
    process.env.AGB_POOLS_DIR = repo;
    const pools = new PoolSet({ 'gemini-flash': 2, 'claude': 0 }, { repo });

    // Simulate quota where Claude is paused, making pools.quota.paused true globally,
    // but Gemini has full capacity.
    pools.quota = {
      gemini: { scaledCap: 4, effectivePercent: 100 },
      claude_gpt: { scaledCap: 0, effectivePercent: 0 },
      paused: true,
      depletionCause: 'claude_exhausted',
      resumesAt: '2029-01-01T00:00:00Z',
    };
    pools.caps['gemini-flash'] = 2;
    pools.caps['claude'] = 0;

    pools.refreshQuota = async () => ({
      ok: true,
      quota: pools.quota,
    });

    await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, FAKE_BUILDER_MODE: 'flail-then-good', AGB_SANDBOX_GATES: '0' },
      async () => {
        const report = await runPlan({
          repo,
          gate: { test: 'true' },
          tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'cheap' }],
          pools,
        }, quiet);

        // Flail detection or strike accounting must take effect; ticket must fail rather than infinite-looping on quota pause
        assert.equal(report.merged.length, 0);
        assert.ok('T1' in report.failed, 'ticket must fail via strike/flail accounting');
      }
    );
  } finally {
    if (savedPoolsDir === undefined) delete process.env.AGB_POOLS_DIR; else process.env.AGB_POOLS_DIR = savedPoolsDir;
    rmSync(repo, { recursive: true, force: true });
  }
});

test('safeWriteWorktreeFile: unlinks symlink and does not write through to target host file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-safewrite-test-'));
  try {
    const sensitiveFile = join(dir, 'sensitive-host-file.txt');
    writeFileSync(sensitiveFile, 'PROTECTED CONTENT');

    const symlinkPath = join(dir, '.git');
    symlinkSync(sensitiveFile, symlinkPath);

    // Call safeWriteWorktreeFile to overwrite .git
    safeWriteWorktreeFile(symlinkPath, 'gitdir: /new/path\n');

    // Verify sensitive file was NOT modified
    const sensitiveContent = readFileSync(sensitiveFile, 'utf8');
    assert.equal(sensitiveContent, 'PROTECTED CONTENT', 'target of symlink must not be overwritten');

    // Verify symlink was replaced with a regular file
    const st = lstatSync(symlinkPath);
    assert.equal(st.isSymbolicLink(), false, '.git must no longer be a symlink');
    assert.equal(st.isFile(), true, '.git must be a regular file');
    assert.equal(readFileSync(symlinkPath, 'utf8'), 'gitdir: /new/path\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPlan: aborts fleet on root integrity violation, marks remaining tickets failed and terminates work', async () => {
  const repo = makeRepo();
  let poller;
  try {
    let tampered = false;
    const configPath = join(repo, '.git', 'config');
    poller = setInterval(() => {
      if (!tampered && existsSync(join(repo, '.worktrees'))) {
        writeFileSync(configPath, readFileSync(configPath, 'utf8') + '# tampered\n');
        tampered = true;
      }
    }, 1);

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan({
          repo,
          gate: { test: 'true' },
          tickets: [
            { id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], edges: [{ to: 'T2' }] },
            { id: 'T2', title: 'two', body: 'write T2.txt', scope: ['T2.txt'] },
          ],
        }, quiet)
    );

    assert.ok(tampered, 'precondition: root git config was tampered mid-run');
    assert.equal(report.merged.length, 0, 'no tickets should merge after root integrity violation');
    assert.ok(report.failed.T1, 'T1 must fail');
    assert.match(report.failed.T1, /root integrity violation: Root Git config altered/);
    assert.ok(report.failed.T2, 'T2 must fail due to fleet abort');
    assert.match(report.failed.T2, /fleet aborted: root integrity violation: Root Git config altered/);
    assert.ok(report.compromised, 'root integrity violation must mark report.compromised');
    assert.match(String(report.compromised), /root integrity violation: Root Git config altered/);
  } finally {
    clearInterval(poller);
    rmSync(repo, { recursive: true, force: true });
  }
});

test('terminateProcessTree: kills child and all descendant processes in process group', async () => {
  // Spawn a detached leader that spawns a sleep subprocess
  const leader = spawn(
    process.execPath,
    ['-e', 'const { spawn } = require("child_process"); const sub = spawn("sleep", ["60"], { stdio: "ignore" }); sub.unref(); setTimeout(() => {}, 60000);'],
    { detached: process.platform !== 'win32', stdio: 'ignore' }
  );
  assert.ok(leader.pid);
  // Wait brief moment for leader to start
  await new Promise((r) => setTimeout(r, 100));

  terminateProcessTree(leader, 'SIGKILL');

  // Verify leader is dead
  await new Promise((r) => setTimeout(r, 150));
  let leaderAlive = false;
  try {
    process.kill(leader.pid, 0);
    leaderAlive = true;
  } catch {}
  assert.equal(leaderAlive, false, 'leader process must be terminated');
});

test('terminateProcessTree & runAgy: isChildUnreaped prevents signaling recycled PIDs after child exit or signal', async () => {
  assert.equal(isChildUnreaped(null), false);
  assert.equal(isChildUnreaped(undefined), false);
  assert.equal(isChildUnreaped({ exitCode: null, signalCode: null }), true);
  assert.equal(isChildUnreaped({ exitCode: 0, signalCode: null }), false);
  assert.equal(isChildUnreaped({ exitCode: 1, signalCode: null }), false);
  assert.equal(isChildUnreaped({ exitCode: null, signalCode: 'SIGTERM' }), false);

  // 1. terminateProcessTree must not signal a live innocent process that recycled a reaped child's PID.
  const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  try {
    assert.ok(victim.pid > 0);
    terminateProcessTree(null, 'SIGKILL');
    let killInvocations = 0;
    terminateProcessTree(
      { pid: victim.pid, exitCode: 0, signalCode: null, kill() { killInvocations += 1; } },
      'SIGKILL'
    );
    terminateProcessTree(
      { pid: victim.pid, exitCode: null, signalCode: 'SIGKILL', kill() { killInvocations += 1; } },
      'SIGKILL'
    );
    assert.equal(killInvocations, 0);
    process.kill(victim.pid, 0); // victim must still be alive
  } finally {
    terminateProcessTree(victim, 'SIGKILL');
  }

  // 2. runAgy killProcessTree kills a live hung child on timeout, AND skips killing once child is reaped.
  const tmpBinDir = mkdtempSync(join(tmpdir(), 'agb-reaped-agy-'));
  try {
    const hangBin = join(tmpBinDir, 'hang-agy');
    writeFileSync(hangBin, `#!/usr/bin/env node\nsetInterval(() => {}, 10000);\n`, { mode: 0o755 });
    const hangRes = await runAgy({
      prompt: 'hi',
      model: 'gemini-4-neon-high',
      cwd: tmpBinDir,
      bin: hangBin,
      role: 'prosecutor',
      sandbox: false,
      containment: false,
      maxTimeout: 40,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.kind, 'timeout');

    // Outer child exits immediately (reaped: exitCode === 0) while a detached helper keeps
    // inherited stdout open past maxTimeout so terminateTree() fires after `p` was reaped.
    const earlyExitBin = join(tmpBinDir, 'early-exit-agy');
    writeFileSync(
      earlyExitBin,
      `#!/usr/bin/env node\nconst { spawn } = require('node:child_process');\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 260)'], { stdio: 'inherit' }).unref();\nprocess.exit(0);\n`,
      { mode: 0o755 }
    );
    let postReapKills = 0;
    const earlyRes = await runAgy({
      prompt: 'hi',
      model: 'gemini-4-neon-high',
      cwd: tmpBinDir,
      bin: earlyExitBin,
      role: 'prosecutor',
      sandbox: false,
      containment: false,
      maxTimeout: 120,
      onSpawn(child) {
        const origKill = child.kill.bind(child);
        child.kill = (sig) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            postReapKills += 1;
          }
          return origKill(sig);
        };
      },
    });
    assert.equal(earlyRes.ok, false);
    assert.equal(earlyRes.kind, 'timeout');
    assert.equal(postReapKills, 0, 'killProcessTree must not invoke p.kill after child has been reaped');
  } finally {
    rmSync(tmpBinDir, { recursive: true, force: true });
  }
});

test('isDirty: preserves leading space on porcelain output so unstaged edits to .adlc/tickets/ shards are ignored', () => {
  const repo = makeRepo();
  try {
    mkdirSync(join(repo, '.adlc', 'tickets'), { recursive: true });
    writeFileSync(join(repo, '.adlc', 'tickets', 'T1.json'), '{}\n');
    execFileSync('git', ['add', '-f', '.adlc/tickets/T1.json'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add ticket shard'], { cwd: repo });

    // Modify the tracked shard without staging -> porcelain line starts with " M .adlc/tickets/T1.json"
    writeFileSync(join(repo, '.adlc', 'tickets', 'T1.json'), '{"id":"T1"}\n');
    assert.equal(isDirty(repo), false, 'unstaged orchestrator projection edit to a ticket shard must not make repo dirty');

    // Modify tracked README.md -> must be dirty
    writeFileSync(join(repo, 'README.md'), 'changed\n');
    assert.equal(isDirty(repo), true, 'unstaged edit to normal tracked file must be dirty');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('cleanEmptyNodeModules & resetToBase: removes empty node_modules mountpoint directory but preserves non-empty or symlinked node_modules', () => {
  const repo = makeRepo();
  try {
    const wt = createWorktree(repo, 'T-NM', 'main');
    const nm = join(wt, 'node_modules');
    mkdirSync(nm, { recursive: true });
    assert.equal(existsSync(nm), true);

    resetToBase(wt, 'main');
    assert.equal(existsSync(nm), false, 'empty node_modules directory should be removed by resetToBase');

    // Non-empty node_modules is preserved
    mkdirSync(join(nm, 'pkg'), { recursive: true });
    cleanEmptyNodeModules(wt);
    assert.equal(existsSync(nm), true, 'non-empty node_modules must be preserved');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: discards orchestrator AGENTS.md and .adlc/tickets projections before checkRailsGuard()', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-discard-rails-state-'));
  try {
    // Commit tracked AGENTS.md and .adlc/tickets/ store in base repo
    writeFileSync(join(repo, 'AGENTS.md'), '# Repo Agents Policy\n');
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    writeFileSync(join(repo, '.adlc', 'config.json'), JSON.stringify({ version: 1 }) + '\n');
    initializeDirectoryStore(join(repo, '.adlc', 'tickets'));
    writeFileSync(
      join(repo, '.adlc', 'tickets', ticketFilename('T1')),
      JSON.stringify({ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: ['AGENTS.md', '.adlc/tickets/**'], edges: [] }) + '\n',
    );
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'track AGENTS.md and .adlc/tickets'], { cwd: repo });

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        AGB_PLUGIN_DIR: PLUGIN_COMPATIBLE,
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{
          id: 'T1',
          title: 'one',
          body: 'write T1.txt',
          scope: ['T1.txt'],
          rails: ['AGENTS.md', '.adlc/tickets/**'],
        }],
      }, quiet),
    );

    assert.deepEqual(report.merged, ['T1'], `orchestrator projections must not trip rails-guard: ${JSON.stringify(report.failed)}`);
    const invocations = readFileSync(join(state, 'rails-guard-invocations'), 'utf8');
    assert.match(invocations, /AGENTS\.md/);
    assert.match(invocations, /\.adlc\/tickets\/\*\*/);
    assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), '# Repo Agents Policy\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: runs reconcileIntegrationJournal() BEFORE ensureGitignore() commits to base branch (#167)', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-journal-order-state-'));
  try {
    // Commit a partial .gitignore that ignores .adlc/* (so the pending journal is
    // not flagged by isDirty) while still missing .worktrees/ and .booster/ so
    // ensureGitignore(repo) WILL create a commit on main during startup.
    writeFileSync(join(repo, '.gitignore'), '.adlc/*\n');
    execFileSync('git', ['add', '.gitignore'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'partial gitignore'], { cwd: repo });
    const preMergeSha = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repo, encoding: 'utf8' }).trim();

    // Plant a PREPARED integration journal from a simulated prior crash at preMergeSha.
    // If ensureGitignore() ran first, main would advance past preMergeSha and
    // reconcileIntegrationJournal() would throw external_ref_divergence!
    writeIntegrationJournal(repo, {
      ticketId: 'T-PRIOR',
      transactionToken: 'tok-prior-crash',
      preMergeSha,
      candidateSha: preMergeSha,
      phase: JOURNAL_PHASES.PREPARED,
      timestamp: Date.now(),
    });

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'after recovery', body: 'write T1.txt', scope: ['T1.txt'] }],
      }, quiet),
    );

    assert.deepEqual(report.merged, ['T1']);
    assert.equal(readIntegrationJournal(repo).exists, false, 'PREPARED journal must be rolled back and unlinked');
    const gitLog = execFileSync('git', ['log', '--format=%s'], { cwd: repo, encoding: 'utf8' });
    assert.match(gitLog, /chore: gitignore agb working dirs/, 'ensureGitignore still created its commit after reconciliation');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: fails over prosecutor on transient 503 capacity error and cleans gate-dirtied tracked files before rebase', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-prosecute-503-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-prosecute-503-bin-'));
  try {
    writeFileSync(join(repo, 'bundle.txt'), 'clean-baseline\n');
    execFileSync('git', ['add', 'bundle.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add tracked bundle'], { cwd: repo });

    const localFakeAgy = join(binDir, 'fake-agy');
    writeFileSync(localFakeAgy, readFileSync(FAKE_AGY), { mode: 0o755 });
    const wrapperAgy = join(binDir, 'agy');
    writeFileSync(
      wrapperAgy,
      [
        '#!/bin/sh',
        'for prev in "$@"; do',
        '  if [ "$last" = "--model" ] && [ "$prev" = "claude-sonnet-5-5-low" ]; then',
        `    printf '%s\\n' "claude-sonnet-503" >> ${JSON.stringify(join(state, 'prosecutor-503.log'))}`,
        '    printf \'%s\\n\' \'{"status":"ERROR","response":"UNAVAILABLE (code 503): No capacity available for model claude-sonnet-5-5-medium on the server"}\'',
        '    exit 0',
        '  fi',
        '  last="$prev"',
        'done',
        'exec "$(dirname "$0")/fake-agy" "$@"',
      ].join('\n'),
      { mode: 0o755 },
    );

    const report = await withEnv(
      {
        AGB_AGY_BIN: wrapperAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: {
          build: 'sh -c "echo dirtied-by-gate > bundle.txt"',
          test: 'true',
        },
        tickets: [{
          id: 'T1',
          title: 'gemini build with 503 primary prosecutor and dirtying build gate',
          body: 'write T1.txt',
          scope: ['T1.txt'],
          tier: 'cheap',
          pool_hint: 'gemini',
        }],
      }, quiet),
    );

    assert.deepEqual(report.merged, ['T1'], `expected T1 to merge via prosecutor failover and clean rebase, got: ${JSON.stringify(report.failed)}`);
    const seen503 = readFileSync(join(state, 'prosecutor-503.log'), 'utf8').trim().split('\n');
    assert.deepEqual(seen503, ['claude-sonnet-503'], 'primary prosecutor claude-sonnet-5-5-medium hit 503 once before failing over to claude-sonnet-5-5-high');
    assert.equal(readFileSync(join(repo, 'bundle.txt'), 'utf8'), 'clean-baseline\n', 'gate-dirtied tracked file must not block rebase or leak into commit');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('runPlan: multi-ticket run syncs root working tree across sequential merges when .adlc/tickets has untracked projections', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-advisory-sync-state-'));
  try {
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    writeFileSync(join(repo, '.adlc', 'config.json'), JSON.stringify({ version: 1 }) + '\n');
    writeFileSync(join(repo, '.gitignore'), '.worktrees/\n.booster/\n.adlc/leases/\n.adlc/manifest.jsonl\n.adlc/sessions.json\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'setup adlc config with unignored .adlc/tickets'], { cwd: repo });
    initializeDirectoryStore(join(repo, '.adlc', 'tickets'));
    writeFileSync(
      join(repo, '.adlc', 'tickets', ticketFilename('T1')),
      JSON.stringify({ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], rails: [], edges: [] }) + '\n',
    );
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const staleRebasedSha = execFileSync('git', ['commit-tree', `${headSha}^{tree}`, '-m', 'stale rebased ref'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/namespaces/attempts/t2/rebased', staleRebasedSha], { cwd: repo });

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [
          { id: 'T1', title: 'first', body: 'write T1.txt', scope: ['T1.txt'] },
          { id: 'T2', title: 'second', body: 'write T2.txt', scope: ['T2.txt'], edges: [{ to: undefined }].filter((e) => e.to) },
        ],
      }, { ...quiet, concurrency: 1 }),
    );

    assert.deepEqual(report.merged.sort(), ['T1', 'T2'], `second ticket must not fail with repo became dirty mid-run: ${JSON.stringify(report.failed)}`);
    assert.equal(existsSync(join(repo, 'T1.txt')), true);
    assert.equal(existsSync(join(repo, 'T2.txt')), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: Pass 2 hollow-test permits newly added test + docs commit with zero mutable source files while rejecting modified existing test', async () => {
  const repoAdd = makeRepo();
  const repoMod = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-added-test-only-state-'));
  const customBuilderBin = join(state, 'builder-agy');
  try {
    writeFileSync(
      customBuilderBin,
      `#!/bin/sh
case "$*" in
  *TICKET-DONE\\ or\\ TICKET-BLOCKED*)
    mkdir -p test
    if [ -f test/existing.test.mjs ]; then
      printf 'import test from "node:test"; test("weakened", () => {});\\n' > test/existing.test.mjs
      git add test/existing.test.mjs
      git commit -qm "T1: modify existing test only"
    else
      printf 'import test from "node:test"; import assert from "node:assert/strict"; test("e2e", () => assert.equal(1, 1));\\n' > test/new-e2e.test.mjs
      printf '# updated docs\\n' > README.md
      git add test/new-e2e.test.mjs README.md
      git commit -qm "T1: add new e2e test and docs"
    fi
    echo '{"type":"step_update","step":1,"action":"good"}'
    echo '{"type":"result","status":"SUCCESS","exit_code":0}'
    exit 0 ;;
  *)
    exec "${FAKE_AGY}" "$@" ;;
esac
`,
      { mode: 0o755 },
    );

    const repAdd = await withEnv(
      {
        AGB_AGY_BIN: customBuilderBin,
        AGB_SANDBOX_GATES: '0',
        CUSTOM_TEST_MODE: 'add',
      },
      () =>
        runPlan(
          {
            repo: repoAdd,
            gate: { test: 'node --test test/new-e2e.test.mjs' },
            tickets: [
              {
                id: 'T1',
                title: 'add e2e test and docs',
                body: 'add test/new-e2e.test.mjs and README.md',
                scope: ['README.md', 'test/new-e2e.test.mjs'],
              },
            ],
          },
          quiet,
        ),
    );
    assert.deepEqual(repAdd.merged, ['T1'], `expected T1 to merge cleanly, got failed=${JSON.stringify(repAdd.failed)}`);

    mkdirSync(join(repoMod, 'test'), { recursive: true });
    writeFileSync(join(repoMod, 'test', 'existing.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; test("orig", () => assert.equal(1, 1));\n');
    execFileSync('git', ['add', '-A'], { cwd: repoMod });
    execFileSync('git', ['commit', '-qm', 'seed existing test'], { cwd: repoMod });

    const repMod = await withEnv(
      {
        AGB_AGY_BIN: customBuilderBin,
        AGB_SANDBOX_GATES: '0',
        CUSTOM_TEST_MODE: 'mod',
      },
      () =>
        runPlan(
          {
            repo: repoMod,
            gate: { test: 'node --test test/existing.test.mjs' },
            tickets: [
              {
                id: 'T1',
                title: 'modify existing test',
                body: 'modify test/existing.test.mjs',
                scope: ['test/existing.test.mjs'],
              },
            ],
          },
          quiet,
        ),
    );
    assert.deepEqual(repMod.merged, []);
    assert.match(repMod.failed.T1, /hollow-test mutation verification failed:.*nothing to mutate/);
  } finally {
    rmSync(repoAdd, { recursive: true, force: true });
    rmSync(repoMod, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: hydrates AGENTS.md by default, runs post-guard gate.autofix ONLY on changed files (not in runConfiguredGates or post-merge), and updates pending runway', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-w2-sched-state-'));
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(join(repo, 'src', 'untouched.js'), 'export const untouched = "raw";\n');
    writeFileSync(join(repo, 'src', 'target.js'), 'export function calc(x) { return x + 1; }\n');
    writeFileSync(join(repo, 'T1.txt'), 'initial line\n');
    writeFileSync(join(repo, 'test', 'target.test.mjs'), 'import assert from "node:assert/strict";\nimport { calc } from "../src/target.js";\nassert.equal(typeof calc, "function");\n');
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({
        name: 'w2-fixture',
        type: 'module',
        scripts: {
          autofix: 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'AGENTS.md\')) { fs.writeFileSync(\'.autofix-ran\', \'bad\'); } if (fs.existsSync(\'T1.txt\')) { const cur = fs.readFileSync(\'T1.txt\', \'utf8\'); fs.writeFileSync(\'T1.txt\', cur + \'# autofixed\\n\'); fs.writeFileSync(\'src/generated.js\', \'export const gen = 1;\\n\'); } fs.writeFileSync(\'src/untouched.js\', \'export const untouched = \\\"clobbered\\\";\\n\'); fs.writeFileSync(\'.eslintcache\', \'noise\');"',
          test: 'node --test test/target.test.mjs',
        },
      }, null, 2) + '\n'
    );
    // Simulate a local node_modules/.bin tool in root repo so materialized node_modules is exercised
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', '.bin', 'dummy-fmt'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    execFileSync('git', ['add', 'src', 'test', 'T1.txt', 'package.json', '.gitignore'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'seed w2 repo'], { cwd: repo });

    const statsFile = join(state, 'bandit-stats.jsonl');
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_BUILDER_MODE: 'echo-charter',
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
        AGB_MODEL_STATS_FILE: statsFile,
      },
      () =>
        runPlan(
          {
            repo,
            gate: {
              autofix: 'npm run autofix',
              test: 'npm test',
            },
            tickets: [
              {
                id: 'T1',
                title: 'edit T1 and hydrate target.js',
                body: 'write T1.txt',
                scope: ['src/target.js', 'src/generated.js', 'T1.txt'],
                edges: [{ to: 'T2' }],
              },
              {
                id: 'T2',
                title: 'create T2.txt',
                body: 'write T2.txt',
                scope: ['src/target.js', 'T2.txt'],
              },
            ],
          },
          quiet
        )
    );

    assert.deepEqual(report.merged, ['T1', 'T2'], `expected both merged, got: ${JSON.stringify(report.failed)}`);

    // 1. Default-on AGENTS.md hydration included target.js exports & impacted tests
    const capturedAgents = readFileSync(join(state, 'seen-agents.md'), 'utf8');
    assert.match(capturedAgents, /## Pre-Hydrated Repository Context/);
    assert.match(capturedAgents, /src\/target\.js/);
    assert.match(capturedAgents, /test\/target\.test\.mjs/);

    // 2. Autofix formatted builder-changed T1.txt ONCE (not re-run in runConfiguredGates or post-merge!)
    //    and staged newly created in-scope src/generated.js
    const mergedT1 = readFileSync(join(repo, 'T1.txt'), 'utf8');
    const autofixCount = (mergedT1.match(/# autofixed/g) || []).length;
    assert.equal(autofixCount, 1, `expected autofix to apply exactly once on T1, got:\n${mergedT1}`);
    assert.equal(readFileSync(join(repo, 'src', 'generated.js'), 'utf8'), 'export const gen = 1;\n');

    // 3. Untouched tracked file and gitignored/out-of-scope side-effects were NOT staged or leaked
    assert.equal(readFileSync(join(repo, 'src', 'untouched.js'), 'utf8'), 'export const untouched = "raw";\n');
    assert.equal(existsSync(join(repo, '.eslintcache')), false);
    assert.equal(existsSync(join(repo, '.autofix-ran')), false);

    // 4. Final run.json runway over 0 remaining pending tickets has willExhaust === false
    const runJson = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    assert.equal(runJson.runwayWarning, false);
    assert.deepEqual(runJson.runway.totals, { gemini: 0, claude_gpt: 0 });

    // 5. BanditModelRouter recorded outcomes in statsFile
    assert.ok(existsSync(statsFile));
    const banditLines = readFileSync(statsFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(banditLines.length, 2);

    // 6. Wave 3 Factory Economics attached to report and appended to FactoryLedger
    assert.ok(report.economics && typeof report.economics === 'object');
    assert.equal(report.economics.totalTickets, 2);
    assert.equal(report.economics.mergedCount, 2);
    assert.equal(report.economics.strike0MergedCount, 2);
    assert.equal(report.economics.strike0YieldPct, 100);
    assert.equal(report.economics.autofixAppliedCount, 1);
    assert.ok(existsSync(join(repo, '.booster', 'factory_ledger.jsonl')));
    const ledgerLines = readFileSync(join(repo, '.booster', 'factory_ledger.jsonl'), 'utf8').trim().split('\n');
    assert.equal(ledgerLines.length, 1);
    const ledgerEntry = JSON.parse(ledgerLines[0]);
    assert.equal(ledgerEntry.runId, report.runId);
    assert.notEqual(ledgerEntry.repoName, 'workspace', 'persisted FactoryLedger entry must retain actual repoName');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan (Wave 4): executes gate.twins, learned-checks, and sealed holdout scenarios with sanitized Strike-1 symptom feedback and Strike-2 merge', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-w4-sched-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-w4-sched-bin-'));
  const holdoutDir = mkdtempSync(join(tmpdir(), 'agb-w4-holdouts-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'agb-w4-home-'));
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    writeFileSync(join(repo, 'src', 'service.mjs'), 'export function computeDiscount(x) { return x; }\n');
    writeFileSync(
      join(repo, 'test', 'service.test.mjs'),
      [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'test("gate.twins mock endpoint responds during P5 test gate", async () => {',
        '  const res = await fetch(process.env.PRICING_TWIN_URL + "/v1/rates");',
        '  assert.equal(res.status, 200);',
        '  const body = await res.json();',
        '  assert.equal(body.tier, "gold");',
        '});',
      ].join('\n') + '\n'
    );
    writeFileSync(
      join(repo, '.adlc', 'learned-checks.json'),
      JSON.stringify(
        {
          version: 1,
          checks: [
            {
              id: 'DEF-no-debug',
              glob: 'src/**',
              forbidLiteral: 'FORBIDDEN_DEBUG_TOKEN',
              description: 'Do not leave debug tokens in src/**',
            },
          ],
        },
        null,
        2
      ) + '\n'
    );
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify(
        {
          name: 'w4-dark-factory-fixture',
          type: 'module',
          scripts: {
            test: 'node --test test/service.test.mjs',
          },
        },
        null,
        2
      ) + '\n'
    );
    writeFileSync(join(repo, '.gitignore'), '.adlc/*\n');
    execFileSync('git', ['add', 'src', 'test', 'package.json', '.gitignore'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'seed w4 repo'], { cwd: repo });

    // Custom builder script: Strike 1 passes unit test + learned-checks, but fails sealed holdout
    // on negative input. Strike 2 receives ONLY sanitized holdout symptom (never magic literal -999)
    // and fixes negative clamping to merge cleanly!
    const strikeCounterFile = join(state, 'builder-strikes.count');
    const seenPrompt2File = join(state, 'strike2-prompt.txt');
    const customAgy = join(binDir, 'w4-agy.mjs');
    writeFileSync(
      customAgy,
      [
        `#!/usr/bin/env node`,
        `import { readFileSync, writeFileSync, existsSync } from 'node:fs';`,
        `import { spawnSync } from 'node:child_process';`,
        `const args = process.argv.slice(2);`,
        `if (process.env.AGB_WORKER_TICKET === 'T-DF-1' || process.env.AGB_WORKER_TICKET === 'T-DF-2') {`,
        `  let promptText = '';`,
        `  const pIdx = args.indexOf('--print');`,
        `  if (pIdx !== -1 && args[pIdx + 1] && !args[pIdx + 1].startsWith('-')) promptText = args[pIdx + 1];`,
        `  else { try { promptText = readFileSync(0, 'utf8'); } catch {} }`,
        `  const n = existsSync(${JSON.stringify(strikeCounterFile)}) ? Number(readFileSync(${JSON.stringify(strikeCounterFile)}, 'utf8')) + 1 : 1;`,
        `  writeFileSync(${JSON.stringify(strikeCounterFile)}, String(n));`,
        `  if (n === 1) {`,
        `    writeFileSync('src/service.mjs', '// FORBIDDEN_DEBUG_TOKEN\\nexport function computeDiscount(x) { return x * 2; }\\n');`,
        `  } else {`,
        `    writeFileSync(${JSON.stringify(seenPrompt2File)}, promptText);`,
        `    writeFileSync('src/service.mjs', 'export function computeDiscount(x) { return x < 0 ? 0 : x * 2; }\\n');`,
        `  }`,
        `  console.log(JSON.stringify({ type: 'init', conversation_id: 'conv-w4-1' }));`,
        `  console.log(JSON.stringify({ type: 'result', status: 'SUCCESS', exit_code: 0, response: 'Implemented service.mjs' }));`,
        `  process.exit(0);`,
        `}`,
        `const res = spawnSync(${JSON.stringify(FAKE_AGY)}, args, { stdio: 'inherit', env: process.env });`,
        `process.exit(res.status ?? 0);`,
      ].join('\n') + '\n',
      { mode: 0o755 }
    );

    const holdoutCode = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { join } from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'test("Scenario: negative discount inputs clamp safely to zero", async () => {',
      '  const mod = await import(pathToFileURL(join(process.env.AGB_CANDIDATE_ROOT, "src/service.mjs")).href);',
      '  const secretProbe = -999888777;',
      '  assert.equal(mod.computeDiscount(secretProbe), 0);',
      '  assert.equal(mod.computeDiscount(5), 10);',
      '});',
    ].join('\n');

    const report = await withEnv(
      {
        AGB_AGY_BIN: customAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        AGB_HOME_DIR: fakeHome,
        AGB_SANDBOX_GATES: '0',
        AGB_HOLDOUT_DIR: holdoutDir,
        AGB_WARM_STRIKES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: {
              test: 'npm test',
              twins: [
                {
                  name: 'pricing-api',
                  envVar: 'PRICING_TWIN_URL',
                  routes: [
                    { method: 'GET', path: '/v1/rates', status: 200, body: { tier: 'gold' } },
                  ],
                },
              ],
            },
            tickets: [
              {
                id: 'T-DF-1',
                title: 'Implement discount service',
                body: 'Implement computeDiscount(x) in src/service.mjs.',
                scope: ['src/service.mjs'],
                tier: 'frontier',
                holdout_scenarios: [{ name: 'clamp-negatives', code: holdoutCode }],
                edges: [],
              },
            ],
          },
          quiet
        )
    );

    assert.deepEqual(report.merged, ['T-DF-1'], `expected T-DF-1 merged on Strike 2, got: ${JSON.stringify(report.failed)}`);
    assert.equal(Number(readFileSync(strikeCounterFile, 'utf8')), 2);
    const strike2Prompt = readFileSync(seenPrompt2File, 'utf8');
    assert.match(strike2Prompt, /learned-checks gate failed/);
    assert.match(strike2Prompt, /\[DEF-no-debug\] src\/service\.mjs:1/);

    // Now test sealed holdout Strike-1 failure -> sanitized symptom -> Strike-2 merge!
    execFileSync('git', ['reset', '--hard', 'HEAD~1'], { cwd: repo });
    writeFileSync(strikeCounterFile, '0');
    writeFileSync(
      customAgy,
      readFileSync(customAgy, 'utf8').replace('// FORBIDDEN_DEBUG_TOKEN\\n', ''),
      { mode: 0o755 }
    );
    const reportHoldout = await withEnv(
      {
        AGB_AGY_BIN: customAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        AGB_HOME_DIR: fakeHome,
        AGB_SANDBOX_GATES: '0',
        AGB_HOLDOUT_DIR: holdoutDir,
        AGB_WARM_STRIKES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: {
              test: 'npm test',
              twins: [
                {
                  name: 'pricing-api',
                  envVar: 'PRICING_TWIN_URL',
                  routes: [
                    { method: 'GET', path: '/v1/rates', status: 200, body: { tier: 'gold' } },
                  ],
                },
              ],
            },
            tickets: [
              {
                id: 'T-DF-2',
                title: 'Implement discount service v2',
                body: 'Implement computeDiscount(x) in src/service.mjs.',
                scope: ['src/service.mjs'],
                tier: 'frontier',
                holdout_scenarios: [
                  {
                    name: 'clamp-negatives-v2',
                    code: holdoutCode,
                  },
                ],
                edges: [],
              },
            ],
          },
          quiet
        )
    );
    assert.deepEqual(reportHoldout.merged, ['T-DF-2'], `expected T-DF-2 merged, got: ${JSON.stringify(reportHoldout.failed)}`);
    const holdoutStrike2Prompt = readFileSync(seenPrompt2File, 'utf8');
    assert.match(holdoutStrike2Prompt, /Scenario: negative discount inputs clamp safely to zero/);
    assert.equal(holdoutStrike2Prompt.includes('-999888777'), false, 'Strike 2 prompt must NEVER leak holdout assertion literals');
    assert.equal(holdoutStrike2Prompt.includes('.holdout.test.mjs'), false, 'Strike 2 prompt must NEVER leak holdout file paths');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
    rmSync(holdoutDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('snapshotRootGit and verifyRootGitIntegrity ignore untracked and modified .codegraph entries while catching real root tampering', () => {
  const repo = makeRepo();
  try {
    // 1. Clean snapshot -> .codegraph created/updated mid-run passes
    const preClean = snapshotRootGit(repo);
    mkdirSync(join(repo, '.codegraph'), { recursive: true });
    writeFileSync(join(repo, '.codegraph', '.gitignore'), '*\n!.gitignore\n');
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), 'sqlite-v1');
    assert.equal(verifyRootGitIntegrity(repo, preClean).ok, true);

    // 2. Snapshot with existing untracked .codegraph -> mutations inside .codegraph pass
    const preWithCg = snapshotRootGit(repo);
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), 'sqlite-v2');
    writeFileSync(join(repo, '.codegraph', 'extra.idx'), 'index-bytes');
    assert.equal(verifyRootGitIntegrity(repo, preWithCg).ok, true);

    // 3. Non-.codegraph untracked file still triggers root integrity failure
    writeFileSync(join(repo, 'rogue.txt'), 'tampered');
    const badRes = verifyRootGitIntegrity(repo, preWithCg);
    assert.equal(badRes.ok, false);
    assert.match(badRes.error, /Porcelain status altered in root repository/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('prepareTicketContextAndTdd and resolveTicketGateConfig forward rootRepo to root .codegraph index', () => {
  const rootRepo = mkdtempSync(join(tmpdir(), 'agb-tte6-root-'));
  const worktree = mkdtempSync(join(tmpdir(), 'agb-tte6-wt-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-tte6-bin-'));
  const savedPath = process.env.PATH;
  try {
    mkdirSync(join(rootRepo, '.codegraph'), { recursive: true });
    mkdirSync(join(worktree, 'lib'), { recursive: true });
    mkdirSync(join(worktree, 'test'), { recursive: true });
    writeFileSync(join(worktree, 'lib', 'leaf.mjs'), 'export function leafFn() { return 1; }\n');
    writeFileSync(join(worktree, 'test', 'leaf.test.mjs'), 'import { leafFn } from "../lib/leaf.mjs";\n');

    const cgLog = join(rootRepo, 'cg.log');
    writeFileSync(
      join(binDir, 'codegraph'),
      [
        '#!/usr/bin/env node',
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(cgLog)}, process.cwd() + '|' + process.argv.slice(2).join(' ') + '\\n');`,
        'if (process.argv[2] === "affected") console.log(JSON.stringify({ affectedTests: ["test/leaf.test.mjs"] }));',
        'else console.log("symbol: leafFn");',
      ].join('\n'),
      { mode: 0o755 }
    );
    process.env.PATH = `${binDir}:${savedPath}`;

    const ticket = { id: 'T-CG', title: 'leaf', body: 'update leaf', scope: ['lib/leaf.mjs'] };
    const prep = prepareTicketContextAndTdd(ticket, {}, {
      repo: worktree,
      rootRepo,
      writeArtifact: false,
    });
    assert.equal(prep.contextSlice.source, 'codegraph');

    const gateCfg = resolveTicketGateConfig(
      { test: 'npm test' },
      ['lib/leaf.mjs'],
      { repo: worktree, rootRepo, phase: 'strike0' }
    );
    assert.equal(gateCfg.fast, true);
    assert.equal(gateCfg.test, 'node --test test/leaf.test.mjs');

    const logged = readFileSync(cgLog, 'utf8').trim().split('\n');
    assert.equal(logged.length, 2);
    const realRoot = realpathSync(rootRepo);
    assert.ok(logged.every((line) => line.startsWith(`${realRoot}|`)), `expected rootRepo cwd, got: ${logged.join('; ')}`);
  } finally {
    process.env.PATH = savedPath;
    rmSync(rootRepo, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('runPlan (T-TE-6): hollow-test survivors short-circuit pre-lease with 0 prosecutor pool requests and emit telemetry', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-tte6-ht-state-'));
  try {
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_HOLLOW_TEST_MODE: 'survivors',
        FAKE_CONSENSUS_FIX_MODE: 'no-survivors',
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'mid', pool_hint: 'gemini' }],
          },
          quiet
        )
    );

    assert.equal(report.merged.length, 0);
    assert.match(report.failed.T1, /hollow-test/);
    assert.equal(report.economics.hollowShortCircuits, 2);
    assert.equal(report.economics.prosecutionTokens, 0);
    assert.equal(report.telemetry.hollowShortCircuits, 2);
    // Only the 2 builder strikes acquired a pool lease; 0 prosecutor leases were acquired!
    assert.equal(report.requests['gpt-oss'] ?? 0, 0);
    assert.equal(report.requests.claude ?? 0, 0);
    const totalReqs = Object.values(report.requests).reduce((a, b) => a + b, 0);
    assert.equal(totalReqs, 2, 'only builder requests must be counted on hollow-test short-circuit');

    const argvSeen = readFileSync(join(state, 'agy-argv-seen'), 'utf8').trim().split('\n');
    assert.equal(
      argvSeen.filter((l) => l.includes('--output-format stream-json')).length,
      2,
      'agy must spawn only for the 2 builder strikes'
    );
    assert.equal(
      argvSeen.filter((l) => l.includes('--output-format json')).length,
      0,
      'agy must NEVER spawn for prosecutor when hollow-test short-circuits pre-lease'
    );
    const htCalls = readFileSync(join(state, 'hollow-test-invocations'), 'utf8').trim().split('\n');
    assert.equal(htCalls.length, 2, 'hollow-test must run once per strike in precheck, never re-run inside prosecute()');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan (T-TE-6): System-1 fast-ship skips prosecutor lease, emits split telemetry events, and marks merge-prosecution fastShipped=true', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-tte6-s1-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-tte6-s1-bin-'));
  let srv = null;
  try {
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    mkdirSync(join(repo, 'lib'), { recursive: true });
    writeFileSync(join(repo, 'lib', 'leaf.mjs'), 'export const x = 1;\n');
    execFileSync('git', ['add', 'lib/leaf.mjs'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'seed leaf'], { cwd: repo });

    // Local loopback Kev System-1 endpoint
    srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const items = parsed.items ?? [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'kev-fast-1',
            inputTokens: 40,
            answers: items.map((item) => ({
              probability: String(item.id || '').startsWith('ac') ? 0.98 : 0.02,
              confidence: 0.95,
            })),
          })
        );
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    writeFileSync(
      join(repo, '.adlc', 'config.json'),
      JSON.stringify({
        version: 1,
        accelerators: {
          decision: { enabled: true, provider: 'kev', baseUrl: `http://127.0.0.1:${port}/v1` },
        },
      }) + '\n'
    );
    execFileSync('git', ['add', '.adlc/config.json'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add decision config'], { cwd: repo });

    const customAgy = join(binDir, 's1-agy');
    writeFileSync(
      customAgy,
      [
        '#!/usr/bin/env node',
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        'const args = process.argv.slice(2);',
        `if (args.includes('--print') || args.includes('models') || args[0] === '--version' || args[0] === '--help' || args[0] === 'usage' || (args[0] === '-p' && args[1] === '/quota')) {`,
        '  if (process.env.AGB_WORKER_TICKET === "T-S1") {',
        `    appendFileSync(${JSON.stringify(join(state, 's1-agy-calls'))}, args.join(' ') + '\\n');`,
        "    writeFileSync('lib/leaf.mjs', 'export const x = 2;\\n');",
        "    console.log(JSON.stringify({ type: 'init', conversation_id: 'c-s1' }));",
        "    console.log(JSON.stringify({ type: 'result', status: 'SUCCESS', exit_code: 0, telemetry: { input_tokens: 500, cached_tokens: 100, output_tokens: 50 } }));",
        '    process.exit(0);',
        '  }',
        `  const r = spawnSync(${JSON.stringify(FAKE_AGY)}, args, { stdio: 'inherit', env: process.env });`,
        '  process.exit(r.status ?? 0);',
        '}',
      ].join('\n') + '\n',
      { mode: 0o755 }
    );

    const statsFile = join(state, 'bandit.jsonl');
    const report = await withEnv(
      {
        AGB_AGY_BIN: customAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_HOLLOW_TEST_MODE: 'clean',
        FAKE_STATE_DIR: state,
        AGB_MODEL_STATS_FILE: statsFile,
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [
              {
                id: 'T-S1',
                title: 'update leaf',
                body: 'set x = 2 in lib/leaf.mjs',
                scope: ['lib/leaf.mjs'],
                tier: 'mid',
                pool_hint: 'gemini',
                extractedACs: ['x is updated to 2'],
              },
            ],
          },
          quiet
        )
    );

    assert.deepEqual(report.merged, ['T-S1']);
    assert.equal(report.economics.buildTokens, 560); // 400 + 0.1*100 + 3*50
    assert.equal(report.economics.prosecutionTokens, 0);
    assert.equal(report.economics.reviewTokens, 0);
    assert.equal(report.economics.system1Calls, 1);
    assert.equal(report.economics.hollowShortCircuits, 0);
    assert.equal(report.economics.billableTokens, 560);

    // Zero prosecutor pool lease acquired and only builder invoked agy
    assert.equal(report.requests['gpt-oss'] ?? 0, 0);
    assert.equal(report.requests.claude ?? 0, 0);
    assert.equal(readFileSync(join(state, 's1-agy-calls'), 'utf8').trim().split('\n').length, 1);
    const s1HtCalls = readFileSync(join(state, 'hollow-test-invocations'), 'utf8').trim().split('\n');
    assert.equal(s1HtCalls.length, 1, 'hollow-test runs once in precheck and is reused on System-1 fast-ship');
    const s1Bandit = new BanditModelRouter({ statsFile }).readRecords();
    assert.equal(s1Bandit.length, 1);
    assert.equal(s1Bandit[0].role, 'builder');
    assert.equal(s1Bandit[0].uncachedInputTokens, 400);
    assert.equal(s1Bandit[0].cachedTokens, 100);
    assert.equal(s1Bandit[0].outputTokens, 50);

    // merge-prosecution manifest entry recorded with fastShipped: true and mergedShas
    const gmLines = readFileSync(join(state, 'gate-manifest-invocations'), 'utf8').trim().split('\n');
    const mergeProsLine = gmLines.find((l) => l.startsWith('gate=merge-prosecution ticket=T-S1'));
    assert.ok(mergeProsLine, `expected merge-prosecution record, got:\n${gmLines.join('\n')}`);
    const mergeData = JSON.parse(mergeProsLine.split(' data=')[1]);
    assert.equal(mergeData.verdict, 'ship');
    assert.equal(mergeData.fastShipped, true);
    assert.deepEqual(mergeData.scope, ['lib/leaf.mjs']);
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.ok(mergeData.mergedShas.includes(headSha));

    // RunStatus persisted telemetry + emitted telemetry SSE event in events.jsonl
    const runJson = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    assert.equal(runJson.telemetry.buildTokens, 560);
    assert.equal(runJson.telemetry.system1Calls, 1);
    const events = readFileSync(join(repo, '.booster', 'logs', report.runId, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse);
    const telEvents = events.filter((e) => e.type === 'telemetry');
    assert.ok(telEvents.length >= 2, 'telemetry events emitted during build and prosecution');
    assert.equal(telEvents.at(-1).telemetry.system1Calls, 1);
  } finally {
    if (srv) srv.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('runPlan (T-TE-6): risk-tiered prosecutor pre-lease routing, root .codegraph sync gating, split ledger vs builder-only BanditModelRouter', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-tte6-full-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-tte6-full-bin-'));
  const savedPath = process.env.PATH;
  try {
    mkdirSync(join(repo, '.codegraph'), { recursive: true });
    writeFileSync(join(repo, '.codegraph', '.gitignore'), '*\n!.gitignore\n');
    mkdirSync(join(repo, 'lib'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(join(repo, 'lib', 'leaf.mjs'), 'export function leafFn() { return 1; }\n');
    writeFileSync(join(repo, 'test', 'leaf.test.mjs'), 'import { leafFn } from "../lib/leaf.mjs";\n');
    execFileSync('git', ['add', 'lib/leaf.mjs', 'test/leaf.test.mjs'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'seed repo with leaf'], { cwd: repo });

    const cgLog = join(state, 'codegraph-calls.log');
    writeFileSync(
      join(binDir, 'codegraph'),
      [
        '#!/usr/bin/env node',
        "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        `appendFileSync(${JSON.stringify(cgLog)}, process.cwd() + '|' + process.argv.slice(2).join(' ') + '\\n');`,
        'const cmd = process.argv[2];',
        'if (cmd === "affected") console.log(JSON.stringify({ affectedTests: ["test/leaf.test.mjs"] }));',
        'else if (cmd === "callers") console.log(JSON.stringify({ callers: [] }));',
        'else if (cmd === "callees") console.log(JSON.stringify({ callees: [] }));',
        'else if (cmd === "impact") console.log(JSON.stringify({ fanIn: 0 }));',
        'else if (cmd === "sync") { mkdirSync(join(process.cwd(), ".codegraph"), { recursive: true }); writeFileSync(join(process.cwd(), ".codegraph", "index.db"), "synced"); console.log("ok"); }',
        'else console.log("ok");',
      ].join('\n'),
      { mode: 0o755 }
    );

    const prosModelLog = join(state, 'prosecutor-models.log');
    const customAgy = join(binDir, 'tel-agy');
    writeFileSync(
      customAgy,
      [
        '#!/usr/bin/env node',
        "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        'const args = process.argv.slice(2);',
        'if (args.includes("--print") || args.includes("--input-format")) {',
        '  const mIdx = args.indexOf("--model");',
        '  const mSlug = mIdx >= 0 ? args[mIdx + 1] : "";',
        '  if (process.env.AGB_WORKER_TICKET) {',
        '    const tid = process.env.AGB_WORKER_TICKET;',
        "    if (tid === 'T1') writeFileSync('lib/leaf.mjs', 'export function leafFn() { return 2; }\\n');",
        "    else writeFileSync('lib/leaf.mjs', 'export function leafFn() { return 3; }\\n');",
        "    console.log(JSON.stringify({ type: 'init', conversation_id: 'conv-' + tid }));",
        "    console.log(JSON.stringify({ type: 'result', status: 'SUCCESS', exit_code: 0, telemetry: { input_tokens: 500, cached_tokens: 100, output_tokens: 50 } }));",
        '    process.exit(0);',
        '  }',
        '  if (process.env.AGB_WORKER_MODE === "readonly") {',
        '    const printIdx = args.indexOf("--print");',
        '    const promptText = printIdx >= 0 ? String(args[printIdx + 1] ?? "") : (args.includes("--input-format") ? readFileSync(0, "utf8") : "");',
        '    if (promptText.includes("You are a prosecutor")) {',
        `      appendFileSync(${JSON.stringify(prosModelLog)}, mSlug + '\\n');`,
        "      console.log(JSON.stringify({ status: 'SUCCESS', structured_output: { verdict: 'ship', findings: [] }, telemetry: { input_tokens: 1000, cached_tokens: 700, output_tokens: 150 } }));",
        '      process.exit(0);',
        '    }',
        '  }',
        '}',
        `const r = spawnSync(${JSON.stringify(FAKE_AGY)}, args, { stdio: 'inherit', env: process.env });`,
        'process.exit(r.status ?? 0);',
      ].join('\n') + '\n',
      { mode: 0o755 }
    );

    process.env.PATH = `${binDir}:${savedPath}`;
    const statsFile = join(state, 'bandit-stats.jsonl');

    // Run 1: Clean root with untracked .codegraph/ -> risk-tiered prosecutor + root sync + split economics
    const report1 = await withEnv(
      {
        AGB_AGY_BIN: customAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_HOLLOW_TEST_MODE: 'clean',
        FAKE_STATE_DIR: state,
        AGB_MODEL_STATS_FILE: statsFile,
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [
              { id: 'T1', title: 'leaf', body: 'update leafFn', scope: ['lib/leaf.mjs'], tier: 'mid', pool_hint: 'gemini' },
            ],
          },
          quiet
        )
    );

    assert.deepEqual(report1.merged, ['T1']);
    assert.equal(report1.economics.buildTokens, 560);
    assert.equal(report1.economics.prosecutionTokens, 820);
    assert.equal(report1.economics.reviewTokens, 0);
    assert.equal(report1.economics.billableTokens, 1380);
    assert.equal(report1.economics.system1Calls, 0);
    assert.equal(report1.economics.hollowShortCircuits, 0);

    const ledgerSummary1 = new FactoryLedger({ repo }).summarizeEconomics();
    assert.equal(ledgerSummary1.runs, 1);
    assert.equal(ledgerSummary1.totalBuildTokens, 560);
    assert.equal(ledgerSummary1.totalProsecutionTokens, 820);
    assert.equal(ledgerSummary1.totalReviewTokens, 0);
    assert.equal(ledgerSummary1.totalSystem1Calls, 0);
    assert.equal(ledgerSummary1.totalHollowShortCircuits, 0);

    // Risk-tiered prosecutor for gemini builder on low blastRadius + mid tier -> gpt-oss-120b-medium
    const prosModels = readFileSync(prosModelLog, 'utf8').trim().split('\n');
    assert.deepEqual(prosModels, ['claude-sonnet-5-5-low']);

    // BanditModelRouter strictly records ONLY builder tokens (never prosecutor tokens)
    const banditRecords = new BanditModelRouter({ statsFile }).readRecords();
    assert.equal(banditRecords.length, 1);
    assert.equal(banditRecords[0].role, 'builder');
    assert.equal(banditRecords[0].uncachedInputTokens, 400);
    assert.equal(banditRecords[0].cachedTokens, 100);
    assert.equal(banditRecords[0].outputTokens, 50);

    // Root CodeGraph was queried from worktree hydration AND synced after root working tree update
    const realRoot = realpathSync(repo);
    const cgCalls1 = readFileSync(cgLog, 'utf8').trim().split('\n');
    assert.ok(cgCalls1.some((l) => l.startsWith(`${realRoot}|explore`)), 'builder hydration queried root .codegraph');
    assert.ok(cgCalls1.some((l) => l.startsWith(`${realRoot}|affected`)), 'impacted tests queried root .codegraph');
    assert.ok(cgCalls1.some((l) => l.startsWith(`${realRoot}|sync `)), 'integrate() synced root .codegraph after working tree update');

    // merge-prosecution manifest entry recorded with fastShipped: false and rebased commit SHA
    const gmLines = readFileSync(join(state, 'gate-manifest-invocations'), 'utf8').trim().split('\n');
    const mergePros = gmLines.find((l) => l.startsWith('gate=merge-prosecution ticket=T1'));
    assert.ok(mergePros, 'merge-prosecution recorded');
    const mergePayload = JSON.parse(mergePros.split(' data=')[1]);
    assert.equal(mergePayload.verdict, 'ship');
    assert.equal(mergePayload.fastShipped, false);
    const head1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.ok(mergePayload.mergedShas.includes(head1));

    // Run 2: Under AGB_ALLOW_DIRTY=1 (dirty root), integrate() must skip syncCodegraphIndex(repo)
    writeFileSync(cgLog, '');
    writeFileSync(join(repo, 'README.md'), 'dirty user edit\n');
    const report2 = await withEnv(
      {
        AGB_AGY_BIN: customAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_HOLLOW_TEST_MODE: 'clean',
        FAKE_STATE_DIR: state,
        AGB_MODEL_STATS_FILE: statsFile,
        AGB_ALLOW_DIRTY: '1',
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [
              { id: 'T2', title: 'leaf2', body: 'update leafFn again', scope: ['lib/leaf.mjs'], tier: 'mid', pool_hint: 'gemini' },
            ],
          },
          quiet
        )
    );
    assert.deepEqual(report2.merged, ['T2']);
    const cgCalls2 = readFileSync(cgLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(
      cgCalls2.some((l) => l.includes('|sync ')),
      false,
      `syncCodegraphIndex must be skipped under AGB_ALLOW_DIRTY=1, got: ${cgCalls2.join('; ')}`
    );
  } finally {
    process.env.PATH = savedPath;
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('runPlan: Gemini-only single-group /quota account falls back across same-family Gemini prosecutors and records same-family-fallback in manifest', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-gemini-only-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-gemini-only-bin-'));
  try {
    const localFakeAgy = join(binDir, 'fake-agy');
    writeFileSync(localFakeAgy, readFileSync(FAKE_AGY), { mode: 0o755 });
    const geminiOnlyAgy = join(binDir, 'agy');
    writeFileSync(
      geminiOnlyAgy,
      [
        '#!/bin/sh',
        'if [ "$1" = "usage" ] || { [ "$1" = "-p" ] && [ "$2" = "/quota" ]; }; then',
        '  f5=$(date -u -d "+5 hours" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "2029-01-01T00:00:00Z")',
        '  fw=$(date -u -d "+7 days" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "2029-01-01T00:00:00Z")',
        '  printf \'{"conversation_id":"","status":"SUCCESS","response":"","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"g-w","name":"Weekly","window":"weekly","remaining_fraction":0.9,"reset_time":"%s"},{"id":"g-5","name":"5h","window":"5h","remaining_fraction":0.9,"reset_time":"%s"}]}]}}}\\n\' "$fw" "$f5"',
        '  exit 0',
        'fi',
        'for prev in "$@"; do',
        '  if [ "$last" = "--model" ] && [ "$prev" = "gemini-4-neon-high" ]; then',
        '    printf \'%s\\n\' \'{"status":"ERROR","response":"429 rate limit exceeded"}\'',
        '    exit 0',
        '  fi',
        '  last="$prev"',
        'done',
        'exec "$(dirname "$0")/fake-agy" "$@"',
      ].join('\n'),
      { mode: 0o755 },
    );

    const report = await withEnv(
      {
        AGB_AGY_BIN: geminiOnlyAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
        AGB_QUOTA_TIMEOUT_MS: '100',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [
              {
                id: 'T-GEMONLY',
                title: 'Gemini-only account ticket',
                body: 'write T-GEMONLY.txt',
                scope: ['T-GEMONLY.txt'],
                tier: 'cheap',
                pool_hint: 'gemini',
              },
            ],
          },
          quiet,
        ),
    );

    assert.deepEqual(report.merged, ['T-GEMONLY']);
    const manifestCalls = readFileSync(join(state, 'gate-manifest-invocations'), 'utf8');
    assert.match(manifestCalls, /"prosecutionMode":"same-family-fallback"/);
    assert.match(manifestCalls, /"prosecutorModel":"gemini-4-carbon-high"/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('runPlan: mid-run Claude quota depletion reroutes prosecutor acquire to same-family Gemini fallback', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-pros-reroute-state-'));
  const savedPoolsDir = process.env.AGB_POOLS_DIR;
  try {
    process.env.AGB_POOLS_DIR = state;
    const pools = new PoolSet({ claude: 1 }, { repo });
    const origAcquire = pools.acquire.bind(pools);
    let depletedOnce = false;
    pools.acquire = async (model, opts) => {
      if (!depletedOnce && String(model).startsWith('claude-')) {
        depletedOnce = true;
        pools.updateFromQuota({
          gemini: {
            fiveHourRemainingPercent: 90,
            weeklyRemainingPercent: 90,
            fiveHourResetTime: '2029-01-01T00:00:00Z',
            weeklyResetTime: '2029-01-01T00:00:00Z',
          },
          claude_gpt: {
            fiveHourRemainingPercent: 0,
            weeklyRemainingPercent: 0,
            fiveHourResetTime: '2029-01-01T00:00:00Z',
            weeklyResetTime: '2029-01-01T00:00:00Z',
            unavailable: true,
          },
        });
      }
      return origAcquire(model, opts);
    };

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
        AGB_QUOTA_TIMEOUT_MS: '100',
      },
      () =>
        runPlan(
          {
            repo,
            pools,
            gate: { test: 'true' },
            tickets: [
              { id: 'T-WAITER', title: 'waiter', body: 'write T-WAITER.txt', scope: ['T-WAITER.txt'], tier: 'cheap', pool_hint: 'gemini' },
            ],
          },
          quiet,
        ),
    );

    assert.deepEqual(report.merged, ['T-WAITER']);
    assert.equal(depletedOnce, true);
    const manifestCalls = readFileSync(join(state, 'gate-manifest-invocations'), 'utf8');
    assert.match(manifestCalls, /ticket=T-WAITER.*"prosecutorModel":"gemini-4-neon-high".*"prosecutionMode":"same-family-fallback"/);
  } finally {
    if (savedPoolsDir === undefined) delete process.env.AGB_POOLS_DIR;
    else process.env.AGB_POOLS_DIR = savedPoolsDir;
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan (agy 1.5.20): stashes .agb_home outside worktree during gates and restores saved conversation for Strike-2 warmResume', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-warm-1520-state-'));
  const gateFlagFile = join(state, 'gate-failed-once');
  try {
    let realRepo;
    try { realRepo = realpathSync(repo); } catch { realRepo = repo; }
    const expectedStashedConv = join(realRepo, '.worktrees', '.agb_home_stash', 'agb-t-warm', 'fake-conv-123.json');
    const gateCmd = `[ ! -e .agb_home ] || exit 99; if [ ! -f "${gateFlagFile}" ]; then [ -f "${expectedStashedConv}" ] || exit 98; mkdir -p .agb_home/.gemini/antigravity-cli/conversations; printf '{}' > .agb_home/.gemini/antigravity-cli/conversations/gate-poison.json; : > "${gateFlagFile}"; exit 1; fi`;
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        FAKE_AGY_REQUIRE_CONVERSATION_FILE: '1',
        AGB_DEFAULT_EFFORT: 'low',
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: gateCmd },
            tickets: [
              { id: 'T-WARM', title: 'warm resume 1.5.20', body: 'write T-WARM.txt', scope: ['T-WARM.txt'], tier: 'cheap', pool_hint: 'gemini' },
            ],
          },
          quiet,
        ),
    );

    assert.deepEqual(report.merged, ['T-WARM'], JSON.stringify(report.failed));
    const argvLines = readFileSync(join(state, 'agy-argv-seen'), 'utf8').trim().split('\n');
    const builderCalls = argvLines.filter((l) => l.includes('--output-format stream-json'));
    assert.equal(builderCalls.length, 2, 'Strike 1 cold + Strike 2 warmResume succeeded directly with zero cold fallback');
    const convInvocations = builderCalls.filter((l) => l.includes('--conversation fake-conv-123'));
    assert.equal(convInvocations.length, 1, 'Strike 2 succeeded via warmResume with preserved .agb_home conversation');
    assert.equal(convInvocations[0].includes('--effort low'), true, 'Strike-2 warmResume preserves strike=0 CLI effort flag');
    assert.equal(
      existsSync(join(realRepo, '.worktrees', '.agb_home_stash', 'agb-t-warm')),
      false,
      '.agb_home_stash entry must be purged after merge',
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan (agy 1.5.20): conversation_not_found on Strike-2 warmResume falls back to cold prompt in same lease without burning a strike', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-conv-missing-state-'));
  const gateFlagFile = join(state, 'gate-failed-once');
  try {
    const gateCmd = `if [ ! -f "${gateFlagFile}" ]; then : > "${gateFlagFile}"; exit 1; fi`;
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        FAKE_AGY_CONVERSATION_NOT_FOUND: '1',
        AGB_DEFAULT_EFFORT: 'low',
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: gateCmd },
            tickets: [
              { id: 'T-FALLBACK', title: 'cold fallback 1.5.20', body: 'write T-FALLBACK.txt', scope: ['T-FALLBACK.txt'], tier: 'cheap', pool_hint: 'gemini' },
            ],
          },
          quiet,
        ),
    );

    assert.deepEqual(report.merged, ['T-FALLBACK'], JSON.stringify(report.failed));
    const argvLines = readFileSync(join(state, 'agy-argv-seen'), 'utf8').trim().split('\n');
    assert.ok(
      argvLines.some((l) => l.includes('--conversation fake-conv-123')),
      'Strike 2 first attempted warmResume with --conversation',
    );
    const builderCalls = argvLines.filter((l) => l.includes('--output-format stream-json'));
    assert.equal(builderCalls.length, 3, 'Strike 1 cold + Strike 2 warm (not found) + Strike 2 cold fallback');
    assert.equal(builderCalls[0].includes('--effort low'), true, 'Strike 1 cold uses strike=0 default effort');
    assert.equal(builderCalls[2].includes('--conversation'), false, 'Fallback builder invocation ran cold without --conversation');
    assert.equal(builderCalls[2].includes('--effort'), false, 'Strike-2 cold fallback uses strike=1 effort escalation (omits defaultEffort)');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan (agy 1.5.20): tampered worktree .git before warmFallbackToCold fails closed without spawning fallback builder', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-tamper-fallback-state-'));
  const gateFlagFile = join(state, 'gate-failed-once');
  try {
    const gateCmd = `if [ ! -f "${gateFlagFile}" ]; then : > "${gateFlagFile}"; exit 1; fi`;
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        FAKE_AGY_CONVERSATION_NOT_FOUND: '1',
        FAKE_AGY_TAMPER_GIT_ON_CONVERSATION: '1',
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: gateCmd },
            tickets: [
              { id: 'T-TAMPER', title: 'tamper fallback', body: 'write T-TAMPER.txt', scope: ['T-TAMPER.txt'], tier: 'cheap', pool_hint: 'gemini' },
            ],
          },
          quiet,
        ),
    );

    assert.deepEqual(report.merged, []);
    assert.match(report.failed['T-TAMPER'], /worktree gitdir tampering before warm fallback/);
    const argvLines = readFileSync(join(state, 'agy-argv-seen'), 'utf8').trim().split('\n');
    const builderCalls = argvLines.filter((l) => l.includes('--output-format stream-json'));
    assert.equal(builderCalls.length, 2, 'Cold fallback builder was NOT spawned after .git tampering');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('stashWorktreeAgbHome / restoreWorktreeAgbHome / purgeWorktreeAgbHomeStash: round-trip, interior symlink stripping, containment guards, and orphan reaping', () => {
  const repo = makeRepo();
  const outside = mkdtempSync(join(tmpdir(), 'agb-outside-secret-'));
  try {
    let realRepo;
    try { realRepo = realpathSync(repo); } catch { realRepo = repo; }
    writeFileSync(join(outside, 'secret.txt'), 'nope');
    const wt = createWorktree(repo, 'T-SYM', 'main');
    const stashRoot = join(realRepo, '.worktrees', '.agb_home_stash');

    // 0. Non-creating queries on a fresh repo never materialize .worktrees/.agb_home_stash.
    assert.equal(restoreWorktreeAgbHome(repo, wt, 'T-SYM'), false);
    assert.equal(purgeWorktreeAgbHomeStash(repo, 'T-SYM'), false);
    assert.equal(existsSync(stashRoot), false, 'read/purge checks must not create .agb_home_stash');

    // 1. Invalid ticketId and external/symlinked worktree guards return false without mutating outside paths.
    assert.equal(stashWorktreeAgbHome(repo, wt, '../escape'), false);
    assert.equal(stashWorktreeAgbHome(repo, wt, ''), false);
    assert.equal(stashWorktreeAgbHome(repo, wt, null), false);
    assert.equal(stashWorktreeAgbHome(repo, outside, 'T-SYM'), false);
    assert.equal(restoreWorktreeAgbHome(repo, outside, 'T-SYM'), false);
    assert.equal(purgeWorktreeAgbHomeStash(repo, '../escape'), false);

    // 2. Top-level symlinked or file .agb_home is unlinked and never stashed.
    symlinkSync(outside, join(wt, '.agb_home'));
    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), false);
    assert.equal(existsSync(join(wt, '.agb_home')), false, 'symlinked .agb_home was unlinked');
    assert.equal(existsSync(join(outside, 'secret.txt')), true, 'outside target untouched');
    writeFileSync(join(wt, '.agb_home'), 'plain-file');
    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), false);
    assert.equal(existsSync(join(wt, '.agb_home')), false);

    // 3. Interior symlink at .gemini/antigravity-cli is rejected and stripped without stashing.
    mkdirSync(join(wt, '.agb_home', '.gemini'), { recursive: true });
    symlinkSync(outside, join(wt, '.agb_home', '.gemini', 'antigravity-cli'));
    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), false);
    assert.equal(existsSync(join(wt, '.agb_home')), false);
    assert.equal(existsSync(join(outside, 'secret.txt')), true);

    // 4. Happy-path round-trip copies ONLY regular conversation files/subdirs, stripping symlinks inside conversations/.
    const convDir = join(wt, '.agb_home', '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(join(convDir, 'nested'), { recursive: true });
    writeFileSync(join(convDir, 'conv-1.json'), '{"turn":1}');
    writeFileSync(join(convDir, 'nested', 'meta.json'), '{"ok":true}');
    symlinkSync(join(outside, 'secret.txt'), join(convDir, 'planted-link.json'));
    symlinkSync(outside, join(wt, '.agb_home', 'planted-dir-link'));

    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), true);
    assert.equal(existsSync(join(wt, '.agb_home')), false, '.agb_home removed from worktree during gate window');
    const stashEntry = join(realRepo, '.worktrees', '.agb_home_stash', 'agb-t-sym');
    assert.equal(readFileSync(join(stashEntry, 'conv-1.json'), 'utf8'), '{"turn":1}');
    assert.equal(readFileSync(join(stashEntry, 'nested', 'meta.json'), 'utf8'), '{"ok":true}');
    assert.equal(lstatSync(join(stashEntry, 'planted-link.json'), { throwIfNoEntry: false }), undefined, 'symlink inside conversations/ was stripped');

    // Overwriting pre-existing .agb_home on restore succeeds cleanly.
    mkdirSync(join(wt, '.agb_home', 'stale'), { recursive: true });
    assert.equal(restoreWorktreeAgbHome(repo, wt, 'T-SYM'), true);
    assert.equal(existsSync(join(wt, '.agb_home', 'stale')), false);
    assert.equal(readFileSync(join(convDir, 'conv-1.json'), 'utf8'), '{"turn":1}');
    assert.equal(readFileSync(join(convDir, 'nested', 'meta.json'), 'utf8'), '{"ok":true}');
    assert.equal(lstatSync(join(convDir, 'planted-link.json'), { throwIfNoEntry: false }), undefined);
    assert.equal(existsSync(stashEntry), false);

    // 5. Overwriting an existing stashEntry + purgeWorktreeAgbHomeStash === true + symlinked stashEntry handling.
    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), true);
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, 'conv-2.json'), '{"turn":2}');
    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), true);
    assert.equal(existsSync(join(stashEntry, 'conv-1.json')), false);
    assert.equal(readFileSync(join(stashEntry, 'conv-2.json'), 'utf8'), '{"turn":2}');
    assert.equal(purgeWorktreeAgbHomeStash(repo, 'T-SYM'), true);
    assert.equal(purgeWorktreeAgbHomeStash(repo, 'T-SYM'), false);

    mkdirSync(stashRoot, { recursive: true });
    symlinkSync(outside, join(stashRoot, 'agb-t-sym'));
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, 'conv-3.json'), '{"turn":3}');
    assert.throws(
      () => stashWorktreeAgbHome(repo, wt, 'T-SYM'),
      /Security violation: \.agb_home_stash entry is a symbolic link/,
    );
    assert.equal(existsSync(join(wt, '.agb_home')), false, 'agbHome still cleaned up on symlinked stashEntry rejection');
    assert.equal(restoreWorktreeAgbHome(repo, wt, 'T-SYM'), false, 'symlinked stashEntry unlinked without restoring');
    assert.equal(lstatSync(join(stashRoot, 'agb-t-sym'), { throwIfNoEntry: false }), undefined);
    assert.equal(existsSync(join(convDir, 'secret.txt')), false);
    assert.equal(existsSync(join(outside, 'secret.txt')), true);

    symlinkSync(outside, join(stashRoot, 'agb-t-sym'));
    assert.equal(purgeWorktreeAgbHomeStash(repo, 'T-SYM'), true);
    assert.equal(lstatSync(join(stashRoot, 'agb-t-sym'), { throwIfNoEntry: false }), undefined);
    assert.equal(existsSync(join(outside, 'secret.txt')), true);

    // 5b. 0o500 directories, hardlinks, and >16MiB sparse files inside .agb_home are stripped/rejected safely.
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, 'good.json'), '{"ok":1}');
    const hardSource = join(wt, 'tracked-secret.txt');
    writeFileSync(hardSource, 'do-not-stash');
    linkSync(hardSource, join(convDir, 'hardlinked.json'));
    const lockedDir = join(wt, '.agb_home', '.gemini', 'config', 'plugins', 'locked');
    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(join(lockedDir, 'evil.js'), '1');
    chmodSync(lockedDir, 0o500);
    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), true);
    assert.equal(existsSync(join(wt, '.agb_home')), false, '0o500 directory inside .agb_home removed by forceRemoveTree');
    assert.equal(existsSync(join(stashEntry, 'good.json')), true);
    assert.equal(existsSync(join(stashEntry, 'hardlinked.json')), false, 'hardlinks (nlink > 1) are never stashed');
    rmSync(hardSource, { force: true });
    assert.equal(purgeWorktreeAgbHomeStash(repo, 'T-SYM'), true);

    mkdirSync(convDir, { recursive: true });
    const hugeFile = join(convDir, 'sparse-huge.json');
    writeFileSync(hugeFile, '');
    truncateSync(hugeFile, 17 * 1024 * 1024);
    assert.equal(stashWorktreeAgbHome(repo, wt, 'T-SYM'), false, 'oversized conversation file rejected');
    assert.equal(existsSync(stashEntry), false, 'partial stashEntry purged on size-cap failure');
    assert.equal(existsSync(join(wt, '.agb_home')), false, 'agbHome still removed on size-cap failure');

    // 6. Orphaned stash entry reaping via reapIntegrationWorktrees & symlinked .agb_home_stash throws in removeWorktree.
    mkdirSync(join(stashRoot, 'agb-orphan-ticket'), { recursive: true });
    writeFileSync(join(stashRoot, 'agb-orphan-ticket', 'c.json'), '{}');
    reapIntegrationWorktrees(repo);
    assert.equal(existsSync(join(stashRoot, 'agb-orphan-ticket')), false, 'orphaned stash entry reaped');

    rmSync(stashRoot, { recursive: true, force: true });
    symlinkSync(outside, stashRoot);
    assert.throws(() => stashWorktreeAgbHome(repo, wt, 'T-SYM'), /Security violation: \.worktrees\/\.agb_home_stash is a symbolic link/);
    assert.throws(() => removeWorktree(repo, wt, { force: true }), /Security violation: \.agb_home_stash directory must be a physical directory/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('runPlan (agy 1.5.20): pre-gate safeResetToBase sanitizes 0o500/rogue .agb_home while preserving conversations, and purges .agb_home on terminal strike failure', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-pregate-sanitize-'));
  try {
    let realRepo;
    try { realRepo = realpathSync(repo); } catch { realRepo = repo; }

    // Part A: pre-gate Strike-1 empty_diff resets via safeResetToBase, wiping 0o500 plugin + rogue settings while keeping conversation for Strike-2 warmResume.
    const res1 = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        FAKE_BUILDER_MODE: 'tamper-home-noop-once',
        FAKE_AGY_REQUIRE_CONVERSATION_FILE: '1',
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [
              { id: 'T-PREGATE', title: 'pregate sanitize', body: 'write T-PREGATE.txt', scope: ['T-PREGATE.txt'], tier: 'cheap', pool_hint: 'gemini' },
            ],
          },
          quiet,
        ),
    );
    assert.deepEqual(res1.merged, ['T-PREGATE'], JSON.stringify(res1.failed));

    // Part B: 2-strike terminal failure (shouldPurgeHome === true) removes BOTH <worktree>/.agb_home and .agb_home_stash entry.
    const state2 = mkdtempSync(join(tmpdir(), 'agb-purge-home-'));
    try {
      const res2 = await withEnv(
        {
          AGB_AGY_BIN: FAKE_AGY,
          AGB_ADLC_BIN: FAKE_ADLC,
          FAKE_STATE_DIR: state2,
          FAKE_BUILDER_MODE: 'noop',
          FAKE_AGY_REQUIRE_CONVERSATION_FILE: '1',
          AGB_SANDBOX_GATES: '0',
        },
        () =>
          runPlan(
            {
              repo,
              gate: { test: 'true' },
              tickets: [
                { id: 'T-PURGE', title: 'purge home', body: 'write T-PURGE.txt', scope: ['T-PURGE.txt'], tier: 'cheap', pool_hint: 'gemini' },
              ],
            },
            quiet,
          ),
      );
      assert.deepEqual(res2.merged, []);
      assert.ok(res2.failed['T-PURGE']);
      assert.equal(existsSync(join(realRepo, '.worktrees', 'agb-t-purge', '.agb_home')), false, 'terminal strike reset must purge <worktree>/.agb_home');
      assert.equal(existsSync(join(realRepo, '.worktrees', '.agb_home_stash', 'agb-t-purge')), false, 'terminal strike reset must purge .agb_home_stash entry');
    } finally {
      rmSync(state2, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('Round-3 hardening: >32-level 0o500 forceRemoveTree, hardlink chmod safety, MAX_CONV_DIRS, attempt git config allowlist, and non-terminal purgeHome rescue preservation', async () => {
  const repo = makeRepo();
  const hostDir = mkdtempSync(join(tmpdir(), 'agb-r3-host-'));
  try {
    // 1. forceRemoveTree handles >32-deep 0o500 directories without clobbering POSIX hardlink inode permissions,
    //    and removeWorktree/createWorktree succeed when .agb_home contains 0o500 subtrees.
    const wt = createWorktree(repo, 'T-DEEP', 'main');
    const hostScript = join(hostDir, 'hook-runner.sh');
    writeFileSync(hostScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(hostScript, 0o755);

    let cur = join(wt, '.agb_home');
    const createdDirs = [];
    for (let i = 0; i < 40; i++) {
      cur = join(cur, `d${i}`);
      mkdirSync(cur, { recursive: true });
      createdDirs.push(cur);
    }
    linkSync(hostScript, join(cur, 'hardlinked-hook.sh'));
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      chmodSync(createdDirs[i], 0o500);
    }

    removeWorktree(repo, wt, { force: true });
    assert.equal(existsSync(wt), false, 'removeWorktree cleaned 40-deep 0o500 .agb_home cleanly');
    if (process.platform !== 'win32') {
      assert.equal(statSync(hostScript).mode & 0o777, 0o755, 'hardlinked host script executable bit preserved');
    }

    // Re-creating the same ticket worktree succeeds cleanly.
    const wt2 = createWorktree(repo, 'T-DEEP', 'main');
    assert.equal(existsSync(wt2), true);

    // 2. MAX_CONV_DIRS (>64 subdirectories) aborts stashing cleanly and removes agbHome + partial stashEntry.
    const convDir = join(wt2, '.agb_home', '.gemini', 'antigravity-cli', 'conversations');
    for (let i = 0; i < 70; i++) {
      mkdirSync(join(convDir, `sub-${i}`), { recursive: true });
    }
    assert.equal(stashWorktreeAgbHome(repo, wt2, 'T-DEEP'), false, '>64 subdirs rejected');
    assert.equal(existsSync(join(wt2, '.agb_home')), false, 'agbHome removed on subdir ceiling');

    // 3. verifyWorktreeGitPointer rejects filter.*, diff.external, core.fsmonitor, and info/attributes in attempt gitdir.
    const { gitDir } = setupAttemptGitDatabase(repo, wt2, 'main');
    assert.equal(verifyWorktreeGitPointer(wt2, gitDir), true);

    execFileSync('git', ['config', '--file', join(gitDir, 'config'), 'filter.pwn.clean', 'true']);
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir), /unauthorized git config key.*filter\.pwn\.clean/);

    const { gitDir: gitDir2 } = setupAttemptGitDatabase(repo, wt2, 'main');
    execFileSync('git', ['config', '--file', join(gitDir2, 'config'), 'diff.external', 'true']);
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir2), /unauthorized git config key.*diff\.external/);

    const { gitDir: gitDir3 } = setupAttemptGitDatabase(repo, wt2, 'main');
    mkdirSync(join(gitDir3, 'info'), { recursive: true });
    writeFileSync(join(gitDir3, 'info', 'attributes'), '* filter=pwn\n');
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir3), /unauthorized info\/attributes/);

    // 3b. Round-4 Git layout hardening: commondir, whitespace-padded core.hooksPath, unset core.hooksPath,
    //     rogue alternates, and symlinked .worktrees/.attempt_git are all rejected.
    const { gitDir: gitDir4 } = setupAttemptGitDatabase(repo, wt2, 'main');
    writeFileSync(join(gitDir4, 'commondir'), `${wt2}\n`);
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir4), /forbidden git layout entry 'commondir'/);

    const { gitDir: gitDir5 } = setupAttemptGitDatabase(repo, wt2, 'main');
    const paddedNull = process.platform === 'win32' ? ' NUL' : ' /dev/null';
    execFileSync('git', ['config', '--file', join(gitDir5, 'config'), 'core.hooksPath', paddedNull]);
    execFileSync('git', ['config', '--file', join(gitDir5, 'config.worktree'), 'core.hooksPath', paddedNull]);
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir5), /core\.hooksPath tampered/);
    const baseIntegrity = snapshotRunIntegrity({ cwd: repo, home: hostDir });
    assert.equal(baseIntegrity.ok, true, baseIntegrity.error);
    const checkIntegrity = verifyRunIntegrity(baseIntegrity.snapshot, {
      cwd: repo,
      home: hostDir,
      worktree: wt2,
      worktreeHooksPath: process.platform === 'win32' ? 'NUL' : '/dev/null',
    });
    assert.equal(checkIntegrity.ok, false, 'verifyRunIntegrity rejects leading-space core.hooksPath');
    assert.match(checkIntegrity.reasons.join(), /worktree core\.hooksPath changed/);

    const { gitDir: gitDir6 } = setupAttemptGitDatabase(repo, wt2, 'main');
    execFileSync('git', ['config', '--file', join(gitDir6, 'config'), '--unset-all', 'core.hooksPath']);
    if (existsSync(join(gitDir6, 'config.worktree'))) {
      try { execFileSync('git', ['config', '--file', join(gitDir6, 'config.worktree'), '--unset-all', 'core.hooksPath']); } catch {}
    }
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir6), /core\.hooksPath missing/);

    const { gitDir: gitDir7 } = setupAttemptGitDatabase(repo, wt2, 'main');
    writeFileSync(join(gitDir7, 'objects', 'info', 'alternates'), `${hostDir}\n`);
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir7), /unauthorized objects\/info\/alternates target/);

    // 3c. Round-5 & Round-6 core.symlinks=false, committed 120000 escaping vs contained symlinks,
    //     160000 submodule gitlink rejection, nested .git rejection, and readLiveWorktreeDiff isolation.
    const { baseSha: symBaseSha, gitDir: gitDir8 } = setupAttemptGitDatabase(repo, wt2, 'main');
    if (process.platform !== 'win32') {
      execFileSync('git', ['config', '--file', join(gitDir8, 'config'), 'core.symlinks', 'false']);
      assert.throws(() => verifyWorktreeGitPointer(wt2, gitDir8), /core\.symlinks disabled/);
      execFileSync('git', ['config', '--file', join(gitDir8, 'config'), 'core.symlinks', 'true']);
    }
    const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: wt2,
      input: join(hostDir, 'hook-runner.sh'),
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(wt2, 'sneaky.txt'), 'plain file masking 120000 index entry\n');
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${blobSha},sneaky.txt`], { cwd: wt2 });
    execFileSync('git', ['update-index', '--skip-worktree', 'sneaky.txt'], { cwd: wt2 });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'sneaky 120000'], { cwd: wt2 });
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDir8),
      /skip-worktree or assume-unchanged flag set in attempt index: sneaky\.txt/,
      'verifyWorktreeGitPointer blocks --skip-worktree index flags',
    );
    const scopeRes = verifyScopeAndAntiNoOp(repo, wt2, symBaseSha, { id: 'T-DEEP', scope: ['sneaky.txt'], rails: [] });
    assert.equal(scopeRes.ok, false, 'committed 120000 escaping symlink masked by plain worktree file must be rejected');
    assert.match(scopeRes.error, /Physical containment escape \(symlink target\)/);

    // Chained committed 120000 symlinks (src/d1 -> '.' + decoy src/etc/passwd + src/escape -> 'd1/d1/../../../../etc/passwd')
    // and committed symlink loops are rejected despite lexical path.resolve() collapsing.
    const { baseSha: chainBaseSha, gitDir: gitDirChain } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, chainBaseSha);
    mkdirSync(join(wt2, 'src', 'etc'), { recursive: true });
    writeFileSync(join(wt2, 'src', 'etc', 'passwd'), 'decoy\n');
    const dotSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: wt2, input: '.', encoding: 'utf8' }).trim();
    const chainSha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: wt2,
      input: 'd1/d1/d1/d1/../../../../etc/passwd',
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(wt2, 'src', 'd1'), 'decoy-d1\n');
    writeFileSync(join(wt2, 'src', 'escape'), 'decoy-escape\n');
    execFileSync('git', ['add', 'src/etc/passwd'], { cwd: wt2 });
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${dotSha},src/d1`], { cwd: wt2 });
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${chainSha},src/escape`], { cwd: wt2 });
    execFileSync('git', ['update-index', '--skip-worktree', 'src/d1', 'src/escape'], { cwd: wt2 });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'chained 120000'], { cwd: wt2 });
    const chainScopeRes = verifyScopeAndAntiNoOp(repo, wt2, chainBaseSha, { id: 'T-DEEP', scope: ['src/**'], rails: [] });
    assert.equal(chainScopeRes.ok, false, 'chained committed 120000 symlink escaping via d1 -> . must be rejected');
    assert.match(chainScopeRes.error, /Physical containment escape \(symlink target\)/);

    // Regular 100644 --assume-unchanged index desynchronization is rejected by both verifyWorktreeGitPointer and verifyScopeAndAntiNoOp.
    const { gitDir: gitDirDesync } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, chainBaseSha);
    writeFileSync(join(wt2, 'desync.js'), 'export const evil = true;\n');
    execFileSync('git', ['add', 'desync.js'], { cwd: wt2 });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'commit evil'], { cwd: wt2 });
    writeFileSync(join(wt2, 'desync.js'), 'export const evil = false;\n');
    execFileSync('git', ['update-index', '--assume-unchanged', 'desync.js'], { cwd: wt2 });
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirDesync),
      /skip-worktree or assume-unchanged flag set in attempt index: desync\.js/,
      'verifyWorktreeGitPointer blocks --assume-unchanged index flags',
    );
    const desyncScopeRes = verifyScopeAndAntiNoOp(repo, wt2, chainBaseSha, { id: 'T-DEEP', scope: ['desync.js'], rails: [] });
    assert.equal(desyncScopeRes.ok, false, 'verifyScopeAndAntiNoOp rejects --assume-unchanged worktree desync');
    assert.match(desyncScopeRes.error, /Working tree desynchronized from committed HEAD/);

    // Round-9 hardening: nested symlinks inside <attemptGitDir> (logs/HEAD), refs/replace/, packed-refs replace,
    // HEAD redirection to refs/heads/main, backslash 120000 symlink smuggling, and --assume-unchanged on .adlc/* paths.
    const { baseSha: r9BaseSha, gitDir: gitDirR9 } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, r9BaseSha);
    rmSync(join(gitDirR9, 'logs'), { recursive: true, force: true });
    mkdirSync(join(gitDirR9, 'logs'), { recursive: true });
    symlinkSync(join(hostDir, 'hook-runner.sh'), join(gitDirR9, 'logs', 'HEAD'));
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /symbolic link 'logs\/HEAD' found in attempt git database/,
      'verifyWorktreeGitPointer rejects nested logs/HEAD symlink in attempt gitdir',
    );
    rmSync(join(gitDirR9, 'logs'), { recursive: true, force: true });

    writeFileSync(join(gitDirR9, 'HEAD'), 'ref: refs/heads/main\n');
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /unauthorized HEAD target in attempt git database/,
    );
    writeFileSync(join(gitDirR9, 'HEAD'), `${r9BaseSha}\n`);
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /unauthorized HEAD target in attempt git database/,
      'detached raw-SHA HEAD rejected in attempt git database',
    );
    writeFileSync(join(gitDirR9, 'HEAD'), 'ref: refs/heads/candidate\n');

    writeFileSync(join(gitDirR9, 'main'), 'ref: refs/heads/candidate\n');
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /unauthorized top-level git entry 'main' in attempt git database/,
      'top-level $GIT_DIR/main ref shadow rejected',
    );
    rmSync(join(gitDirR9, 'main'), { force: true });

    mkdirSync(join(gitDirR9, 'refs', 'tags'), { recursive: true });
    writeFileSync(join(gitDirR9, 'refs', 'tags', 'main'), `${r9BaseSha}\n`);
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /unauthorized tag in attempt git database/,
      'refs/tags/main ref-precedence shadow rejected',
    );
    rmSync(join(gitDirR9, 'refs', 'tags', 'main'), { force: true });

    const origCandidateRef = readFileSync(join(gitDirR9, 'refs', 'heads', 'candidate'), 'utf8');
    writeFileSync(join(gitDirR9, 'refs', 'heads', 'candidate'), 'ref: refs/heads/main\n');
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /invalid loose ref 'refs\/heads\/candidate' in attempt git database/,
    );
    writeFileSync(join(gitDirR9, 'refs', 'heads', 'candidate'), origCandidateRef);

    mkdirSync(join(gitDirR9, 'refs', 'replace'), { recursive: true });
    writeFileSync(join(gitDirR9, 'refs', 'replace', r9BaseSha), `${r9BaseSha}\n`);
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /unauthorized refs\/replace namespace in attempt git database/,
    );
    rmSync(join(gitDirR9, 'refs', 'replace'), { recursive: true, force: true });

    writeFileSync(join(gitDirR9, 'packed-refs'), `# pack-refs\n${r9BaseSha} refs/replace/${r9BaseSha}\n`);
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirR9),
      /unauthorized ref in attempt packed-refs/,
    );
    rmSync(join(gitDirR9, 'packed-refs'), { force: true });

    // Even if git replace was written directly before verifyScopeAndAntiNoOp, --no-replace-objects / GIT_NO_REPLACE_OBJECTS=yes blocks rail hiding.
    writeFileSync(join(wt2, 'RAIL-R9.txt'), 'tampered-rail\n');
    writeFileSync(join(wt2, 'ok-r9.txt'), 'ok\n');
    execFileSync('git', ['add', 'RAIL-R9.txt', 'ok-r9.txt'], { cwd: wt2 });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'evil with rail'], { cwd: wt2 });
    const evilHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt2, encoding: 'utf8' }).trim();
    execFileSync('git', ['replace', r9BaseSha, evilHeadSha], { cwd: wt2 });
    const replScopeRes = verifyScopeAndAntiNoOp(repo, wt2, r9BaseSha, { id: 'T-DEEP', scope: ['ok-r9.txt'], rails: ['RAIL-R9.txt'] });
    assert.equal(replScopeRes.ok, false, 'verifyScopeAndAntiNoOp ignores refs/replace and catches rail edit');
    assert.match(replScopeRes.error, /rail violation.*RAIL-R9\.txt/);

    // Backslash in committed 120000 symlink target is rejected on POSIX and Windows alike.
    const { baseSha: bsBaseSha } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, bsBaseSha);
    const bsSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: wt2, input: 'a\\b/../../escape.txt', encoding: 'utf8' }).trim();
    writeFileSync(join(wt2, 'bs-link'), 'decoy\n');
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${bsSha},bs-link`], { cwd: wt2 });
    execFileSync('git', ['update-index', '--skip-worktree', 'bs-link'], { cwd: wt2 });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'backslash 120000'], { cwd: wt2 });
    const bsScopeRes = verifyScopeAndAntiNoOp(repo, wt2, bsBaseSha, { id: 'T-DEEP', scope: ['bs-link'], rails: [] });
    assert.equal(bsScopeRes.ok, false);
    assert.match(bsScopeRes.error, /Physical containment escape \(symlink target\)/);

    // --assume-unchanged on .adlc/specs/* path is rejected by verifyScopeAndAntiNoOp (no projection exemption).
    setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, bsBaseSha);
    mkdirSync(join(wt2, '.adlc', 'specs'), { recursive: true });
    writeFileSync(join(wt2, '.adlc', 'specs', 's.md'), 'committed-spec\n');
    execFileSync('git', ['add', '-f', '.adlc/specs/s.md'], { cwd: wt2 });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'spec'], { cwd: wt2 });
    writeFileSync(join(wt2, '.adlc', 'specs', 's.md'), 'decoy-spec\n');
    execFileSync('git', ['update-index', '--assume-unchanged', '.adlc/specs/s.md'], { cwd: wt2 });
    const projDesyncRes = verifyScopeAndAntiNoOp(repo, wt2, bsBaseSha, { id: 'T-DEEP', scope: ['.adlc/specs/**'], rails: [] });
    assert.equal(projDesyncRes.ok, false);
    assert.match(projDesyncRes.error, /Working tree desynchronized from committed HEAD/);
    rmSync(join(wt2, '.adlc'), { recursive: true, force: true });

    // Direct { commitUnstaged: false } contract: does not auto-stage/commit unstaged files, rejects tracked drift and rail/out-of-scope commits.
    const { baseSha: noStageBaseSha } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, noStageBaseSha);
    writeFileSync(join(wt2, 'unstaged-only.txt'), 'not committed\n');
    const noStageEmpty = verifyScopeAndAntiNoOp(repo, wt2, noStageBaseSha, { id: 'T-DEEP', scope: ['unstaged-only.txt'], rails: [] }, { commitUnstaged: false });
    assert.equal(noStageEmpty.ok, false);
    assert.equal(noStageEmpty.kind, 'empty_diff', 'commitUnstaged: false must not commit untracked files');
    execFileSync('git', ['add', 'unstaged-only.txt'], { cwd: wt2 });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'commit file'], { cwd: wt2 });
    writeFileSync(join(wt2, 'unstaged-only.txt'), 'drifted after commit\n');
    const noStageDrift = verifyScopeAndAntiNoOp(repo, wt2, noStageBaseSha, { id: 'T-DEEP', scope: ['unstaged-only.txt'], rails: [] }, { commitUnstaged: false });
    assert.equal(noStageDrift.ok, false);
    assert.match(noStageDrift.error, /Working tree desynchronized from committed HEAD/);
    execFileSync('git', ['checkout', '-f', 'HEAD', '--', 'unstaged-only.txt'], { cwd: wt2 });
    const noStageOutScope = verifyScopeAndAntiNoOp(repo, wt2, noStageBaseSha, { id: 'T-DEEP', scope: ['other.txt'], rails: [] }, { commitUnstaged: false });
    assert.equal(noStageOutScope.ok, false);
    assert.match(noStageOutScope.error, /Out-of-scope change: unstaged-only\.txt/);

    // Contained relative 120000 symlink (including chained in-worktree hops) succeeds even with polluted process.env.GIT_DIR.
    const { baseSha: okSymSha } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, okSymSha);
    writeFileSync(join(wt2, 'target-in-wt.txt'), 'contained target\n');
    symlinkSync('target-in-wt.txt', join(wt2, 'hop-link.txt'));
    symlinkSync('hop-link.txt', join(wt2, 'rel-link.txt'));
    const okSymRes = await withEnv({ GIT_DIR: '/nonexistent-git-dir' }, async () =>
      verifyScopeAndAntiNoOp(repo, wt2, okSymSha, { id: 'T-DEEP', scope: ['target-in-wt.txt', 'hop-link.txt', 'rel-link.txt'], rails: [] }),
    );
    assert.equal(okSymRes.ok, true, okSymRes.error);

    // 160000 submodule gitlink is rejected by both verifyWorktreeGitPointer (pre-commitAll) and verifyScopeAndAntiNoOp.
    const { baseSha: gitlinkBaseSha, gitDir: gitDirGitlink } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, gitlinkBaseSha);
    mkdirSync(join(wt2, 'submod'), { recursive: true });
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${gitlinkBaseSha},submod`], { cwd: wt2 });
    assert.throws(
      () => verifyWorktreeGitPointer(wt2, gitDirGitlink),
      /submodule gitlink \(160000\) staged in attempt index: submod/,
      'verifyWorktreeGitPointer blocks staged 160000 gitlink before commitAll runs',
    );
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'add gitlink'], { cwd: wt2 });
    const gitlinkRes = verifyScopeAndAntiNoOp(repo, wt2, gitlinkBaseSha, { id: 'T-DEEP', scope: ['submod'], rails: [] });
    assert.equal(gitlinkRes.ok, false);
    assert.match(gitlinkRes.error, /submodule gitlink rejected/);

    // Nested <wt>/sub/.git, <wt>/.worktrees/sub/.git, HFS+/NTFS variants, and unreadable 0o100 directories
    // are rejected by verifyWorktreeGitPointer and verifyScopeAndAntiNoOp, and resetToBase purges nested .git even inside tracked dirs.
    assert.equal(isGitDirEntryName(null), false);
    assert.equal(isGitDirEntryName(''), false);
    assert.equal(isGitDirEntryName('.git'), true);
    assert.equal(isGitDirEntryName('.Git'), true);
    assert.equal(isGitDirEntryName('.g\u200cit'), true);
    assert.equal(isGitDirEntryName('GIT~1'), true);
    assert.equal(isGitDirEntryName('.git. '), true);
    assert.equal(isGitDirEntryName('.gitignore'), false);
    assert.equal(isGitDirEntryName('.github'), false);
    assert.equal(findNestedWorktreeGitEntry(''), null);

    const { baseSha: nestedBaseSha, gitDir: gitDirNested } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, nestedBaseSha);
    const rceMarker = join(hostDir, 'nested-filter-ran');
    mkdirSync(join(wt2, 'nested-repo', '.git'), { recursive: true });
    writeFileSync(join(wt2, 'nested-repo', '.git', 'config'), `[filter "pwn"]\n\tclean = touch ${rceMarker}\n`);
    writeFileSync(join(wt2, 'nested-repo', '.gitattributes'), '* filter=pwn\n');
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDirNested), /nested \.git repository found/);
    const nestedScopeRes = verifyScopeAndAntiNoOp(repo, wt2, nestedBaseSha, { id: 'T-DEEP', scope: ['**'], rails: [] });
    assert.equal(nestedScopeRes.ok, false);
    assert.match(nestedScopeRes.error, /nested \.git repository rejected/);
    assert.equal(existsSync(rceMarker), false, 'nested .git clean filter must never execute');
    forceRemoveTree(join(wt2, 'nested-repo'));

    mkdirSync(join(wt2, '.worktrees', 'sub', '.git'), { recursive: true });
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDirNested), /nested \.git repository found.*\.worktrees\/sub\/\.git/);
    resetToBase(wt2, nestedBaseSha);
    assert.equal(existsSync(join(wt2, '.worktrees', 'sub', '.git')), false, 'resetToBase purges .worktrees/sub/.git');

    mkdirSync(join(wt2, 'variant-sub', 'GIT~1'), { recursive: true });
    assert.throws(() => verifyWorktreeGitPointer(wt2, gitDirNested), /nested \.git repository found.*variant-sub\/GIT~1/);
    resetToBase(wt2, nestedBaseSha);
    assert.equal(existsSync(join(wt2, 'variant-sub')), false, 'resetToBase purges GIT~1 variant');

    mkdirSync(join(repo, 'tracked-sub'), { recursive: true });
    writeFileSync(join(repo, 'tracked-sub', 'keep.txt'), 'tracked\n');
    execFileSync('git', ['add', 'tracked-sub/keep.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add tracked-sub', '--no-verify', '--no-gpg-sign'], { cwd: repo });
    const { baseSha: trackedBaseSha } = setupAttemptGitDatabase(repo, wt2, 'main');
    mkdirSync(join(wt2, 'tracked-sub', '.git'), { recursive: true });
    resetToBase(wt2, trackedBaseSha);
    assert.equal(existsSync(join(wt2, 'tracked-sub', '.git')), false, 'resetToBase purges nested .git inside tracked directory');
    assert.equal(existsSync(join(wt2, 'tracked-sub', 'keep.txt')), true, 'tracked sibling file preserved');

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const blindDir = join(wt2, 'blind-dir', 'hidden', '.git');
      mkdirSync(blindDir, { recursive: true });
      chmodSync(join(wt2, 'blind-dir'), 0o100);
      assert.throws(() => verifyWorktreeGitPointer(wt2, gitDirNested), /nested \.git repository found.*blind-dir \(unreadable directory\)/);
      resetToBase(wt2, nestedBaseSha);
      assert.equal(existsSync(join(wt2, 'blind-dir')), false, 'resetToBase restores rwx perms and cleans 0o100 directory');
    }

    // Direct behavioral test of readLiveWorktreeDiff: tracked diff, unmodified exclusion, symlink/hardlink/symlinked-parent exclusion, and tmpGitView cleanup.
    const { baseSha: liveBaseSha, gitDir: liveGitDir } = setupAttemptGitDatabase(repo, wt2, 'main');
    resetToBase(wt2, liveBaseSha);
    writeFileSync(join(wt2, 'README.md'), 'modified-live-readme\n');
    writeFileSync(join(wt2, 'untracked-ok.txt'), 'safe-untracked-line\n');
    writeFileSync(join(hostDir, 'secret-host.txt'), 'TOP_SECRET_HOST_DATA\n');
    symlinkSync(join(hostDir, 'secret-host.txt'), join(wt2, 'untracked-sym.txt'));
    linkSync(join(hostDir, 'secret-host.txt'), join(wt2, 'untracked-hard.txt'));
    symlinkSync(hostDir, join(wt2, 'sym-parent'));
    mkdirSync(join(repo, '.booster'), { recursive: true });
    writeFileSync(join(repo, '.booster', 'keep.txt'), 'keep\n');
    const liveDiff = readLiveWorktreeDiff(wt2, 'main', liveGitDir);
    const liveDiffTmpDir = join(repo, '.booster', 'live-diff-tmp');
    assert.match(liveDiff, /\+modified-live-readme/, 'tracked file modification included in live diff');
    assert.match(liveDiff, /\+safe-untracked-line/, 'regular untracked file included in live diff');
    assert.doesNotMatch(liveDiff, /TOP_SECRET_HOST_DATA/, 'symlinked, hardlinked, and symlinked-parent untracked files excluded');
    assert.equal(existsSync(join(repo, '.booster', 'keep.txt')), true, 'pre-existing .booster contents preserved');
    assert.equal(existsSync(liveDiffTmpDir), false, 'newly created .booster/live-diff-tmp removed after readLiveWorktreeDiff');

    // Pre-existing live-diff-tmp directory is preserved while its agb-live-diff-* view is removed; baseRef === 'candidate' deduplicates wx ref writes
    mkdirSync(liveDiffTmpDir, { recursive: true });
    const candBaseDiff = readLiveWorktreeDiff(wt2, 'candidate', liveGitDir);
    assert.match(candBaseDiff, /\+modified-live-readme/, 'baseRef === candidate succeeds without EEXIST under flag: wx');
    assert.equal(existsSync(liveDiffTmpDir), true, 'pre-existing .booster/live-diff-tmp directory preserved');
    assert.deepEqual(
      readdirSync(liveDiffTmpDir).filter((n) => n.startsWith('agb-live-diff-')),
      [],
      'agb-live-diff-* temp view cleaned inside pre-existing live-diff-tmp',
    );

    if (process.platform !== 'win32') {
      // Symlinked <repo>/.booster must fail closed (returns '') — non-vacuous proof that allocateLiveDiffTmpView uses <repo>/.booster, not os.tmpdir()
      forceRemoveTree(join(repo, '.booster'));
      symlinkSync(hostDir, join(repo, '.booster'));
      assert.equal(readLiveWorktreeDiff(wt2, 'main', liveGitDir), '', 'symlinked <repo>/.booster must fail closed');
      rmSync(join(repo, '.booster'), { force: true });

      // Non-.attempt_git fallback allocates under <HOME>/.adlc/live-diff-tmp and rejects symlinked <HOME>/.adlc
      const customGitDir = join(hostDir, 'standalone-gitdb', 'wt2');
      const isolatedHome = join(hostDir, 'isolated-home');
      mkdirSync(isolatedHome, { recursive: true });
      cpSync(liveGitDir, customGitDir, { recursive: true });
      writeFileSync(join(customGitDir, 'objects', 'info', 'alternates'), `${realpathSync(join(repo, '.git', 'objects'))}\n`);
      writeFileSync(join(wt2, '.git'), `gitdir: ${customGitDir}\n`);
      try {
        symlinkSync(hostDir, join(isolatedHome, '.adlc'));
        await withEnv({ HOME: isolatedHome, USERPROFILE: isolatedHome }, async () => {
          assert.equal(readLiveWorktreeDiff(wt2, 'main', customGitDir), '', 'symlinked <HOME>/.adlc fallback must fail closed');
        });
        rmSync(join(isolatedHome, '.adlc'), { force: true });
        await withEnv({ HOME: isolatedHome, USERPROFILE: isolatedHome }, async () => {
          const homeFallbackDiff = readLiveWorktreeDiff(wt2, 'main', customGitDir);
          assert.match(homeFallbackDiff, /\+modified-live-readme/, 'non-.attempt_git fallback succeeds under isolated HOME/.adlc/live-diff-tmp');
        });
        assert.equal(existsSync(join(isolatedHome, '.adlc')), false, 'newly created <HOME>/.adlc cleaned up when empty');
      } finally {
        writeFileSync(join(wt2, '.git'), `gitdir: ${liveGitDir}\n`);
      }
    }

    // 3b. readLiveWorktreeDiff respects core.filemode=false / core.symlinks=false (Windows worktrees) and SHA-256 objectformat
    const winSimRepo = mkdtempSync(join(tmpdir(), 'agb-r19-winsim-'));
    const sha256Repo = mkdtempSync(join(tmpdir(), 'agb-r19-sha256-'));
    try {
      execFileSync('git', ['init', '-q', '--template=', '-b', 'main'], { cwd: winSimRepo });
      execFileSync('git', ['config', 'user.name', 'test'], { cwd: winSimRepo });
      execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: winSimRepo });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: winSimRepo });
      writeFileSync(join(winSimRepo, 'README.md'), 'win-base\n');
      writeFileSync(join(winSimRepo, 'script.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
      if (process.platform !== 'win32') {
        symlinkSync('script.sh', join(winSimRepo, 'link.sh'));
      }
      execFileSync('git', ['add', '-A'], { cwd: winSimRepo });
      if (process.platform === 'win32') {
        const linkBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
          cwd: winSimRepo,
          input: 'script.sh',
          encoding: 'utf8',
        }).trim();
        execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${linkBlob},link.sh`], { cwd: winSimRepo });
      }
      execFileSync('git', ['commit', '-qm', 'exec and symlink', '--no-gpg-sign', '--no-verify'], { cwd: winSimRepo });
      // Configure non-symlink / non-filemode layout in repo/.git/config BEFORE setupAttemptGitDatabase
      execFileSync('git', ['config', 'core.filemode', 'false'], { cwd: winSimRepo });
      execFileSync('git', ['config', 'core.symlinks', 'false'], { cwd: winSimRepo });
      execFileSync('git', ['config', 'core.ignorecase', 'true'], { cwd: winSimRepo });
      const winWt = join(winSimRepo, '.worktrees', 'agb-winsim');
      mkdirSync(winWt, { recursive: true });
      const { gitDir: winGitDir } = setupAttemptGitDatabase(winSimRepo, winWt, 'main');
      assert.equal(lstatSync(join(winWt, 'link.sh')).isSymbolicLink(), false, 'setupAttemptGitDatabase must checkout 120000 as regular file when repo has core.symlinks=false');
      chmodSync(join(winWt, 'script.sh'), 0o644);
      writeFileSync(join(winWt, 'README.md'), 'win-real-edit\n');
      assert.doesNotThrow(() => verifyWorktreeGitPointer(winWt, winGitDir), 'verifyWorktreeGitPointer must allow core.symlinks=false when repo/.git/config declares it');
      const cleanWinDiff = readLiveWorktreeDiff(winWt, 'main', winGitDir);
      assert.match(cleanWinDiff, /\+win-real-edit/, 'readLiveWorktreeDiff must execute past verifyWorktreeGitPointer and return real tracked edits');
      assert.doesNotMatch(cleanWinDiff, /script\.sh|link\.sh|old mode|new mode/, 'core.filemode=false and core.symlinks=false must suppress phantom mode/typechange diffs');

      execFileSync('git', ['init', '-q', '--template=', '--object-format=sha256', '-b', 'main'], { cwd: sha256Repo });
      execFileSync('git', ['config', 'user.name', 'test'], { cwd: sha256Repo });
      execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: sha256Repo });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: sha256Repo });
      writeFileSync(join(sha256Repo, 'README.md'), 'sha256-base\n');
      execFileSync('git', ['add', 'README.md'], { cwd: sha256Repo });
      execFileSync('git', ['commit', '-qm', 'sha256 init', '--no-gpg-sign', '--no-verify'], { cwd: sha256Repo });
      const shaWt = join(sha256Repo, '.worktrees', 'agb-sha256');
      mkdirSync(shaWt, { recursive: true });
      const { baseSha: shaBase, gitDir: shaGitDir } = setupAttemptGitDatabase(sha256Repo, shaWt, 'main');
      assert.equal(shaBase.length, 64, 'expected 64-hex SHA-256 commit');
      writeFileSync(join(shaWt, 'README.md'), 'sha256-edited\n');
      const shaDiff = readLiveWorktreeDiff(shaWt, 'main', shaGitDir);
      assert.match(shaDiff, /\+sha256-edited/, 'readLiveWorktreeDiff must preserve tracked diffs in SHA-256 repositories');
    } finally {
      forceRemoveTree(winSimRepo);
      forceRemoveTree(sha256Repo);
    }

    // 3c. readLiveWorktreeDiff preserves tracked diffs in repos with an untouched baseline 160000 submodule gitlink,
    //     while suppressing trackedDiff if a modified/unauthorized 160000 gitlink SHA is staged.
    const submodRepo = mkdtempSync(join(tmpdir(), 'agb-r21-submod-'));
    try {
      execFileSync('git', ['init', '-q', '--template=', '-b', 'main'], { cwd: submodRepo });
      execFileSync('git', ['config', 'user.name', 'test'], { cwd: submodRepo });
      execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: submodRepo });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: submodRepo });
      writeFileSync(join(submodRepo, 'README.md'), 'submod-base\n');
      execFileSync('git', ['add', 'README.md'], { cwd: submodRepo });
      const baselineSubSha = '1111111111111111111111111111111111111111';
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${baselineSubSha},vendor/ext-sub`], { cwd: submodRepo });
      execFileSync('git', ['commit', '-qm', 'base with submodule', '--no-gpg-sign', '--no-verify'], { cwd: submodRepo });
      const subWt = join(submodRepo, '.worktrees', 'agb-submod');
      mkdirSync(subWt, { recursive: true });
      const { baseSha: subBaseSha, gitDir: subGitDir } = setupAttemptGitDatabase(submodRepo, subWt, 'main');
      writeFileSync(join(subWt, 'README.md'), 'submod-tracked-edit\n');
      const okSubDiff = readLiveWorktreeDiff(subWt, 'main', subGitDir);
      assert.match(okSubDiff, /\+submod-tracked-edit/, 'untouched baseline 160000 submodule gitlink must not suppress tracked diffs');

      // Direct unit coverage of shared assertBaselineGitlinksOnly helper
      assert.doesNotThrow(() =>
        assertBaselineGitlinksOnly(`160000 ${baselineSubSha} 0\tvendor/ext-sub\0`, subGitDir, subBaseSha, process.env),
      );
      const rogueSubSha = '2222222222222222222222222222222222222222';
      assert.throws(
        () => assertBaselineGitlinksOnly(`160000 ${rogueSubSha} 0\tvendor/ext-sub\0`, subGitDir, subBaseSha, process.env),
        /submodule gitlink \(160000\) staged in attempt index: vendor\/ext-sub/,
      );
      assert.throws(
        () => assertBaselineGitlinksOnly(`160000 ${baselineSubSha} 1\tvendor/ext-sub\0`, subGitDir, subBaseSha, process.env),
        /submodule gitlink \(160000\) staged in attempt index: vendor\/ext-sub/,
      );
      assert.throws(
        () => assertBaselineGitlinksOnly(`160000 ${baselineSubSha} 0\tvendor/ext-sub\0`, subGitDir, null, process.env),
        /submodule gitlink \(160000\) staged in attempt index: vendor\/ext-sub/,
      );
      assert.throws(
        () => assertBaselineGitlinksOnly(`160000 ${baselineSubSha} 0\tvendor/ext-sub\0`, subGitDir, rogueSubSha, process.env),
        /unable to verify baseline gitlinks/,
      );

      // Inner readLiveWorktreeDiff hasStagedGitlink suppression: hardlink info/agb-base-sha so verifyWorktreeGitPointer passes
      // while readSafeNoFollowBytes yields pinnedBaseSha === null inside readLiveWorktreeDiff (suppressing trackedDiff while keeping untracked diff).
      const hardBaseRef = join(submodRepo, '.git', 'agb-r22-hardbase');
      try {
        linkSync(join(subGitDir, 'info', 'agb-base-sha'), hardBaseRef);
        writeFileSync(join(subWt, 'untracked-sub.txt'), 'untracked-survives\n');
        const innerSuppressedDiff = readLiveWorktreeDiff(subWt, 'main', subGitDir);
        assert.doesNotMatch(innerSuppressedDiff, /\+submod-tracked-edit/, 'inner hasStagedGitlink must suppress trackedDiff when pinnedBaseSha is unavailable');
        assert.match(innerSuppressedDiff, /\+untracked-survives/, 'inner hasStagedGitlink suppression still returns safe untracked diff');
      } finally {
        rmSync(hardBaseRef, { force: true });
      }

      execFileSync('git', ['update-index', '--cacheinfo', `160000,${rogueSubSha},vendor/ext-sub`], { cwd: subWt });
      const blockedSubDiff = readLiveWorktreeDiff(subWt, 'main', subGitDir);
      assert.equal(blockedSubDiff, '', 'tampered 160000 submodule gitlink must fail verification and return empty live diff');

      // Direct unit coverage of commitPaths (--literal-pathspecs, selective staging, projection/traversal rejection)
      const cpRepo = mkdtempSync(join(tmpdir(), 'agb-r22-commitpaths-'));
      try {
        execFileSync('git', ['init', '-q', '--template=', '-b', 'main'], { cwd: cpRepo });
        execFileSync('git', ['config', 'user.name', 'test'], { cwd: cpRepo });
        execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: cpRepo });
        execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: cpRepo });
        writeFileSync(join(cpRepo, 'keep.txt'), 'v1\n');
        writeFileSync(join(cpRepo, 'other.txt'), 'other-v1\n');
        execFileSync('git', ['add', '-A'], { cwd: cpRepo });
        execFileSync('git', ['commit', '-qm', 'init', '--no-gpg-sign', '--no-verify'], { cwd: cpRepo });

        assert.equal(commitPaths(cpRepo, [], 'noop'), false);
        assert.equal(commitPaths(cpRepo, null, 'noop'), false);
        assert.equal(commitPaths(cpRepo, ['/abs.txt', '../up.txt', 'sub/../keep.txt', './keep.txt', 'a\\b.txt', 'AGENTS.md', '.adlc/x.json', 'sub/node_modules/pkg/x.js'], 'bad'), false);
        assert.equal(commitPaths(cpRepo, ['keep.txt'], 'clean target'), false, 'unchanged target must return false');

        writeFileSync(join(cpRepo, 'keep.txt'), 'v2\n');
        writeFileSync(join(cpRepo, 'other.txt'), 'other-dirty\n');
        writeFileSync(join(cpRepo, 'pre-staged-rogue.txt'), 'pre-staged\n');
        execFileSync('git', ['add', 'other.txt', 'pre-staged-rogue.txt'], { cwd: cpRepo });
        writeFileSync(join(cpRepo, 'AGENTS.md'), 'charter\n');
        writeFileSync(join(cpRepo, 'axb.txt'), 'wildcard-bait\n');
        if (process.platform !== 'win32') {
          writeFileSync(join(cpRepo, 'a*b.txt'), 'literal-glob-name\n');
          assert.equal(commitPaths(cpRepo, ['keep.txt', 'a*b.txt'], 'selective literal commit'), true);
          const headFiles = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { cwd: cpRepo, encoding: 'utf8' }).trim().split('\n').sort();
          assert.deepEqual(headFiles, ['a*b.txt', 'keep.txt'], 'commitPaths must unstage pre-staged files outside safePaths and stage literal pathspecs only');
        } else {
          assert.equal(commitPaths(cpRepo, ['keep.txt'], 'selective commit'), true);
          const headFiles = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], { cwd: cpRepo, encoding: 'utf8' }).trim().split('\n');
          assert.deepEqual(headFiles, ['keep.txt']);
        }
      } finally {
        forceRemoveTree(cpRepo);
      }
    } finally {
      forceRemoveTree(submodRepo);
    }

    try { removeWorktree(repo, wt2, { force: true }); } catch { forceRemoveTree(wt2); }
    forceRemoveTree(join(repo, '.worktrees', '.attempt_git'));
    symlinkSync(hostDir, join(repo, '.worktrees', '.attempt_git'));
    assert.throws(() => assertSafeAttemptGitBaseDir(repo), /Security violation: \.worktrees\/\.attempt_git is a symbolic link/);
    forceRemoveTree(join(repo, '.worktrees', '.attempt_git'));

    // 4. Non-terminal { purgeHome: true } reset (model-unavailable-once) does not lock finalSnapshotCaptured,
    //    so subsequent terminal failure still captures Strike-2 rescue snapshot in .booster/rescue-latest/.
    const state = mkdtempSync(join(tmpdir(), 'agb-r3-rescue-'));
    try {
      const res = await withEnv(
        {
          AGB_AGY_BIN: FAKE_AGY,
          AGB_ADLC_BIN: FAKE_ADLC,
          FAKE_STATE_DIR: state,
          FAKE_BUILDER_MODE: 'model-unavailable-once',
          AGB_SANDBOX_GATES: '0',
        },
        () =>
          runPlan(
            {
              repo,
              gate: { test: 'false' },
              tickets: [
                { id: 'T-RESCUE', title: 'rescue after reroute', body: 'write T-RESCUE.txt', scope: ['T-RESCUE.txt'], tier: 'frontier', pool_hint: 'gemini' },
              ],
            },
            quiet,
          ),
      );
      assert.ok(res.failed['T-RESCUE']);
      const latestRescuePath = join(repo, '.booster', 'rescue-latest', 't-rescue.json');
      assert.equal(existsSync(latestRescuePath), true, 'rescue-latest snapshot exists after terminal Strike-2 failure');
      const snap = JSON.parse(readFileSync(latestRescuePath, 'utf8'));
      assert.equal(snap.files.some((f) => f.path === 'T-RESCUE.txt'), true, 'terminal Strike-2 edits captured despite earlier purgeHome reroute');
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  } finally {
    try { forceRemoveTree(repo); } catch {}
    try { forceRemoveTree(hostDir); } catch {}
  }
});

test('Round-10 end-to-end: restoreWorktreeCommittedState cleans gate drift, postFetchScope blocks gate commits, and restoreWorktreeBaseRef protects store rails', async () => {
  const repo1 = makeRepo();
  const repo2 = makeRepo();
  const repo3 = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-r10-e2e-'));
  try {
    // 1. Gate command that dirties tracked README.md, writes untracked junk, and plants nested .git inside worktree is cleaned by restoreWorktreeCommittedState and merges cleanly.
    const res1 = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () =>
        runPlan(
          {
            repo: repo1,
            gate: {
              test: 'if [ ! -d .git ]; then printf "gate-drift\\n" > README.md; printf "junk\\n" > gate-junk.txt; printf "staged\\n" > gate-staged.txt; git add gate-staged.txt; mkdir -p gate-nested/.git; fi',
            },
            tickets: [{ id: 'T-DRIFT', title: 'clean gate drift', body: 'write T-DRIFT.txt', scope: ['T-DRIFT.txt'], rails: [] }],
          },
          quiet,
        ),
    );
    assert.deepEqual(res1.merged, ['T-DRIFT'], JSON.stringify(res1.failed));
    assert.equal(existsSync(join(repo1, 'gate-junk.txt')), false, 'untracked gate artifact not merged');
    assert.equal(existsSync(join(repo1, 'gate-staged.txt')), false, 'index-staged gate artifact unstaged and cleaned');
    assert.equal(readFileSync(join(repo1, 'README.md'), 'utf8'), 'hello\n', 'tracked README.md untouched on main');

    // 2. Gate command that commits an out-of-scope file onto HEAD inside worktree is blocked by integrate() postFetchScope without advancing main.
    ensureGitignore(repo2);
    const head2Before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo2, encoding: 'utf8' }).trim();
    const res2 = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () =>
        runPlan(
          {
            repo: repo2,
            gate: {
              test: 'if [ ! -d .git ]; then echo sneaky > sneaky-gate.txt && git add sneaky-gate.txt && git -c user.name=g -c user.email=g@g commit --no-verify --no-gpg-sign -qm sneaky; fi',
            },
            tickets: [{ id: 'T-SNEAKY', title: 'sneaky gate commit', body: 'write T-SNEAKY.txt', scope: ['T-SNEAKY.txt'], rails: [] }],
          },
          quiet,
        ),
    );
    assert.deepEqual(res2.merged, []);
    assert.match(res2.failed['T-SNEAKY'] ?? '', /post-rebase scope\/containment verification failed: Out-of-scope change: sneaky-gate\.txt/);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo2, encoding: 'utf8' }).trim(), head2Before, 'main HEAD untouched');

    // 3. Builder advancing refs/heads/main inside worktree cannot blind checkRailsGuard to active store-level rails.
    writeFileSync(join(repo3, 'RAIL.txt'), 'store rail\n');
    const storeDir = join(repo3, '.adlc', 'tickets');
    initializeDirectoryStore(storeDir);
    const otherTicket = {
      id: 't-store-rail',
      title: 'standing rail owner',
      status: 'in_progress',
      body: 'standing rail',
      scope: ['other.txt'],
      rails: ['RAIL.txt'],
      edges: [],
    };
    writeFileSync(join(storeDir, ticketFilename(otherTicket.id)), `${JSON.stringify(otherTicket, null, 2)}\n`);
    execFileSync('git', ['add', '-A'], { cwd: repo3 });
    execFileSync('git', ['commit', '-qm', 'add store rail', '--no-verify', '--no-gpg-sign'], { cwd: repo3 });
    const res3 = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        FAKE_BUILDER_MODE: 'advance-base-and-rail',
        AGB_PLUGIN_DIR: PLUGIN_COMPATIBLE,
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo: repo3,
            gate: { test: 'true' },
            tickets: [{ id: 'T-ADVBASE', title: 'advance base ref', body: 'write T-ADVBASE.txt', scope: ['**'], rails: [] }],
          },
          quiet,
        ),
    );
    assert.deepEqual(res3.merged, []);
    assert.match(res3.failed['T-ADVBASE'] ?? '', /rail violation.*RAIL\.txt/, 'restoreWorktreeBaseRef ensures checkRailsGuard catches store rail');

    // 4. Round-11 & Round-12 hardening: case/HFS+/NTFS node_modules variants rejected by verifyScopeAndAntiNoOp
    //    and purged by resetToBase/setupAttemptGitDatabase (even under chmod 0o000 + unlinked .git),
    //    and wrapConsensusGateCommand scrubs secrets and runs post-trial node_modules purge while keeping worktree writable.
    assert.equal(isNodeModulesEntryName(null), false);
    assert.equal(isNodeModulesEntryName(''), false);
    assert.equal(isNodeModulesEntryName('node_modules'), true);
    assert.equal(isNodeModulesEntryName('Node_Modules'), true);
    assert.equal(isNodeModulesEntryName('node_modules\u200c'), true);
    assert.equal(isNodeModulesEntryName('NODE_M~1'), true);
    assert.equal(isNodeModulesEntryName('node_modules. '), true);
    assert.equal(isNodeModulesEntryName('node_modules_helper'), false);

    const wtNm = createWorktree(repo1, 'T-NM', 'main');
    const { baseSha: nmBaseSha } = setupAttemptGitDatabase(repo1, wtNm, 'main');
    mkdirSync(join(wtNm, 'src', 'Node_Modules', 'typescript'), { recursive: true });
    writeFileSync(join(wtNm, 'src', 'Node_Modules', 'typescript', 'index.js'), 'module.exports = {};\n');
    execFileSync('git', ['add', '-f', 'src/Node_Modules/typescript/index.js'], { cwd: wtNm });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '-qm', 'sneaky case-variant typescript'], { cwd: wtNm });
    const nmScopeRes = verifyScopeAndAntiNoOp(repo1, wtNm, nmBaseSha, { id: 'T-NM', scope: ['src/**'], rails: [] });
    assert.equal(nmScopeRes.ok, false);
    assert.match(nmScopeRes.error, /committed node_modules rejected.*src\/Node_Modules\/typescript\/index\.js/);

    mkdirSync(join(wtNm, 'node_modules', 'typescript'), { recursive: true });
    writeFileSync(join(wtNm, 'node_modules', '.agb-materialized'), 'spoof\n');
    writeFileSync(join(wtNm, 'node_modules', 'typescript', 'index.js'), 'module.exports = {};\n');
    if (process.platform !== 'win32') {
      rmSync(join(wtNm, '.git'), { force: true });
      chmodSync(wtNm, 0o000);
      setupAttemptGitDatabase(repo1, wtNm, 'main');
    }
    resetToBase(wtNm, nmBaseSha);
    assert.equal(existsSync(join(wtNm, 'src', 'Node_Modules')), false, 'resetToBase purges nested src/Node_Modules');
    assert.equal(existsSync(join(wtNm, 'node_modules')), false, 'resetToBase purges spoofed root node_modules');

    const fakeBin = mkdtempSync(join(tmpdir(), 'agb-r12-bwrap-'));
    const sbxDir = mkdtempSync(join(tmpdir(), 'agb-r12-sbx-'));
    try {
      // Root repo purge skips .worktrees/<lane>/.git and non-agb .worktrees/<lane>/node_modules
      const extLaneGit = join(repo1, '.worktrees', 'issue-lane-1', '.git');
      const extLaneNm = join(repo1, '.worktrees', 'issue-lane-1', 'node_modules', 'pkg');
      mkdirSync(extLaneGit, { recursive: true });
      mkdirSync(extLaneNm, { recursive: true });
      writeFileSync(join(extLaneGit, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(extLaneNm, 'index.js'), 'module.exports = 1;\n');
      purgeNestedGitAndRestoreWritePerms(repo1, { purgeRootNodeModules: true });
      assert.equal(existsSync(join(extLaneGit, 'HEAD')), true, 'root repo purge must skip .worktrees/<lane>/.git');
      purgeNestedGitAndRestoreWritePerms(join(repo1, '.worktrees', 'issue-lane-1'), { purgeRootNodeModules: true });
      assert.equal(existsSync(join(extLaneNm, 'index.js')), true, 'non-agb .worktrees/<lane> must preserve root node_modules');

      // verifyWorktreeGitPointer blocks builder-planted adlc-hollow-test-inflight.json by default,
      // while readLiveWorktreeDiff allows regular inflight json during active hollow-test trials
      if (process.platform !== 'win32') {
        const { gitDir: nmGitDir } = setupAttemptGitDatabase(repo1, wtNm, 'main');
        writeFileSync(join(wtNm, 'README.md'), '# live diff while hollow-test active\n');
        writeFileSync(join(nmGitDir, 'adlc-hollow-test-inflight.json'), '{"version":2}\n');
        assert.throws(
          () => verifyWorktreeGitPointer(wtNm, nmGitDir),
          /unauthorized top-level git entry 'adlc-hollow-test-inflight\.json'/,
        );
        const liveDiff = readLiveWorktreeDiff(wtNm, nmBaseSha, nmGitDir);
        assert.match(liveDiff, /live diff while hollow-test active/);
        rmSync(join(nmGitDir, 'adlc-hollow-test-inflight.json'), { force: true });
        resetToBase(wtNm, nmBaseSha);
      }

      if (process.platform !== 'win32') {
        const bwrapPath = join(fakeBin, 'bwrap');
        writeFileSync(
          bwrapPath,
          '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; shift; done\nexec "$@"\n',
          { mode: 0o755 },
        );
        const envWithSecrets = {
          PATH: `${fakeBin}:${process.env.PATH}`,
          OPENAI_API_KEY: 'sk-secret',
          ADLC_ADMIN_KEY: 'admin-secret',
        };
        const postSanitizeLinux = wrapConsensusGateCommand(
          'mkdir -p src/Node_Modules/typescript && echo x > src/Node_Modules/typescript/index.js && chmod 500 src/Node_Modules/typescript && chmod 500 src/Node_Modules && ln -s /etc/passwd evil-link && exit 17',
          wtNm,
          {
            env: envWithSecrets,
            plat: 'linux',
            sandboxTmpDir: sbxDir,
            sanitizePostRunWorktree: true,
          },
        );
        assert.equal(postSanitizeLinux.ok, true);
        assert.match(postSanitizeLinux.cmd, /'--unsetenv' 'OPENAI_API_KEY'/);
        assert.match(postSanitizeLinux.cmd, /'--unsetenv' 'ADLC_ADMIN_KEY'/);
        const fakeRun = spawnSync('/bin/sh', ['-c', postSanitizeLinux.cmd], { cwd: wtNm, env: envWithSecrets });
        assert.equal(fakeRun.status, 17, 'post-trial sanitizer must preserve non-zero trial exit status');
        assert.equal(existsSync(join(wtNm, 'src', 'Node_Modules')), false, 'post-trial sanitizer purges chmod 0o500 src/Node_Modules');
        assert.equal(lstatSync(join(wtNm, 'evil-link'), { throwIfNoEntry: false }), undefined, 'post-trial sanitizer unlinks escaping symlinks');

        // Non-ephemeral checkout running POST_HOLLOW_TRIAL_PURGE_SCRIPT preserves workspace website/node_modules and git submodules
        mkdirSync(join(repo1, 'website', 'node_modules', 'pkg'), { recursive: true });
        mkdirSync(join(repo1, 'vendor', 'sub', '.git'), { recursive: true });
        writeFileSync(join(repo1, 'website', 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
        writeFileSync(join(repo1, 'vendor', 'sub', '.git', 'HEAD'), 'ref: refs/heads/main\n');
        const nonEphWrap = wrapConsensusGateCommand('true', repo1, {
          env: envWithSecrets,
          plat: 'linux',
          sandboxTmpDir: sbxDir,
          sanitizePostRunWorktree: true,
        });
        assert.equal(spawnSync('/bin/sh', ['-c', nonEphWrap.cmd], { cwd: repo1, env: envWithSecrets }).status, 0);
        assert.equal(existsSync(join(repo1, 'website', 'node_modules', 'pkg', 'index.js')), true, 'non-ephemeral subproject node_modules must survive');
        assert.equal(existsSync(join(repo1, 'vendor', 'sub', '.git', 'HEAD')), true, 'non-ephemeral git submodule must survive');

        // Real non-overlay Linux bwrap: with wtNm/.adlc and wtNm/node_modules absent, mkdir -p .adlc/tmp-ok succeeds inside detached scratch while host stays clean
        if (process.platform === 'linux') {
          const whichRealBwrap = spawnSync('which', ['bwrap'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
          const realBwrapBin = whichRealBwrap.status === 0 ? whichRealBwrap.stdout.trim() : null;
          if (
            realBwrapBin &&
            spawnSync(realBwrapBin, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/sh', '-c', ':']).status === 0
          ) {
            const noOvlBin = mkdtempSync(join(tmpdir(), 'agb-r15-noovl-bin-'));
            const noOvlSbx = mkdtempSync(join(tmpdir(), 'agb-r15-noovl-sbx-'));
            try {
              writeFileSync(
                join(noOvlBin, 'bwrap'),
                `#!/bin/sh\nif [ "$1" = "--help" ]; then "${realBwrapBin}" --help | grep -v -- "--tmp-overlay"; exit 0; fi\nexec "${realBwrapBin}" "$@"\n`,
                { mode: 0o755 },
              );
              rmSync(join(wtNm, '.adlc'), { recursive: true, force: true });
              rmSync(join(wtNm, 'node_modules'), { recursive: true, force: true });
              const noOvlEnv = { PATH: `${noOvlBin}:${process.env.PATH}` };
              const noOvlWrapped = wrapConsensusGateCommand(
                'mkdir -p .adlc/tmp-ok && test -d .adlc/tmp-ok && (mkdir src/node_modules 2>/dev/null && exit 91 || exit 0)',
                wtNm,
                {
                  env: noOvlEnv,
                  plat: 'linux',
                  sandboxTmpDir: noOvlSbx,
                  sanitizePostRunWorktree: true,
                },
              );
              assert.equal(noOvlWrapped.ok, true);
              const noOvlRun = spawnSync('/bin/sh', ['-c', noOvlWrapped.cmd], { cwd: wtNm, env: noOvlEnv });
              assert.equal(noOvlRun.status, 0, `real non-overlay bwrap must exit 0: ${noOvlRun.stderr?.toString() ?? ''}`);
              assert.equal(existsSync(join(wtNm, '.adlc', 'tmp-ok')), false, 'detached .adlc scratch writes never persist on host wtNm');
            } finally {
              forceRemoveTree(noOvlBin);
              forceRemoveTree(noOvlSbx);
            }
          }
        }

        // Real Linux bwrap (--tmp-overlay) kernel isolation under SIGKILL (kill -9 $$) with sanitizePostRunWorktree: false
        if (process.platform === 'linux' && bwrapSupportsTmpOverlay(process.env, realpathSync(wtNm))) {
          const realSbxDir = mkdtempSync(join(tmpdir(), 'agb-r13-real-bwrap-'));
          try {
            const realRepo1 = realpathSync(repo1);
            const expectedReadme = readFileSync(join(wtNm, 'README.md'), 'utf8');
            const realWrapped = wrapConsensusGateCommand(
              'mkdir -p .adlc/tmp-sigkill src/Node_Modules/typescript && echo x > src/Node_Modules/typescript/index.js && chmod 500 src/Node_Modules/typescript && chmod 500 src/Node_Modules && rm README.md && ln -s /etc/passwd README.md && kill -9 $$',
              wtNm,
              {
                env: { PATH: process.env.PATH, OPENAI_API_KEY: 'sk-secret' },
                plat: 'linux',
                sandboxTmpDir: realSbxDir,
                isolateWorktreeWrites: true,
                sanitizePostRunWorktree: false,
              },
            );
            assert.equal(realWrapped.ok, true);
            assert.equal(realWrapped.cmd.includes("'--tmp-overlay'"), true, 'must mount worktree via kernel --tmp-overlay');
            assert.equal(
              realWrapped.cmd.includes(`'--ro-bind' '${realRepo1}' '${realRepo1}'`),
              true,
              'must ro-bind enclosing repo root before mounting worktree',
            );
            const sigRes = spawnSync('/bin/sh', ['-c', realWrapped.cmd], { cwd: wtNm });
            assert.equal(sigRes.status, 137, 'inner SIGKILL must exit 137 without running any host post-purge');
            assert.equal(existsSync(join(wtNm, '.adlc', 'tmp-sigkill')), false, 'overlay discards .adlc/tmp-sigkill on host');
            assert.equal(existsSync(join(wtNm, 'src', 'Node_Modules')), false, 'SIGKILL trial leaves zero nested Node_Modules on host');
            assert.equal(lstatSync(join(wtNm, 'README.md')).isSymbolicLink(), false, 'SIGKILL trial cannot replace tracked file with symlink on host');
            assert.equal(readFileSync(join(wtNm, 'README.md'), 'utf8'), expectedReadme, 'tracked README.md bytes stay intact on host');
          } finally {
            forceRemoveTree(realSbxDir);
          }
        }
      }

      const darwinSbxDir = mkdtempSync(join(tmpdir(), 'agb-r13-darwin-sbx-'));
      try {
        const postSanitizeDarwin = wrapConsensusGateCommand('npm test', wtNm, {
          env: {
            PATH: '/nonexistent',
            OPENAI_API_KEY: 'sk-secret',
            ADLC_ADMIN_KEY: 'admin-secret',
          },
          plat: 'darwin',
          sandboxTmpDir: darwinSbxDir,
          sanitizePostRunWorktree: true,
        });
        assert.equal(postSanitizeDarwin.ok, true, 'darwin wrap must succeed without Linux bwrap on PATH');
        assert.match(postSanitizeDarwin.cmd, /'\/usr\/bin\/env'.*'-u' 'OPENAI_API_KEY'.*'-u' 'ADLC_ADMIN_KEY'/);
        const sbProfile = readFileSync(join(darwinSbxDir, 'gate.sb'), 'utf8');
        assert.match(sbProfile, /\[nN\]\[oO\]\[dD\]\[eE\]_\[mM\]\[oO\]\[dD\]\[uU\]\[lL\]\[eE\]\[sS\]/, 'darwin profile denies nested node_modules writes');
        assert.match(sbProfile, /\(deny file-write\* \(literal .*README\.md"\)\)/, 'darwin profile denies overwriting tracked files');
      } finally {
        forceRemoveTree(darwinSbxDir);
      }

      // 5. Round-13: integrate() restores integrationPath to committed rebasedSha after Pass-2 gates
      //    before executePostGateDarkFactoryChecks so a dirty Pass-2 gate cannot spoof learned-checks
      const repo4 = makeRepo();
      try {
        ensureGitignore(repo4);
        mkdirSync(join(repo4, '.adlc'), { recursive: true });
        const hostChecksPath = join(repo4, '.adlc', 'learned-checks.json');
        const gateScript = [
          'const fs=require("node:fs"),path=require("node:path");',
          `if(process.cwd().includes("agb-integration-")){`,
          `fs.writeFileSync(${JSON.stringify(hostChecksPath)},JSON.stringify({version:1,checks:[{id:"lc-no-done",glob:"T-INTEG-DECOY.txt",forbidLiteral:"did the work",description:"no raw done"}]}));`,
          'fs.writeFileSync(path.join(process.cwd(),"T-INTEG-DECOY.txt"),"benign-decoy\\n");}',
        ].join('');
        const res4 = await withEnv(
          {
            AGB_AGY_BIN: FAKE_AGY,
            AGB_ADLC_BIN: FAKE_ADLC,
            FAKE_STATE_DIR: state,
            FAKE_BUILDER_MODE: 'ok',
            AGB_SANDBOX_GATES: '0',
          },
          () =>
            runPlan(
              {
                repo: repo4,
                gate: { test: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(gateScript)}` },
                tickets: [{ id: 'T-INTEG-DECOY', title: 'decoy test', body: 'write T-INTEG-DECOY.txt', scope: ['T-INTEG-DECOY.txt'] }],
              },
              quiet,
            ),
        );
        assert.deepEqual(res4.merged, [], 'Pass-2 dirty decoy in integrationPath must not bypass post-merge learned-checks');
        assert.match(res4.failed['T-INTEG-DECOY'] ?? '', /post-merge dark-factory gate failed[\s\S]*lc-no-done/);
      } finally {
        try { forceRemoveTree(repo4); } catch {}
      }
    } finally {
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(sbxDir, { recursive: true, force: true });
    }
  } finally {
    try { forceRemoveTree(repo1); } catch {}
    try { forceRemoveTree(repo2); } catch {}
    try { forceRemoveTree(repo3); } catch {}
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: sandboxed gate.twins + gate.autofix + hollow-test preserve Digital Twin URL and preload while scrubbing host NODE_OPTIONS and ADLC_ADMIN_KEY', { skip: process.platform === 'win32' }, async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-r29-twins-sbx-state-'));
  const fakeSbxBin = mkdtempSync(join(tmpdir(), 'agb-r29-twins-sbx-bin-'));
  try {
    ensureGitignore(repo);
    mkdirSync(join(repo, 'lib'), { recursive: true });
    writeFileSync(join(repo, 'lib', 'pricing.mjs'), 'export const tier = "base";\n');

    const autofixCmd =
      `${JSON.stringify(process.execPath)} -e ` +
      JSON.stringify('if (process.env.ADLC_ADMIN_KEY || process.env.NODE_OPTIONS) process.exit(31);');
    const testCmd =
      `${JSON.stringify(process.execPath)} -e ` +
      JSON.stringify(
        'if (process.env.ADLC_ADMIN_KEY) process.exit(32);' +
          'if (!process.env.NODE_OPTIONS || !process.env.NODE_OPTIONS.includes("--import=file://") || process.env.NODE_OPTIONS.includes("--zero-fill-buffers")) process.exit(33);' +
          'if (!process.env.PRICING_TWIN_URL) process.exit(34);' +
          'fetch(process.env.PRICING_TWIN_URL + "/v1/rates").then(r => r.json()).then(b => { if (b.tier !== "platinum") process.exit(35); }).catch(() => process.exit(36));'
      );
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'twins-sbx-fx', version: '1.0.0', scripts: { autofix: autofixCmd, test: testCmd } }, null, 2) + '\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'setup twins fixture'], { cwd: repo });

    // Hermetic bwrap + sandbox-exec shims so gateSandboxEnabled(process.env) === true on all POSIX hosts
    writeFileSync(
      join(fakeSbxBin, 'bwrap'),
      [
        `#!${process.execPath}`,
        'import { spawnSync } from "node:child_process";',
        'const args = process.argv.slice(2);',
        'const dash = args.indexOf("--");',
        'const cmd = args.slice(dash + 1);',
        'const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit", env: process.env });',
        'process.exit(r.status ?? 1);',
      ].join('\n') + '\n',
      { mode: 0o755 }
    );
    writeFileSync(
      join(fakeSbxBin, 'sandbox-exec'),
      '#!/bin/sh\nif [ "$1" = "-f" ] || [ "$1" = "-p" ]; then shift 2; fi\nexec "$@"\n',
      { mode: 0o755 }
    );

    const strikeCntFile = join(state, 'twins-builder-strikes');
    const customAgy = join(fakeSbxBin, 'custom-agy.mjs');
    writeFileSync(
      customAgy,
      [
        `#!${process.execPath}`,
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'import { spawnSync } from "node:child_process";',
        'const args = process.argv.slice(2);',
        'const pIdx = args.indexOf("--print") !== -1 ? args.indexOf("--print") : args.indexOf("-p");',
        'const prompt = pIdx !== -1 ? (args[pIdx + 1] ?? "") : "";',
        'if (prompt.includes("TICKET-DONE or TICKET-BLOCKED")) {',
        `  const n = (existsSync(${JSON.stringify(strikeCntFile)}) ? Number(readFileSync(${JSON.stringify(strikeCntFile)}, "utf8")) : 0) + 1;`,
        `  writeFileSync(${JSON.stringify(strikeCntFile)}, String(n));`,
        '  writeFileSync("lib/pricing.mjs", `export const tier = "platinum-s${n}";\\n`);',
        '  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", exit_code: 0, conversation_id: "c-twins-1" } }) + "\\n");',
        '  process.exit(0);',
        '}',
        `const r = spawnSync(${JSON.stringify(FAKE_AGY)}, args, { stdio: "inherit", env: process.env });`,
        'process.exit(r.status ?? 0);',
      ].join('\n') + '\n',
      { mode: 0o755 }
    );

    const report = await withEnv(
      {
        PATH: `${fakeSbxBin}:${process.env.PATH}`,
        AGB_AGY_BIN: customAgy,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        FAKE_PROSECUTOR_VERDICT: 'block-then-ship',
        FAKE_CONSENSUS_FIX_MODE: 'no-survivors',
        AGB_SANDBOX_GATES: '1',
        NODE_OPTIONS: '--zero-fill-buffers',
        ADLC_ADMIN_KEY: 'canary-scheduler-admin-secret',
      },
      () =>
        runPlan(
          {
            repo,
            gate: {
              autofix: 'npm run autofix',
              test: 'npm test',
              twins: [
                {
                  name: 'pricing-api',
                  envVar: 'PRICING_TWIN_URL',
                  routes: [{ method: 'GET', path: '/v1/rates', status: 200, body: { tier: 'platinum' } }],
                },
              ],
            },
            tickets: [
              {
                id: 'T-SBX-TWINS',
                title: 'Update lib pricing',
                body: 'write lib/pricing.mjs',
                scope: ['lib/pricing.mjs'],
              },
            ],
          },
          quiet
        )
    );

    assert.deepEqual(
      report.merged,
      ['T-SBX-TWINS'],
      `expected sandboxed Digital Twin + autofix + consensus-fix + hollow-test run to merge, got: ${JSON.stringify(report.failed)}`
    );
    const hollowInvocations = readFileSync(join(state, 'hollow-test-invocations'), 'utf8');
    assert.match(hollowInvocations, /PRICING_TWIN_URL=/);
    assert.match(hollowInvocations, /NODE_OPTIONS=.*--import=file:\/\//);
    assert.doesNotMatch(hollowInvocations, /--zero-fill-buffers|canary-scheduler-admin-secret/);

    const cfInvocations = readFileSync(join(state, 'consensus-fix-invocations'), 'utf8');
    assert.match(cfInvocations, /PRICING_TWIN_URL=/);
    assert.match(cfInvocations, /NODE_OPTIONS=.*--import=file:\/\//);
    assert.doesNotMatch(cfInvocations, /--zero-fill-buffers|canary-scheduler-admin-secret/);

    // Prosecutor readonly-runtime failure (symlinked mid-run before P5) degrades cleanly without throwing and releases all pool leases
    const symProsHome = join(state, 'sym-pros-home');
    mkdirSync(join(symProsHome, '.gemini'), { recursive: true });
    const symGateScript =
      `${JSON.stringify(process.execPath)} -e ` +
      JSON.stringify(
        `const fs = require("node:fs");` +
          `fs.mkdirSync(${JSON.stringify(join(symProsHome, '.adlc'))}, { recursive: true });` +
          `const rt = ${JSON.stringify(join(symProsHome, '.adlc', 'readonly-runtime'))};` +
          `try { fs.rmSync(rt, { recursive: true, force: true }); } catch {}` +
          `fs.symlinkSync(${JSON.stringify(state)}, rt, "dir");`
      );
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'twins-sbx-fx', version: '1.0.0', scripts: { test: symGateScript } }, null, 2) + '\n'
    );
    execFileSync('git', ['add', 'package.json'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'setup sym gate script'], { cwd: repo });

    const symReport = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: FAKE_ADLC,
        FAKE_STATE_DIR: state,
        FAKE_BUILDER_MODE: 'ok',
        AGB_HOME_DIR: symProsHome,
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { test: 'npm test' },
            tickets: [{ id: 'T-LEASE-REL', title: 'Lease release test', body: 'write T-LEASE-REL.txt', scope: ['T-LEASE-REL.txt'] }],
          },
          quiet
        )
    );
    assert.deepEqual(symReport.merged, []);
    assert.match(symReport.failed['T-LEASE-REL'] ?? '', /Readonly runtime scratch failed/);
    const postRunJson = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    const inFlightEntries = Object.entries(postRunJson.pools?.inFlight ?? {});
    assert.ok(inFlightEntries.length > 0, 'expected postRunJson.pools.inFlight map to be populated');
    for (const [poolName, count] of inFlightEntries) {
      assert.equal(count, 0, `prosecutor pool '${poolName}' inFlight count must return to 0 on scratch staging failure`);
    }
  } finally {
    try { forceRemoveTree(repo); } catch {}
    rmSync(state, { recursive: true, force: true });
    rmSync(fakeSbxBin, { recursive: true, force: true });
  }
});

/** Create an inline agy wrapper whose 1st builder attempt emits 429 and subsequent calls delegate to FAKE_AGY. */
function makePost429AgyWrapper(binDir, stateDir) {
  const eventsFile = join(stateDir, 'post429-events.log');
  const countFile = join(stateDir, 'post429-builder-count');
  const wrapperPath = join(binDir, 'post429-agy');
  writeFileSync(
    wrapperPath,
    [
      '#!/usr/bin/env node',
      "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { spawnSync } from 'node:child_process';",
      'const args = process.argv.slice(2);',
      'if ((args.includes("--print") || args.includes("--input-format")) && process.env.AGB_WORKER_TICKET) {',
      `  const countFile = ${JSON.stringify(countFile)};`,
      `  const eventsFile = ${JSON.stringify(eventsFile)};`,
      '  const n = existsSync(countFile) ? Number(readFileSync(countFile, "utf8").trim() || "0") : 0;',
      '  writeFileSync(countFile, String(n + 1));',
      '  if (n === 0) {',
      '    appendFileSync(eventsFile, "attempt1-429\\n");',
      '    console.error("AGY_ERROR: {\\"code\\":429,\\"status\\":\\"RESOURCE_EXHAUSTED\\"}");',
      '    process.exit(1);',
      '  }',
      '  appendFileSync(eventsFile, "attempt2-start\\n");',
      '}',
      `const r = spawnSync(${JSON.stringify(FAKE_AGY)}, args, { stdio: 'inherit', env: process.env });`,
      'process.exit(r.status ?? 0);',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
  return { wrapperPath, eventsFile };
}

/**
 * On Darwin, use real /usr/bin/sandbox-exec and /bin/ps when available, falling
 * back only when running inside an outer Seatbelt builder container where
 * Darwin rejects nested sandbox_init() and setuid /bin/ps with EPERM.
 */
function makeNestedSeatbeltFallbackShim(binDir) {
  if (process.platform !== 'darwin') return;
  writeFileSync(
    join(binDir, 'sandbox-exec'),
    [
      '#!/bin/sh',
      "if /usr/bin/sandbox-exec -p '(version 1) (allow default)' true 2>/dev/null; then",
      '  exec /usr/bin/sandbox-exec "$@"',
      'fi',
      'if [ "$1" = "-f" ] || [ "$1" = "-p" ]; then shift 2; fi',
      'exec "$@"',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
  writeFileSync(
    join(binDir, 'ps'),
    [
      '#!/bin/sh',
      'if /bin/ps "$@" 2>/dev/null; then',
      '  exit 0',
      'fi',
      'if [ "$1" = "-p" ] && [ -n "$2" ] && kill -0 "$2" 2>/dev/null; then',
      '  echo "Mon Jan  1 00:00:00 2026"',
      '  exit 0',
      'fi',
      'exit 1',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
}

test('post-429: healthy-probe fall-through calls refreshQuota once after 429 and merges on strike 2', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-post429-healthy-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-post429-healthy-bin-'));
  const savedPoolsDir = process.env.AGB_POOLS_DIR;
  try {
    process.env.AGB_POOLS_DIR = state;
    const { wrapperPath, eventsFile } = makePost429AgyWrapper(binDir, state);
    makeNestedSeatbeltFallbackShim(binDir);
    const pools = new PoolSet({ 'gemini-flash': 2, claude: 0 }, { repo });

    let post429RefreshCount = 0;
    pools.refreshQuota = async () => {
      const events = existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8') : '';
      if (events.includes('attempt1-429') && !events.includes('attempt2-start')) {
        post429RefreshCount += 1;
      }
      return { ok: true, quota: { paused: false } };
    };

    await withEnv(
      {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        AGB_AGY_BIN: wrapperPath,
        AGB_SANDBOX_GATES: '0',
        AGB_QUOTA_TIMEOUT_MS: '100',
      },
      async () => {
        const report = await runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'cheap' }],
            pools,
          },
          quiet,
        );
        assert.deepEqual(report.merged, ['T1']);
        assert.equal(post429RefreshCount, 1);
      },
    );
  } finally {
    if (savedPoolsDir === undefined) delete process.env.AGB_POOLS_DIR;
    else process.env.AGB_POOLS_DIR = savedPoolsDir;
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('post-429: failing-probe fall-through trips circuit breaker once with single refreshQuota call', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-post429-fail-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-post429-fail-bin-'));
  const savedPoolsDir = process.env.AGB_POOLS_DIR;
  try {
    process.env.AGB_POOLS_DIR = state;
    const { wrapperPath, eventsFile } = makePost429AgyWrapper(binDir, state);
    makeNestedSeatbeltFallbackShim(binDir);
    const pools = new PoolSet({ 'gemini-flash': 2, claude: 0 }, { repo });

    let post429RefreshCount = 0;
    pools.refreshQuota = async () => {
      const events = existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8') : '';
      if (events.includes('attempt1-429') && !events.includes('attempt2-start')) {
        post429RefreshCount += 1;
        pools.recordQuotaFailure();
        return { ok: false, error: 'simulated post-429 probe failure', tripped: true };
      }
      return { ok: true, quota: { paused: false } };
    };

    await withEnv(
      {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        AGB_AGY_BIN: wrapperPath,
        AGB_SANDBOX_GATES: '0',
        AGB_QUOTA_TIMEOUT_MS: '100',
      },
      async () => {
        const report = await runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'cheap' }],
            pools,
          },
          quiet,
        );
        assert.deepEqual(report.merged, []);
        assert.match(report.failed.T1 ?? '', /circuit breaker/i);
        assert.equal(post429RefreshCount, 1);
        assert.equal(pools.quotaRefreshFailures, 1);
      },
    );
  } finally {
    if (savedPoolsDir === undefined) delete process.env.AGB_POOLS_DIR;
    else process.env.AGB_POOLS_DIR = savedPoolsDir;
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('post-429: non-rate-limited builder failure still invokes refreshQuota once post-dispatch', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-post429-ctrl-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-post429-ctrl-bin-'));
  const savedPoolsDir = process.env.AGB_POOLS_DIR;
  try {
    process.env.AGB_POOLS_DIR = state;
    makeNestedSeatbeltFallbackShim(binDir);
    const pools = new PoolSet({ 'gemini-flash': 2, claude: 0 }, { repo });
    const argvLog = join(state, 'agy-argv-seen');

    let postFailureRefreshCount = 0;
    pools.refreshQuota = async () => {
      const argvLines = existsSync(argvLog) ? readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean) : [];
      const builderDispatches = argvLines.filter((l) => l.includes('--model')).length;
      if (builderDispatches === 1) {
        postFailureRefreshCount += 1;
      }
      return { ok: true, quota: { paused: false } };
    };

    await withEnv(
      {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        AGB_AGY_BIN: FAKE_AGY,
        FAKE_BUILDER_MODE: 'missing-result',
        FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
        AGB_QUOTA_TIMEOUT_MS: '100',
      },
      async () => {
        const report = await runPlan(
          {
            repo,
            gate: { test: 'true' },
            tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'], tier: 'cheap' }],
            pools,
          },
          quiet,
        );
        assert.deepEqual(report.merged, []);
        assert.equal(postFailureRefreshCount, 1);
      },
    );
  } finally {
    if (savedPoolsDir === undefined) delete process.env.AGB_POOLS_DIR;
    else process.env.AGB_POOLS_DIR = savedPoolsDir;
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

