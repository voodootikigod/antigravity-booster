import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, symlinkSync, readdirSync, copyFileSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  snapshotRootGit,
  verifyRootGitIntegrity,
  setupAttemptGitDatabase,
  hostMediatedFetch,
  verifyScopeAndAntiNoOp,
  getGitCommonDir,
  getGitIndexPath,
  GIT_MAX_BUFFER,
  runPlan,
  verifyWorktreeGitPointer,
} from '../lib/scheduler.mjs';
import { createWorktree, commitAll } from '../lib/worktrees.mjs';

function makeTestRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'agb-git-test-'));
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@test.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), 'initial root content\n');
  g('add', '-A');
  g('commit', '-qm', 'initial commit');
  return dir;
}

test('setupAttemptGitDatabase: creates isolated attempt git database with pointer file in worktree', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    const { baseSha, gitDir } = setupAttemptGitDatabase(repo, wt, 'main');

    assert.ok(existsSync(gitDir), 'bare attempt git directory created');
    assert.equal(existsSync(join(wt, '.git')), true, '.git entry exists in worktree');

    const gitContent = readFileSync(join(wt, '.git'), 'utf8');
    assert.match(gitContent, /^gitdir: /, '.git in worktree is a pointer file, not a directory');

    // Alternates points to root repo objects
    const alternates = readFileSync(join(gitDir, 'objects', 'info', 'alternates'), 'utf8').trim();
    assert.equal(alternates, join(repo, '.git', 'objects'));

    // Check HEAD and refs
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8' }).trim();
    assert.equal(head, baseSha, 'worktree HEAD is at baseSha');
    const mainRef = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: wt, encoding: 'utf8' }).trim();
    assert.equal(mainRef, baseSha, 'worktree main ref is at baseSha');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('hostMediatedFetch: ingests candidate commit into root repo assigned attempt namespace', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');

    // Builder commits to candidate branch in worktree
    writeFileSync(join(wt, 'T1.txt'), 'candidate content\n');
    execFileSync('git', ['add', 'T1.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'candidate commit'], { cwd: wt });
    const wtSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8' }).trim();

    const attemptSlug = 'attempts/T1/1/token123';
    const fetchedSha = hostMediatedFetch(repo, wt, attemptSlug);

    assert.equal(fetchedSha, wtSha, 'fetched SHA matches worktree candidate commit');
    const destRef = `refs/namespaces/${attemptSlug}/refs/heads/candidate`;
    const repoSha = execFileSync('git', ['rev-parse', destRef], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(repoSha, wtSha, 'candidate ref exists in root repo under assigned namespace');

    const fetchHeadPath = join(repo, '.git', 'FETCH_HEAD');
    assert.equal(existsSync(fetchHeadPath), false, 'hostMediatedFetch must suppress FETCH_HEAD writes');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyRootGitIntegrity: verifies porcelain, HEAD, protected refs, and fails on unauthorized mutations', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');
    const preSnapshot = snapshotRootGit(repo);
    const attemptSlug = 'attempts/T1/1/token123';

    writeFileSync(join(wt, 'T1.txt'), 'candidate content\n');
    execFileSync('git', ['add', 'T1.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'candidate commit'], { cwd: wt });

    const candidateSha = hostMediatedFetch(repo, wt, attemptSlug);
    const activeAttemptNamespaces = new Set([attemptSlug]);

    // Clean check passes
    const cleanCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
    });
    assert.equal(cleanCheck.ok, true);

    // 1. Porcelain alteration in root repo fails
    writeFileSync(join(repo, 'stray.txt'), 'mutated root\n');
    const porcelainCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
    });
    assert.equal(porcelainCheck.ok, false);
    assert.match(porcelainCheck.error, /Porcelain status altered/);
    rmSync(join(repo, 'stray.txt'));

    // 2. Unauthorized protected ref creation fails
    execFileSync('git', ['update-ref', 'refs/heads/evil', candidateSha], { cwd: repo });
    const refCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
    });
    assert.equal(refCheck.ok, false);
    assert.match(refCheck.error, /Unauthorized new protected ref created|Protected Git reflogs altered/);
    execFileSync('git', ['update-ref', '-d', 'refs/heads/evil'], { cwd: repo });

    // 3. Unauthorized attempt namespace modification fails
    const unauthorizedSlug = 'attempts/UNKNOWN/1/fake';
    execFileSync('git', ['update-ref', `refs/namespaces/${unauthorizedSlug}/refs/heads/candidate`, candidateSha], { cwd: repo });
    const foreignCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
    });
    assert.equal(foreignCheck.ok, false);
    assert.match(foreignCheck.error, /Unauthorized or unregistered attempt namespace modified/);
    execFileSync('git', ['update-ref', '-d', `refs/namespaces/${unauthorizedSlug}/refs/heads/candidate`], { cwd: repo });

    // 3b. Scheduler-owned temporary refs pass integrity check
    execFileSync('git', ['update-ref', 'refs/transactions/T1/tok123', candidateSha], { cwd: repo });
    execFileSync('git', ['update-ref', 'refs/quarantine/agb-t1-failed', candidateSha], { cwd: repo });
    execFileSync('git', ['update-ref', 'refs/heads/agb/t1', candidateSha], { cwd: repo });
    execFileSync('git', ['update-ref', 'refs/namespaces/attempts/t1/rebased', candidateSha], { cwd: repo });

    const schedulerRefsCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
    });
    assert.equal(schedulerRefsCheck.ok, true, `Scheduler-owned refs must be permitted: ${schedulerRefsCheck.error}`);

    execFileSync('git', ['update-ref', '-d', 'refs/transactions/T1/tok123'], { cwd: repo });
    execFileSync('git', ['update-ref', '-d', 'refs/quarantine/agb-t1-failed'], { cwd: repo });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/heads/agb/t1', baseSha], { cwd: repo });
    execFileSync('git', ['update-ref', '-d', 'refs/namespaces/attempts/t1/rebased'], { cwd: repo });

    // 3b. Unauthorized scheduler ref for unknown ticket fails
    execFileSync('git', ['update-ref', 'refs/heads/agb/unknown_ticket', candidateSha], { cwd: repo });
    const unknownSchedulerRefCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
    });
    assert.equal(unknownSchedulerRefCheck.ok, false);
    assert.match(unknownSchedulerRefCheck.error, /Unauthorized scheduler ref created for unknown ticket/);
    execFileSync('git', ['update-ref', '-d', 'refs/heads/agb/unknown_ticket'], { cwd: repo });

    // 4. Unauthorized stray object in root .git/objects fails
    const straySha = execFileSync(
      'git',
      ['hash-object', '-w', '--stdin'],
      { cwd: repo, input: 'stray object content', encoding: 'utf8' }
    ).trim();
    const strayCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
    });
    assert.equal(strayCheck.ok, false);
    assert.match(strayCheck.error, /Unauthorized stray object detected/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyScopeAndAntiNoOp: validates non-empty diff, scope, rails, and containment', () => {
  const repo = makeTestRepo();
  try {
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');

    // 1. Zero changes fails with empty_diff
    const emptyCheck = verifyScopeAndAntiNoOp(repo, wt, baseSha, { id: 'T1', scope: ['T1.txt'], rails: [] });
    assert.equal(emptyCheck.ok, false);
    assert.equal(emptyCheck.kind, 'empty_diff');

    // 2. In-scope change passes
    writeFileSync(join(wt, 'T1.txt'), 'hello T1\n');
    execFileSync('git', ['add', 'T1.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'add T1'], { cwd: wt });

    const goodCheck = verifyScopeAndAntiNoOp(repo, wt, baseSha, { id: 'T1', scope: ['T1.txt'], rails: [] });
    assert.equal(goodCheck.ok, true);
    assert.deepEqual(goodCheck.changedFiles, ['T1.txt']);

    // 3. Rail change fails with rail_violation
    writeFileSync(join(wt, 'RAIL.txt'), 'edited rail\n');
    execFileSync('git', ['add', 'RAIL.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'rail edit'], { cwd: wt });

    const railCheck = verifyScopeAndAntiNoOp(repo, wt, baseSha, { id: 'T1', scope: ['**'], rails: ['RAIL.txt'] });
    assert.equal(railCheck.ok, false);
    assert.equal(railCheck.kind, 'rail_violation');
    assert.match(railCheck.error, /rail violation/);

    // 4. Out-of-scope change fails with scope_violation
    const scopeCheck = verifyScopeAndAntiNoOp(repo, wt, baseSha, { id: 'T1', scope: ['src/**'], rails: [] });
    assert.equal(scopeCheck.ok, false);
    assert.equal(scopeCheck.kind, 'scope_violation');
    assert.match(scopeCheck.error, /Out-of-scope/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyScopeAndAntiNoOp: rejects multi-hop symlink escaping containment', () => {
  const repo = makeTestRepo();
  const outsideDir = mkdtempSync(join(tmpdir(), 'agb-outside-'));
  try {
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');

    const outsideSecret = join(outsideDir, 'secret.txt');
    writeFileSync(outsideSecret, 'secret data\n');

    // Create intermediate symlinkB in worktree pointing to outsideSecret
    // Then symlinkA pointing to symlinkB
    symlinkSync(outsideSecret, join(wt, 'symlinkB'));
    symlinkSync('symlinkB', join(wt, 'symlinkA'));

    execFileSync('git', ['add', 'symlinkB', 'symlinkA'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'add symlinks'], { cwd: wt });

    const res = verifyScopeAndAntiNoOp(repo, wt, baseSha, { id: 'T1', scope: ['**'], rails: [] });
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'scope_violation');
    assert.match(res.error, /Physical containment escape \(symlink target\)/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('verifyScopeAndAntiNoOp: a builder-introduced legacy .adlc/tickets.json is rejected whatever the ticket scope', () => {
  const repo = makeTestRepo();
  try {
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');

    mkdirSync(join(wt, '.adlc'), { recursive: true });
    writeFileSync(join(wt, '.adlc', 'tickets.json'), '{"tickets":[]}\n');
    writeFileSync(join(wt, 'T1.txt'), 'hello T1\n');
    execFileSync('git', ['add', '-f', '.adlc/tickets.json', 'T1.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'add T1 and a legacy store'], { cwd: wt });

    for (const scope of [[], ['**'], ['.adlc/**', 'T1.txt']]) {
      const res = verifyScopeAndAntiNoOp(repo, wt, baseSha, { id: 'T1', scope, rails: [] });
      assert.equal(res.ok, false, `scope ${JSON.stringify(scope)} must not admit the legacy store`);
      assert.equal(res.kind, 'scope_violation');
      assert.match(res.error, /LEGACY_TICKET_STORE/);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyRootGitIntegrity: rejects mutations to unrelated scheduler refs and invalid commit provenance', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');
    const attemptSlug = 'attempts/T1/1/token123';

    // Plant an existing scheduler ref for another ticket T2
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/heads/agb/t2', baseSha], { cwd: repo });

    const preSnapshot = snapshotRootGit(repo);

    writeFileSync(join(wt, 'T1.txt'), 'candidate content\n');
    execFileSync('git', ['add', 'T1.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'candidate commit'], { cwd: wt });
    const candidateSha = hostMediatedFetch(repo, wt, attemptSlug);
    const activeAttemptNamespaces = new Set([attemptSlug]);

    // 1. Mutating unrelated ticket's scheduler ref fails
    execFileSync('git', ['update-ref', 'refs/heads/agb/t2', candidateSha], { cwd: repo });
    const unrelatedCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      ticketId: 'T1',
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
      knownTickets: [{ id: 'T1' }, { id: 'T2' }],
    });
    assert.equal(unrelatedCheck.ok, false);
    assert.match(unrelatedCheck.error, /Unauthorized mutation to scheduler ref refs\/heads\/agb\/t2 belonging to unrelated ticket 't2'/);
    execFileSync('git', ['update-ref', 'refs/heads/agb/t2', baseSha], { cwd: repo });

    // 2. Setting current ticket ref to an unrelated unproven commit fails
    const rogueSha = execFileSync('git', ['commit-tree', '-m', 'rogue', baseSha + '^{tree}'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/heads/agb/t1', rogueSha], { cwd: repo });
    const unprovenCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      ticketId: 'T1',
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
      knownTickets: [{ id: 'T1' }, { id: 'T2' }],
    });
    assert.equal(unprovenCheck.ok, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyRootGitIntegrity: rejects unauthorized deletion of scheduler refs belonging to unmerged tickets', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');
    const attemptSlug = 'attempts/T1/1/token123';

    // Plant an existing scheduler ref for another ticket T2
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/heads/agb/t2', baseSha], { cwd: repo });

    const preSnapshot = snapshotRootGit(repo);

    writeFileSync(join(wt, 'T1.txt'), 'candidate content\n');
    execFileSync('git', ['add', 'T1.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'candidate commit'], { cwd: wt });
    const candidateSha = hostMediatedFetch(repo, wt, attemptSlug);
    const activeAttemptNamespaces = new Set([attemptSlug]);

    // Deleting unrelated ticket's scheduler ref fails when ticket is not confirmed merged
    execFileSync('git', ['update-ref', '-d', 'refs/heads/agb/t2'], { cwd: repo });
    const unmergedDeleteCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      ticketId: 'T1',
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
      knownTickets: [{ id: 'T1' }, { id: 'T2' }],
      mergedTickets: new Set(),
    });
    assert.equal(unmergedDeleteCheck.ok, false);
    assert.match(unmergedDeleteCheck.error, /Unauthorized deletion of scheduler ref refs\/heads\/agb\/t2 belonging to unmerged ticket 't2'/);

    // But if T2 is confirmed merged with legitimate old sha, deletion is accepted
    const mergedDeleteCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      ticketId: 'T1',
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces,
      candidateSha,
      knownTickets: [{ id: 'T1' }, { id: 'T2' }],
      mergedTickets: new Set(['T2']),
      mergedShas: new Set([baseSha]),
    });
    assert.equal(mergedDeleteCheck.ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('getGitCommonDir, setupAttemptGitDatabase, and snapshotRootGit operate correctly when repo is a linked worktree', () => {
  const repo = makeTestRepo();
  const linkedDir = mkdtempSync(join(tmpdir(), 'agb-linked-wt-'));
  try {
    execFileSync('git', ['worktree', 'add', linkedDir, '-b', 'linked-branch'], { cwd: repo });

    const rootGitCommon = getGitCommonDir(repo);
    const linkedGitCommon = getGitCommonDir(linkedDir);
    const canonicalRepoGit = (() => { try { return realpathSync(join(repo, '.git')); } catch { return join(repo, '.git'); } })();
    assert.equal(realpathSync(rootGitCommon), canonicalRepoGit);
    assert.equal(realpathSync(linkedGitCommon), canonicalRepoGit);

    // setupAttemptGitDatabase configures alternates pointing to common dir objects
    const wt = createWorktree(linkedDir, 'T1', 'linked-branch');
    const { baseSha, gitDir } = setupAttemptGitDatabase(linkedDir, wt, 'linked-branch');
    const alternates = readFileSync(join(gitDir, 'objects', 'info', 'alternates'), 'utf8').trim();
    assert.equal(realpathSync(alternates), realpathSync(join(canonicalRepoGit, 'objects')));

    // snapshotRootGit on the linked worktree hashes the common objects directory
    const preSnapshot = snapshotRootGit(linkedDir);
    assert.ok(preSnapshot.headSha, 'snapshot has headSha');
    assert.ok(preSnapshot.objectsManifest.size > 0, 'snapshot found git objects via common dir');

    writeFileSync(join(wt, 'linked_file.txt'), 'candidate commit on linked worktree\n');
    execFileSync('git', ['add', 'linked_file.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'candidate commit'], { cwd: wt });

    const attemptSlug = 'attempts/T1/1/tokenLinked';
    const candidateSha = hostMediatedFetch(linkedDir, wt, attemptSlug);
    assert.ok(candidateSha, 'candidate Sha resolved from fetch into linked repo');

    const integrityRes = verifyRootGitIntegrity(linkedDir, preSnapshot, {
      ticketId: 'T1',
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces: new Set([attemptSlug]),
      candidateSha,
      knownTickets: [{ id: 'T1' }],
    });
    assert.equal(integrityRes.ok, true);
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', linkedDir], { cwd: repo });
    } catch {}
    rmSync(linkedDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('hostMediatedFetch: namespace ref can be cleaned up and verifyRootGitIntegrity tolerates ephemeral deletion', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');
    const preSnapshot = snapshotRootGit(repo);
    const attemptSlug = 'attempts/T1/1/tokenCleanup';

    writeFileSync(join(wt, 'T1.txt'), 'candidate content\n');
    execFileSync('git', ['add', 'T1.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'candidate commit'], { cwd: wt });

    const candidateSha = hostMediatedFetch(repo, wt, attemptSlug);
    const attemptRef = `refs/namespaces/${attemptSlug}/refs/heads/candidate`;
    assert.equal(execFileSync('git', ['rev-parse', attemptRef], { cwd: repo, encoding: 'utf8' }).trim(), candidateSha);

    // After attempt completes (in finally block), attempt ref is deleted
    execFileSync('git', ['update-ref', '-d', attemptRef], { cwd: repo });

    // Ref no longer exists in git repo
    assert.throws(() => execFileSync('git', ['rev-parse', attemptRef], { cwd: repo, stdio: 'pipe' }));

    // verifyRootGitIntegrity accepts that attempt namespace refs are deleted
    const integrityRes = verifyRootGitIntegrity(repo, preSnapshot, {
      ticketId: 'T1',
      attemptNamespace: attemptSlug,
      activeAttemptNamespaces: new Set(),
      candidateSha,
      knownTickets: [{ id: 'T1' }],
    });
    assert.equal(integrityRes.ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyRootGitIntegrity: rejects deletion and mutation of unrelated unmerged attempt refs', () => {
  const repo = makeTestRepo();
  try {
    const unrelatedAttemptSlug = 'attempts/T2/1/tokenT2';
    const unrelatedRef = `refs/namespaces/${unrelatedAttemptSlug}/refs/heads/candidate`;

    // Simulate pre-existing attempt ref for T2
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', unrelatedRef, headSha], { cwd: repo });
    const preWithT2 = snapshotRootGit(repo);

    // 1. Unrelated attempt ref deletion during T1 attempt is rejected
    execFileSync('git', ['update-ref', '-d', unrelatedRef], { cwd: repo });
    const delRes = verifyRootGitIntegrity(repo, preWithT2, {
      ticketId: 'T1',
      attemptNamespace: 'attempts/T1/1/tokenT1',
      activeAttemptNamespaces: new Set(['attempts/T1/1/tokenT1']),
      knownTickets: [{ id: 'T1' }, { id: 'T2' }],
      mergedTickets: new Set(),
      mergedShas: new Set(),
    });
    assert.equal(delRes.ok, false);
    assert.match(delRes.error, /Unauthorized deletion of scheduler ref.*belonging to unmerged ticket 'T2'/);

    // 2. Unrelated attempt ref mutation during T1 attempt is rejected even if mutated to a merged SHA
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'merged commit'], { cwd: repo });
    const mergedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', unrelatedRef, mergedSha], { cwd: repo });

    const mutRes = verifyRootGitIntegrity(repo, preWithT2, {
      ticketId: 'T1',
      attemptNamespace: 'attempts/T1/1/tokenT1',
      activeAttemptNamespaces: new Set(['attempts/T1/1/tokenT1']),
      knownTickets: [{ id: 'T1' }, { id: 'T2' }],
      mergedTickets: new Set(), // T2 is unmerged
      mergedShas: new Set([mergedSha]),
    });
    assert.equal(mutRes.ok, false);
    assert.match(mutRes.error, /Unauthorized mutation to scheduler ref.*belonging to unrelated ticket 'T2'/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyWorktreeGitPointer: rejects redirected, symlinked, or missing worktree .git pointer before host operations', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    const { gitDir } = setupAttemptGitDatabase(repo, wt, 'main');

    // 1. Authentic pointer passes
    assert.equal(verifyWorktreeGitPointer(wt, gitDir), true);

    // 2. Tampered pointer pointing to root repo is rejected
    writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git')}\n`);
    assert.throws(
      () => verifyWorktreeGitPointer(wt, gitDir),
      /Security violation: worktree \.git pointer at .* redirected to .* expected/
    );

    // 3. Symlink pointer is rejected
    rmSync(join(wt, '.git'), { force: true });
    symlinkSync(gitDir, join(wt, '.git'));
    assert.throws(
      () => verifyWorktreeGitPointer(wt, gitDir),
      /Security violation: worktree \.git pointer at .* is not a regular file/
    );

    // 4. Missing pointer is rejected
    rmSync(join(wt, '.git'), { force: true });
    assert.throws(
      () => verifyWorktreeGitPointer(wt, gitDir),
      /Security violation: worktree \.git pointer missing/
    );

    // 5. hostMediatedFetch rejects tampered pointer before host git execution
    writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git')}\n`);
    assert.throws(
      () => hostMediatedFetch(repo, wt, 'attempts/T1/1/token1', gitDir),
      /Security violation: worktree \.git pointer/
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyRootGitIntegrity: validates newly created pack objects and rejects stray files or unreachable objects', () => {
  const repo = makeTestRepo();
  const otherRepo = makeTestRepo();
  try {
    const pre = snapshotRootGit(repo);
    const packDir = join(repo, '.git', 'objects', 'pack');
    mkdirSync(packDir, { recursive: true });

    // 1. Stray non-pack file in pack directory is rejected
    writeFileSync(join(packDir, 'evil.txt'), 'payload');
    const strayFileRes = verifyRootGitIntegrity(repo, pre);
    assert.equal(strayFileRes.ok, false);
    assert.match(strayFileRes.error, /Unauthorized stray file in pack directory: pack\/evil\.txt/);
    rmSync(join(packDir, 'evil.txt'));

    // 2. Stray pack metadata file without matching pack is rejected
    writeFileSync(join(packDir, 'pack-stray.idx'), 'bogus index');
    const strayIdxRes = verifyRootGitIntegrity(repo, pre);
    assert.equal(strayIdxRes.ok, false);
    assert.match(strayIdxRes.error, /Unauthorized stray pack metadata file without matching pack: pack\/pack-stray\.idx/);
    rmSync(join(packDir, 'pack-stray.idx'));

    // 3. Newly created pack file with reachable objects passes
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const packPrefix = join(packDir, 'pack');
    execFileSync('git', ['pack-objects', packPrefix], { cwd: repo, input: headSha });
    const validPackRes = verifyRootGitIntegrity(repo, pre, { base: 'main' });
    assert.equal(validPackRes.ok, true);

    // 4. Stray pack file containing unreachable object from another repository is rejected
    writeFileSync(join(otherRepo, 'unauthorized.txt'), 'unauthorized content\n');
    execFileSync('git', ['add', 'unauthorized.txt'], { cwd: otherRepo });
    execFileSync('git', ['commit', '-qm', 'unauthorized commit'], { cwd: otherRepo });
    execFileSync('git', ['repack', '-a', '-d'], { cwd: otherRepo });
    const otherPackDir = join(otherRepo, '.git', 'objects', 'pack');
    for (const f of readdirSync(otherPackDir)) {
      copyFileSync(join(otherPackDir, f), join(packDir, f));
    }
    const unreachablePackRes = verifyRootGitIntegrity(repo, pre, { base: 'main' });
    assert.equal(unreachablePackRes.ok, false);
    assert.match(unreachablePackRes.error, /Unauthorized stray object detected in root object storage pack/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
  }
});

test('hooks isolation: host git commands and verifyWorktreeGitPointer neutralize planted attempt git hooks', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T1', 'main');
    const { baseSha, gitDir } = setupAttemptGitDatabase(repo, wt, 'main');

    // 1. Initial clean setup passes verifyWorktreeGitPointer
    assert.equal(verifyWorktreeGitPointer(wt, gitDir), true);

    // 2. Plant an executable hook in attempt git database hooks/
    const sentinelFile = join(repo, 'hook-ran.sentinel');
    const hookPath = join(gitDir, 'hooks', 'pre-commit');
    writeFileSync(hookPath, `#!/bin/sh\ntouch "${sentinelFile}"\nexit 0\n`);
    try { chmodSync(hookPath, 0o755); } catch {}

    // verifyWorktreeGitPointer detects the planted hook
    assert.throws(
      () => verifyWorktreeGitPointer(wt, gitDir),
      /Security violation: unexpected hook file found in attempt git database: pre-commit/
    );

    // 3. Even if someone configures core.hooksPath in worktree config to point to hooks
    execFileSync('git', ['config', 'core.hooksPath', join(gitDir, 'hooks')], { cwd: wt });

    // verifyWorktreeGitPointer detects tampered core.hooksPath even if hooks were removed
    rmSync(hookPath, { force: true });
    assert.throws(
      () => verifyWorktreeGitPointer(wt, gitDir),
      /Security violation: core.hooksPath tampered with/
    );

    // Put back the hook script to test host command immunity
    writeFileSync(hookPath, `#!/bin/sh\ntouch "${sentinelFile}"\nexit 0\n`);
    try { chmodSync(hookPath, 0o755); } catch {}

    // 4. Host commitAll does NOT execute the hook
    writeFileSync(join(wt, 'test.txt'), 'payload\n');
    commitAll(wt, 'test commit from host');
    assert.equal(existsSync(sentinelFile), false, 'pre-commit hook was NOT executed by commitAll');

    // 5. Host verifyScopeAndAntiNoOp does NOT execute the hook
    writeFileSync(join(wt, 'test2.txt'), 'payload 2\n');
    const ticket = { id: 'T1', scope: ['test.txt', 'test2.txt'] };
    verifyScopeAndAntiNoOp(repo, wt, baseSha, ticket);
    assert.equal(existsSync(sentinelFile), false, 'pre-commit hook was NOT executed by verifyScopeAndAntiNoOp');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('linked worktree: getGitIndexPath, snapshotRootGit, and verifyRootGitIntegrity isolate per-worktree index from primary checkout', () => {
  assert.equal(GIT_MAX_BUFFER, 256 * 1024 * 1024);
  const primary = makeTestRepo();
  const linkedParent = mkdtempSync(join(tmpdir(), 'agb-linked-wt-'));
  const linkedWt = join(linkedParent, 'feature-wt');
  try {
    execFileSync('git', ['worktree', 'add', '-b', 'feature/plan', linkedWt, 'main'], { cwd: primary });
    const primaryIndex = getGitIndexPath(primary);
    const linkedIndex = getGitIndexPath(linkedWt);
    assert.notEqual(realpathSync(linkedIndex), realpathSync(primaryIndex), 'linked worktree has its own git index');
    assert.match(linkedIndex, /worktrees[\\/]feature-wt[\\/]index$/);

    // Fallback when repo path is not a git repo
    const nonGit = mkdtempSync(join(tmpdir(), 'agb-nongit-idx-'));
    try {
      assert.equal(getGitIndexPath(nonGit, join(nonGit, '.git')), join(nonGit, '.git', 'index'));
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }

    const pre = snapshotRootGit(linkedWt);

    // Staging a change in the PRIMARY checkout alters primary/.git/index, NOT linkedWt's index!
    writeFileSync(join(primary, 'README.md'), 'primary staged edit\n');
    execFileSync('git', ['add', 'README.md'], { cwd: primary });
    // Restore objectsManifest baseline for primary's blob or verify index isolation before object diff:
    const preAfterBlob = { ...pre, objectsManifest: snapshotRootGit(linkedWt).objectsManifest };
    const afterPrimaryStage = verifyRootGitIntegrity(linkedWt, preAfterBlob, { base: 'feature/plan' });
    assert.equal(afterPrimaryStage.ok, true, `primary index mutation must not trip linked worktree index check: ${afterPrimaryStage.error}`);

    // Mutating linkedWt's index metadata without altering porcelain status DOES trip Root Git index altered
    execFileSync('git', ['update-index', '--assume-unchanged', 'README.md'], { cwd: linkedWt });
    const afterLinkedTamper = verifyRootGitIntegrity(linkedWt, preAfterBlob, { base: 'feature/plan' });
    assert.equal(afterLinkedTamper.ok, false);
    assert.equal(afterLinkedTamper.error, 'Root Git index altered');

    // Inherited GIT_INDEX_FILE or GIT_DIR cannot redirect getGitIndexPath, snapshotRootGit, or verifyRootGitIntegrity (including merge-base provenance)
    const fakeIndex = join(linkedParent, 'spoofed-index');
    execFileSync('git', ['read-tree', 'HEAD'], { cwd: primary, env: { ...process.env, GIT_INDEX_FILE: fakeIndex } });
    // Create an orphan commit in linkedWt's object store that is NOT descended from pre.headSha, and verify GIT_DIR cannot spoof merge-base
    const orphanTree = execFileSync('git', ['write-tree'], { cwd: linkedWt, encoding: 'utf8' }).trim();
    const orphanSha = execFileSync('git', ['commit-tree', orphanTree, '-m', 'orphan'], { cwd: linkedWt, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/heads/agb/t2', orphanSha], { cwd: linkedWt });
    const preCleanIdx = snapshotRootGit(primary);
    const savedGitIdx = process.env.GIT_INDEX_FILE;
    const savedGitDir = process.env.GIT_DIR;
    try {
      process.env.GIT_INDEX_FILE = fakeIndex;
      process.env.GIT_DIR = join(primary, '.git');
      assert.equal(realpathSync(getGitIndexPath(linkedWt)), realpathSync(linkedIndex));
      const spoofAttempt = verifyRootGitIntegrity(linkedWt, preAfterBlob, { base: 'feature/plan' });
      assert.equal(spoofAttempt.ok, false);
      assert.equal(spoofAttempt.error, 'Root Git index altered');

      // Also verify provenance check on concurrent ticket ref uses sanitized gitEnv
      const provenanceRes = verifyRootGitIntegrity(primary, { ...preCleanIdx, refs: pre.refs }, {
        ticketId: 'T1',
        knownTickets: new Set(['T1', 'T2']),
        base: 'main',
      });
      assert.equal(provenanceRes.ok, false);
      assert.match(provenanceRes.error, /Unauthorized ref commit provenance/);
    } finally {
      execFileSync('git', ['update-ref', '-d', 'refs/heads/agb/t2'], { cwd: linkedWt });
      if (savedGitIdx === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = savedGitIdx;
      if (savedGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedGitDir;
    }
  } finally {
    rmSync(primary, { recursive: true, force: true });
    rmSync(linkedParent, { recursive: true, force: true });
  }
});

test('verifyRootGitIntegrity: fails closed with explicit enumeration error on ENOBUFS and supports detached HEAD / non-main branches', () => {
  const repo = makeTestRepo();
  try {
    // Rename main -> trunk and detach HEAD so refs/heads/main does NOT exist
    execFileSync('git', ['branch', '-m', 'main', 'trunk'], { cwd: repo });
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: repo, stdio: 'ignore' });

    const wt = createWorktree(repo, 'T1', 'HEAD');
    setupAttemptGitDatabase(repo, wt, 'HEAD');
    const pre = snapshotRootGit(repo);
    const slug = 'attempts/T1/1/tok';

    for (let i = 0; i < 8; i++) {
      writeFileSync(join(wt, `T1-${i}.txt`), `detached base candidate ${i}\n`);
    }
    execFileSync('git', ['add', '-A'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'candidate'], { cwd: wt });
    const candidateSha = hostMediatedFetch(repo, wt, slug);

    // Detached HEAD with default base='main' (absent) still verifies reachable candidate objects via pre.headSha + candidateSha
    const detachedOk = verifyRootGitIntegrity(repo, pre, {
      attemptNamespace: slug,
      activeAttemptNamespaces: new Set([slug]),
      candidateSha,
    });
    assert.equal(detachedOk.ok, true, detachedOk.error);

    // Full refs/heads/trunk spelling also works
    const fullRefOk = verifyRootGitIntegrity(repo, pre, {
      attemptNamespace: slug,
      activeAttemptNamespaces: new Set([slug]),
      candidateSha,
      base: 'refs/heads/trunk',
    });
    assert.equal(fullRefOk.ok, true, fullRefOk.error);

    // Simulate ENOBUFS during git rev-list --objects --no-object-names (300 bytes fits show-ref ~220B, overflows 12+ 41-byte object lines)
    const revListOverflow = verifyRootGitIntegrity(repo, pre, {
      attemptNamespace: slug,
      activeAttemptNamespaces: new Set([slug]),
      candidateSha,
      gitMaxBuffer: 300,
    });
    assert.equal(revListOverflow.ok, false);
    assert.match(revListOverflow.error, /Failed to enumerate reachable Git objects/);

    // Simulate ENOBUFS during git show-ref (buffer smaller than a single ref line, >= 42 bytes so rev-parse HEAD succeeds)
    const showRefOverflow = verifyRootGitIntegrity(repo, pre, {
      attemptNamespace: slug,
      activeAttemptNamespaces: new Set([slug]),
      candidateSha,
      gitMaxBuffer: 45,
    });
    assert.equal(showRefOverflow.ok, false);
    assert.match(showRefOverflow.error, /Failed to enumerate Git refs/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: builder emitting TICKET-BLOCKED after dirtying worktree skips commitAll and hostMediatedFetch', async () => {
  const { fileURLToPath } = await import('node:url');
  const realFakeAgy = fileURLToPath(new URL('./fixtures/fake-agy', import.meta.url));
  const repo = makeTestRepo();
  const fakeBinDir = mkdtempSync(join(tmpdir(), 'agb-blocked-dirty-bin-'));
  const home = mkdtempSync(join(tmpdir(), 'agb-blocked-dirty-home-'));
  const fakeAgy = join(fakeBinDir, 'fake-agy-blocked');
  writeFileSync(
    fakeAgy,
    [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  if [ "$arg" = "/quota" ] || [ "$arg" = "usage" ] || [ "$arg" = "--version" ] || [ "$arg" = "models" ]; then',
      `    exec "${realFakeAgy}" "$@"`,
      '  fi',
      'done',
      'cat >/dev/null',
      'echo "partial broken edit" > T1.txt',
      'printf \'{"type":"assistant","response":"TICKET-BLOCKED: missing upstream contract"}\\n\'',
      'printf \'{"type":"result","status":"SUCCESS","exit_code":0,"response":"TICKET-BLOCKED: missing upstream contract"}\\n\'',
      'exit 0',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
  const saved = { HOME: process.env.HOME, AGB_AGY_BIN: process.env.AGB_AGY_BIN, AGB_SANDBOX_GATES: process.env.AGB_SANDBOX_GATES };
  try {
    process.env.HOME = home;
    process.env.AGB_AGY_BIN = fakeAgy;
    process.env.AGB_SANDBOX_GATES = '0';
    const report = await runPlan(
      {
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'blocked ticket', body: 'try T1', scope: ['T1.txt'] }],
      },
      { log: () => {} },
    );
    assert.equal(report.merged.length, 0);
    assert.match(report.failed.T1, /agent blocked: missing upstream contract/);
    const refs = execFileSync('git', ['for-each-ref', 'refs/namespaces/attempts'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(refs, '', 'no candidate commit may be fetched into refs/namespaces/attempts for a TICKET-BLOCKED strike');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verifyRootGitIntegrity: tolerates case-folded attempt namespace refs on case-insensitive filesystems', () => {
  const repo = makeTestRepo();
  try {
    const wt = createWorktree(repo, 'T2', 'main');
    setupAttemptGitDatabase(repo, wt, 'main');
    writeFileSync(join(wt, 'T2.txt'), 'change\n');
    execFileSync('git', ['add', 'T2.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'T2 work'], { cwd: wt });

    const preSnapshot = snapshotRootGit(repo);
    const attemptSlugUpper = 'attempts/T2/1/tokenCase';
    const attemptSlugLower = attemptSlugUpper.toLowerCase();
    const candidateSha = hostMediatedFetch(repo, wt, attemptSlugLower);

    const okCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      ticketId: 'T2',
      attemptNamespace: attemptSlugUpper,
      activeAttemptNamespaces: new Set([attemptSlugUpper]),
      candidateSha,
    });
    assert.equal(okCheck.ok, true, `case-folded attempt namespace must be accepted: ${okCheck.error}`);

    const wrongTokenSlug = 'attempts/t2/1/other999';
    execFileSync('git', ['update-ref', `refs/namespaces/${wrongTokenSlug}/refs/heads/candidate`, candidateSha], { cwd: repo });
    const badCheck = verifyRootGitIntegrity(repo, preSnapshot, {
      ticketId: 'T2',
      attemptNamespace: attemptSlugUpper,
      activeAttemptNamespaces: new Set([attemptSlugUpper]),
      candidateSha,
    });
    assert.equal(badCheck.ok, false);
    assert.match(badCheck.error, /Unauthorized or unregistered attempt namespace modified/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
