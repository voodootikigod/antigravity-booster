import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync, linkSync, lstatSync, realpathSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runPlan, wrapConsensusGateCommand, runConsensusFix } from '../lib/scheduler.mjs';
import { resolveExternalWorktreeReadOnlyDirs } from '../lib/scheduler-verify.mjs';
import { forceRemoveTree } from '../lib/worktrees.mjs';

process.env.AGB_QUOTA_STATE = join(tmpdir(), `agb_pools_consensus_fix_test_${process.pid}.json`);

const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy', import.meta.url));
const FAKE_ADLC = fileURLToPath(new URL('./fixtures/fake-adlc', import.meta.url));

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'agb-cf-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '--template=', '-b', 'main');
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

// --- AC1: on a failed prosecution, the scheduler invokes adlc consensus-fix
// (fan-out) and applies the winning candidate ---

test('runPlan: AC1 — a converging consensus-fix candidate is applied and ships without a regeneration strike', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-state-'));
  try {
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state,
        FAKE_PROSECUTOR_VERDICT: 'block-then-ship', AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.deepEqual(report.merged, ['T1']);
    const invocations = readFileSync(join(state, 'consensus-fix-invocations'), 'utf8');
    assert.match(invocations, /test-cmd=(?:'\/usr\/bin\/env' (?:'-u[^']*' |'-u' '[^']+' )+'\/bin\/sh' '-c' )?'?true'?/, 'invoked with the plan\'s gate test command');
    assert.match(invocations, /files=T1\.txt/, 'invoked with the strike\'s changed files');
    assert.match(invocations, /rails= require-rails=false/, 'no --rails/--require-rails when ticket declares no rails');
    // FAKE_PROSECUTOR_VERDICT=block-then-ship means the SECOND prosecution
    // pass ships — that second pass is consensus-fix's OWN inline
    // re-verification (not a regeneration strike), proving the applied fix
    // path re-prosecutes without spending fixPrompt/regenPrompt at all.
    assert.equal(readFileSync(join(repo, 'T1.txt'), 'utf8'), 'FIXED-BY-CONSENSUS\n');
    const gmInvocations = readFileSync(join(state, 'gate-manifest-invocations'), 'utf8');
    assert.match(gmInvocations, /"prosecutionMode":"cross-family".*"consensusFix":true/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

// --- AC2: if consensus-fix itself fails to converge, the scheduler falls
// back to the existing single-attempt path, logged, not a silent hang ---

test('runPlan: AC2 — no converging candidate falls back to the single-attempt fix path (still ships on strike 2)', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-state-'));
  try {
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state,
        FAKE_CONSENSUS_FIX_MODE: 'no-survivors', FAKE_PROSECUTOR_VERDICT: 'block-then-ship', AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.deepEqual(report.merged, ['T1'], 'the existing fixPrompt+regenerate fallback still ships on strike 2');
    // T1.txt is NOT "FIXED-BY-CONSENSUS" — no candidate was ever applied,
    // proving the fallback path ran instead, not a silent no-op.
    assert.notEqual(readFileSync(join(repo, 'T1.txt'), 'utf8'), 'FIXED-BY-CONSENSUS\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: AC2 — an all-divergent consensus-fix result also falls back, not a silent hang', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-state-'));
  try {
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state,
        FAKE_CONSENSUS_FIX_MODE: 'all-divergent', FAKE_PROSECUTOR_VERDICT: 'block-then-ship', AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.deepEqual(report.merged, ['T1']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: consensus-fix being unavailable (adlc missing) falls back cleanly, not a hang', async () => {
  const repo = makeRepo();
  try {
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: '/nonexistent/adlc-binary',
        FAKE_PROSECUTOR_VERDICT: 'block-then-ship', FAKE_STATE_DIR: mkdtempSync(join(tmpdir(), 'agb-cf-state-')),
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.deepEqual(report.merged, ['T1']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: consensus-fix candidate violating rails is discarded and falls back to regeneration', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-state-'));
  try {
    writeFileSync(join(repo, 'RAIL.txt'), 'frozen rail\n');
    execFileSync('git', ['add', 'RAIL.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add rail'], { cwd: repo });

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state,
        FAKE_PROSECUTOR_VERDICT: 'block-then-ship',
        FAKE_CONSENSUS_FIX_MODE: 'rail-violation',
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'], rails: ['RAIL.txt'] }],
      }, quiet)
    );
    assert.deepEqual(report.merged, ['T1']);
    // Rail must remain untouched after merge
    assert.equal(readFileSync(join(repo, 'RAIL.txt'), 'utf8'), 'frozen rail\n');
    // When rails are declared, consensus-fix receives the validated regression testCmd + --require-rails (never raw path globs)
    const invocations = readFileSync(join(state, 'consensus-fix-invocations'), 'utf8');
    assert.match(invocations, /rails=(?:'\/usr\/bin\/env' (?:'-u[^']*' |'-u' '[^']+' )+'\/bin\/sh' '-c' )?'?true'? require-rails=true/);
    assert.doesNotMatch(invocations, /rails=RAIL\.txt/);
    const gmInv = readFileSync(join(state, 'gate-manifest-invocations'), 'utf8');
    assert.doesNotMatch(gmInv, /"consensusFix":true/, 'no-op/rail-violating consensus-fix must fall back to Strike-2 regeneration, never ship as consensusFix:true');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: consensus-fix passes gate.build as --rails + --require-rails while keeping gate.test as --test-cmd', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-build-state-'));
  try {
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'cf-test', version: '0.0.0', scripts: { 'lint-check': 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' } }, null, 2) + '\n',
    );
    execFileSync('git', ['add', 'package.json'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add package.json'], { cwd: repo });

    const r1 = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state,
        FAKE_PROSECUTOR_VERDICT: 'block-then-ship', AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { build: 'npm run lint-check', test: 'npm test' },
        tickets: [{ id: 'T1', title: 'one', body: 'x', scope: ['T1.txt'] }],
      }, quiet)
    );
    assert.deepEqual(r1.merged, ['T1']);
    const inv1 = readFileSync(join(state, 'consensus-fix-invocations'), 'utf8');
    assert.match(inv1, /test-cmd=(?:'\/usr\/bin\/env' (?:'-u[^']*' |'-u' '[^']+' )+'\/bin\/sh' '-c' )?'?npm test'? files=T1\.txt rails=(?:'\/usr\/bin\/env' (?:'-u[^']*' |'-u' '[^']+' )+'\/bin\/sh' '-c' )?'?npm run lint-check'? require-rails=true/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('runPlan: dispatch propagates blocked status transitively across reverse-ordered DAG tickets', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-blocked-dag-'));
  try {
    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY, AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state,
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [
          { id: 'T3', title: 'downstream leaf', body: 'x', scope: ['T3.txt'], edges: [] },
          { id: 'T2', title: 'middle node', body: 'x', scope: ['T2.txt'], edges: [{ to: 'T3' }] },
          { id: 'T1', title: 'failing node', body: 'x', scope: ['OUT_OF_SCOPE.txt'], edges: [{ to: 'T2' }] },
          { id: 'T0', title: 'merging root', body: 'x', scope: ['T0.txt'], edges: [{ to: 'T1' }] },
        ],
      }, quiet)
    );
    assert.deepEqual(report.merged, ['T0']);
    assert.ok(report.failed.T1 && report.failed.T1 !== 'blocked by failed predecessor');
    assert.equal(report.failed.T2, 'blocked by failed predecessor');
    assert.equal(report.failed.T3, 'blocked by failed predecessor');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test('wrapConsensusGateCommand & runConsensusFix: wraps gate commands in OS sandbox unless AGB_SANDBOX_GATES=0 and fails closed when unavailable', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-sbx-state-'));
  const fakeBin = mkdtempSync(join(tmpdir(), 'agb-cf-fake-bwrap-'));
  const sbxDir = mkdtempSync(join(tmpdir(), 'agb-cf-unit-sbx-'));
  try {
    const bwrapPath = join(fakeBin, 'bwrap');
    writeFileSync(bwrapPath, '#!/bin/sh\nexit 0\n');
    chmodSync(bwrapPath, 0o755);
    const envWithBwrap = { PATH: `${fakeBin}:${process.env.PATH}` };

    // 1. AGB_SANDBOX_GATES=0 returns raw command when no sensitive keys exist, and scrubs LLM/sensitive keys via /usr/bin/env -u when present
    const disabled = wrapConsensusGateCommand("pytest -k 'unit'", repo, {
      env: { ...envWithBwrap, AGB_SANDBOX_GATES: '0' },
      sandboxTmpDir: sbxDir,
    });
    assert.deepEqual(disabled, { ok: true, cmd: "pytest -k 'unit'" });

    const disabledWithSecrets = wrapConsensusGateCommand("pytest -k 'unit'", repo, {
      env: { ...envWithBwrap, AGB_SANDBOX_GATES: '0', OPENAI_API_KEY: 'sk-live', AGB_HOLDOUT_DIR: '/tmp/h' },
      plat: 'linux',
      sandboxTmpDir: sbxDir,
    });
    assert.equal(disabledWithSecrets.ok, true);
    assert.match(
      disabledWithSecrets.cmd,
      /^'\/usr\/bin\/env'.*'-u' 'OPENAI_API_KEY'.*'-u' 'AGB_HOLDOUT_DIR'.*'\/bin\/sh' '-c' 'pytest -k '\\''unit'\\'''$/,
    );

    // 2. Missing sandboxTmpDir fails closed
    const missingDir = wrapConsensusGateCommand('true', repo, {
      env: envWithBwrap,
      sandboxTmpDir: null,
    });
    assert.equal(missingDir.ok, false);
    assert.match(missingDir.error, /gate sandbox unavailable/);

    // 3. Darwin wraps with sandbox-exec + Seatbelt profile and POSIX single-quote escaping
    const realUnitSbxDir = realpathSync(sbxDir);
    const darwin = wrapConsensusGateCommand("echo 'hi'", repo, {
      env: envWithBwrap,
      plat: 'darwin',
      sandboxTmpDir: sbxDir,
    });
    assert.equal(darwin.ok, true);
    assert.match(darwin.cmd, /^'sandbox-exec' '-f' '.*\/gate\.sb' '\/bin\/sh' '-c' 'echo '\\''hi'\\'''$/);
    const unitDarwinSb = readFileSync(join(sbxDir, 'gate.sb'), 'utf8');
    assert.match(unitDarwinSb, /\(version 1\)/);
    const unitAllowIdx = unitDarwinSb.indexOf('(allow file-write*');
    const unitDenySbxIdx = unitDarwinSb.indexOf(`(deny file-write* (subpath ${JSON.stringify(realUnitSbxDir)}))`);
    const unitDenySbxAncIdx = unitDarwinSb.indexOf(`(deny file-write-unlink (literal ${JSON.stringify(dirname(realUnitSbxDir))}))`);
    const unitDenyRepoAncIdx = unitDarwinSb.indexOf(`(deny file-write-unlink (literal ${JSON.stringify(dirname(realpathSync(repo)))}))`);
    assert.ok(unitAllowIdx !== -1 && unitDenySbxIdx > unitAllowIdx, 'darwin gate.sb must deny writes to sandboxTmpDir after tmpdir allow');
    assert.ok(unitDenySbxAncIdx > unitAllowIdx, 'darwin gate.sb must deny file-write-unlink on sandboxTmpDir parent ($TMPDIR) to defeat rename/symlink swap');
    assert.ok(unitDenyRepoAncIdx > unitAllowIdx, 'darwin gate.sb must deny file-write-unlink on worktree/repo ancestors');

    // 4. Linux wraps with bwrap + empty-ro dir + sandboxTmpDir ro-bind and POSIX single-quote escaping
    const linux = wrapConsensusGateCommand("echo 'hi'", repo, {
      env: envWithBwrap,
      plat: 'linux',
      sandboxTmpDir: sbxDir,
    });
    assert.equal(linux.ok, true);
    assert.ok(existsSync(join(sbxDir, 'empty-ro')));
    assert.match(linux.cmd, /^'bwrap' '--unshare-net'.*'--' '\/bin\/sh' '-c' 'echo '\\''hi'\\'''$/);
    assert.ok(linux.cmd.includes(`'--ro-bind' '${realUnitSbxDir}' '${realUnitSbxDir}'`), 'non-isolated linux wrap must still ro-bind sandboxTmpDir');

    // 5. Sandboxed runConsensusFix passes OS-sandboxed --test-cmd and --rails to adlc consensus-fix
    const prevSbx = process.env.AGB_SANDBOX_GATES;
    delete process.env.AGB_SANDBOX_GATES;
    try {
      const okRes = await withEnv(
        { AGB_ADLC_BIN: FAKE_ADLC, PATH: envWithBwrap.PATH, FAKE_STATE_DIR: state },
        () => runConsensusFix({
          worktree: repo,
          testCmd: 'pytest',
          railsCmd: 'ruff check',
          files: ['README.md'],
          adlcBin: FAKE_ADLC,
        })
      );
      assert.equal(okRes.ok, true);
      const inv = readFileSync(join(state, 'consensus-fix-invocations'), 'utf8');
      assert.match(
        inv,
        /test-cmd=(?:'\/usr\/bin\/env' (?:'-u[^']*' |'-u' '[^']+' )+)?('bwrap'|'sandbox-exec') .*'pytest'.*rails=(?:'\/usr\/bin\/env' (?:'-u[^']*' |'-u' '[^']+' )+)?('bwrap'|'sandbox-exec') .*'ruff check' require-rails=true/,
      );

      // 6. On Linux without bwrap on PATH, runConsensusFix fails closed without invoking adlc consensus-fix
      if (process.platform === 'linux') {
        const stateNoSbx = mkdtempSync(join(tmpdir(), 'agb-cf-nosbx-'));
        try {
          const denied = await withEnv(
            { PATH: '/nonexistent', FAKE_STATE_DIR: stateNoSbx },
            () => runConsensusFix({
              worktree: repo,
              testCmd: 'pytest',
              files: ['README.md'],
              adlcBin: FAKE_ADLC,
            })
          );
          assert.equal(denied.ok, false);
          assert.equal(denied.applied, false);
          assert.match(denied.error, /gate sandbox unavailable/);
          assert.equal(existsSync(join(stateNoSbx, 'consensus-fix-invocations')), false);
        } finally {
          rmSync(stateNoSbx, { recursive: true, force: true });
        }
      }
    } finally {
      if (prevSbx !== undefined) process.env.AGB_SANDBOX_GATES = prevSbx;
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
    rmSync(sbxDir, { recursive: true, force: true });
  }
});

test('runPlan: consensus-fix candidate violating symbol_rails or symbol_scope is rejected, reset, and falls back to regeneration', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-sym-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-cf-sym-bin-'));
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  mkdirSync(join(repoRoot, '.adlc'), { recursive: true });
  const adlcDir = mkdtempSync(join(repoRoot, '.adlc', 'tmp-cf-sym-adlc-'));
  try {
    const modContent = (editableRet, frozenRet) => [
      'export function editableFn() {',
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      `  const v = ${editableRet};`,
      '  const d = 4;',
      '  const e = 5;',
      '  const f = 6;',
      '  return v + a + b + c + d + e + f;',
      '}',
      '',
      '// separator',
      '',
      'export function frozenFn() {',
      `  return ${frozenRet};`,
      '}',
      '',
    ].join('\n');

    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'mod.mjs'), modContent(1, 42));
    execFileSync('git', ['add', 'src/mod.mjs'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add src/mod.mjs', '--no-verify', '--no-gpg-sign'], { cwd: repo });

    // Custom fake agy: delegates quota/version/models/prosecutor (readonly) to FAKE_AGY;
    // builder edits ONLY editableFn and records its received prompt per strike.
    const customAgy = join(binDir, 'fake-agy-sym');
    writeFileSync(
      customAgy,
      [
        '#!/bin/sh',
        'if [ "${AGB_WORKER_MODE:-}" = "readonly" ]; then',
        `  exec "${FAKE_AGY}" "$@"`,
        'fi',
        'for arg in "$@"; do',
        '  if [ "$arg" = "/quota" ] || [ "$arg" = "usage" ] || [ "$arg" = "--version" ] || [ "$arg" = "models" ]; then',
        `    exec "${FAKE_AGY}" "$@"`,
        '  fi',
        'done',
        'prompt=$(cat)',
        'bn=$(cat "$FAKE_STATE_DIR/build-count" 2>/dev/null || echo 0)',
        'bn=$((bn+1))',
        'echo "$bn" > "$FAKE_STATE_DIR/build-count"',
        'printf "%s\\n%s" "$*" "$prompt" > "$FAKE_STATE_DIR/build-prompt-$bn.txt"',
        'cat > src/mod.mjs << \'EOF\'',
        modContent(2, 42).trimEnd(),
        'EOF',
        'printf \'{"type":"step_update","step":1,"action":"edit"}\\n\'',
        'printf \'{"type":"result","status":"SUCCESS","exit_code":0,"response":"updated editableFn"}\\n\'',
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    // Custom fake adlc in a non-temp dir (passes adlc-bridge path security):
    // consensus-fix mutates frozenFn (violating symbol_rails and symbol_scope).
    writeFileSync(
      join(adlcDir, 'package.json'),
      JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-adlc-sym' } }),
    );
    const customAdlc = join(adlcDir, 'fake-adlc-sym');
    writeFileSync(
      customAdlc,
      [
        '#!/bin/sh',
        'if [ "$1" = "consensus-fix" ]; then',
        '  cat > src/mod.mjs << \'EOF\'',
        modContent(2, 999).trimEnd(),
        'EOF',
        '  echo \'{"survivors":[{}],"discarded":[],"failed":[],"allDivergent":false,"applied":true}\'',
        '  exit 0',
        'fi',
        `exec "${FAKE_ADLC}" "$@"`,
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    // 1. Violating symbol_rails rejects consensus-fix and falls back to clean strike 2
    const reportRails = await withEnv(
      {
        AGB_AGY_BIN: customAgy,
        AGB_ADLC_BIN: customAdlc,
        FAKE_STATE_DIR: state,
        FAKE_PROSECUTOR_VERDICT: 'block-then-ship',
        AGB_SANDBOX_GATES: '0',
      },
      () => runPlan({
        repo,
        gate: { test: 'true' },
        tickets: [{
          id: 'T1',
          title: 'symbol rail check',
          body: 'edit editableFn only',
          scope: ['src/mod.mjs'],
          symbol_rails: ['src/mod.mjs#frozenFn'],
        }],
      }, quiet),
    );
    assert.deepEqual(reportRails.merged, ['T1'], `expected T1 merged, failed=${JSON.stringify(reportRails.failed)}`);
    const finalMod = readFileSync(join(repo, 'src', 'mod.mjs'), 'utf8');
    assert.match(finalMod, /const v = 2;/, 'strike 2 clean edit to editableFn merged');
    assert.match(finalMod, /return 42;/, 'frozenFn was NOT overwritten by rejected consensus-fix');
    assert.doesNotMatch(finalMod, /return 999;/);
    const strike2Prompt = readFileSync(join(state, 'build-prompt-2.txt'), 'utf8');
    assert.match(strike2Prompt, /consensus-fix candidate violated symbol constraints:.*symbol rail violation/);

    // 2. Violating symbol_scope alone also rejects consensus-fix
    const state2 = mkdtempSync(join(tmpdir(), 'agb-cf-symscope-state-'));
    const repo2 = makeRepo();
    try {
      mkdirSync(join(repo2, 'src'), { recursive: true });
      writeFileSync(join(repo2, 'src', 'mod.mjs'), modContent(1, 42));
      execFileSync('git', ['add', 'src/mod.mjs'], { cwd: repo2 });
      execFileSync('git', ['commit', '-qm', 'add src/mod.mjs', '--no-verify', '--no-gpg-sign'], { cwd: repo2 });

      const reportScope = await withEnv(
        {
          AGB_AGY_BIN: customAgy,
          AGB_ADLC_BIN: customAdlc,
          FAKE_STATE_DIR: state2,
          FAKE_PROSECUTOR_VERDICT: 'block-then-ship',
          AGB_SANDBOX_GATES: '0',
        },
        () => runPlan({
          repo: repo2,
          gate: { test: 'true' },
          tickets: [{
            id: 'T2',
            title: 'symbol scope check',
            body: 'edit editableFn only',
            scope: ['src/mod.mjs'],
            symbol_scope: ['src/mod.mjs#editableFn'],
          }],
        }, quiet),
      );
      assert.deepEqual(reportScope.merged, ['T2'], `expected T2 merged, failed=${JSON.stringify(reportScope.failed)}`);
      assert.match(readFileSync(join(repo2, 'src', 'mod.mjs'), 'utf8'), /return 42;/);
      const strike2PromptScope = readFileSync(join(state2, 'build-prompt-2.txt'), 'utf8');
      assert.match(strike2PromptScope, /consensus-fix candidate violated symbol constraints:.*symbol scope violation/);
    } finally {
      rmSync(repo2, { recursive: true, force: true });
      rmSync(state2, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
    rmSync(adlcDir, { recursive: true, force: true });
  }
});

test('wrapConsensusGateCommand & runConsensusFix: O(1) non-overlay Linux ro-bind, @scope external node_modules, darwin ancestor unlink-deny, allowTrackedBuildOutputs, and finally cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agb-cf-r14-'));
  const fakeBin = mkdtempSync(join(tmpdir(), 'agb-cf-r14-bin-'));
  const sbxDir = mkdtempSync(join(tmpdir(), 'agb-cf-r14-sbx-'));
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-r14-state-'));
  try {
    let canExecRealNoOverlayBwrap = false;
    if (process.platform === 'linux') {
      const wb = spawnSync('which', ['bwrap'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
      const realBwrap = wb.status === 0 ? wb.stdout.trim() : null;
      if (
        realBwrap &&
        spawnSync(realBwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/sh', '-c', ':']).status === 0
      ) {
        canExecRealNoOverlayBwrap = true;
        writeFileSync(
          join(fakeBin, 'bwrap'),
          `#!/bin/sh\nif [ "$1" = "--help" ]; then "${realBwrap}" --help | grep -v -- "--tmp-overlay"; exit 0; fi\nexec "${realBwrap}" "$@"\n`,
          { mode: 0o755 },
        );
      }
    }
    if (!canExecRealNoOverlayBwrap) {
      writeFileSync(join(fakeBin, 'bwrap'), '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "--args FD"; exit 0; fi\nexit 0\n', { mode: 0o755 });
    }
    const envNoOverlay = { PATH: `${fakeBin}:${process.env.PATH}` };

    const repo = join(root, 'repo');
    const extNm = join(repo, 'node_modules');
    const extGit = join(repo, '.worktrees', '.attempt_git', 'agb-cf1');
    const wt = join(repo, '.worktrees', 'agb-cf1');
    mkdirSync(join(repo, '.git', 'objects'), { recursive: true });
    mkdirSync(join(extNm, '@adlc', 'core'), { recursive: true });
    writeFileSync(join(extNm, '@adlc', 'core', 'index.js'), 'module.exports = {};\n');
    mkdirSync(join(extGit, 'objects', 'info'), { recursive: true });
    writeFileSync(join(extGit, 'commondir'), '../../../.git\n');
    writeFileSync(join(extGit, 'objects', 'info', 'alternates'), '../../../../.git/objects\n');

    mkdirSync(join(wt, '.adlc'), { recursive: true });
    mkdirSync(join(wt, 'packages', 'local-pkg'), { recursive: true });
    mkdirSync(join(wt, 'sub', 'deep'), { recursive: true });
    mkdirSync(join(wt, 'dist'), { recursive: true });
    execFileSync('git', ['init', '-q', '--template=', '-b', 'candidate', wt]);
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: wt });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: wt });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: wt });
    writeFileSync(join(wt, 'RAIL.txt'), 'rail\n');
    writeFileSync(join(wt, 'dist', 'bundle.js'), 'built\n');
    for (let i = 0; i < 120; i += 1) {
      writeFileSync(join(wt, 'sub', `f-${i}.mjs`), `export const v = ${i};\n`);
    }
    if (process.platform !== 'win32') {
      symlinkSync('f-0.mjs', join(wt, 'sub', 'link.mjs'));
    }
    execFileSync('git', ['add', '-A'], { cwd: wt });
    execFileSync('git', ['commit', '-qm', 'many files', '--no-verify', '--no-gpg-sign'], { cwd: wt });

    // Replace wt/.git with gitdir pointer to extGit after indexing files into extGit
    rmSync(extGit, { recursive: true, force: true });
    mkdirSync(join(repo, '.worktrees', '.attempt_git'), { recursive: true });
    renameSync(join(wt, '.git'), extGit);
    mkdirSync(join(extGit, 'objects', 'info'), { recursive: true });
    writeFileSync(join(extGit, 'objects', 'info', 'alternates'), '../../../../.git/objects\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${extGit}\n`);
    writeFileSync(join(wt, '.adlc', 'config.json'), '{"ok":true}\n');
    writeFileSync(join(wt, 'sub', 'deep', 'untracked.mjs'), 'export const u = 1;\n');

    // Also verify commondir resolution on a dedicated gitdir pointer
    const commonWt = join(repo, '.worktrees', 'agb-common');
    const commonGit = join(repo, '.worktrees', '.attempt_git', 'agb-common');
    mkdirSync(commonWt, { recursive: true });
    mkdirSync(commonGit, { recursive: true });
    writeFileSync(join(commonGit, 'commondir'), '../../../.git\n');
    writeFileSync(join(commonWt, '.git'), `gitdir: ${commonGit}\n`);
    assert.ok(resolveExternalWorktreeReadOnlyDirs(realpathSync(commonWt)).includes(realpathSync(join(repo, '.git'))));

    // Materialized node_modules with in-worktree workspace symlink BEFORE @scope/* external symlink
    mkdirSync(join(wt, 'node_modules', '@adlc'), { recursive: true });
    writeFileSync(join(wt, 'node_modules', '.agb-materialized'), '');
    symlinkSync(join(wt, 'packages', 'local-pkg'), join(wt, 'node_modules', '00-workspace-local'), 'junction');
    symlinkSync(join(extNm, '@adlc', 'core'), join(wt, 'node_modules', '@adlc', 'core'), 'junction');

    const realRepo = realpathSync(repo);
    const realWt = realpathSync(wt);
    const realExtNm = realpathSync(extNm);
    const realExtGit = realpathSync(extGit);
    const extDirs = resolveExternalWorktreeReadOnlyDirs(realWt);
    assert.ok(extDirs.includes(realExtGit), 'resolves external attempt gitdir');
    assert.ok(extDirs.includes(realpathSync(join(repo, '.git'))), 'resolves commondir / alternates parent gitdir');
    assert.ok(extDirs.includes(realExtNm), 'resolves external node_modules across @scope/* past workspace symlinks');

    // Remove wt/node_modules to mirror post-purge runHollowTest / runConsensusFix worktree state
    rmSync(join(wt, 'node_modules'), { recursive: true, force: true });

    // 1. Non-overlay Linux testCmd (with wt/node_modules absent!): O(1) argv length (< 4 KiB despite 120+ tracked files), ro-binds repo + worktree, ephemeral .adlc tmpfs + ro-bind config.json
    const linuxTestCmdBody =
      'cat .adlc/config.json >/dev/null && (echo x > .adlc/config.json 2>/dev/null && exit 91 || true) && mkdir -p .adlc/tmp-ok && (echo x > RAIL.txt 2>/dev/null && exit 92 || true) && (mkdir sub/node_modules 2>/dev/null && exit 93 || exit 0)';
    const linuxTestWrap = wrapConsensusGateCommand(linuxTestCmdBody, wt, {
      env: envNoOverlay,
      plat: 'linux',
      sandboxTmpDir: sbxDir,
      isolateWorktreeWrites: true,
      protectFiles: ['sub/deep/untracked.mjs'],
    });
    const realSbxDir = realpathSync(sbxDir);
    assert.equal(linuxTestWrap.ok, true);
    assert.ok(Buffer.byteLength(linuxTestWrap.cmd) < 4096, `expected O(1) command size < 4096, got ${Buffer.byteLength(linuxTestWrap.cmd)}`);
    assert.ok(linuxTestWrap.cmd.includes(`'--ro-bind' '${realRepo}' '${realRepo}'`));
    assert.ok(linuxTestWrap.cmd.includes(`'--ro-bind' '${realWt}' '${realWt}'`));
    assert.ok(linuxTestWrap.cmd.includes(`'--ro-bind' '${realSbxDir}' '${realSbxDir}'`));
    assert.ok(linuxTestWrap.cmd.includes(`'--tmpfs' '${realWt}/.adlc'`));
    assert.ok(linuxTestWrap.cmd.includes(`'--ro-bind' '${realWt}/.adlc/config.json' '${realWt}/.adlc/config.json'`));
    if (canExecRealNoOverlayBwrap) {
      const testExec = spawnSync('/bin/sh', ['-c', linuxTestWrap.cmd], { cwd: wt, env: envNoOverlay });
      assert.equal(testExec.status, 0, `real non-overlay bwrap testCmd failed: ${testExec.stderr?.toString() ?? ''}`);
      assert.equal(existsSync(join(wt, '.adlc', 'tmp-ok')), false, 'detached .adlc tmpfs never leaks to host');
      assert.equal(readFileSync(join(wt, 'RAIL.txt'), 'utf8'), 'rail\n');
    }

    // 2. Non-overlay Linux railsCmd (allowTrackedBuildOutputs: true) spills >120 pinArgs to --args 9 (< 4 KiB)
    //    and allows in-place writes to dist/bundle.js while blocking unlink/rename/source/rail writes
    const manyProtect = Array.from({ length: 65 }, (_, i) => `sub/f-${i}.mjs`);
    mkdirSync(join(wt, '.adlc'), { recursive: true });
    writeFileSync(join(wt, '.adlc', 'config.json'), '{"version":1}\n');
    const realWtForRails = realpathSync(wt);
    const linuxRailsCmdBody =
      'printf "rebuilt\\n" > dist/bundle.js && (rm dist/bundle.js 2>/dev/null && exit 94 || true) && (mv dist dist2 2>/dev/null && exit 95 || true) && (echo x > sub/f-0.mjs 2>/dev/null && exit 96 || true) && (echo x > .adlc/config.json 2>/dev/null && exit 93 || true) && mkdir -p .adlc/tmp-rails-ok && (echo x > RAIL.txt 2>/dev/null && exit 97 || exit 0)';
    const linuxRailsWrap = wrapConsensusGateCommand(linuxRailsCmdBody, wt, {
      env: envNoOverlay,
      plat: 'linux',
      sandboxTmpDir: sbxDir,
      isolateWorktreeWrites: true,
      allowTrackedBuildOutputs: true,
      protectFiles: ['dist/bundle.js', ...manyProtect],
      railGlobs: ['RAIL.txt'],
    });
    assert.equal(linuxRailsWrap.ok, true);
    assert.ok(Buffer.byteLength(linuxRailsWrap.cmd) < 4096, `expected --args 9 spill < 4096 bytes, got ${Buffer.byteLength(linuxRailsWrap.cmd)}`);
    assert.ok(linuxRailsWrap.cmd.includes(`'--ro-bind' '${realSbxDir}' '${realSbxDir}'`));
    assert.ok(linuxRailsWrap.cmd.includes(`'--tmpfs' '${realWtForRails}/.adlc'`), 'allowTrackedBuildOutputs must detach .adlc on tmpfs');
    assert.ok(
      linuxRailsWrap.cmd.includes(`'--ro-bind' '${realWtForRails}/.adlc/config.json' '${realWtForRails}/.adlc/config.json'`),
      'allowTrackedBuildOutputs must ro-bind .adlc/config.json',
    );
    assert.match(linuxRailsWrap.cmd, /'--args' '9'.*9< '[^']+\/bwrap-pins-[^']+\.args' '--' '\/bin\/sh' '-c'/);
    if (canExecRealNoOverlayBwrap) {
      const pinsFile = readdirSync(sbxDir).find((n) => n.startsWith('bwrap-pins-'));
      assert.ok(pinsFile, 'bwrap-pins args file must exist inside shared sbxDir');
      const tamperAttempt = wrapConsensusGateCommand(
        `echo pwn > ${JSON.stringify(join(realpathSync(sbxDir), pinsFile))} 2>/dev/null && exit 98 || exit 0`,
        wt,
        {
          env: envNoOverlay,
          plat: 'linux',
          sandboxTmpDir: sbxDir,
          isolateWorktreeWrites: true,
        },
      );
      const tamperExec = spawnSync('/bin/sh', ['-c', tamperAttempt.cmd], { cwd: wt, env: envNoOverlay });
      assert.equal(tamperExec.status, 0, 'testCmd must not be able to overwrite sibling bwrap-pins args file in shared sandboxTmpDir');

      const railsExec = spawnSync('/bin/sh', ['-c', linuxRailsWrap.cmd], { cwd: wt, env: envNoOverlay });
      assert.equal(railsExec.status, 0, `real non-overlay bwrap railsCmd failed: ${railsExec.stderr?.toString() ?? ''}`);
      assert.equal(readFileSync(join(wt, 'dist', 'bundle.js'), 'utf8'), 'rebuilt\n');
      assert.equal(readFileSync(join(wt, 'RAIL.txt'), 'utf8'), 'rail\n');
      assert.equal(readFileSync(join(wt, '.adlc', 'config.json'), 'utf8'), '{"version":1}\n');
      assert.equal(existsSync(join(wt, '.adlc', 'tmp-rails-ok')), false, 'tmpfs .adlc scratch must not persist on host');
    }

    // 2b. Linux & Darwin wrapConsensusGateCommand scrub bwrap/sandbox-exec environment via /usr/bin/env -u (with attached -u<KEY> for leading-hyphen keys to defeat uutils -S splitting)
    const envWithCanarySecrets = {
      ...envNoOverlay,
      OPENAI_API_KEY: 'sk-leak-canary-r18',
      ANTHROPIC_API_KEY: 'ant-leak-canary-r18',
      GEMINI_API_KEY: 'gem-leak-canary-r18',
      'X-API-KEY': 'hdr-leak-canary-r18',
      '-X-API-KEY': 'leading-hyphen-canary-r19',
      '-S DUMMY_KEY /bin/echo ESCAPED_HOST_BWRAP': 'split-inject-canary-r19',
    };
    const procLeakWrap = wrapConsensusGateCommand(
      'printf "INSIDE_OK\\n" && cat /proc/1/environ /proc/self/environ 2>/dev/null | tr "\\0" "\\n"',
      wt,
      {
        env: envWithCanarySecrets,
        plat: 'linux',
        sandboxTmpDir: sbxDir,
        isolateWorktreeWrites: true,
        allowTrackedBuildOutputs: true,
        protectFiles: ['dist/bundle.js', ...manyProtect],
        railGlobs: ['RAIL.txt'],
      },
    );
    assert.equal(procLeakWrap.ok, true);
    assert.match(
      procLeakWrap.cmd,
      /^'\/usr\/bin\/env' (?:'-u-[^']*' |'-u' '[^']+' )+'bwrap' /,
      'Linux wrapConsensusGateCommand must scrub bwrap parent environment via leading /usr/bin/env -u',
    );
    assert.ok(procLeakWrap.cmd.includes("'-u' 'OPENAI_API_KEY'"));
    assert.ok(procLeakWrap.cmd.includes("'-u' 'ANTHROPIC_API_KEY'"));
    assert.ok(procLeakWrap.cmd.includes("'-u' 'GEMINI_API_KEY'"));
    assert.ok(procLeakWrap.cmd.includes("'-u' 'X-API-KEY'"));
    assert.ok(procLeakWrap.cmd.includes("'-u-X-API-KEY'"), 'leading-hyphen key must use attached -u<KEY>');
    assert.ok(
      procLeakWrap.cmd.includes("'-u-S DUMMY_KEY /bin/echo ESCAPED_HOST_BWRAP'"),
      '-S leading-hyphen key must use attached -u<KEY> so uutils env cannot split it',
    );
    const darwinHyphenSbx = mkdtempSync(join(tmpdir(), 'agb-cf-r19-dhyphen-'));
    try {
      mkdirSync(join(repo, '.booster'), { recursive: true });
      const isolatedHomeMask = join(root, 'mask-home');
      mkdirSync(join(isolatedHomeMask, '.adlc', 'live-diff-tmp'), { recursive: true });
      const envMask = { ...envWithCanarySecrets, HOME: isolatedHomeMask };
      const darwinHyphenWrap = wrapConsensusGateCommand('true', wt, {
        env: envMask,
        plat: 'darwin',
        sandboxTmpDir: darwinHyphenSbx,
        isolateWorktreeWrites: true,
      });
      assert.equal(darwinHyphenWrap.ok, true);
      assert.ok(darwinHyphenWrap.cmd.includes("'-u-X-API-KEY'"));
      const darwinSbProfile = readFileSync(join(darwinHyphenSbx, 'gate.sb'), 'utf8');
      const allowWtIdx = darwinSbProfile.lastIndexOf(`(allow file-write* (subpath ${JSON.stringify(realpathSync(wt))}))`);
      const denyRepoBoosterReadIdx = darwinSbProfile.indexOf(`(deny file-read* (subpath ${JSON.stringify(join(realpathSync(repo), '.booster'))}))`);
      const denyRepoBoosterWriteIdx = darwinSbProfile.indexOf(`(deny file-write* (subpath ${JSON.stringify(join(realpathSync(repo), '.booster'))}))`);
      const denyLiveDiffReadIdx = darwinSbProfile.indexOf(`(deny file-read* (subpath ${JSON.stringify(realpathSync(join(isolatedHomeMask, '.adlc', 'live-diff-tmp')))}))`);
      assert.notEqual(allowWtIdx, -1, 'Darwin consensus/hollow-test sandbox profile must contain worktree write-allow rule');
      assert.ok(denyRepoBoosterReadIdx > allowWtIdx, 'Darwin consensus/hollow-test sandbox must read-deny <repo>/.booster after worktree allow');
      assert.ok(denyRepoBoosterWriteIdx > allowWtIdx, 'Darwin consensus/hollow-test sandbox must write-deny <repo>/.booster after worktree allow');
      assert.ok(denyLiveDiffReadIdx > allowWtIdx, 'Darwin consensus/hollow-test sandbox must read-deny <HOME>/.adlc/live-diff-tmp');
      const denyReadonlyRtIdx = darwinSbProfile.indexOf(`(deny file-read* (subpath ${JSON.stringify(realpathSync(join(isolatedHomeMask, '.adlc', 'readonly-runtime')))}))`);
      assert.ok(denyReadonlyRtIdx > allowWtIdx, 'Darwin consensus/hollow-test sandbox must read-deny <HOME>/.adlc/readonly-runtime');

      const linuxBoosterWrap = wrapConsensusGateCommand('true', wt, {
        env: envMask,
        plat: 'linux',
        sandboxTmpDir: sbxDir,
        isolateWorktreeWrites: true,
      });
      assert.equal(linuxBoosterWrap.ok, true);
      assert.ok(
        linuxBoosterWrap.cmd.includes(`'--tmpfs' '${join(realpathSync(repo), '.booster')}'`),
        'Linux consensus/hollow-test bwrap must --tmpfs mask <repo>/.booster (protecting Control IPC token & socket)',
      );
      assert.ok(
        linuxBoosterWrap.cmd.includes(`'--tmpfs' '${realpathSync(join(isolatedHomeMask, '.adlc', 'live-diff-tmp'))}'`),
        'Linux consensus/hollow-test bwrap must --tmpfs mask <HOME>/.adlc/live-diff-tmp',
      );
      assert.ok(
        linuxBoosterWrap.cmd.includes(`'--tmpfs' '${realpathSync(join(isolatedHomeMask, '.adlc', 'readonly-runtime'))}'`),
        'Linux consensus/hollow-test bwrap must --tmpfs mask <HOME>/.adlc/readonly-runtime',
      );
      assert.ok(darwinHyphenWrap.cmd.includes("'-u-S DUMMY_KEY /bin/echo ESCAPED_HOST_BWRAP'"));
    } finally {
      forceRemoveTree(darwinHyphenSbx);
    }
    if (canExecRealNoOverlayBwrap) {
      const procExec = spawnSync('/bin/sh', ['-c', procLeakWrap.cmd], {
        cwd: wt,
        env: envWithCanarySecrets,
        encoding: 'utf8',
      });
      assert.equal(procExec.status, 0, `real bwrap /proc/1/environ check failed: ${procExec.stderr ?? ''}`);
      assert.ok(procExec.stdout.startsWith('INSIDE_OK\n'), `expected sandbox command to run inside bwrap, got: ${procExec.stdout.slice(0, 120)}`);
      assert.equal(procExec.stdout.includes('ESCAPED_HOST_BWRAP'), false, '-S env key escaped host bwrap');
      assert.equal(procExec.stdout.includes('sk-leak-canary-r18'), false, '/proc/1/environ leaked OPENAI_API_KEY');
      assert.equal(procExec.stdout.includes('ant-leak-canary-r18'), false, '/proc/1/environ leaked ANTHROPIC_API_KEY');
      assert.equal(procExec.stdout.includes('gem-leak-canary-r18'), false, '/proc/1/environ leaked GEMINI_API_KEY');
      assert.equal(procExec.stdout.includes('hdr-leak-canary-r18'), false, '/proc/1/environ leaked X-API-KEY');
      assert.equal(procExec.stdout.includes('leading-hyphen-canary-r19'), false, '/proc/1/environ leaked -X-API-KEY');
      assert.equal(procExec.stdout.includes('split-inject-canary-r19'), false, '/proc/1/environ leaked -S key');
    }

    // 3. Darwin testCmd + railsCmd sharing the SAME sandboxTmpDir do NOT overwrite gate.sb,
    //    and committed in-worktree symlinks + sibling tracked files stay write-denied
    const sharedDarwinSbx = mkdtempSync(join(tmpdir(), 'agb-cf-r15-dshared-'));
    try {
      const dTest = wrapConsensusGateCommand('npm test', wt, {
        env: { PATH: '/nonexistent' },
        plat: 'darwin',
        sandboxTmpDir: sharedDarwinSbx,
        isolateWorktreeWrites: true,
        protectFiles: ['sub/deep/untracked.mjs'],
      });
      assert.equal(dTest.ok, true);
      const dRails = wrapConsensusGateCommand('npm run build', wt, {
        env: { PATH: '/nonexistent' },
        plat: 'darwin',
        sandboxTmpDir: sharedDarwinSbx,
        isolateWorktreeWrites: true,
        allowTrackedBuildOutputs: true,
        protectFiles: ['dist/bundle.js'],
        railGlobs: ['RAIL.txt'],
      });
      assert.equal(dRails.ok, true);
      const sbFiles = readdirSync(sharedDarwinSbx).filter((n) => n.endsWith('.sb'));
      assert.equal(sbFiles.length, 2, `expected 2 distinct .sb profiles in shared sandboxTmpDir, got ${JSON.stringify(sbFiles)}`);

      const realSharedDarwinSbx = realpathSync(sharedDarwinSbx);
      const testSb = readFileSync(join(sharedDarwinSbx, 'gate.sb'), 'utf8');
      const denyRepoIdx = testSb.indexOf(`(deny file-write* (subpath ${JSON.stringify(realRepo)}))`);
      const allowWtIdx = testSb.lastIndexOf(`(allow file-write* (subpath ${JSON.stringify(realWt)}))`);
      const denyTestSbxIdx = testSb.indexOf(`(deny file-write* (subpath ${JSON.stringify(realSharedDarwinSbx)}))`);
      assert.ok(denyRepoIdx !== -1 && allowWtIdx > denyRepoIdx, 'enclosing repo deny must precede worktree re-allow');
      assert.ok(denyTestSbxIdx > allowWtIdx, 'testSb must deny writes to sharedDarwinSbx after allow rules');
      assert.ok(testSb.includes(`(deny file-write-unlink (literal ${JSON.stringify(join(realWt, 'sub'))}))`));
      assert.ok(testSb.includes(`(deny file-write-unlink (literal ${JSON.stringify(join(realWt, 'sub', 'deep'))}))`));
      assert.ok(testSb.includes(`(deny file-write* (literal ${JSON.stringify(join(realWt, 'sub', 'deep', 'untracked.mjs'))}))`));
      assert.ok(testSb.includes(`(deny file-write* (literal ${JSON.stringify(join(realWt, 'dist', 'bundle.js'))}))`), 'gate.sb for testCmd must NOT be overwritten by railsCmd');
      if (process.platform !== 'win32') {
        assert.ok(testSb.includes(`(deny file-write* (literal ${JSON.stringify(join(realWt, 'sub', 'link.mjs'))}))`), 'committed in-worktree symlink must be write-denied on darwin');
      }

      const secondSbName = sbFiles.find((n) => n !== 'gate.sb');
      const railsSb = readFileSync(join(sharedDarwinSbx, secondSbName), 'utf8');
      const allowRailsWtIdx = railsSb.lastIndexOf(`(allow file-write* (subpath ${JSON.stringify(realWt)}))`);
      const denyRailsSbxIdx = railsSb.indexOf(`(deny file-write* (subpath ${JSON.stringify(realSharedDarwinSbx)}))`);
      assert.ok(denyRailsSbxIdx > allowRailsWtIdx, 'railsSb must deny writes to sharedDarwinSbx after allow rules');
      assert.equal(railsSb.includes(`(deny file-write* (literal ${JSON.stringify(join(realWt, 'dist', 'bundle.js'))}))`), false, 'rails build must allow writing dist/bundle.js');
      assert.ok(railsSb.includes(`(deny file-write-unlink (literal ${JSON.stringify(join(realWt, 'dist', 'bundle.js'))}))`), 'rails build blocks unlinking dist/bundle.js');
      assert.ok(railsSb.includes(`(deny file-write-unlink (literal ${JSON.stringify(join(realWt, 'dist'))}))`), 'rails build blocks renaming dist/');
      assert.ok(railsSb.includes(`(deny file-write* (literal ${JSON.stringify(join(realWt, 'sub', 'f-0.mjs'))}))`), 'rails build still write-locks non-build tracked files');
      assert.ok(railsSb.includes(`(deny file-write* (literal ${JSON.stringify(join(realWt, 'RAIL.txt'))}))`), 'rails build blocks writing RAIL.txt');
    } finally {
      forceRemoveTree(sharedDarwinSbx);
    }

    // 4. runConsensusFix filters symlink paths out of --files, rejects symlink-only files, and purges 0o500 nested node_modules + escaping symlinks in finally
    if (process.platform !== 'win32') {
      const symOnlyRes = await withEnv(
        { AGB_ADLC_BIN: FAKE_ADLC, PATH: envNoOverlay.PATH, FAKE_STATE_DIR: state },
        () =>
          runConsensusFix({
            worktree: wt,
            testCmd: 'pytest',
            files: ['sub/link.mjs'],
            adlcBin: FAKE_ADLC,
          }),
      );
      assert.equal(symOnlyRes.ok, false, 'symlink-only files must be rejected before spawning consensus-fix');
      assert.equal(existsSync(join(state, 'consensus-fix-invocations')), false);

      mkdirSync(join(wt, 'sub', 'node_modules', 'typescript'), { recursive: true });
      writeFileSync(join(wt, 'sub', 'node_modules', 'typescript', 'index.js'), 'module.exports = {};\n');
      chmodSync(join(wt, 'sub', 'node_modules', 'typescript'), 0o500);
      chmodSync(join(wt, 'sub', 'node_modules'), 0o500);
      symlinkSync('/etc/passwd', join(wt, 'bad-cf-link'));

      const cfHome = mkdtempSync(join(tmpdir(), 'agb-cf-home-'));
      const cfIsolatedTmp = mkdtempSync(join(tmpdir(), 'agb-cf-tmp-'));
      try {
        await withEnv(
          {
            AGB_SANDBOX_GATES: undefined,
            AGB_ADLC_BIN: FAKE_ADLC,
            AGB_HOME_DIR: cfHome,
            TMPDIR: cfIsolatedTmp,
            TMP: cfIsolatedTmp,
            TEMP: cfIsolatedTmp,
            PATH: envNoOverlay.PATH,
            FAKE_STATE_DIR: state,
            OPENAI_API_KEY: 'sk-cf-live',
            PUSHOVER_TOKEN: 'host-secret-var',
          },
          () =>
            runConsensusFix({
              worktree: wt,
              testCmd: 'pytest',
              railsCmd: 'npm run build',
              files: ['sub/link.mjs', 'dist/bundle.js'],
              rails: ['RAIL.txt'],
              adlcBin: FAKE_ADLC,
            }),
        );
        const cfInv = readFileSync(join(state, 'consensus-fix-invocations'), 'utf8');
        assert.match(cfInv, /files=dist\/bundle\.js /, 'symlink paths must be filtered out of --files');
        const cfMatch = cfInv.match(/^test-cmd=(.*) files=dist\/bundle\.js rails=(.*) require-rails=true$/m);
        assert.ok(cfMatch, `unexpected consensus-fix invocation format: ${cfInv}`);
        const [, testCmdPart, railsCmdPart] = cfMatch;
        assert.equal(cfInv.includes('PUSHOVER_TOKEN'), false, 'non-LLM host secret var names must not leak into wrapped gate command');
        assert.ok(testCmdPart.includes("'-u' 'OPENAI_API_KEY'") && railsCmdPart.includes("'-u' 'OPENAI_API_KEY'"), 'LLM provider keys must be scrubbed via /usr/bin/env -u');
        const expectedCfRoPrefix = join(realpathSync(cfHome), '.adlc', 'readonly-runtime', 'agb-cf-sbx-');
        if (process.platform === 'linux') {
          const testRo = testCmdPart.match(/'--ro-bind' '([^']*\/agb-cf-sbx-[A-Za-z0-9_-]+)' '\1'/);
          const railsRo = railsCmdPart.match(/'--ro-bind' '([^']*\/agb-cf-sbx-[A-Za-z0-9_-]+)' '\1'/);
          assert.ok(testRo && railsRo, 'both test-cmd and rails must explicitly --ro-bind sandboxTmpDir on Linux');
          assert.equal(testRo[1], railsRo[1], 'test-cmd and rails must --ro-bind the exact same shared sandboxTmpDir');
          assert.ok(testRo[1].startsWith(expectedCfRoPrefix), `agb-cf-sbx-* (${testRo[1]}) must live inside .adlc/readonly-runtime`);
          assert.equal(testRo[1].startsWith(cfIsolatedTmp), false, 'agb-cf-sbx-* must never live inside TMPDIR');
        } else if (process.platform === 'darwin') {
          const testSbDir = testCmdPart.match(/'-f' '([^']*\/agb-cf-sbx-[A-Za-z0-9_-]+)\/gate\.sb'/);
          const railsSbDir = railsCmdPart.match(/'-f' '([^']*\/agb-cf-sbx-[A-Za-z0-9_-]+)\/gate-[0-9a-f-]+\.sb'/);
          assert.ok(testSbDir && railsSbDir, 'test-cmd and rails must use distinct .sb files inside shared sandboxTmpDir');
          assert.equal(testSbDir[1], railsSbDir[1], 'test-cmd and rails must share the exact same sandboxTmpDir');
          assert.ok(testSbDir[1].startsWith(expectedCfRoPrefix), `agb-cf-sbx-* (${testSbDir[1]}) must live inside .adlc/readonly-runtime`);
          assert.equal(testSbDir[1].startsWith(cfIsolatedTmp), false, 'agb-cf-sbx-* must never live inside TMPDIR');
        }
        const cfRoRt = join(realpathSync(cfHome), '.adlc', 'readonly-runtime');
        const leakedCfDirs = existsSync(cfRoRt) ? readdirSync(cfRoRt).filter((n) => n.startsWith('agb-cf-sbx-')) : [];
        assert.deepEqual(leakedCfDirs, [], 'runConsensusFix must remove agb-cf-sbx-* in finally');
        assert.equal(existsSync(join(wt, 'sub', 'node_modules')), false, 'runConsensusFix finally purges 0o500 nested node_modules');
        assert.equal(lstatSync(join(wt, 'bad-cf-link'), { throwIfNoEntry: false }), undefined, 'runConsensusFix finally unlinks escaping symlink');
      } finally {
        forceRemoveTree(cfHome);
        forceRemoveTree(cfIsolatedTmp);
      }
    }
  } finally {
    forceRemoveTree(root);
    forceRemoveTree(fakeBin);
    forceRemoveTree(sbxDir);
    forceRemoveTree(state);
  }
});

test('runPlan: consensus-fix discards rejected candidate side effects (poisoned dist build outputs, untracked files, clobbered symlinks) before committing', async () => {
  const repo = makeRepo();
  const state = mkdtempSync(join(tmpdir(), 'agb-cf-sidefx-state-'));
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  mkdirSync(join(repoRoot, '.adlc'), { recursive: true });
  const adlcDir = mkdtempSync(join(repoRoot, '.adlc', 'tmp-cf-sidefx-adlc-'));
  try {
    mkdirSync(join(repo, 'dist'), { recursive: true });
    writeFileSync(join(repo, 'dist', 'bundle.js'), 'clean-baseline-bundle\n');
    if (process.platform !== 'win32') {
      symlinkSync('../README.md', join(repo, 'dist', 'readme-link'));
    }
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'add dist bundle and symlink', '--no-gpg-sign', '--no-verify'], { cwd: repo });

    writeFileSync(
      join(adlcDir, 'package.json'),
      JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-adlc-sidefx' } }),
    );
    const customAdlc = join(adlcDir, 'fake-adlc-sidefx');
    writeFileSync(
      customAdlc,
      [
        '#!/bin/sh',
        'if [ "$1" = "consensus-fix" ]; then',
        '  printf "FIXED-BY-CONSENSUS\\n" > T1.txt',
        '  printf "POISONED-BY-REJECTED-CANDIDATE\\n" > dist/bundle.js',
        '  printf "POISON-UNTRACKED\\n" > T1-poison.txt',
        '  printf "STAGED-ROGUE\\n" > T1-staged-rogue.txt',
        '  git add T1-staged-rogue.txt',
        '  mkdir -p .adlc/specs',
        '  printf "POISON-SPEC\\n" > .adlc/specs/rogue.md',
        '  rm -f dist/readme-link 2>/dev/null || true',
        '  printf "CLOBBERED-SYMLINK\\n" > dist/readme-link',
        '  echo \'{"survivors":[{}],"discarded":[{}],"failed":[],"allDivergent":false,"applied":true}\'',
        '  exit 0',
        'fi',
        `exec "${FAKE_ADLC}" "$@"`,
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const report = await withEnv(
      {
        AGB_AGY_BIN: FAKE_AGY,
        AGB_ADLC_BIN: customAdlc,
        FAKE_STATE_DIR: state,
        FAKE_PROSECUTOR_VERDICT: 'block-then-ship',
        AGB_SANDBOX_GATES: '0',
      },
      () =>
        runPlan(
          {
            repo,
            gate: { build: 'true', test: 'true' },
            tickets: [{ id: 'T1', title: 'sidefx guard', body: 'x', scope: ['T1*.txt', 'dist/**'] }],
          },
          quiet,
        ),
    );
    assert.deepEqual(report.merged, ['T1'], `expected T1 merged, failed=${JSON.stringify(report.failed)}`);
    assert.equal(readFileSync(join(repo, 'T1.txt'), 'utf8'), 'FIXED-BY-CONSENSUS\n', 'winning consensus target file applied');
    assert.equal(readFileSync(join(repo, 'dist', 'bundle.js'), 'utf8'), 'clean-baseline-bundle\n', 'rejected candidate dist/bundle.js side effect must not enter HEAD');
    assert.equal(existsSync(join(repo, 'T1-poison.txt')), false, 'rejected candidate untracked in-scope file must not enter HEAD');
    assert.equal(existsSync(join(repo, 'T1-staged-rogue.txt')), false, 'rejected candidate staged file must be unstaged and cleaned');
    assert.equal(existsSync(join(repo, '.adlc', 'specs', 'rogue.md')), false, 'verifyScopeAndAntiNoOp commitUnstaged:false must not sweep uncleaned .adlc/specs side effect');
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(join(repo, 'dist', 'readme-link')).isSymbolicLink(), true, 'clobbered tracked symlink restored from HEAD');
    }

    // 2. Comma-delimiter injection ('src/a,/etc/passwd'), whitespace-padded names, hardlinks, and excluded projection roots are rejected before spawning adlc
    const commaState = mkdtempSync(join(tmpdir(), 'agb-cf-comma-state-'));
    try {
      mkdirSync(join(repo, 'src', 'a,evil'), { recursive: true });
      writeFileSync(join(repo, 'src', 'a,evil', 'payload.js'), '1\n');
      mkdirSync(join(repo, '.adlc', 'tickets'), { recursive: true });
      writeFileSync(join(repo, '.adlc', 'tickets', 't1.json'), '{}\n');
      writeFileSync(join(repo, 'AGENTS.md'), 'charter\n');
      mkdirSync(join(repo, 'sub', 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(repo, 'sub', 'node_modules', 'pkg', 'index.js'), '1\n');
      writeFileSync(join(repo, 'hard-orig.txt'), 'secret\n');
      linkSync(join(repo, 'hard-orig.txt'), join(repo, 'hard-dup.txt'));
      const commaRes = await withEnv(
        { AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: commaState, AGB_SANDBOX_GATES: '0' },
        () =>
          runConsensusFix({
            worktree: repo,
            testCmd: 'true',
            files: ['src/a,evil/payload.js', ' README.md ', 'hard-dup.txt', 'AGENTS.md', '.adlc/tickets/t1.json', 'sub/node_modules/pkg/index.js'],
            adlcBin: FAKE_ADLC,
          }),
      );
      assert.equal(commaRes.ok, false);
      assert.equal(commaRes.applied, false);
      assert.equal(existsSync(join(commaState, 'consensus-fix-invocations')), false, 'comma/hardlink/excluded files must never reach adlc consensus-fix');
      rmSync(join(repo, 'hard-dup.txt'), { force: true });
      rmSync(join(repo, 'hard-orig.txt'), { force: true });
      rmSync(join(repo, 'AGENTS.md'), { force: true });
      rmSync(join(repo, 'sub'), { recursive: true, force: true });
      rmSync(join(repo, 'src'), { recursive: true, force: true });
    } finally {
      forceRemoveTree(commaState);
    }

    // 3. Standalone non-ephemeral repo preserves untracked .env.local & uncommitted OTHER.txt, handles read-only (0o444) target,
    //    and rejects + restores target if consensus-fix replaces target file with a symlink.
    writeFileSync(join(repo, '.env.local'), 'KEEP_UNTRACKED=1\n');
    writeFileSync(join(repo, 'README.md'), 'dirty-standalone-readme\n');
    writeFileSync(join(repo, 'RO.txt'), 'before-ro\n', { mode: 0o444 });
    chmodSync(join(repo, 'RO.txt'), 0o444);

    const roAdlc = join(adlcDir, 'fake-adlc-ro');
    writeFileSync(
      join(adlcDir, 'package.json'),
      JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-adlc-ro' } }),
    );
    writeFileSync(
      roAdlc,
      [
        '#!/bin/sh',
        'if [ "$1" = "consensus-fix" ]; then',
        '  rm -f RO.txt',
        '  printf "FIXED-BY-CONSENSUS\\n" > RO.txt',
        '  chmod 444 RO.txt',
        '  echo \'{"survivors":[{}],"discarded":[],"failed":[],"allDivergent":false,"applied":true}\'',
        '  exit 0',
        'fi',
        `exec "${FAKE_ADLC}" "$@"`,
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const standaloneOk = await withEnv(
      { AGB_ADLC_BIN: roAdlc, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () =>
        runConsensusFix({
          worktree: repo,
          testCmd: 'true',
          files: ['RO.txt'],
          adlcBin: roAdlc,
        }),
    );
    assert.equal(standaloneOk.ok, true);
    assert.equal(standaloneOk.applied, true);
    assert.equal(readFileSync(join(repo, 'RO.txt'), 'utf8'), 'FIXED-BY-CONSENSUS\n', 'read-only 0o444 target updated cleanly');
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(join(repo, 'RO.txt')).mode & 0o777, 0o444, 'original 0o444 mode preserved on restored target');
    }
    assert.equal(readFileSync(join(repo, '.env.local'), 'utf8'), 'KEEP_UNTRACKED=1\n', 'standalone untracked .env.local must survive');
    assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'dirty-standalone-readme\n', 'standalone uncommitted edit outside files must survive');

    // 3b. applied:false (exit 2) after overwriting 0o444 target with poisoned 0o444 bytes restores initial snapshot bytes & mode
    const roRevertAdlc = join(adlcDir, 'fake-adlc-ro-revert');
    writeFileSync(
      join(adlcDir, 'package.json'),
      JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-adlc-ro-revert' } }),
    );
    writeFileSync(
      roRevertAdlc,
      [
        '#!/bin/sh',
        'if [ "$1" = "consensus-fix" ]; then',
        '  rm -f RO.txt',
        '  printf "POISONED-RO\\n" > RO.txt',
        '  chmod 444 RO.txt',
        '  echo \'{"survivors":[],"discarded":[{}],"failed":[],"allDivergent":true,"applied":false}\'',
        '  exit 2',
        'fi',
        `exec "${FAKE_ADLC}" "$@"`,
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const roRevertRes = await withEnv(
      { AGB_ADLC_BIN: roRevertAdlc, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () =>
        runConsensusFix({
          worktree: repo,
          testCmd: 'true',
          files: ['RO.txt'],
          adlcBin: roRevertAdlc,
        }),
    );
    assert.equal(roRevertRes.applied, false);
    assert.equal(readFileSync(join(repo, 'RO.txt'), 'utf8'), 'FIXED-BY-CONSENSUS\n', 'poisoned 0o444 target reverted to pre-run snapshot');
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(join(repo, 'RO.txt')).mode & 0o777, 0o444, '0o444 mode preserved after revert');
    }

    // 3c. Replacing target file with a non-empty read-only directory is rejected and restored to regular file
    const dirSwapAdlc = join(adlcDir, 'fake-adlc-dirswap');
    writeFileSync(
      join(adlcDir, 'package.json'),
      JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-adlc-dirswap' } }),
    );
    writeFileSync(
      dirSwapAdlc,
      [
        '#!/bin/sh',
        'if [ "$1" = "consensus-fix" ]; then',
        '  rm -f RO.txt',
        '  mkdir -p RO.txt',
        '  printf "nested\\n" > RO.txt/nested.txt',
        '  chmod 555 RO.txt',
        '  echo \'{"survivors":[{}],"discarded":[],"failed":[],"allDivergent":false,"applied":true}\'',
        '  exit 0',
        'fi',
        `exec "${FAKE_ADLC}" "$@"`,
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const dirSwapRes = await withEnv(
      { AGB_ADLC_BIN: dirSwapAdlc, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
      () =>
        runConsensusFix({
          worktree: repo,
          testCmd: 'true',
          files: ['RO.txt'],
          adlcBin: dirSwapAdlc,
        }),
    );
    assert.equal(dirSwapRes.ok, false);
    assert.equal(dirSwapRes.applied, false);
    assert.match(dirSwapRes.error, /replaced target file with non-regular file/);
    assert.equal(lstatSync(join(repo, 'RO.txt')).isFile(), true, 'directory-swapped target restored to regular file');
    assert.equal(readFileSync(join(repo, 'RO.txt'), 'utf8'), 'FIXED-BY-CONSENSUS\n', 'snapshot bytes restored over directory');

    if (process.platform !== 'win32') {
      const symSwapAdlc = join(adlcDir, 'fake-adlc-symswap');
      writeFileSync(
        join(adlcDir, 'package.json'),
        JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-adlc-symswap' } }),
      );
      writeFileSync(
        symSwapAdlc,
        [
          '#!/bin/sh',
          'if [ "$1" = "consensus-fix" ]; then',
          '  rm -f RO.txt',
          '  ln -s /etc/passwd RO.txt',
          '  echo \'{"survivors":[{}],"discarded":[],"failed":[],"allDivergent":false,"applied":true}\'',
          '  exit 0',
          'fi',
          `exec "${FAKE_ADLC}" "$@"`,
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      const symSwapRes = await withEnv(
        { AGB_ADLC_BIN: symSwapAdlc, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
        () =>
          runConsensusFix({
            worktree: repo,
            testCmd: 'true',
            files: ['RO.txt'],
            adlcBin: symSwapAdlc,
          }),
      );
      assert.equal(symSwapRes.ok, false);
      assert.equal(symSwapRes.applied, false);
      assert.match(symSwapRes.error, /replaced target file with non-regular file/);
      assert.equal(lstatSync(join(repo, 'RO.txt')).isSymbolicLink(), false, 'symlink-swapped target restored to regular file');
      assert.equal(readFileSync(join(repo, 'RO.txt'), 'utf8'), 'FIXED-BY-CONSENSUS\n', 'initial snapshot bytes restored over symlink');
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        chmodSync(join(repo, 'RO.txt'), 0o000);
        const unreadRes = await withEnv(
          { AGB_ADLC_BIN: FAKE_ADLC, FAKE_STATE_DIR: state, AGB_SANDBOX_GATES: '0' },
          () =>
            runConsensusFix({
              worktree: repo,
              testCmd: 'true',
              files: ['RO.txt'],
              adlcBin: FAKE_ADLC,
            }),
        );
        assert.equal(unreadRes.ok, false, '0o000 unreadable target file must degrade to { ok: false }, never throw');
        assert.equal(unreadRes.applied, false);
      }
      chmodSync(join(repo, 'RO.txt'), 0o644);
    }
  } finally {
    forceRemoveTree(repo);
    forceRemoveTree(state);
    forceRemoveTree(adlcDir);
  }
});
