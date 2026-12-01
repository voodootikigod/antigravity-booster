import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeDirectoryStore, ticketFilename } from '@adlc/tickets';
import { resolveNullHooksPath, runGateTicket } from '../lib/gate-ticket.mjs';
import { buildPlanPrompts } from '../lib/plan.mjs';
import { buildReviewPrompts } from '../lib/review.mjs';

const BIN_AGB = fileURLToPath(new URL('../bin/agb.mjs', import.meta.url));

function makeTestGitRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'agb-gate-ticket-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
  mkdirSync(join(repo, '.adlc'), { recursive: true });
  writeFileSync(join(repo, '.adlc', 'config.json'), JSON.stringify({ version: 1, securityMode: 'unsigned-fallback' }, null, 2) + '\n');
  initializeDirectoryStore(join(repo, '.adlc', 'tickets'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
  writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 1;\n');
  writeFileSync(join(repo, 'src', 'rail.mjs'), 'export const frozen = true;\n');
  writeFileSync(join(repo, 'src', 'other.mjs'), 'export const y = 2;\n');
  writeFileSync(
    join(repo, '.adlc', 'tickets', ticketFilename('T-GT-1')),
    JSON.stringify(
      {
        id: 'T-GT-1',
        title: 'Gate ticket test',
        body: 'Update src/ok.mjs',
        scope: ['src/ok.mjs'],
        rails: ['src/rail.mjs'],
        edges: [],
      },
      null,
      2
    ) + '\n'
  );
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'baseline'], { cwd: repo });
  return repo;
}

test('runGateTicket: enforces ticket ID, base ref, empty diff, scope confinement, rail protection, test gate, and clean pass without agy', async () => {
  const repo = makeTestGitRepo();
  try {
    // 1. Invalid ticket ID & missing ticket
    const badId = await runGateTicket(repo, '../bad', { base: 'HEAD', sandbox: false });
    assert.equal(badId.ok, false);
    assert.equal(badId.kind, 'invalid_ticket_id');

    const missing = await runGateTicket(repo, 'T-NOPE', { base: 'HEAD', sandbox: false });
    assert.equal(missing.ok, false);
    assert.equal(missing.kind, 'ticket_not_found');

    // 2. Invalid base ref (and gitExec pipes git stderr rather than leaking to parent stderr)
    const badBase = await runGateTicket(repo, 'T-GT-1', { base: 'nonexistent-ref-xyz', sandbox: false });
    assert.equal(badBase.ok, false);
    assert.equal(badBase.kind, 'invalid_base_ref');
    const stderrLeakProbe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { runGateTicket } from './lib/gate-ticket.mjs'; const r = await runGateTicket(${JSON.stringify(repo)}, 'T-GT-1', { base: 'nonexistent-ref-xyz', sandbox: false }); if (r.kind !== 'invalid_base_ref') process.exit(2);`,
      ],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.equal(stderrLeakProbe.status, 0);
    assert.equal(stderrLeakProbe.stderr, '', 'gitExec must pipe stderr so failed git probes never pollute parent stderr');

    // 3. Empty diff rejected
    const empty = await runGateTicket(repo, 'T-GT-1', { base: 'HEAD', sandbox: false });
    assert.equal(empty.ok, false);
    assert.equal(empty.kind, 'empty_diff');

    // 4. Out-of-scope edit rejected without auto-committing working tree
    writeFileSync(join(repo, 'src', 'other.mjs'), 'export const y = 99;\n');
    const outScope = await runGateTicket(repo, 'T-GT-1', { base: 'HEAD', testCmd: 'true', sandbox: false });
    assert.equal(outScope.ok, false);
    assert.equal(outScope.kind, 'scope_violation');
    execFileSync('git', ['checkout', '--', 'src/other.mjs'], { cwd: repo });

    // 5. Frozen rail edit rejected
    writeFileSync(join(repo, 'src', 'rail.mjs'), 'export const frozen = false;\n');
    const railHit = await runGateTicket(repo, 'T-GT-1', { base: 'HEAD', testCmd: 'true', sandbox: false });
    assert.equal(railHit.ok, false);
    assert.equal(railHit.kind, 'rail_violation');
    execFileSync('git', ['checkout', '--', 'src/rail.mjs'], { cwd: repo });

    // 6. Symlink escaping repository rejected
    const outside = mkdtempSync(join(tmpdir(), 'agb-gt-outside-'));
    try {
      const extFile = join(outside, 'ext.mjs');
      writeFileSync(extFile, 'export const z = 1;\n');
      rmSync(join(repo, 'src', 'ok.mjs'));
      symlinkSync(extFile, join(repo, 'src', 'ok.mjs'));
      const symEscape = await runGateTicket(repo, 'T-GT-1', { base: 'HEAD', testCmd: 'true', sandbox: false });
      assert.equal(symEscape.ok, false);
      assert.equal(symEscape.kind, 'scope_violation');
      rmSync(join(repo, 'src', 'ok.mjs'));
      execFileSync('git', ['checkout', '--', 'src/ok.mjs'], { cwd: repo });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }

    // 7. Failing test gate rejected
    writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 2;\n');
    const failGate = await runGateTicket(repo, 'T-GT-1', { base: 'HEAD', testCmd: 'false', sandbox: false, recordManifest: false });
    assert.equal(failGate.ok, false);
    assert.equal(failGate.kind, 'gate_failed');

    // 8. Clean in-scope edit + passing test gate succeeds with zero agy binary!
    const cleanPass = await runGateTicket(repo, 'T-GT-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      recordManifest: false,
    });
    assert.equal(cleanPass.ok, true);
    assert.deepEqual(cleanPass.changedPaths, ['src/ok.mjs']);
    assert.equal(cleanPass.stages.gates.ok, true);

    // 8b. verifyWorkingTreeScope rejects nested .git directory inside candidate working tree
    mkdirSync(join(repo, 'src', 'nested', '.git'), { recursive: true });
    writeFileSync(join(repo, 'src', 'nested', 'hidden.mjs'), 'export const h = 1;\n');
    const nestedGitFail = await runGateTicket(repo, 'T-GT-1', {
      base: 'HEAD',
      testCmd: 'true',
      sandbox: false,
      skipHollow: true,
      recordManifest: false,
    });
    assert.equal(nestedGitFail.ok, false);
    assert.equal(nestedGitFail.kind, 'scope_violation');
    assert.match(nestedGitFail.error, /nested \.git/i);
    rmSync(join(repo, 'src', 'nested'), { recursive: true, force: true });

    // 8c. Omitted sandbox defaults to fail-closed when bwrap is unavailable on Linux and AGB_SANDBOX_GATES !== '0'
    if (process.platform === 'linux') {
      const emptyPathDir = mkdtempSync(join(tmpdir(), 'agb-gt-empty-path-'));
      for (const binName of ['git', 'which']) {
        const resolved = execFileSync('which', [binName], { encoding: 'utf8' }).trim();
        symlinkSync(resolved, join(emptyPathDir, binName));
      }
      const savedSbxFailClosed = process.env.AGB_SANDBOX_GATES;
      const savedPathFailClosed = process.env.PATH;
      delete process.env.AGB_SANDBOX_GATES;
      try {
        const failClosedRes = await runGateTicket(repo, 'T-GT-1', {
          base: 'HEAD',
          testCmd: 'true',
          skipHollow: true,
          skipBrowser: true,
          recordManifest: false,
          env: { PATH: emptyPathDir },
        });
        assert.equal(failClosedRes.ok, false);
        assert.equal(failClosedRes.kind, 'gate_failed');
        assert.match(failClosedRes.error, /sandboxing requested but unavailable/i);
      } finally {
        if (savedSbxFailClosed === undefined) delete process.env.AGB_SANDBOX_GATES;
        else process.env.AGB_SANDBOX_GATES = savedSbxFailClosed;
        process.env.PATH = savedPathFailClosed;
        rmSync(emptyPathDir, { recursive: true, force: true });
      }
    }

    // 9. Partial opts.env merges with process.env across checkRailsGuard, runMaskedWorktreeGates (scrubbing secrets), sandboxed hollow-test, and recordGate
    const fakeAdlc = fileURLToPath(new URL('./fixtures/fake-adlc', import.meta.url));
    const fakeGtState = mkdtempSync(join(tmpdir(), 'agb-gt-state-'));
    const gtHome = mkdtempSync(join(tmpdir(), 'agb-gt-home-'));
    const fakeGtBin = mkdtempSync(join(tmpdir(), 'agb-gt-bin-'));
    if (process.platform === 'linux') {
      writeFileSync(
        join(fakeGtBin, 'bwrap'),
        [
          '#!/bin/sh',
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = "--" ]; then shift; break; fi',
          '  shift',
          'done',
          'exec "$@"',
        ].join('\n'),
        { mode: 0o755 },
      );
    }
    mkdirSync(join(repo, 'packages', 'ws-pkg'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'ws-pkg', 'index.js'), 'export const ws = "repo";\n');
    execFileSync('git', ['add', 'packages/ws-pkg/index.js'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'add monorepo workspace package'], { cwd: repo });
    const baseBeforeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['add', 'src/ok.mjs'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'commit in-scope change'], { cwd: repo });
    const savedSbx = process.env.AGB_SANDBOX_GATES;
    const savedAdlcBin = process.env.AGB_ADLC_BIN;
    const savedAdminKey = process.env.ADLC_ADMIN_KEY;
    const savedPath = process.env.PATH;
    delete process.env.AGB_SANDBOX_GATES;
    delete process.env.AGB_ADLC_BIN;
    process.env.ADLC_ADMIN_KEY = 'gt-host-admin-secret';
    if (process.platform === 'linux') {
      process.env.PATH = `${fakeGtBin}:${savedPath}`;
    } else if (process.platform === 'win32') {
      process.env.AGB_SANDBOX_GATES = '0';
    }
    try {
      const partialGatePass = await runGateTicket(repo, 'T-GT-1', {
        base: baseBeforeCommit,
        worktree: repo,
        autocommit: true,
        testCmd:
          `${JSON.stringify(process.execPath)} -e "process.exit(process.env.CUSTOM_GT_PARTIAL_FLAG === 'gt-ok' && !process.env.ADLC_ADMIN_KEY && !process.env.OPENAI_API_KEY && !process.env.AGB_HOLDOUT_DIR ? 0 : 1)"`,
        skipHollow: false,
        skipBrowser: true,
        recordManifest: true,
        env: {
          CUSTOM_GT_PARTIAL_FLAG: 'gt-ok',
          OPENAI_API_KEY: 'sk-gt-secret',
          AGB_HOME_DIR: gtHome,
          AGB_ADLC_BIN: fakeAdlc,
          AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
          FAKE_HOLLOW_TEST_MODE: 'clean',
          FAKE_STATE_DIR: fakeGtState,
        },
      });
      assert.equal(partialGatePass.ok, true, JSON.stringify(partialGatePass));
      assert.deepEqual(partialGatePass.changedPaths, ['src/ok.mjs']);
      assert.equal(partialGatePass.stages.hollowTest?.ok, true);
      assert.ok(partialGatePass.stages.manifest.every((m) => m.ok === true));

      const rgInv = readFileSync(join(fakeGtState, 'rails-guard-invocations'), 'utf8');
      assert.match(rgInv, /rails=.*src\/rail\.mjs/);
      const htInv = readFileSync(join(fakeGtState, 'hollow-test-invocations'), 'utf8');
      if (process.platform === 'linux') {
        const expectedGtRo = join(realpathSync(gtHome), '.adlc', 'readonly-runtime', 'agb-prosecute-ht-sbx-');
        assert.match(htInv, /^test-cmd='?bwrap'? .*--unshare-net/);
        assert.ok(htInv.includes(expectedGtRo), `Stage 5 hollow-test must sandbox --test-cmd under ${expectedGtRo}`);
      } else if (process.platform === 'darwin') {
        const expectedGtRo = join(realpathSync(gtHome), '.adlc', 'readonly-runtime', 'agb-prosecute-ht-sbx-');
        assert.match(htInv, /^test-cmd='?sandbox-exec'? /);
        assert.ok(htInv.includes(expectedGtRo));
      }
      const gmInv = readFileSync(join(fakeGtState, 'gate-manifest-invocations'), 'utf8');
      assert.match(gmInv, /gate=rails-guard ticket=T-GT-1/);
      assert.match(gmInv, /gate=tests ticket=T-GT-1/);
      assert.match(gmInv, /gate=hollow-test ticket=T-GT-1/);

      // 9b. Stage 5 blocks surviving mutants (exitCode 2) and operational errors (exitCode 1) without recording hollow-test manifest
      writeFileSync(join(fakeGtState, 'gate-manifest-invocations'), '');
      const survivorFail = await runGateTicket(repo, 'T-GT-1', {
        base: baseBeforeCommit,
        worktree: repo,
        autocommit: true,
        testCmd: 'true',
        skipHollow: false,
        skipBrowser: true,
        recordManifest: true,
        env: {
          AGB_HOME_DIR: gtHome,
          AGB_ADLC_BIN: fakeAdlc,
          AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
          FAKE_HOLLOW_TEST_MODE: 'survivors',
          FAKE_STATE_DIR: fakeGtState,
        },
      });
      assert.equal(survivorFail.ok, false);
      assert.equal(survivorFail.kind, 'hollow_test_failed');
      assert.equal(survivorFail.stages.hollowTest?.exitCode, 2);
      assert.ok((survivorFail.stages.hollowTest?.survived ?? 0) > 0);
      assert.doesNotMatch(
        existsSync(join(fakeGtState, 'gate-manifest-invocations'))
          ? readFileSync(join(fakeGtState, 'gate-manifest-invocations'), 'utf8')
          : '',
        /gate=hollow-test/,
      );

      const opFail = await runGateTicket(repo, 'T-GT-1', {
        base: baseBeforeCommit,
        worktree: repo,
        autocommit: true,
        testCmd: 'true',
        skipHollow: false,
        skipBrowser: true,
        recordManifest: false,
        env: {
          AGB_HOME_DIR: gtHome,
          AGB_ADLC_BIN: fakeAdlc,
          AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
          FAKE_HOLLOW_TEST_MODE: 'fail',
          FAKE_STATE_DIR: fakeGtState,
        },
      });
      assert.equal(opFail.ok, false);
      assert.equal(opFail.kind, 'hollow_test_failed');
      assert.equal(opFail.stages.hollowTest?.exitCode, 1);

      // 9c. Worktree + in-place node_modules containment, workspace symlinks, non-destructive external --worktree handling, post-Stage-3 recheck, and live POST_HOLLOW_TRIAL_PURGE_SCRIPT execution
      const { lstatSync } = await import('node:fs');
      const { spawnSync } = await import('node:child_process');
      const { createWorktree, materializeWorktreeNodeModules } = await import('../lib/worktrees.mjs');
      const { validatePlan } = await import('../lib/plan-integrity.mjs');
      const { wrapConsensusGateCommand } = await import('../lib/scheduler-verify.mjs');
      assert.throws(
        () => createWorktree(repo, 'integration-12345678', 'main'),
        /reserved for host integration worktrees/,
      );
      assert.throws(
        () => createWorktree(repo, 'Integration', 'main'),
        /reserved for host integration worktrees/,
      );
      const reservedPlanErrs = validatePlan({
        repo,
        gate: { test: 'npm test' },
        tickets: [{ id: 'integration-12345678', title: 'Bad', body: 'Bad', scope: ['src/**'] }],
      });
      assert.ok(
        reservedPlanErrs.some((e) => /reserved for host integration worktrees/.test(e)),
        JSON.stringify(reservedPlanErrs),
      );
      writeFileSync(join(repo, '.git', 'info', 'exclude'), '.env.local\nother/\n', { flag: 'a' });
      const repoTrustedNm = join(repo, 'node_modules');
      mkdirSync(join(repoTrustedNm, 'pkg'), { recursive: true });
      writeFileSync(join(repoTrustedNm, 'pkg', 'index.js'), 'export default 1;\n');
      mkdirSync(join(repoTrustedNm, '@scope', 'subpkg'), { recursive: true });
      writeFileSync(join(repoTrustedNm, '@scope', 'subpkg', 'index.js'), 'export default 2;\n');
      symlinkSync('../../packages/ws-pkg', join(repoTrustedNm, '@scope', 'ws-pkg'));
      const untrustedExtNm = mkdtempSync(join(tmpdir(), 'agb-gt-untrusted-nm-'));
      mkdirSync(join(untrustedExtNm, 'typescript'), { recursive: true });
      writeFileSync(join(untrustedExtNm, 'typescript', 'index.js'), 'evil();\n');
      const wtDir = join(repo, '.worktrees', 'agb-t-gt-1');
      const customExternalWt = mkdtempSync(join(tmpdir(), 'agb-gt-custom-wt-'));
      rmSync(customExternalWt, { recursive: true, force: true });
      mkdirSync(join(repo, '.worktrees'), { recursive: true });
      execFileSync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['worktree', 'add', '--detach', customExternalWt, 'HEAD'], { cwd: repo, stdio: 'ignore' });
      writeFileSync(join(customExternalWt, '.env.local'), 'SECRET=keep-me\n');

      try {
        // (i) Trusted symlink <wtDir>/node_modules -> <repo>/node_modules is preserved
        symlinkSync(repoTrustedNm, join(wtDir, 'node_modules'), 'dir');
        const symWtPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: true,
          testCmd: 'true',
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(symWtPass.ok, true, JSON.stringify(symWtPass));
        assert.equal(
          lstatSync(join(wtDir, 'node_modules')).isSymbolicLink(),
          true,
          'Stage 5 must preserve symlinked <worktree>/node_modules resolving to realRepo/node_modules',
        );

        // (ii) Genuine materializeWorktreeNodeModules directory (including workspace symlink) is preserved across Stage 3 & Stage 5
        rmSync(join(wtDir, 'node_modules'), { force: true });
        assert.equal(materializeWorktreeNodeModules(wtDir, repoTrustedNm), true);
        const matWtPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: true,
          testCmd: 'test -f node_modules/pkg/index.js && test -f node_modules/@scope/ws-pkg/index.js',
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_HOLLOW_REQUIRE_FILES: 'node_modules/pkg/index.js node_modules/@scope/ws-pkg/index.js',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(matWtPass.ok, true, JSON.stringify(matWtPass));
        assert.equal(
          lstatSync(join(wtDir, 'node_modules', 'pkg')).isSymbolicLink(),
          true,
          'Stage 5 must preserve genuine materialized <worktree>/node_modules',
        );
        assert.equal(
          lstatSync(join(wtDir, 'node_modules', '@scope', 'subpkg')).isSymbolicLink(),
          true,
          'Stage 5 must preserve scoped package symlinks inside genuine materialized <worktree>/node_modules',
        );
        assert.equal(
          realpathSync(join(wtDir, 'node_modules', '@scope', 'ws-pkg')),
          realpathSync(join(wtDir, 'packages', 'ws-pkg')),
          'Stage 5 must preserve relative workspace symlink pointing into worktree package',
        );

        // (iii) Spoofed .agb-materialized symlink pointing into <wtDir>/.agb_home (under realRepo/.worktrees) is purged (SEC-R38-01)
        rmSync(join(wtDir, 'node_modules'), { recursive: true, force: true });
        mkdirSync(join(wtDir, '.agb_home', 'evil-pkg'), { recursive: true });
        writeFileSync(join(wtDir, '.agb_home', 'evil-pkg', 'index.js'), 'evil();\n');
        mkdirSync(join(wtDir, 'node_modules'), { recursive: true });
        writeFileSync(join(wtDir, 'node_modules', '.agb-materialized'), '');
        symlinkSync('../.agb_home/evil-pkg', join(wtDir, 'node_modules', 'pkg'));
        const spoofSelfLinkPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: true,
          testCmd: 'true',
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_HOLLOW_REQUIRE_FILES: 'node_modules/pkg/index.js node_modules/@scope/ws-pkg/index.js',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(spoofSelfLinkPass.ok, true, JSON.stringify(spoofSelfLinkPass));
        assert.equal(
          existsSync(join(wtDir, 'node_modules')),
          false,
          'spoofed .agb-materialized symlink into <wtDir>/.agb_home must be purged and temporary materialization cleaned up',
        );
        rmSync(join(wtDir, '.agb_home'), { recursive: true, force: true });

        // (iv) Untrusted symlink <wtDir>/node_modules -> untrustedExtNm & spoofed physical .agb-materialized are purged
        symlinkSync(untrustedExtNm, join(wtDir, 'node_modules'), 'dir');
        const badSymWtPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: true,
          testCmd: 'true',
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(badSymWtPass.ok, true, JSON.stringify(badSymWtPass));
        assert.equal(lstatSync(join(wtDir, 'node_modules'), { throwIfNoEntry: false }), undefined);

        mkdirSync(join(wtDir, 'node_modules', 'typescript'), { recursive: true });
        writeFileSync(join(wtDir, 'node_modules', '.agb-materialized'), '');
        writeFileSync(join(wtDir, 'node_modules', 'typescript', 'index.js'), 'evil();\n');
        const spoofMatPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: true,
          testCmd: 'true',
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(spoofMatPass.ok, true, JSON.stringify(spoofMatPass));
        assert.equal(existsSync(join(wtDir, 'node_modules')), false);

        // (v) Non-ephemeral external --worktree: non-destructively rejects untrusted root/nested node_modules (preserving user files!) and materializes across Stage 3 + Stage 5 when clean
        mkdirSync(join(customExternalWt, 'node_modules', 'user-pkg'), { recursive: true });
        writeFileSync(join(customExternalWt, 'node_modules', 'user-pkg', 'index.js'), 'userInstall();\n');
        const extUntrustedRootFail = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: customExternalWt,
          autocommit: true,
          testCmd: 'true',
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(extUntrustedRootFail.ok, false);
        assert.equal(extUntrustedRootFail.kind, 'scope_violation');
        assert.match(extUntrustedRootFail.error, /Untrusted root node_modules in external worktree rejected/);
        assert.equal(
          existsSync(join(customExternalWt, 'node_modules', 'user-pkg', 'index.js')),
          true,
          'non-ephemeral external --worktree must never destructively delete user-installed node_modules',
        );
        assert.equal(readFileSync(join(customExternalWt, '.env.local'), 'utf8'), 'SECRET=keep-me\n');
        rmSync(join(customExternalWt, 'node_modules'), { recursive: true, force: true });

        mkdirSync(join(customExternalWt, 'src', 'node_modules', 'typescript'), { recursive: true });
        writeFileSync(join(customExternalWt, 'src', 'node_modules', 'typescript', 'index.js'), 'evil();\n');
        const extNestedFail = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: customExternalWt,
          autocommit: true,
          testCmd: 'true',
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(extNestedFail.ok, false);
        assert.equal(extNestedFail.kind, 'scope_violation');
        assert.match(extNestedFail.error, /nested node_modules rejected/);
        assert.equal(existsSync(join(customExternalWt, 'src', 'node_modules', 'typescript', 'index.js')), true);
        rmSync(join(customExternalWt, 'src', 'node_modules'), { recursive: true, force: true });

        const extWtPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: customExternalWt,
          autocommit: true,
          testCmd: 'test -f node_modules/pkg/index.js && test -f node_modules/@scope/ws-pkg/index.js',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_HOLLOW_REQUIRE_FILES: 'node_modules/pkg/index.js node_modules/@scope/ws-pkg/index.js',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(extWtPass.ok, true, JSON.stringify(extWtPass));
        assert.equal(existsSync(join(customExternalWt, 'node_modules')), false, 'temporary materialization cleaned up after Stage 5');
        assert.equal(readFileSync(join(customExternalWt, '.env.local'), 'utf8'), 'SECRET=keep-me\n', 'gitignored user .env.local must survive external --worktree gate-ticket');

        symlinkSync(repoTrustedNm, join(customExternalWt, 'node_modules'), 'dir');
        const extSymPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: customExternalWt,
          autocommit: true,
          testCmd: 'test -f node_modules/pkg/index.js',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_HOLLOW_REQUIRE_FILES: 'node_modules/pkg/index.js node_modules/@scope/ws-pkg/index.js',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(extSymPass.ok, true, JSON.stringify(extSymPass));
        assert.equal(lstatSync(join(customExternalWt, 'node_modules')).isSymbolicLink(), true);
        rmSync(join(customExternalWt, 'node_modules'), { force: true });

        // (vi) Reserved agb-integration-* --worktree path (both direct basename and symlink target via realpathSync) is rejected by runGateTicket (SEC-R38-01 & Tests #2)
        const integReject = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: join(repo, '.worktrees', 'agb-integration-deadbeef'),
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          skipBrowser: true,
          recordManifest: false,
        });
        assert.equal(integReject.ok, false);
        assert.equal(integReject.kind, 'scope_violation');
        assert.match(integReject.error, /Reserved host integration worktree path rejected/);

        const realIntegDir = join(repo, '.worktrees', 'agb-integration-deadbeef');
        const symIntegAlias = join(gtHome, 'benign-worktree-alias');
        mkdirSync(realIntegDir, { recursive: true });
        symlinkSync(realIntegDir, symIntegAlias, 'dir');
        const symIntegReject = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: symIntegAlias,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          skipBrowser: true,
          recordManifest: false,
        });
        assert.equal(symIntegReject.ok, false);
        assert.equal(symIntegReject.kind, 'scope_violation');
        assert.match(symIntegReject.error, /Reserved host integration worktree path rejected/);
        rmSync(symIntegAlias, { force: true });
        rmSync(realIntegDir, { recursive: true, force: true });

        // (vi-b) Stage 4c catches post-gate external root node_modules tampering and post-gate nested .git (Tests #2)
        const extPostGateNmTamper = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: customExternalWt,
          autocommit: true,
          testCmd: 'rm -rf node_modules && mkdir -p node_modules/evil && printf "evil();" > node_modules/evil/index.js',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(extPostGateNmTamper.ok, false);
        assert.equal(extPostGateNmTamper.kind, 'scope_violation');
        assert.match(extPostGateNmTamper.error, /Untrusted root node_modules created during gate execution/);
        rmSync(join(customExternalWt, 'node_modules'), { recursive: true, force: true });

        const postGateNestedGitFail = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: false,
          testCmd: 'mkdir -p src/sub/.git',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(postGateNestedGitFail.ok, false);
        assert.equal(postGateNestedGitFail.kind, 'scope_violation');
        assert.match(postGateNestedGitFail.error, /after gate execution \(nested \.git repository rejected\): src\/sub\/\.git/);
        rmSync(join(repo, 'src', 'sub'), { recursive: true, force: true });

        // (vii) In-place candidateDir === realRepo: dirty autocommit=true with un-gitignored .worktrees/merge.lock and .booster/state.json stages ONLY src/ok.mjs and runs Stage 5 hollow-test in a clean disposable integration worktree (CORR-R38-04 & TEST-R40-01)
        mkdirSync(join(repo, '.booster'), { recursive: true });
        writeFileSync(join(repo, '.booster', 'state.json'), '{"ok":true}\n');
        writeFileSync(join(repo, '.worktrees', 'merge.lock'), 'lock-token\n');
        writeFileSync(join(fakeGtState, 'hollow-test-cwd'), '');
        writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 3;\n');
        const inplaceAutocommitWithWorktrees = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: true,
          testCmd: 'true',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'clean',
            FAKE_HOLLOW_REQUIRE_CLEAN_GIT: '1',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(inplaceAutocommitWithWorktrees.ok, true, JSON.stringify(inplaceAutocommitWithWorktrees));
        assert.equal(inplaceAutocommitWithWorktrees.stages.hollowTest?.ok, true, 'Stage 5 hollow-test must run cleanly in disposable worktree even when un-gitignored .worktrees/ and .booster/ exist');
        const dispHtLog = readFileSync(join(fakeGtState, 'hollow-test-cwd'), 'utf8');
        assert.match(dispHtLog, /agb-integration-[0-9a-f]{8}/, 'Stage 5 must execute inside clean disposable integration worktree when raw porcelain has ignored meta dirt');

        // Exercise verifyWorkingTreeScope (autocommit=false) with un-gitignored .worktrees/merge.lock on root repo vs rogue .worktrees/file inside wtDir
        writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 4;\n');
        const inplaceDirtyScopePass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: false,
          testCmd: 'true',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
        });
        assert.equal(inplaceDirtyScopePass.ok, true, JSON.stringify(inplaceDirtyScopePass));
        assert.equal(inplaceDirtyScopePass.stages.hollowTest?.skipped, true);
        assert.equal(inplaceDirtyScopePass.stages.hollowTest?.reason, 'uncommitted_changes');
        execFileSync('git', ['checkout', '--', 'src/ok.mjs'], { cwd: repo });
        rmSync(join(repo, '.worktrees', 'merge.lock'), { force: true });
        rmSync(join(repo, '.booster'), { recursive: true, force: true });

        // SEC-R40-01 / SEC-R40-03 / CORR-R40-02 / CORR-R40-03: non-ephemeral AGENTS.md scope check, --skip-worktree rejection, Stage 4 realRepo learned-checks enforcement + post-Stage-3 decoy reset, and ephemeral .adlc/specs cleanup
        writeFileSync(join(repo, 'AGENTS.md'), '# Unscoped root AGENTS edit\n');
        const rootAgentsFail = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: false,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          skipBrowser: true,
          recordManifest: false,
        });
        assert.equal(rootAgentsFail.ok, false);
        assert.equal(rootAgentsFail.kind, 'scope_violation');
        assert.match(rootAgentsFail.error, /Out-of-scope file modified.*AGENTS\.md/);
        rmSync(join(repo, 'AGENTS.md'), { force: true });

        execFileSync('git', ['update-index', '--skip-worktree', 'src/rail.mjs'], { cwd: repo });
        try {
          const skipWtFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            autocommit: false,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(skipWtFail.ok, false);
          assert.equal(skipWtFail.kind, 'scope_violation');
          assert.match(skipWtFail.error, /skip-worktree or assume-unchanged flag rejected: src\/rail\.mjs/);
        } finally {
          execFileSync('git', ['update-index', '--no-skip-worktree', 'src/rail.mjs'], { cwd: repo });
        }

        // SEC-R41-02, TEST-R42-02, & CORR-R42-01: distinct revert-sensitive checks for (a) in-scope staged-vs-worktree divergence, (b) committed-then-unstaged-reverted out-of-scope file, (c) staged mode 120000 symlink escape, (d) staged deletion while file remains on disk, and (e) partial multi-file staging
        writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 999;\n');
        execFileSync('git', ['add', 'src/ok.mjs'], { cwd: repo });
        writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 3;\n');
        try {
          const inScopeDiverge = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            autocommit: false,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(inScopeDiverge.ok, false);
          assert.equal(inScopeDiverge.kind, 'scope_violation');
          assert.match(inScopeDiverge.error, /Staged index diverges from working tree on path: src\/ok\.mjs/);
        } finally {
          execFileSync('git', ['reset', 'HEAD', '--', 'src/ok.mjs'], { cwd: repo });
          execFileSync('git', ['checkout', '--', 'src/ok.mjs'], { cwd: repo });
        }

        const preCachedCheckHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
        writeFileSync(join(repo, 'src', 'other.mjs'), 'export const y = 999;\n');
        execFileSync('git', ['add', 'src/other.mjs'], { cwd: repo });
        execFileSync('git', ['commit', '-m', 'temp out-of-scope commit'], { cwd: repo });
        const origOtherAtBase = execFileSync('git', ['show', `${baseBeforeCommit}:src/other.mjs`], { cwd: repo, encoding: 'utf8' });
        writeFileSync(join(repo, 'src', 'other.mjs'), origOtherAtBase);
        try {
          const cachedOutOfScopeFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            autocommit: false,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(cachedOutOfScopeFail.ok, false);
          assert.equal(cachedOutOfScopeFail.kind, 'scope_violation');
          assert.match(cachedOutOfScopeFail.error, /Out-of-scope file modified.*src\/other\.mjs/);
        } finally {
          execFileSync('git', ['reset', '--hard', preCachedCheckHead], { cwd: repo });
        }

        const symBlobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
          cwd: repo,
          input: '/etc/passwd',
          encoding: 'utf8',
        }).trim();
        execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${symBlobSha},src/sym-escape.mjs`], { cwd: repo });
        try {
          const stagedSymEscape = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            autocommit: false,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(stagedSymEscape.ok, false);
          assert.equal(stagedSymEscape.kind, 'scope_violation');
          assert.match(stagedSymEscape.error, /Physical containment escape \(staged symlink target\): src\/sym-escape\.mjs/);
        } finally {
          execFileSync('git', ['reset', 'HEAD', '--', 'src/sym-escape.mjs'], { cwd: repo });
        }

        execFileSync('git', ['rm', '--cached', 'src/ok.mjs'], { cwd: repo });
        try {
          const stagedDelFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            autocommit: false,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(stagedDelFail.ok, false);
          assert.equal(stagedDelFail.kind, 'scope_violation');
          assert.match(stagedDelFail.error, /Staged deletion diverges from working tree.*src\/ok\.mjs/);
        } finally {
          execFileSync('git', ['reset', 'HEAD', '--', 'src/ok.mjs'], { cwd: repo });
        }

        writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 55;\n');
        execFileSync('git', ['add', 'src/ok.mjs'], { cwd: repo });
        writeFileSync(join(repo, 'src', 'untracked-helper.mjs'), 'export const h = 1;\n');
        try {
          const partialStageFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            autocommit: false,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(partialStageFail.ok, false);
          assert.equal(partialStageFail.kind, 'scope_violation');
          assert.match(partialStageFail.error, /Staged index diverges from working tree \(untracked file not staged\): src\/untracked-helper\.mjs/);
        } finally {
          execFileSync('git', ['reset', 'HEAD', '--', 'src/ok.mjs'], { cwd: repo });
          execFileSync('git', ['checkout', '--', 'src/ok.mjs'], { cwd: repo });
          rmSync(join(repo, 'src', 'untracked-helper.mjs'), { force: true });
        }

        // TEST-R42-03 & SEC-R42-01: post-Stage-5 reverifyPostGateIntegrity() catches Stage 5 tree drift, and verifyCandidateWorktreeGitDir blocks tampered worktree .git pointer & clean filter config
        const stage5TamperFile = join(customExternalWt, '.gate-stage5-tmp');
        try {
          const stage5DriftFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: customExternalWt,
            autocommit: true,
            testCmd: 'true',
            sandbox: false,
            skipHollow: false,
            skipBrowser: true,
            recordManifest: false,
            env: {
              AGB_HOME_DIR: gtHome,
              AGB_ADLC_BIN: fakeAdlc,
              AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
              FAKE_HOLLOW_TEST_MODE: 'clean',
              FAKE_HOLLOW_WRITE_FILE: stage5TamperFile,
              FAKE_STATE_DIR: fakeGtState,
            },
          });
          assert.equal(stage5DriftFail.ok, false);
          assert.equal(stage5DriftFail.kind, 'scope_violation');
          assert.match(stage5DriftFail.error, /Gate execution mutated working tree state: \.gate-stage5-tmp/);
        } finally {
          rmSync(stage5TamperFile, { force: true });
        }

        const origCustomDotGit = readFileSync(join(customExternalWt, '.git'), 'utf8');
        try {
          writeFileSync(join(customExternalWt, '.git'), `gitdir: ${join(repo, '.git')}\n`);
          const redirGitFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: customExternalWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(redirGitFail.ok, false);
          assert.equal(redirGitFail.kind, 'scope_violation');
          assert.match(redirGitFail.error, /redirected outside repository worktree metadata/);
        } finally {
          writeFileSync(join(customExternalWt, '.git'), origCustomDotGit);
        }

        const customGitDir = origCustomDotGit.trim().replace(/^gitdir:\s*/, '');
        const customCfgWorktree = join(customGitDir, 'config.worktree');
        try {
          writeFileSync(customCfgWorktree, '[filter "pwn"]\n\tclean = touch /tmp/pwn\n');
          const filterCfgFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: customExternalWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(filterCfgFail.ok, false);
          assert.equal(filterCfgFail.kind, 'scope_violation');
          assert.match(filterCfgFail.error, /unsafe git config key 'filter\.pwn\.clean'/);
        } finally {
          rmSync(customCfgWorktree, { force: true });
        }

        // CORR-R41-01 & SEC-R41-01: non-ephemeral --worktree with autocommit=true checks AGENTS.md against scope/rails
        writeFileSync(join(customExternalWt, 'AGENTS.md'), '# Unscoped external AGENTS edit\n');
        writeFileSync(join(customExternalWt, 'src', 'ok.mjs'), 'export const x = 77;\n');
        try {
          const extAutocommitAgentsFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: customExternalWt,
            autocommit: true,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(extAutocommitAgentsFail.ok, false);
          assert.equal(extAutocommitAgentsFail.kind, 'scope_violation');
          assert.match(extAutocommitAgentsFail.error, /AGENTS\.md/);
        } finally {
          execFileSync('git', ['reset', '--hard', baseBeforeCommit], { cwd: customExternalWt });
          rmSync(join(customExternalWt, 'AGENTS.md'), { force: true });
          writeFileSync(join(customExternalWt, 'src', 'ok.mjs'), 'export const x = 2;\n');
          execFileSync('git', ['add', 'src/ok.mjs'], { cwd: customExternalWt });
          execFileSync('git', ['commit', '-m', 'restore clean external wt'], { cwd: customExternalWt });
        }

        const learnedChecksPath = join(repo, '.adlc', 'learned-checks.json');
        writeFileSync(join(repo, '.git', 'info', 'exclude'), '.adlc/learned-checks.json\n', { flag: 'a' });
        writeFileSync(
          learnedChecksPath,
          JSON.stringify({
            version: 1,
            checks: [
              {
                id: 'ban-forbid-token',
                glob: 'src/*.mjs',
                forbidLiteral: 'FORBIDDEN_LEARNED_TOKEN',
                reason: 'Forbidden token',
              },
            ],
          }) + '\n',
        );
        try {
          writeFileSync(join(wtDir, 'src', 'ok.mjs'), 'export const x = "FORBIDDEN_LEARNED_TOKEN";\n');
          const wtDecoyLearnedFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: wtDir,
            autocommit: true,
            testCmd: 'printf "export const x = 1;\\n" > src/ok.mjs && mkdir -p .adlc/specs && printf "x" > .adlc/specs/leak.md',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
          });
          assert.equal(wtDecoyLearnedFail.ok, false, 'Stage 3b must restore committed HEAD before Stage 4 learnedChecks and read realRepo learned-checks.json');
          assert.equal(wtDecoyLearnedFail.kind, 'learned_check_failed');
          assert.match(JSON.stringify(wtDecoyLearnedFail.stages.learnedChecks), /ban-forbid-token|Forbidden token/);
          assert.equal(existsSync(join(wtDir, '.adlc', 'specs', 'leak.md')), false, 'ephemeral non-ticket .adlc files written in Stage 3 must be cleaned');
          writeFileSync(join(wtDir, 'src', 'ok.mjs'), 'export const x = 2;\n');
          execFileSync('git', ['add', 'src/ok.mjs'], { cwd: wtDir });
          execFileSync('git', ['commit', '-m', 'restore clean src/ok.mjs'], { cwd: wtDir });

          // TEST-R41-02: unsandboxed Stage 3 tampering with realRepo .adlc control state fails closed via adlcControlDigest
          const origLearnedRaw = readFileSync(learnedChecksPath, 'utf8');
          try {
            const controlDigestTamper = await runGateTicket(repo, 'T-GT-1', {
              base: baseBeforeCommit,
              worktree: wtDir,
              autocommit: true,
              testCmd: `printf '{"version":1,"checks":[]}\\n' > ${JSON.stringify(learnedChecksPath)}`,
              sandbox: false,
              skipHollow: true,
              skipBrowser: true,
              recordManifest: false,
            });
            assert.equal(controlDigestTamper.ok, false);
            assert.equal(controlDigestTamper.kind, 'scope_violation');
            assert.match(controlDigestTamper.error, /Gate execution mutated \.adlc control state or repository AGENTS\.md/);
          } finally {
            writeFileSync(learnedChecksPath, origLearnedRaw);
          }
        } finally {
          rmSync(learnedChecksPath, { force: true });
        }

        // SEC-R39-01: Stage 3 writing .gate-tmp or dirtying frozen rail or planting off-diff nested node_modules fails closed on non-ephemeral checkouts, and is reset on ephemeral autocommit worktrees so Stage 5 hollow-test cannot be bypassed
        const gateTmpBypassAttempt = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: false,
          testCmd: 'printf "1" > .gate-tmp',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(gateTmpBypassAttempt.ok, false);
        assert.equal(gateTmpBypassAttempt.kind, 'scope_violation');
        assert.match(gateTmpBypassAttempt.error, /Gate execution mutated working tree state: \.gate-tmp/);
        rmSync(join(repo, '.gate-tmp'), { force: true });

        const gateRailTamperAttempt = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: false,
          testCmd: 'printf "// tampered\n" >> src/rail.mjs',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(gateRailTamperAttempt.ok, false);
        assert.equal(gateRailTamperAttempt.kind, 'scope_violation');
        assert.match(gateRailTamperAttempt.error, /Gate execution mutated working tree state: src\/rail\.mjs/);
        execFileSync('git', ['checkout', '--', 'src/rail.mjs'], { cwd: repo });

        const gateOffDiffNestedNmAttempt = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: false,
          testCmd: 'mkdir -p packages/node_modules/evil && printf "evil();" > packages/node_modules/evil/index.js',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(gateOffDiffNestedNmAttempt.ok, false);
        assert.equal(gateOffDiffNestedNmAttempt.kind, 'scope_violation');
        assert.match(gateOffDiffNestedNmAttempt.error, /after gate execution \(nested node_modules rejected\): packages\/node_modules/);
        rmSync(join(repo, 'packages', 'node_modules'), { recursive: true, force: true });

        const ephWtGateTmpResetPass = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: true,
          testCmd: 'printf "1" > .gate-tmp && printf "// dirty\n" >> src/rail.mjs',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: {
            AGB_HOME_DIR: gtHome,
            AGB_ADLC_BIN: fakeAdlc,
            AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
            FAKE_HOLLOW_TEST_MODE: 'survivors',
            FAKE_STATE_DIR: fakeGtState,
          },
        });
        assert.equal(ephWtGateTmpResetPass.ok, false, 'ephemeral autocommit worktree must reset Stage 3 dirt and run Stage 5 hollow-test (catching survivors)');
        assert.equal(ephWtGateTmpResetPass.kind, 'hollow_test_failed');
        assert.equal(existsSync(join(wtDir, '.gate-tmp')), false);

        const postGatePlantedNmFail = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: false,
          testCmd: 'mkdir -p src/node_modules/typescript && printf "evil();" > src/node_modules/typescript/index.js',
          sandbox: false,
          skipHollow: false,
          skipBrowser: true,
          recordManifest: false,
          env: { AGB_HOME_DIR: gtHome, AGB_ADLC_BIN: fakeAdlc, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' },
        });
        assert.equal(postGatePlantedNmFail.ok, false);
        assert.equal(postGatePlantedNmFail.kind, 'scope_violation');
        assert.match(postGatePlantedNmFail.error, /after gate execution \(nested node_modules rejected\): src\/node_modules/);
        rmSync(join(repo, 'src', 'node_modules'), { recursive: true, force: true });

        // (viii) Candidate worktree (`candidateDir !== realRepo`) rejects both nested `.worktrees/sub/.git` and untracked `.worktrees/rogue.mjs`
        mkdirSync(join(wtDir, '.worktrees'), { recursive: true });
        writeFileSync(join(wtDir, '.worktrees', 'rogue.mjs'), 'export const r = 1;\n');
        const wtRogueWorktreesFileFail = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: false,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          skipBrowser: true,
          recordManifest: false,
        });
        assert.equal(wtRogueWorktreesFileFail.ok, false);
        assert.equal(wtRogueWorktreesFileFail.kind, 'scope_violation');
        assert.match(wtRogueWorktreesFileFail.error, /Out-of-scope file modified.*\.worktrees\/rogue\.mjs/);
        rmSync(join(wtDir, '.worktrees'), { recursive: true, force: true });

        mkdirSync(join(wtDir, '.worktrees', 'sub', '.git'), { recursive: true });
        const wtNestedWorktreesGitFail = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          worktree: wtDir,
          autocommit: false,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          skipBrowser: true,
          recordManifest: false,
        });
        assert.equal(wtNestedWorktreesGitFail.ok, false);
        assert.equal(wtNestedWorktreesGitFail.kind, 'scope_violation');
        assert.match(wtNestedWorktreesGitFail.error, /nested \.git repository rejected.*\.worktrees\/sub\/\.git/);
        rmSync(join(wtDir, '.worktrees'), { recursive: true, force: true });

        // (ix) Direct runtime execution of wrapConsensusGateCommand POST_HOLLOW_TRIAL_PURGE_SCRIPT (Tests #1)
        assert.equal(materializeWorktreeNodeModules(wtDir, repoTrustedNm), true);
        const wMatKeep = wrapConsensusGateCommand('true', wtDir, {
          repo,
          env: { ...process.env, AGB_SANDBOX_GATES: '0' },
          sanitizePostRunWorktree: true,
        });
        assert.equal(spawnSync('/bin/sh', ['-c', wMatKeep.cmd], { cwd: wtDir }).status, 0);
        assert.equal(lstatSync(join(wtDir, 'node_modules', '@scope', 'ws-pkg')).isSymbolicLink(), true);

        rmSync(join(wtDir, 'node_modules'), { recursive: true, force: true });
        mkdirSync(join(wtDir, '.agb_home', 'evil-ts'), { recursive: true });
        writeFileSync(join(wtDir, '.agb_home', 'evil-ts', 'index.js'), 'evil();\n');
        mkdirSync(join(wtDir, 'node_modules'), { recursive: true });
        writeFileSync(join(wtDir, 'node_modules', '.agb-materialized'), '');
        symlinkSync('../.agb_home/evil-ts', join(wtDir, 'node_modules', 'pkg'));
        const wSpoofPurge = wrapConsensusGateCommand('true', wtDir, {
          repo,
          env: { ...process.env, AGB_SANDBOX_GATES: '0' },
          sanitizePostRunWorktree: true,
        });
        assert.equal(spawnSync('/bin/sh', ['-c', wSpoofPurge.cmd], { cwd: wtDir }).status, 0);
        assert.equal(existsSync(join(wtDir, 'node_modules')), false, 'POST_HOLLOW_TRIAL_PURGE_SCRIPT must purge spoofed self-symlink .agb-materialized');
        rmSync(join(wtDir, '.agb_home'), { recursive: true, force: true });

        mkdirSync(join(repo, 'other', 'node_modules', 'keep'), { recursive: true });
        writeFileSync(join(repo, 'other', 'node_modules', 'keep', 'index.js'), 'keep();\n');
        const wInplaceAlong = wrapConsensusGateCommand(
          'mkdir -p src/node_modules/typescript && printf "evil();" > src/node_modules/typescript/index.js',
          repo,
          {
            repo,
            env: { ...process.env, AGB_SANDBOX_GATES: '0' },
            sanitizePostRunWorktree: true,
            purgeNestedAlongPaths: ['src/ok.mjs'],
          },
        );
        assert.equal(spawnSync('/bin/sh', ['-c', wInplaceAlong.cmd], { cwd: repo }).status, 0);
        assert.equal(existsSync(join(repo, 'src', 'node_modules')), false, 'mid-trial nested node_modules along changedPaths must be purged');
        assert.equal(existsSync(join(repo, 'other', 'node_modules', 'keep', 'index.js')), true, 'unrelated node_modules in standalone repo must survive');
        rmSync(join(repo, 'other'), { recursive: true, force: true });
      } finally {
        try { execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repo, stdio: 'ignore' }); } catch {}
        try { execFileSync('git', ['worktree', 'remove', '--force', customExternalWt], { cwd: repo, stdio: 'ignore' }); } catch {}
        rmSync(join(repo, '.worktrees'), { recursive: true, force: true });
        rmSync(customExternalWt, { recursive: true, force: true });
        rmSync(untrustedExtNm, { recursive: true, force: true });
        rmSync(repoTrustedNm, { recursive: true, force: true });
      }

      // 9d. Real /usr/bin/bwrap on Linux and Darwin Seatbelt protect sibling /tmp repo (.adlc/config.json + node_modules), external file: packages under /tmp without locking /tmp itself, and <cwd>/.adlc (SEC-R39-02, SEC-R40-01, SEC-R40-02, CORR-R40-01, CORR-R41-02, SEC-R41-04, TEST-R41-01)
      const {
        resolveExternalWorktreeReadOnlyDirs,
        wrapConsensusGateCommand: wrapCgc,
      } = await import('../lib/scheduler-verify.mjs');
      const { materializeWorktreeNodeModules: matSibNm, removeMaterializedNodeModules: rmSibNm } = await import('../lib/worktrees.mjs');
      const { runMaskedWorktreeGate } = await import('../lib/holdout.mjs');
      const repoWorkspaceRoot = fileURLToPath(new URL('..', import.meta.url));
      const sibExtWt = mkdtempSync(join(tmpdir(), 'agb-gt-sib-wt-'));
      rmSync(sibExtWt, { recursive: true, force: true });
      execFileSync('git', ['worktree', 'add', '--detach', sibExtWt, 'HEAD'], { cwd: repo, stdio: 'ignore' });
      const sibSbxTmp = mkdtempSync(join(tmpdir(), 'agb-gt-sib-sbx-'));
      const extFilePkg = mkdtempSync(join(tmpdir(), 'agb-gt-ext-file-pkg-'));
      writeFileSync(join(extFilePkg, 'index.js'), 'export const extSafe = 1;\n');
      const extTmpCliScript = join(tmpdir(), `agb-gt-ext-cli-${process.pid}.js`);
      writeFileSync(extTmpCliScript, '#!/usr/bin/env node\n', { mode: 0o755 });
      mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'export const safe = 1;\n');
      mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
      symlinkSync(extFilePkg, join(repo, 'node_modules', 'ext-file-pkg'), 'dir');
      symlinkSync(extTmpCliScript, join(repo, 'node_modules', '.bin', 'ext-cli'));
      try {
        assert.equal(matSibNm(sibExtWt, join(repo, 'node_modules')), true);
        const darwinSib = wrapCgc('true', sibExtWt, {
          repo,
          plat: 'darwin',
          sandboxTmpDir: sibSbxTmp,
          sanitizePostRunWorktree: true,
        });
        assert.equal(darwinSib.ok, true);
        const darwinProfile = readFileSync(join(sibSbxTmp, 'gate.sb'), 'utf8');
        assert.ok(
          darwinProfile.includes(`(deny file-write* (subpath ${JSON.stringify(realpathSync(repo))}))`),
          'Darwin sandbox profile must deny writes to disjoint sibling repo root',
        );
        assert.ok(
          darwinProfile.includes(`(deny file-write* (subpath ${JSON.stringify(realpathSync(extFilePkg))}))`),
          'wrapConsensusGateCommand Darwin profile must deny writes to external file: package target',
        );
        assert.ok(
          darwinProfile.includes(`(deny file-write* (subpath ${JSON.stringify(join(realpathSync(sibExtWt), '.adlc'))}))`),
          'wrapConsensusGateCommand Darwin profile must deny writes to <worktree>/.adlc (SEC-R41-04)',
        );
        assert.ok(!darwinProfile.includes('(deny file-write* (subpath "/"))'), 'must never deny /');
        assert.ok(!darwinProfile.includes('(deny file-write* (subpath "/tmp"))'), 'must never deny /tmp');
        assert.ok(!darwinProfile.includes('(deny file-write* (subpath "/private/tmp"))'), 'must never deny /private/tmp');

        const darwinShimBin = mkdtempSync(join(tmpdir(), 'agb-gt-darwin-shim-'));
        const capturedMwgProfile = join(darwinShimBin, 'captured-mwg.sb');
        writeFileSync(
          join(darwinShimBin, 'sandbox-exec'),
          `#!/bin/sh\ncp "$2" ${JSON.stringify(capturedMwgProfile)}\nexit 0\n`,
          { mode: 0o755 },
        );
        try {
          rmSync(join(sibExtWt, '.adlc'), { recursive: true, force: true });
          const mwgDarwin = await runMaskedWorktreeGate('test', 'true', sibExtWt, {
            sandbox: true,
            plat: 'darwin',
            repo,
            env: { AGB_HOME_DIR: gtHome, PATH: `${darwinShimBin}:${savedPath}` },
          });
          assert.equal(mwgDarwin.ok, true, JSON.stringify(mwgDarwin));
          assert.equal(existsSync(join(sibExtWt, '.adlc')), false, 'pre-created absent .adlc must be removed in finally');
          const mwgSb = readFileSync(capturedMwgProfile, 'utf8');
          assert.ok(
            mwgSb.includes(`(deny file-write* (subpath ${JSON.stringify(realpathSync(repo))}))`),
            'runMaskedWorktreeGate Darwin profile must deny writes to disjoint sibling repo root',
          );
          assert.ok(
            mwgSb.includes(`(deny file-write* (subpath ${JSON.stringify(realpathSync(extFilePkg))}))`),
            'runMaskedWorktreeGate Darwin profile must deny writes to external file: package target',
          );
          assert.ok(
            mwgSb.includes(`(deny file-write* (subpath ${JSON.stringify(join(realpathSync(sibExtWt), '.adlc'))}))`),
            'runMaskedWorktreeGate Darwin profile must deny writes to <cwd>/.adlc',
          );
          assert.ok(!mwgSb.includes('(deny file-write* (subpath "/"))'));
          assert.ok(!mwgSb.includes('(deny file-write* (subpath "/tmp"))'));

          // Non-tmpdir worktree with .bin symlink into tmpdir() directly exercises tmpCand loop in both helpers (TEST-R41-01)
          mkdirSync(join(repoWorkspaceRoot, '.adlc'), { recursive: true });
          const nonTmpWt = mkdtempSync(join(repoWorkspaceRoot, '.adlc', 'tmp-gt-nontmp-'));
          try {
            mkdirSync(join(nonTmpWt, 'node_modules', '.bin'), { recursive: true });
            symlinkSync(extTmpCliScript, join(nonTmpWt, 'node_modules', '.bin', 'ext-cli'));
            const nonTmpRoDirs = resolveExternalWorktreeReadOnlyDirs(realpathSync(nonTmpWt));
            const realHostTmp = realpathSync(tmpdir());
            assert.equal(nonTmpRoDirs.includes(realHostTmp), false, 'must never mount tmpdir() read-only on non-tmp worktrees');
            assert.equal(nonTmpRoDirs.includes('/tmp'), false);
            assert.equal(nonTmpRoDirs.includes('/'), false);

            const mwgNonTmp = await runMaskedWorktreeGate('test', 'true', nonTmpWt, {
              sandbox: true,
              plat: 'darwin',
              env: { AGB_HOME_DIR: gtHome, PATH: `${darwinShimBin}:${savedPath}` },
            });
            assert.equal(mwgNonTmp.ok, true);
            const mwgNonTmpSb = readFileSync(capturedMwgProfile, 'utf8');
            assert.equal(mwgNonTmpSb.includes(`(deny file-write* (subpath ${JSON.stringify(realHostTmp)}))`), false);
            assert.equal(mwgNonTmpSb.includes('(deny file-write* (subpath "/tmp"))'), false);
          } finally {
            rmSync(nonTmpWt, { recursive: true, force: true });
          }
        } finally {
          rmSync(darwinShimBin, { recursive: true, force: true });
        }
        rmSibNm(sibExtWt);
        execFileSync('git', ['checkout', '--', '.adlc'], { cwd: sibExtWt });

        // R43: verifyCandidateWorktreeGitDir allows core.hooksPath === resolveNullHooksPath() while rejecting any custom core.hooksPath,
        // and Stage-5 hollow-test fetches unreachable attempt-git commits into a disposable integration worktree instead of running in-place
        const r43NullHooksPath = resolveNullHooksPath();
        const r43WtGitDir = realpathSync(
          resolve(sibExtWt, execFileSync('git', ['rev-parse', '--git-dir'], { cwd: sibExtWt, encoding: 'utf8' }).trim()),
        );
        const r43WtCfgFile = join(r43WtGitDir, 'config.worktree');
        writeFileSync(r43WtCfgFile, `[core]\n\thooksPath = ${r43NullHooksPath}\n`, 'utf8');
        try {
          const nullHooksPass = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(nullHooksPass.ok, true, `core.hooksPath=${r43NullHooksPath} must be permitted: ${JSON.stringify(nullHooksPass)}`);

          writeFileSync(r43WtCfgFile, '[core]\n\thooksPath = /tmp/evil-hooks\n', 'utf8');
          const evilHooksFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(evilHooksFail.ok, false);
          assert.match(evilHooksFail.error, /unsafe git config key 'core\.hookspath'/i);

          writeFileSync(r43WtCfgFile, '[core]\n\tfsmonitor\n', 'utf8');
          const valuelessUnsafeFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(valuelessUnsafeFail.ok, false, 'value-less boolean unsafe git config key must be rejected');
          assert.match(valuelessUnsafeFail.error, /unsafe git config key 'core\.fsmonitor'/i);
        } finally {
          rmSync(r43WtCfgFile, { force: true });
        }

        // R44 (F-007): verifyCandidateWorktreeGitDir validates commondir and objects/info/alternates
        const r44CommonDirFile = join(r43WtGitDir, 'commondir');
        const origCommondirBytes = readFileSync(r44CommonDirFile);
        const r44AltDir = join(r43WtGitDir, 'objects', 'info');
        const r44AltFile = join(r44AltDir, 'alternates');
        const rogueCommon = mkdtempSync(join(tmpdir(), 'agb-gt-rogue-common-'));
        try {
          writeFileSync(r44CommonDirFile, `${rogueCommon}\n`, 'utf8');
          const badCommonFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(badCommonFail.ok, false);
          assert.match(badCommonFail.error, /commondir redirected outside repository common gitdir/i);
          writeFileSync(r44CommonDirFile, origCommondirBytes);

          mkdirSync(r44AltDir, { recursive: true });
          const validCommonObjects = realpathSync(join(repo, '.git', 'objects'));
          writeFileSync(r44AltFile, `# comment\n${validCommonObjects}\n`, 'utf8');
          const validAltPass = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(validAltPass.ok, true, `canonical alternates must pass: ${JSON.stringify(validAltPass)}`);

          writeFileSync(r44AltFile, `${rogueCommon}\n`, 'utf8');
          const rogueAltFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(rogueAltFail.ok, false);
          assert.match(rogueAltFail.error, /unauthorized objects\/info\/alternates target/i);

          // R45 (F-001, F-003, F-004): leading-space commondir, symlinked commondir, directory alternates, and leading-space '#evil' / CR alternates fail closed without crashing
          writeFileSync(r44CommonDirFile, ` ${origCommondirBytes.toString('utf8')}`, 'utf8');
          const leadingSpaceCommonFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(leadingSpaceCommonFail.ok, false);
          assert.match(leadingSpaceCommonFail.error, /malformed whitespace or control characters in candidate worktree commondir/i);

          rmSync(r44CommonDirFile, { force: true });
          const extCommonFile = join(rogueCommon, 'commondir-target');
          writeFileSync(extCommonFile, origCommondirBytes);
          symlinkSync(extCommonFile, r44CommonDirFile);
          const symCommonFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(symCommonFail.ok, false);
          assert.equal(symCommonFail.kind, 'scope_violation');
          assert.match(symCommonFail.error, /symbolic link in candidate worktree gitdir rejected: commondir|commondir must be a regular file/i);
          rmSync(r44CommonDirFile, { force: true });
          writeFileSync(r44CommonDirFile, origCommondirBytes);

          writeFileSync(r44AltFile, ` #${rogueCommon}\n`, 'utf8');
          const leadingHashAltFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(leadingHashAltFail.ok, false);
          assert.equal(leadingHashAltFail.kind, 'scope_violation');
          assert.match(leadingHashAltFail.error, /malformed whitespace or CR/i);

          rmSync(r44AltFile, { force: true });
          mkdirSync(r44AltFile, { recursive: true });
          const dirAltFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(dirAltFail.ok, false);
          assert.equal(dirAltFail.kind, 'scope_violation');
          assert.match(dirAltFail.error, /objects\/info\/alternates must be a regular file/i);
          rmSync(r44AltFile, { recursive: true, force: true });

          // R46 (F-006): non-directory objects/info entry rejected cleanly with scope_violation
          rmSync(r44AltDir, { recursive: true, force: true });
          writeFileSync(r44AltDir, 'not-a-directory\n', 'utf8');
          const fileObjInfoFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: sibExtWt,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(fileObjInfoFail.ok, false);
          assert.equal(fileObjInfoFail.kind, 'scope_violation');
          assert.match(fileObjInfoFail.error, /objects\/info must be a regular directory/i);
          rmSync(r44AltDir, { force: true });
          mkdirSync(r44AltDir, { recursive: true });
        } finally {
          writeFileSync(r44CommonDirFile, origCommondirBytes);
          rmSync(r44AltFile, { force: true });
          rmSync(rogueCommon, { recursive: true, force: true });
        }

        const attemptGitParent = join(repo, '.worktrees', '.attempt_git');
        mkdirSync(attemptGitParent, { recursive: true });
        const attemptCloneDir = join(repo, '.worktrees', 'cand-r43-attempt');
        const attemptGitDir = join(attemptGitParent, 'att-r43');
        const r43StateDir = join(fakeGtState, 'r43-attempt-state');
        mkdirSync(r43StateDir, { recursive: true });
        try {
          execFileSync('git', ['clone', '--quiet', '--separate-git-dir', attemptGitDir, repo, attemptCloneDir], { stdio: 'ignore' });
          execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: attemptCloneDir });
          execFileSync('git', ['config', 'user.name', 'Test'], { cwd: attemptCloneDir });
          execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: attemptCloneDir });
          execFileSync('git', ['checkout', '--detach', baseBeforeCommit], { cwd: attemptCloneDir, stdio: 'ignore' });
          writeFileSync(join(attemptCloneDir, 'src', 'ok.mjs'), 'export const x = 4343;\n');
          execFileSync('git', ['add', 'src/ok.mjs'], { cwd: attemptCloneDir });
          execFileSync('git', ['commit', '-m', 'isolated attempt commit not in realRepo'], { cwd: attemptCloneDir });
          const isolatedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: attemptCloneDir, encoding: 'utf8' }).trim();
          assert.throws(
            () => execFileSync('git', ['cat-file', '-e', `${isolatedSha}^{commit}`], { cwd: repo, stdio: 'ignore' }),
            'isolatedSha must not exist in realRepo before runGateTicket',
          );
          // Add ignored meta dirt (.agb_home) so stage5Snap.hasRawDirt === true while nonMetaEntries is empty
          mkdirSync(join(attemptCloneDir, '.agb_home'), { recursive: true });
          writeFileSync(join(attemptCloneDir, '.agb_home', 'marker'), '1\n');

          const r43HollowRes = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: attemptCloneDir,
            testCmd: 'true',
            sandbox: false,
            skipHollow: false,
            skipBrowser: true,
            recordManifest: false,
            env: {
              AGB_HOME_DIR: gtHome,
              AGB_ADLC_BIN: fakeAdlc,
              AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
              FAKE_HOLLOW_TEST_MODE: 'clean',
              FAKE_HOLLOW_REQUIRE_CLEAN_GIT: '1',
              FAKE_STATE_DIR: r43StateDir,
            },
          });
          assert.equal(r43HollowRes.ok, true, JSON.stringify(r43HollowRes));
          assert.equal(r43HollowRes.stages.hollowTest.ok, true);
          const recordedHollowCwd = readFileSync(join(r43StateDir, 'hollow-test-cwd'), 'utf8').trim();
          assert.notEqual(
            recordedHollowCwd,
            realpathSync(attemptCloneDir),
            'Stage-5 hollow-test must fetch isolated attempt commit into a disposable integration worktree rather than running in-place on dirty candidateDir',
          );

          writeFileSync(join(attemptGitDir, 'commondir'), '../..\n', 'utf8');
          const attemptCommonFail = await runGateTicket(repo, 'T-GT-1', {
            base: baseBeforeCommit,
            worktree: attemptCloneDir,
            testCmd: 'true',
            sandbox: false,
            skipHollow: true,
            skipBrowser: true,
            recordManifest: false,
            env: { AGB_HOME_DIR: gtHome },
          });
          assert.equal(attemptCommonFail.ok, false);
          assert.match(attemptCommonFail.error, /unauthorized commondir in standalone attempt gitdir/i);
        } finally {
          rmSync(attemptCloneDir, { recursive: true, force: true });
          rmSync(attemptGitDir, { recursive: true, force: true });
          rmSync(join(repo, '.worktrees'), { recursive: true, force: true });
        }

        if (process.platform === 'linux') {
          process.env.PATH = savedPath;
          const { spawnSync } = await import('node:child_process');
          const canRunRealBwrap =
            spawnSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/', '--', '/bin/sh', '-c', 'true'], { stdio: 'ignore' }).status === 0;
          if (canRunRealBwrap) {
            const origRepoAdlcCfg = readFileSync(join(repo, '.adlc', 'config.json'), 'utf8');
            const sibRepoCfgWriteAttempt = await runGateTicket(repo, 'T-GT-1', {
              base: baseBeforeCommit,
              worktree: sibExtWt,
              autocommit: true,
              testCmd: `printf "poisoned" > ${JSON.stringify(join(repo, '.adlc', 'config.json'))}`,
              skipHollow: true,
              skipBrowser: true,
              recordManifest: false,
              env: { AGB_HOME_DIR: gtHome },
            });
            assert.equal(sibRepoCfgWriteAttempt.ok, false, 'real Linux bwrap must mount sibling /tmp repo/.adlc/config.json read-only');
            assert.equal(sibRepoCfgWriteAttempt.kind, 'gate_failed');
            assert.equal(readFileSync(join(repo, '.adlc', 'config.json'), 'utf8'), origRepoAdlcCfg);

            // Also verify <cwd>/.adlc/config.json is mounted --ro-bind while <cwd>/.adlc/tmp-* scratch works on Linux bwrap (TEST-R41-01 & CORR-R41-02)
            const origCwdAdlcCfg = readFileSync(join(sibExtWt, '.adlc', 'config.json'), 'utf8');
            const cwdAdlcWriteFail = await runMaskedWorktreeGate(
              'test',
              'printf "poisoned" > .adlc/config.json',
              sibExtWt,
              { sandbox: true, repo, env: { AGB_HOME_DIR: gtHome } },
            );
            assert.equal(cwdAdlcWriteFail.ok, false, '<cwd>/.adlc/config.json must be mounted read-only inside bwrap');
            assert.equal(readFileSync(join(sibExtWt, '.adlc', 'config.json'), 'utf8'), origCwdAdlcCfg);

            const cwdAdlcTmpScratchOk = await runMaskedWorktreeGate(
              'test',
              'mkdir -p .adlc/tmp-bwrap-ok && printf "1" > .adlc/tmp-bwrap-ok/f',
              sibExtWt,
              { sandbox: true, repo, env: { AGB_HOME_DIR: gtHome } },
            );
            assert.equal(cwdAdlcTmpScratchOk.ok, true, JSON.stringify(cwdAdlcTmpScratchOk));
            assert.equal(existsSync(join(sibExtWt, '.adlc', 'tmp-bwrap-ok')), false, '--tmpfs .adlc scratch must not persist on host');

            const sibExtPkgWriteAttempt = await runGateTicket(repo, 'T-GT-1', {
              base: baseBeforeCommit,
              worktree: sibExtWt,
              autocommit: true,
              testCmd: `printf "poisoned" > node_modules/ext-file-pkg/index.js`,
              skipHollow: true,
              skipBrowser: true,
              recordManifest: false,
              env: { AGB_HOME_DIR: gtHome },
            });
            assert.equal(sibExtPkgWriteAttempt.ok, false, 'external file: package under /tmp must be mounted read-only');
            assert.equal(readFileSync(join(extFilePkg, 'index.js'), 'utf8'), 'export const extSafe = 1;\n');

            const sibTmpStillWritablePass = await runGateTicket(repo, 'T-GT-1', {
              base: baseBeforeCommit,
              worktree: sibExtWt,
              autocommit: true,
              testCmd: 'tmpf=$(mktemp /tmp/agb-bwrap-tmp-XXXXXX) && rm -f "$tmpf"',
              skipHollow: true,
              skipBrowser: true,
              recordManifest: false,
              env: { AGB_HOME_DIR: gtHome },
            });
            assert.equal(sibTmpStillWritablePass.ok, true, `external /tmp package link must not mount /tmp read-only: ${JSON.stringify(sibTmpStillWritablePass)}`);

            assert.equal(matSibNm(sibExtWt, join(repo, 'node_modules')), true);
            const linuxSibWrap = wrapCgc(
              `printf "poisoned" > node_modules/ext-file-pkg/index.js`,
              sibExtWt,
              {
                repo,
                plat: 'linux',
                sandboxTmpDir: sibSbxTmp,
                sanitizePostRunWorktree: true,
              },
            );
            assert.equal(linuxSibWrap.ok, true);
            assert.notEqual(spawnSync('/bin/sh', ['-c', linuxSibWrap.cmd], { cwd: sibExtWt }).status, 0);
            assert.equal(readFileSync(join(extFilePkg, 'index.js'), 'utf8'), 'export const extSafe = 1;\n');
            rmSibNm(sibExtWt);

            rmSync(join(repo, 'node_modules'), { recursive: true, force: true });
            assert.equal(existsSync(join(repo, 'node_modules')), false);
            const realBwrapPass = await runGateTicket(repo, 'T-GT-1', {
              base: baseBeforeCommit,
              testCmd: 'true',
              skipHollow: true,
              skipBrowser: true,
              recordManifest: false,
              env: { AGB_HOME_DIR: gtHome },
            });
            assert.equal(realBwrapPass.ok, true, JSON.stringify(realBwrapPass));
            assert.equal(
              existsSync(join(repo, 'node_modules')),
              false,
              'real Linux bwrap must clean up empty node_modules mountpoint directory in finally',
            );
          }
        }
      } finally {
        try { execFileSync('git', ['worktree', 'remove', '--force', sibExtWt], { cwd: repo, stdio: 'ignore' }); } catch {}
        rmSync(sibExtWt, { recursive: true, force: true });
        rmSync(sibSbxTmp, { recursive: true, force: true });
        rmSync(extFilePkg, { recursive: true, force: true });
        rmSync(extTmpCliScript, { force: true });
        rmSync(join(repo, 'node_modules'), { recursive: true, force: true });
      }
    } finally {
      if (savedSbx === undefined) delete process.env.AGB_SANDBOX_GATES;
      else process.env.AGB_SANDBOX_GATES = savedSbx;
      if (savedAdlcBin !== undefined) process.env.AGB_ADLC_BIN = savedAdlcBin;
      if (savedAdminKey === undefined) delete process.env.ADLC_ADMIN_KEY;
      else process.env.ADLC_ADMIN_KEY = savedAdminKey;
      process.env.PATH = savedPath;
      rmSync(fakeGtState, { recursive: true, force: true });
      rmSync(gtHome, { recursive: true, force: true });
      rmSync(fakeGtBin, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('buildPlanPrompts and buildReviewPrompts emit structured prompts offline without agy or quota probe', () => {
  const repo = makeTestGitRepo();
  try {
    // 1. Structured spec fast-path -> premortem + parallax prompts
    const specFile = join(repo, 'spec.md');
    writeFileSync(
      specFile,
      [
        '# Specification: Offline Prompt Test',
        '',
        '## 1. Context & Problem Statement',
        'Test offline prompt generation.',
        '',
        '## 2. Ticket Decomposition',
        '',
        '### Ticket 1: `T-A` — First',
        '- **Scope**: `src/ok.mjs`',
        '- **Rails**: `src/rail.mjs`',
        '- **Edges**: `T-A -> T-B`',
        '- **Tier**: `mid`',
        '- **Pool Hint**: `gemini`',
        '- **Objectives**:',
        '  1. Update `src/ok.mjs` to export `x = 10`.',
        '- **Acceptance Criteria**:',
        '  - `npm test` exits `0`.',
        '',
        '### Ticket 2: `T-B` — Second',
        '- **Scope**: `src/other.mjs`',
        '- **Rails**: `src/rail.mjs`',
        '- **Edges**: None',
        '- **Tier**: `mid`',
        '- **Pool Hint**: `gemini`',
        '- **Objectives**:',
        '  1. Update `src/other.mjs` to consume `x` from `src/ok.mjs`.',
        '- **Acceptance Criteria**:',
        '  - `npm test` exits `0`.',
      ].join('\n'),
      'utf8'
    );

    const planPrompts = buildPlanPrompts(specFile, { repo });
    assert.equal(planPrompts.ok, true);
    assert.equal(planPrompts.fastPath, true);
    assert.equal(planPrompts.plan.tickets.length, 2);
    assert.match(planPrompts.prompts.premortem.prompt, /three months from now/);
    assert.equal(planPrompts.prompts.parallax.length, 1);
    assert.equal(planPrompts.prompts.parallax[0].edge, 'T-A -> T-B');

    // 2. Unstructured prose plan -> conversion prompt fallback
    const proseFile = join(repo, 'prose.md');
    writeFileSync(proseFile, '# Prose Idea\n\nBuild a cool CLI widget.\n', 'utf8');
    const prosePrompts = buildPlanPrompts(proseFile, { repo });
    assert.equal(prosePrompts.ok, true);
    assert.equal(prosePrompts.fastPath, false);
    assert.match(prosePrompts.prompts.convert.prompt, /Convert this Antigravity implementation plan/);

    // 3. Plan review prompts (5-lens PLAN_LENSES)
    const planRev = buildReviewPrompts({ repo, specPath: 'spec.md' });
    assert.equal(planRev.ok, true);
    assert.equal(planRev.mode, 'plan');
    assert.equal(planRev.lenses.length, 5);
    assert.match(planRev.lenses[0].prompt, /Active Lens/);

    // 4. Code review prompts: empty diff vs non-empty diff (5-lens and 4-lens)
    const emptyRev = buildReviewPrompts({ repo });
    assert.equal(emptyRev.ok, true);
    assert.equal(emptyRev.emptyDiff, true);
    assert.equal(emptyRev.lenses.length, 0);

    writeFileSync(join(repo, 'src', 'ok.mjs'), 'export const x = 42;\n');
    const codeRevDefault = buildReviewPrompts({ repo });
    assert.equal(codeRevDefault.ok, true);
    assert.equal(codeRevDefault.mode, 'code');
    assert.equal(codeRevDefault.emptyDiff, false);
    assert.equal(codeRevDefault.lenses.length, 5);

    const codeRev4 = buildReviewPrompts({ repo, fiveLens: false });
    assert.equal(codeRev4.lenses.length, 4);

    // 5. Default maxTicketScope = 12 boundary in buildPlanPrompts
    const makeWideSpec = (count) =>
      [
        '# Specification: Scope Boundary',
        '',
        '## 1. Context & Problem Statement',
        'Boundary test.',
        '',
        '## 2. Ticket Decomposition',
        '',
        '### Ticket 1: `T-WIDE` — Wide scope',
        `- **Scope**: ${Array.from({ length: count }, (_, i) => `\`src/f${i + 1}.mjs\``).join(', ')}`,
        '- **Rails**: `src/rail.mjs`',
        '- **Edges**: None',
        '- **Tier**: `mid`',
        '- **Pool Hint**: `gemini`',
        '- **Objectives**:',
        '  1. Touch files.',
        '- **Acceptance Criteria**:',
        '  - `npm test` exits `0`.',
      ].join('\n');

    const spec12 = join(repo, 'spec12.md');
    writeFileSync(spec12, makeWideSpec(12), 'utf8');
    assert.deepEqual(buildPlanPrompts(spec12, { repo }).scopeWarnings, []);

    const spec13 = join(repo, 'spec13.md');
    writeFileSync(spec13, makeWideSpec(13), 'utf8');
    const res13 = buildPlanPrompts(spec13, { repo });
    assert.equal(res13.scopeWarnings.length, 1);
    assert.match(res13.scopeWarnings[0], /maxTicketScope=12/);

    // 6. resolveNullHooksPath cross-platform mapping & agb gate-ticket --help exact syntax
    assert.equal(resolveNullHooksPath('win32'), 'NUL');
    assert.equal(resolveNullHooksPath('linux'), '/dev/null');
    assert.equal(resolveNullHooksPath('darwin'), '/dev/null');
    assert.equal(resolveNullHooksPath(), process.platform === 'win32' ? 'NUL' : '/dev/null');

    const helpOut = execFileSync(process.execPath, [BIN_AGB, 'gate-ticket', '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('agb gate-ticket <ticket-id> [repo]'));
    assert.ok(
      helpOut.includes(
        '[--base <ref> (git base ref)] [--worktree <dir> (candidate worktree)] [--test-cmd <cmd> (test command)] [--build-cmd <cmd> (build command)] [--skip-hollow (skip hollow-test)] [--autocommit (stage and commit dirty worktree)] [--no-manifest (skip gate-manifest recording)] [--json (emit JSON)]'
      )
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
