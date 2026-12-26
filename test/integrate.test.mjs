import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeDirectoryStore, ticketFilename } from '@adlc/tickets';
import { integrateTicket, formatIntegrateMarkdown, reconcileIntegrationJournal } from '../lib/integrate.mjs';
import { NULL_HOOKS_PATH } from '../lib/git-isolation.mjs';
import { isTransientProsecutorError } from '../lib/scheduler-runtime.mjs';
import { runPlan } from '../lib/scheduler.mjs';

const AGB_BIN = fileURLToPath(new URL('../bin/agb.mjs', import.meta.url));
const FAKE_ADLC = fileURLToPath(new URL('./fixtures/fake-adlc', import.meta.url));
const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy', import.meta.url));
const SCHEDULER_PATH = fileURLToPath(new URL('../lib/scheduler.mjs', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo({ ticketId = 'T-INT-1', scope = ['src/widget.mjs', 'test/widget.test.mjs'], rails = ['src/rail.mjs'] } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'agb-integrate-'));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  mkdirSync(join(repo, '.adlc'), { recursive: true });
  writeFileSync(
    join(repo, '.gitignore'),
    [
      '.worktrees/',
      '.booster/',
      '.adlc/*',
      '!.adlc/tickets/',
      '!.adlc/tickets/**',
      '!.adlc/ticket-archive/',
      '!.adlc/ticket-archive/**',
      '!.adlc/specs/',
      '!.adlc/config.json',
      '',
    ].join('\n')
  );
  writeFileSync(
    join(repo, '.adlc', 'config.json'),
    JSON.stringify({ version: 1, securityMode: 'unsigned-fallback' }, null, 2) + '\n'
  );
  initializeDirectoryStore(join(repo, '.adlc', 'tickets'));
  writeFileSync(
    join(repo, '.adlc', 'tickets', ticketFilename(ticketId)),
    JSON.stringify(
      {
        id: ticketId,
        title: 'Update widget',
        body: 'Update src/widget.mjs and test/widget.test.mjs.',
        scope,
        rails,
        edges: [],
      },
      null,
      2
    ) + '\n'
  );
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'test'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'tmp-int', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
  writeFileSync(join(repo, 'src', 'widget.mjs'), 'export const v = 1;\n');
  writeFileSync(join(repo, 'src', 'rail.mjs'), 'export const rail = true;\n');
  writeFileSync(join(repo, 'src', 'other.mjs'), 'export const other = 0;\n');
  writeFileSync(join(repo, 'test', 'widget.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from '../src/widget.mjs';\ntest('v', () => { assert.equal(v, 1); });\n");
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init']);
  return repo;
}

function addCandidateWorktree(repo, ticketId) {
  const wt = join(repo, '.worktrees', `agb-${ticketId.toLowerCase()}`);
  mkdirSync(join(repo, '.worktrees'), { recursive: true });
  git(repo, ['worktree', 'add', '-b', `feat/${ticketId.toLowerCase()}`, wt, 'main']);
  git(wt, ['config', 'user.name', 'Test']);
  git(wt, ['config', 'user.email', 'test@example.com']);
  git(wt, ['config', 'commit.gpgsign', 'false']);
  return wt;
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return result.finally(restore);
  }
  restore();
  return result;
}

test('lib/scheduler.mjs is slimmed strictly below 2000 lines', () => {
  const lineCount = readFileSync(SCHEDULER_PATH, 'utf8').split('\n').length;
  assert.ok(lineCount < 2000, `expected lib/scheduler.mjs < 2000 lines, got ${lineCount}`);
});

test('integrateTicket: happy path rebases onto moved main, verifies Pass 1 + Pass 2, CAS-advances main, syncs root tree, and removes worktree', async () => {
  const repo = makeRepo();
  const realRepo = realpathSync(repo);
  try {
    const wt = addCandidateWorktree(realRepo, 'T-INT-1');
    // Advance main on an unrelated file
    writeFileSync(join(realRepo, 'src', 'other.mjs'), 'export const other = 42;\n');
    git(realRepo, ['add', 'src/other.mjs']);
    git(realRepo, ['commit', '-m', 'advance main']);
    const movedMain = git(realRepo, ['rev-parse', 'HEAD']);

    // Candidate edits widget in scope (keeping baseline test v === 1 passing)
    writeFileSync(join(wt, 'src', 'widget.mjs'), 'export const v = 1;\nexport const extra = 2;\n');
    git(wt, ['add', 'src/widget.mjs']);
    git(wt, ['commit', '-m', 'T-INT-1: add extra export']);

    const res = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1', NODE_TEST_CONTEXT: undefined },
      () => integrateTicket(realRepo, 'T-INT-1', {
        base: 'main',
        testCmd: 'npm test',
        skipHollow: true,
        recordManifest: false,
      })
    );
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.ticketId, 'T-INT-1');
    assert.equal(res.base, 'main');
    assert.equal(res.headBefore, movedMain);
    assert.equal(res.rootTreeUpdated, true);
    assert.equal(git(realRepo, ['rev-parse', 'main']), res.mergeSha);
    assert.equal(existsSync(wt), false, 'managed worktree should be removed after merge');
    assert.match(readFileSync(join(realRepo, 'src', 'widget.mjs'), 'utf8'), /export const extra = 2;/);
    assert.match(readFileSync(join(realRepo, 'src', 'other.mjs'), 'utf8'), /export const other = 42;/);
    assert.match(formatIntegrateMarkdown(res), /MERGED/);
    assert.match(formatIntegrateMarkdown(res), /Root working tree synced:\*\* yes/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('integrateTicket: rejects scope leak and rail violation without advancing main', async () => {
  const repo = makeRepo();
  const realRepo = realpathSync(repo);
  try {
    const wt = addCandidateWorktree(realRepo, 'T-INT-1');
    const baseSha = git(realRepo, ['rev-parse', 'main']);

    // Out-of-scope edit
    writeFileSync(join(wt, 'src', 'other.mjs'), 'export const other = 999;\n');
    git(wt, ['add', 'src/other.mjs']);
    git(wt, ['commit', '-m', 'leak']);

    const leakRes = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
      () => integrateTicket(realRepo, 'T-INT-1', { base: 'main', testCmd: 'npm test', skipHollow: true, recordManifest: false })
    );
    assert.equal(leakRes.ok, false);
    assert.equal(leakRes.kind, 'post_merge_gate_failure');
    assert.match(leakRes.error, /scope/i);
    assert.equal(git(realRepo, ['rev-parse', 'main']), baseSha);
    assert.match(formatIntegrateMarkdown(leakRes), /FAIL/);

    // Reset candidate to main and touch rail
    git(wt, ['reset', '--hard', 'main']);
    writeFileSync(join(wt, 'src', 'rail.mjs'), 'export const rail = false;\n');
    git(wt, ['add', 'src/rail.mjs']);
    git(wt, ['commit', '-m', 'rail breach']);

    const railRes = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
      () => integrateTicket(realRepo, 'T-INT-1', { base: 'main', testCmd: 'npm test', skipHollow: true, recordManifest: false })
    );
    assert.equal(railRes.ok, false);
    assert.equal(railRes.kind, 'post_merge_gate_failure');
    assert.match(railRes.error, /rail|scope/i);
    assert.equal(git(realRepo, ['rev-parse', 'main']), baseSha);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('integrateTicket: Pass 1 rejects breaking test migration unless allowBreakingTests is true', async () => {
  const repo = makeRepo();
  const realRepo = realpathSync(repo);
  try {
    const wt = addCandidateWorktree(realRepo, 'T-INT-1');
    const baseSha = git(realRepo, ['rev-parse', 'main']);
    writeFileSync(join(wt, 'src', 'widget.mjs'), 'export const v = 2;\n');
    writeFileSync(join(wt, 'test', 'widget.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from '../src/widget.mjs';\ntest('v', () => { assert.equal(v, 2); });\n");
    git(wt, ['add', 'src/widget.mjs', 'test/widget.test.mjs']);
    git(wt, ['commit', '-m', 'breaking migration']);

    const blocked = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1', NODE_TEST_CONTEXT: undefined },
      () => integrateTicket(realRepo, 'T-INT-1', { base: 'main', testCmd: 'npm test', skipHollow: true, recordManifest: false })
    );
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.kind, 'post_merge_gate_failure');
    assert.match(blocked.error, /Pass 1/);
    assert.equal(git(realRepo, ['rev-parse', 'main']), baseSha);

    const allowed = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1', NODE_TEST_CONTEXT: undefined },
      () => integrateTicket(realRepo, 'T-INT-1', {
        base: 'main',
        testCmd: 'npm test',
        skipHollow: true,
        allowBreakingTests: true,
        recordManifest: false,
      })
    );
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.notEqual(git(realRepo, ['rev-parse', 'main']), baseSha);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('integrateTicket: merge conflict quarantines candidate and leaves main untouched', async () => {
  const repo = makeRepo();
  const realRepo = realpathSync(repo);
  try {
    const wt = addCandidateWorktree(realRepo, 'T-INT-1');
    writeFileSync(join(realRepo, 'src', 'widget.mjs'), 'export const v = 100;\n');
    git(realRepo, ['add', 'src/widget.mjs']);
    git(realRepo, ['commit', '-m', 'main edit']);
    const mainSha = git(realRepo, ['rev-parse', 'HEAD']);

    writeFileSync(join(wt, 'src', 'widget.mjs'), 'export const v = 200;\n');
    git(wt, ['add', 'src/widget.mjs']);
    git(wt, ['commit', '-m', 'cand edit']);
    const candSha = git(wt, ['rev-parse', 'HEAD']);

    const res = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
      () => integrateTicket(realRepo, 'T-INT-1', { base: 'main', testCmd: 'npm test', skipHollow: true, recordManifest: false })
    );
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'merge_conflict');
    assert.equal(git(realRepo, ['rev-parse', 'main']), mainSha);
    assert.equal(git(realRepo, ['rev-parse', 'refs/quarantine/agb-t-int-1-failed-conflict']), candSha);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('integrateTicket: rejects invalid ticket id, missing repo/ticket/worktree, wrong branch, dirty repo, and empty diff', async () => {
  const repo = makeRepo();
  const realRepo = realpathSync(repo);
  try {
    const badId = await integrateTicket(realRepo, '../evil');
    assert.equal(badId.kind, 'invalid_ticket_id');

    const badRepo = await integrateTicket(join(realRepo, 'missing'), 'T-INT-1');
    assert.equal(badRepo.kind, 'repo_not_found');

    const badTicket = await integrateTicket(realRepo, 'T-NOPE');
    assert.equal(badTicket.kind, 'ticket_not_found');

    const noWt = await integrateTicket(realRepo, 'T-INT-1');
    assert.equal(noWt.kind, 'worktree_not_found');

    const sameWt = await integrateTicket(realRepo, 'T-INT-1', { worktree: realRepo });
    assert.equal(sameWt.kind, 'invalid_worktree');

    const wt = addCandidateWorktree(realRepo, 'T-INT-1');
    const emptyRes = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
      () => integrateTicket(realRepo, 'T-INT-1', { base: 'main', testCmd: 'npm test', skipHollow: true, recordManifest: false })
    );
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.kind, 'empty_diff');

    // Dirty root repo rejection
    writeFileSync(join(realRepo, 'src', 'other.mjs'), 'dirty\n');
    const dirtyRes = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1', AGB_ALLOW_DIRTY: undefined },
      () => integrateTicket(realRepo, 'T-INT-1', { base: 'main', testCmd: 'npm test', skipHollow: true, recordManifest: false })
    );
    assert.equal(dirtyRes.kind, 'dirty_repo');
    git(realRepo, ['checkout', '--', 'src/other.mjs']);

    // Wrong branch rejection
    git(realRepo, ['checkout', '-b', 'side']);
    const wrongBr = await withEnv(
      { AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
      () => integrateTicket(realRepo, 'T-INT-1', { base: 'main', testCmd: 'npm test', skipHollow: true, recordManifest: false })
    );
    assert.equal(wrongBr.kind, 'wrong_branch');
    git(realRepo, ['checkout', 'main']);

    assert.equal(existsSync(wt), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('agb integrate CLI: exits 1 on usage/invalid args, 2 on failure, and 0 on clean autocommit merge', () => {
  const repo = makeRepo();
  const realRepo = realpathSync(repo);
  try {
    const baseEnv = { ...process.env, AGB_SANDBOX_GATES: '0', AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' };
    delete baseEnv.NODE_TEST_CONTEXT;

    const missingId = spawnSync(process.execPath, [AGB_BIN, 'integrate'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(missingId.status, 1);

    const missingVal = spawnSync(process.execPath, [AGB_BIN, 'integrate', 'T-INT-1', '--worktree'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(missingVal.status, 1);

    const badId = spawnSync(process.execPath, [AGB_BIN, 'integrate', '../evil', realRepo, '--json'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(badId.status, 1);
    assert.equal(JSON.parse(badId.stdout).kind, 'invalid_ticket_id');

    const failRun = spawnSync(process.execPath, [AGB_BIN, 'integrate', 'T-INT-1', realRepo, '--json'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(failRun.status, 2);
    assert.equal(JSON.parse(failRun.stdout).kind, 'worktree_not_found');

    const wt = addCandidateWorktree(realRepo, 'T-INT-1');
    writeFileSync(join(wt, 'src', 'widget.mjs'), 'export const v = 1;\nexport const cli = true;\n');
    const okRun = spawnSync(
      process.execPath,
      [AGB_BIN, 'integrate', 'T-INT-1', realRepo, '--worktree', wt, '--base', 'main', '--test-cmd', 'npm test', '--skip-hollow', '--autocommit', '--no-manifest', '--json'],
      { env: baseEnv, encoding: 'utf8' }
    );
    assert.equal(okRun.status, 0, okRun.stderr + okRun.stdout);
    const payload = JSON.parse(okRun.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.ticketId, 'T-INT-1');
    assert.equal(git(realRepo, ['rev-parse', 'main']), payload.mergeSha);

    const helpRun = spawnSync(process.execPath, [AGB_BIN, '--help'], { env: baseEnv, encoding: 'utf8' });
    assert.equal(helpRun.status, 0);
    assert.ok(helpRun.stdout.includes('integrate <ticket-id> [repo]'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('extracted kernel contracts: NULL_HOOKS_PATH, isTransientProsecutorError, sanitized reconcileIntegrationJournal, and default BUILD_TIMEOUT', async () => {
  assert.equal(NULL_HOOKS_PATH, process.platform === 'win32' ? 'NUL' : '/dev/null');

  assert.equal(isTransientProsecutorError(null), false);
  assert.equal(isTransientProsecutorError({ verdict: 'ship', rateLimited: true }), false);
  assert.equal(isTransientProsecutorError({ verdict: 'error', rateLimited: true }), true);
  assert.equal(isTransientProsecutorError({ verdict: 'error', kind: 'timeout' }), true);

  const repo = makeRepo();
  const realRepo = realpathSync(repo);
  const sideDir = mkdtempSync(join(tmpdir(), 'agb-argv-'));
  try {
    const headSha = git(realRepo, ['rev-parse', 'refs/heads/main']);
    git(realRepo, ['update-ref', 'refs/transactions/T-INT-1/tok-1', headSha]);
    const recRes = await withEnv(
      { GIT_DIR: join(sideDir, 'nonexistent-git-dir') },
      () => reconcileIntegrationJournal(realRepo, 'main')
    );
    assert.equal(recRes.ok, true);
    assert.equal(recRes.action, 'finalized_orphan_marker');

    const wrapper = join(sideDir, 'fake-agy-wrap');
    writeFileSync(
      wrapper,
      [
        '#!/bin/sh',
        'prev=""',
        'for a in "$@"; do',
        '  if [ "$prev" = "--print-timeout" ]; then printf "TIMEOUT=%s\\n" "$a" >&2; exit 1; fi',
        '  case "$a" in --print-timeout=*) printf "TIMEOUT=%s\\n" "${a#--print-timeout=}" >&2; exit 1 ;; esac',
        '  prev="$a"',
        'done',
        'case "$*" in *--print*) printf "TIMEOUT=MISSING\\n" >&2; exit 1 ;; esac',
        `exec ${JSON.stringify(FAKE_AGY)} "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const report = await withEnv(
      {
        AGB_AGY_BIN: wrapper,
        AGB_BUILD_TIMEOUT: undefined,
        AGB_SANDBOX_GATES: '0',
        AGB_ADLC_BIN: FAKE_ADLC,
        AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
        AGB_POOLS_DIR: join(sideDir, 'pools'),
        NODE_TEST_CONTEXT: undefined,
      },
      () => runPlan({
        repo: realRepo,
        gate: { test: 'npm test' },
        tickets: [{ id: 'T-INT-1', title: 'Timeout check', body: 'write src/widget.mjs', scope: ['src/widget.mjs'], rails: [], edges: [] }],
      }, { log: () => {} })
    );
    assert.match(String(report.failed['T-INT-1'] ?? ''), /TIMEOUT=15m\b/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(sideDir, { recursive: true, force: true });
  }
});
