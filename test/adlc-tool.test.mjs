import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSensitiveGateEnvKey, runAdlcTool, scrubDeterministicAdlcEnv, scrubLlmAdlcEnv } from '../lib/adlc-tool.mjs';
import { applyModelRouterTiers } from '../lib/plan.mjs';
import { applyMergeForecast } from '../lib/preflight.mjs';
import { runHollowTest } from '../lib/prosecute.mjs';
import { reviewCalibration } from '../lib/review.mjs';
import { checkFlailDetector } from '../lib/scheduler.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function withFakeAdlc(scriptBody, fn) {
  let tmpDir;
  try {
    mkdirSync(join(REPO_ROOT, '.adlc'), { recursive: true });
    tmpDir = mkdtempSync(join(REPO_ROOT, '.adlc', 'tmp-adlc-tool-test-'));
  } catch (err) {
    if (err?.code !== 'EROFS' && err?.code !== 'EACCES') throw err;
    tmpDir = mkdtempSync(join(REPO_ROOT, 'test', '.tmp-adlc-tool-test-'));
  }
  const pkgJsonPath = join(tmpDir, 'package.json');
  writeFileSync(pkgJsonPath, JSON.stringify({
    name: '@adlc/cli',
    version: '1.13.0',
    bin: { adlc: './fake.sh' },
  }));

  const fakeScript = join(tmpDir, 'fake.sh');
  writeFileSync(fakeScript, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });

  const prevCustom = process.env.AGB_ALLOW_CUSTOM_ADLC_CLI;
  const prevBin = process.env.AGB_ADLC_BIN;
  process.env.AGB_ALLOW_CUSTOM_ADLC_CLI = '1';
  process.env.AGB_ADLC_BIN = fakeScript;

  return Promise.resolve()
    .then(() => fn({ adlcBin: fakeScript, tmpDir }))
    .finally(() => {
      if (prevCustom === undefined) delete process.env.AGB_ALLOW_CUSTOM_ADLC_CLI;
      else process.env.AGB_ALLOW_CUSTOM_ADLC_CLI = prevCustom;
      if (prevBin === undefined) delete process.env.AGB_ADLC_BIN;
      else process.env.AGB_ADLC_BIN = prevBin;
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    });
}

test('runAdlcTool: exit 0 valid JSON returns ok: true, exitCode: 0, parsed, stdout', async () => {
  await withFakeAdlc(`
    console.log(JSON.stringify({ verdict: 'ship', findings: [] }));
    process.exit(0);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'my-tool',
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.parsed, { verdict: 'ship', findings: [] });
    assert.match(res.stdout, /"verdict":"ship"/);
  });
});

test('runAdlcTool: exit 2 gate-fail with valid JSON on err.stdout recovers parsed payload', async () => {
  await withFakeAdlc(`
    console.log(JSON.stringify({ verdict: 'flail', signals: [{ type: 'repeated-error' }] }));
    process.exit(2);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'flail-detector',
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 2);
    assert.deepEqual(res.parsed, { verdict: 'flail', signals: [{ type: 'repeated-error' }] });
    assert.match(res.stdout, /"verdict":"flail"/);
  });
});

test('runAdlcTool: non-zero exit with arbitrary exitCode and valid JSON on err.stdout preserves exitCode', async () => {
  await withFakeAdlc(`
    console.log(JSON.stringify({ code: 'custom' }));
    process.exit(5);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'custom-tool',
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 5);
    assert.deepEqual(res.parsed, { code: 'custom' });
  });
});

test('runAdlcTool: exit 1 operational error with no stdout returns ok: false, unparseable: false', async () => {
  await withFakeAdlc(`
    console.error('fatal error: cannot connect to backend');
    process.exit(1);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'flail-detector',
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.unparseable, false);
    assert.equal(res.stdout, '');
    assert.match(res.error, /Command failed/);
  });
});

test('runAdlcTool: exit 0 with malformed JSON returns ok: false, exitCode: 0, unparseable: true', async () => {
  await withFakeAdlc(`
    console.log('not valid json {broken');
    process.exit(0);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'model-router',
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 0);
    assert.equal(res.unparseable, true);
    assert.equal(res.stdout, 'not valid json {broken\n');
    assert.match(res.error, /^unparseable model-router output: /);
  });
});

test('runAdlcTool: exit 0 with empty stdout returns ok: false, exitCode: 0, unparseable: true', async () => {
  await withFakeAdlc(`
    // empty output
    process.exit(0);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'empty-tool',
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 0);
    assert.equal(res.unparseable, true);
    assert.equal(res.stdout, '');
    assert.match(res.error, /^unparseable empty-tool output: /);
  });
});

test('runAdlcTool: exit 2 with malformed JSON on err.stdout returns ok: false, exitCode: 2, unparseable: true', async () => {
  await withFakeAdlc(`
    console.log('malformed gate-failure stdout');
    process.exit(2);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'consensus-fix',
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 2);
    assert.equal(res.unparseable, true);
    assert.equal(res.stdout, 'malformed gate-failure stdout\n');
    assert.match(res.error, /Command failed/);
  });
});

test('runAdlcTool: missing binary / ENOENT degradation returns ok: false', async () => {
  const res = await runAdlcTool({
    tool: 'model-router',
    adlcBin: '/nonexistent/fake-adlc-bin',
    cwd: REPO_ROOT,
  });
  assert.equal(res.ok, false);
  assert.equal(res.unparseable, false);
  assert.equal(res.stdout, '');
  assert.ok(res.error);
});

test('runAdlcTool: passes [tool, ...args], cwd, and repo verbatim to the child process', async () => {
  await withFakeAdlc(`
    const args = process.argv.slice(2);
    console.log(JSON.stringify({ cwd: process.cwd(), args }));
    process.exit(0);
  `, async ({ adlcBin, tmpDir }) => {
    const res = await runAdlcTool({
      tool: 'test-tool',
      args: ['--first', '1', '--second'],
      cwd: tmpDir,
      repo: REPO_ROOT,
      adlcBin,
    });
    assert.equal(res.ok, true);
    assert.equal(res.parsed.cwd, tmpDir);
    assert.deepEqual(res.parsed.args, ['test-tool', '--first', '1', '--second']);
  });
});

test('runAdlcTool: timeout kill does NOT recover valid JSON written to stdout before timeout', async () => {
  await withFakeAdlc(`
    console.log(JSON.stringify({ violations: [] }));
    setTimeout(() => {}, 250);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'slow-tool',
      timeoutMs: 60,
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, false);
    assert.ok(res.error);
  });
});

test('runAdlcTool: maxBuffer error does NOT recover valid JSON written to stdout', async () => {
  await withFakeAdlc(`
    console.log(JSON.stringify({ data: 'x'.repeat(1024) }));
    process.exit(0);
  `, async ({ adlcBin }) => {
    const res = await runAdlcTool({
      tool: 'huge-tool',
      maxBuffer: 128,
      adlcBin,
      cwd: REPO_ROOT,
    });
    assert.equal(res.ok, false);
    assert.ok(res.error);
  });
});

test('runAdlcTool: calling without arguments defaults safely without throwing', async () => {
  const res = await runAdlcTool();
  assert.equal(res.ok, false);
  assert.ok(res.error);
});

test('runAdlcTool: non-object JSON (null, array, primitive) degrades as unparseable on exit 0 and exit 2', async () => {
  await withFakeAdlc(`
    const mode = process.argv[3];
    if (mode === 'null-0') { console.log('null'); process.exit(0); }
    if (mode === 'arr-0') { console.log('[]'); process.exit(0); }
    if (mode === 'null-2') { console.log('null'); process.exit(2); }
    if (mode === 'arr-2') { console.log('[1,2]'); process.exit(2); }
  `, async ({ adlcBin }) => {
    for (const mode of ['null-0', 'arr-0']) {
      const res = await runAdlcTool({ tool: 'test-tool', args: [mode], adlcBin, cwd: REPO_ROOT });
      assert.equal(res.ok, false);
      assert.equal(res.unparseable, true);
      assert.match(res.error, /^unparseable test-tool output: expected JSON object/);
    }
    for (const mode of ['null-2', 'arr-2']) {
      const res = await runAdlcTool({ tool: 'test-tool', args: [mode], adlcBin, cwd: REPO_ROOT });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 2);
      assert.equal(res.unparseable, true);
    }
  });
});

test('refactored call sites forward exact expected CLI arguments including --json', async () => {
  await withFakeAdlc(`
    const args = process.argv.slice(2);
    if (!args.includes('--json')) {
      console.error('missing --json in args: ' + JSON.stringify(args));
      process.exit(1);
    }
    const tool = args[0];
    if (tool === 'model-router') {
      if (args[1] !== '--tickets' || args[2] !== '/tmp/t.json' || args[3] !== '--json') process.exit(1);
      console.log(JSON.stringify({ assignments: [], p3Findings: [] }));
    } else if (tool === 'merge-forecast') {
      if (args[1] !== '--tickets' || args[2] !== '/tmp/t.json' || args[3] !== '--json' || args[4] !== '--graph-coupling') process.exit(1);
      console.log(JSON.stringify({ recommendedWidth: 2 }));
    } else if (tool === 'hollow-test') {
      if (args[1] !== '--test-cmd' || args[2] !== 'npm test' || args[3] !== '--base' || args[4] !== 'origin/custom-base' || args[5] !== '--test-glob' || args[6] !== 'dist/**' || args[7] !== '--json') process.exit(1);
      console.log(JSON.stringify({ summary: { total: 3, killed: 3 }, mutants: [] }));
    } else if (tool === 'review-calibration') {
      if (args[1] !== '--review-cmd' || args[2] !== 'echo ship' || args[3] !== '--json') process.exit(1);
      console.log(JSON.stringify({ recall: 1 }));
    } else if (tool === 'flail-detector') {
      if (args[2] !== '--json') process.exit(1);
      console.log(JSON.stringify({ verdict: 'clean', signals: [] }));
    }
    process.exit(0);
  `, async ({ adlcBin, tmpDir }) => {
    const mr = await applyModelRouterTiers({ repo: REPO_ROOT, tickets: [] }, '/tmp/t.json', { adlcBin });
    assert.equal(mr.ok, true);

    const mf = await applyMergeForecast({ repo: REPO_ROOT, tickets: [] }, '/tmp/t.json', { adlcBin, repo: REPO_ROOT });
    assert.equal(mf.ok, true);
    assert.equal(mf.recommendedWidth, 2);

    const prevSandbox = process.env.AGB_SANDBOX_GATES;
    process.env.AGB_SANDBOX_GATES = '0';
    const htWt = join(tmpDir, 'ht-wt');
    mkdirSync(htWt, { recursive: true });
    try {
      const ht = await runHollowTest({ worktree: htWt, testCmd: 'npm test', base: 'origin/custom-base', adlcBin });
      assert.equal(ht.ok, true);
      assert.equal(ht.total, 3);
    } finally {
      if (prevSandbox === undefined) delete process.env.AGB_SANDBOX_GATES;
      else process.env.AGB_SANDBOX_GATES = prevSandbox;
    }

    const rc = await reviewCalibration({ repo: REPO_ROOT, reviewCmd: 'echo ship', adlcBin });
    assert.equal(rc.ok, true);

    const logFile = join(tmpDir, 'builder.log');
    writeFileSync(logFile, 'sample log');
    const fd = await checkFlailDetector({ logFile, scope: ['lib/**'], adlcBin, cwd: REPO_ROOT });
    assert.equal(fd.detected, false);
    assert.equal(fd.error, undefined);
  });
});

test('runAdlcTool: forwards wrapCommand to execFileAuthenticatedAdlc', async () => {
  await withFakeAdlc(`
    console.log(JSON.stringify({ wrapped: process.env.TEST_WRAPPED === '1', args: process.argv.slice(2) }));
    process.exit(0);
  `, async ({ adlcBin }) => {
    let calledWith = null;
    const res = await runAdlcTool({
      tool: 'hollow-test',
      args: ['--json'],
      cwd: REPO_ROOT,
      adlcBin,
      wrapCommand: (cmd) => {
        calledWith = cmd;
        return {
          ...cmd,
          options: { ...cmd.options, env: { ...process.env, TEST_WRAPPED: '1' } },
        };
      },
    });
    assert.ok(calledWith, 'wrapCommand must be invoked');
    assert.equal(res.ok, true);
    assert.equal(res.parsed.wrapped, true);
    assert.deepEqual(res.parsed.args, ['hollow-test', '--json']);
  });
});

test('runAdlcTool & scrubDeterministicAdlcEnv / scrubLlmAdlcEnv: strips host/admin/signing secrets while scoping LLM keys to consensus-fix', async () => {
  const sampleEnv = {
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'sk-secret',
    GITHUB_TOKEN: 'ghp-secret',
    AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    ADLC_ADMIN_KEY: 'admin-hmac',
    ADLC_MANIFEST_KEY: 'manifest-hmac',
    DATABASE_URL: 'postgres://u:p@host/db',
    LD_PRELOAD: '/tmp/evil.so',
    CUSTOM_SERVICE_PASSWORD: 'pw',
    AGB_HOLDOUT_DIR: '/tmp/sealed-holdout-store',
    AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
    AGB_CUSTOM_FLAG: 'keep',
  };
  assert.equal(isSensitiveGateEnvKey(''), false);
  assert.equal(isSensitiveGateEnvKey(null), false);
  assert.equal(isSensitiveGateEnvKey(undefined), false);
  assert.equal(isSensitiveGateEnvKey('PATH'), false);
  assert.equal(isSensitiveGateEnvKey('AGB_ALLOW_CUSTOM_ADLC_CLI'), false);
  assert.equal(isSensitiveGateEnvKey('ADLC_P4_ENFORCEMENT'), false);
  assert.equal(isSensitiveGateEnvKey('ADLC_ADMIN_KEY'), true);
  assert.equal(isSensitiveGateEnvKey('ADLC_MANIFEST_KEY'), true);
  assert.equal(isSensitiveGateEnvKey('AGB_HOLDOUT_DIR'), true);

  const scrubbed = scrubDeterministicAdlcEnv(sampleEnv);
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.AGB_ALLOW_CUSTOM_ADLC_CLI, '1');
  assert.equal(scrubbed.AGB_CUSTOM_FLAG, 'keep');
  assert.equal(scrubbed.GIT_NO_REPLACE_OBJECTS, 'yes');
  for (const k of [
    'OPENAI_API_KEY', 'GITHUB_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
    'ADLC_ADMIN_KEY', 'ADLC_MANIFEST_KEY', 'DATABASE_URL', 'LD_PRELOAD', 'CUSTOM_SERVICE_PASSWORD',
    'AGB_HOLDOUT_DIR',
  ]) {
    assert.equal(scrubbed[k], undefined, `${k} must be scrubbed from 0-LLM ADLC env`);
  }

  const llmScrubbed = scrubLlmAdlcEnv(sampleEnv);
  assert.equal(llmScrubbed.OPENAI_API_KEY, 'sk-secret');
  assert.equal(llmScrubbed.ADLC_ADMIN_KEY, undefined, 'consensus-fix must never inherit ADLC_ADMIN_KEY');
  assert.equal(llmScrubbed.ADLC_MANIFEST_KEY, undefined, 'consensus-fix must never inherit ADLC_MANIFEST_KEY');
  assert.equal(llmScrubbed.GITHUB_TOKEN, undefined, 'consensus-fix must never inherit GITHUB_TOKEN');
  assert.equal(llmScrubbed.AGB_HOLDOUT_DIR, undefined, 'consensus-fix must never inherit AGB_HOLDOUT_DIR');

  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevAdmin = process.env.ADLC_ADMIN_KEY;
  process.env.OPENAI_API_KEY = 'sk-live-secret';
  process.env.ADLC_ADMIN_KEY = 'admin-live-secret';
  try {
    await withFakeAdlc(`
      console.log(JSON.stringify({
        hasOpenAi: Boolean(process.env.OPENAI_API_KEY),
        hasAdminKey: Boolean(process.env.ADLC_ADMIN_KEY),
        customSafe: process.env.CUSTOM_SAFE_FLAG ?? null,
        noReplace: process.env.GIT_NO_REPLACE_OBJECTS,
      }));
      process.exit(0);
    `, async ({ adlcBin }) => {
      const ht = await runAdlcTool({ tool: 'hollow-test', adlcBin, cwd: REPO_ROOT });
      assert.equal(ht.ok, true);
      assert.equal(ht.parsed.hasOpenAi, false, 'hollow-test must not inherit OPENAI_API_KEY');
      assert.equal(ht.parsed.hasAdminKey, false, 'hollow-test must not inherit ADLC_ADMIN_KEY');
      assert.equal(ht.parsed.noReplace, 'yes');

      const cf = await runAdlcTool({ tool: 'consensus-fix', adlcBin, cwd: REPO_ROOT });
      assert.equal(cf.ok, true);
      assert.equal(cf.parsed.hasOpenAi, true, 'consensus-fix preserves LLM API keys');
      assert.equal(cf.parsed.hasAdminKey, false, 'consensus-fix scrubs ADLC_ADMIN_KEY');
      assert.equal(cf.parsed.noReplace, 'yes');

      // Verify opts.env (partial override + env: null) across both deterministic and LLM branches
      delete process.env.OPENAI_API_KEY;
      const cfOptsEnv = await runAdlcTool({
        tool: 'consensus-fix',
        adlcBin,
        cwd: REPO_ROOT,
        env: {
          OPENAI_API_KEY: 'sk-from-opts-env',
          ADLC_ADMIN_KEY: 'admin-from-opts-env',
          CUSTOM_SAFE_FLAG: 'llm-opts-ok',
        },
      });
      assert.equal(cfOptsEnv.ok, true);
      assert.equal(cfOptsEnv.parsed.hasOpenAi, true, 'consensus-fix must read OPENAI_API_KEY from opts.env');
      assert.equal(cfOptsEnv.parsed.hasAdminKey, false, 'consensus-fix must scrub ADLC_ADMIN_KEY from opts.env');
      assert.equal(cfOptsEnv.parsed.customSafe, 'llm-opts-ok');

      const htOptsEnv = await runAdlcTool({
        tool: 'hollow-test',
        adlcBin,
        cwd: REPO_ROOT,
        env: {
          OPENAI_API_KEY: 'sk-from-opts-env',
          ADLC_ADMIN_KEY: 'admin-from-opts-env',
          CUSTOM_SAFE_FLAG: 'det-opts-ok',
        },
      });
      assert.equal(htOptsEnv.ok, true);
      assert.equal(htOptsEnv.parsed.hasOpenAi, false, 'deterministic branch must scrub OPENAI_API_KEY from opts.env');
      assert.equal(htOptsEnv.parsed.hasAdminKey, false);
      assert.equal(htOptsEnv.parsed.customSafe, 'det-opts-ok');

      const nullEnvRes = await runAdlcTool({ tool: 'hollow-test', adlcBin, cwd: REPO_ROOT, env: null });
      assert.equal(nullEnvRes.ok, true);
      assert.equal(nullEnvRes.parsed.noReplace, 'yes');
    });
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevAdmin === undefined) delete process.env.ADLC_ADMIN_KEY;
    else process.env.ADLC_ADMIN_KEY = prevAdmin;
  }
});
