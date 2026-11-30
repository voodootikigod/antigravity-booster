import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n.worktrees/\n');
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

    // 2. Invalid base ref
    const badBase = await runGateTicket(repo, 'T-GT-1', { base: 'nonexistent-ref-xyz', sandbox: false });
    assert.equal(badBase.ok, false);
    assert.equal(badBase.kind, 'invalid_base_ref');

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

        // (vi) Reserved agb-integration-* --worktree path is rejected up front by runGateTicket (SEC-R38-01)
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

        // (vii) In-place candidateDir === realRepo: autocommit=true works while .worktrees/agb-t-gt-1 exists (CORR-R38-04), rejects pre-existing AND post-Stage-3 planted src/node_modules (SEC-R38-02)
        const inplaceAutocommitWithWorktrees = await runGateTicket(repo, 'T-GT-1', {
          base: baseBeforeCommit,
          autocommit: true,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          skipBrowser: true,
          recordManifest: false,
        });
        assert.equal(inplaceAutocommitWithWorktrees.ok, true, JSON.stringify(inplaceAutocommitWithWorktrees));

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

        // (viii)Candidate worktree (`candidateDir !== realRepo`) still rejects nested `.worktrees/sub/.git`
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

      // 9d. Real /usr/bin/bwrap on Linux does not leak an empty node_modules mountpoint directory onto candidateDir
      if (process.platform === 'linux') {
        process.env.PATH = savedPath;
        const { spawnSync } = await import('node:child_process');
        const canRunRealBwrap =
          spawnSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/', '--', '/bin/sh', '-c', 'true'], { stdio: 'ignore' }).status === 0;
        if (canRunRealBwrap) {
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
