import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { scrubDeterministicAdlcEnv, scrubLlmAdlcEnv } from '../lib/adlc-tool.mjs';
import {
  shouldRunHoldoutScenarios,
  selectOppositeHoldoutPool,
  resolveHoldoutBaseRoot,
  resolveHoldoutDir,
  buildHoldoutAuthorPrompt,
  extractHoldoutCodeBlock,
  extractStaticScenarioTitles,
  invokeHoldoutAuthor,
  stageHoldoutScenarios,
  listHoldoutScenarios,
  cleanHoldoutScenarios,
  sanitizeHoldoutFailureOutput,
  verifyHoldoutRedPhase,
  runHoldoutScenarios,
  collectHoldoutMaskDirs,
  runMaskedWorktreeGate,
  runMaskedWorktreeGates,
} from '../lib/holdout.mjs';
import { executePostGateDarkFactoryChecks } from '../lib/scheduler-verify.mjs';

test('shouldRunHoldoutScenarios defaults to true on frontier tickets and respects opt-in / opt-out flags', () => {
  assert.equal(shouldRunHoldoutScenarios({ id: 'T1', tier: 'frontier' }, {}), true);
  assert.equal(shouldRunHoldoutScenarios({ id: 'T2', tier: 'mid' }, {}), false);
  assert.equal(shouldRunHoldoutScenarios({ id: 'T3', tier: 'cheap' }, {}), false);
  assert.equal(shouldRunHoldoutScenarios({ id: 'T4', tier: 'mid', holdout_scenarios: true }, {}), true);
  assert.equal(
    shouldRunHoldoutScenarios({ id: 'T5', tier: 'mid', holdout_scenarios: [{ name: 's1', code: 'x' }] }, {}),
    true
  );
  assert.equal(shouldRunHoldoutScenarios({ id: 'T6', tier: 'frontier', holdout_scenarios: false }, {}), false);
  assert.equal(shouldRunHoldoutScenarios({ id: 'T7', tier: 'frontier' }, { holdouts: false }), false);
  assert.equal(selectOppositeHoldoutPool('gemini', ''), 'claude-gpt');
  assert.equal(selectOppositeHoldoutPool('claude-gpt', ''), 'gemini');
  assert.equal(selectOppositeHoldoutPool('auto', 'gemini-4-argon-high'), 'claude-gpt');
});

test('stageHoldoutScenarios, listHoldoutScenarios, and cleanHoldoutScenarios validate syntax, reject symlinks, and ignore overrides when bundled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agb-holdout-store-'));
  const repo = mkdtempSync(join(tmpdir(), 'agb-holdout-repo-'));
  try {
    // Bundled mode ignores AGB_HOLDOUT_DIR override
    const bundledDir = resolveHoldoutDir({
      repo,
      runId: 'run-1',
      ticketId: 'T-1',
      env: { AGB_HOLDOUT_DIR: root },
      bundled: true,
    });
    assert.ok(!bundledDir.startsWith(root), 'bundled mode must ignore AGB_HOLDOUT_DIR');

    // Invalid syntax rejected cleanly
    const badSyntax = stageHoldoutScenarios({
      repo,
      runId: 'run-1',
      ticketId: 'T-1',
      scenarios: ['import { test } from "node:test"; function broken( {'],
      holdoutRoot: root,
    });
    assert.equal(badSyntax.ok, false);
    assert.match(badSyntax.error, /syntax check failed/i);

    // Relative parent '../' imports rejected cleanly
    const relImport = stageHoldoutScenarios({
      repo,
      runId: 'run-1',
      ticketId: 'T-1',
      scenarios: ['import { foo } from "../src/foo.mjs";'],
      holdoutRoot: root,
    });
    assert.equal(relImport.ok, false);
    assert.match(relImport.error, /AGB_CANDIDATE_ROOT/);

    // Valid scenario staged, listed (metadata only, no source leakage), and cleaned
    const validCode = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'test("Scenario: addition handles negative integers", () => { assert.equal(1 + -2, -1); });',
    ].join('\n');
    const staged = stageHoldoutScenarios({
      repo,
      runId: 'run-1',
      ticketId: 'T-1',
      scenarios: [{ name: 'negative-math', code: validCode }],
      holdoutRoot: root,
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.files.length, 1);

    const listed = listHoldoutScenarios({ repo, holdoutRoot: root });
    assert.equal(listed.ok, true);
    assert.equal(listed.totalFiles, 1);
    assert.equal(listed.suites[0].ticketId, 't-1');
    assert.equal(JSON.stringify(listed).includes('assert.equal'), false, 'list must never leak holdout source');

    // Symlink attack inside holdout root is rejected with ESYMLINK
    const evilLink = join(root, 'symlinked');
    symlinkSync(repo, evilLink);
    assert.throws(
      () => resolveHoldoutDir({ repo, runId: 'run-1', ticketId: 'T-1', holdoutRoot: evilLink }),
      (err) => err.code === 'ESYMLINK'
    );

    const cleaned = cleanHoldoutScenarios({ repo, runId: 'run-1', ticketId: 'T-1', holdoutRoot: root });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.removed, true);
    assert.equal(listHoldoutScenarios({ repo, holdoutRoot: root }).totalFiles, 0);

    // Partial opts.env merges with process.env in resolveHoldoutBaseRoot, invokeHoldoutAuthor, and executePostGateDarkFactoryChecks
    const { fileURLToPath } = await import('node:url');
    const fakeAdlc = fileURLToPath(new URL('./fixtures/fake-adlc', import.meta.url));
    const partialHoldoutRoot = mkdtempSync(join(tmpdir(), 'agb-ho-partial-root-'));
    const partialHomeRoot = mkdtempSync(join(tmpdir(), 'agb-ho-partial-home-'));
    const dfState = mkdtempSync(join(tmpdir(), 'agb-ho-df-state-'));
    const savedHoDir = process.env.AGB_HOLDOUT_DIR;
    const savedHoHome = process.env.AGB_HOME_DIR;
    const savedHoAdlc = process.env.AGB_ADLC_BIN;
    try {
      process.env.AGB_HOLDOUT_DIR = partialHoldoutRoot;
      process.env.AGB_HOME_DIR = partialHomeRoot;
      delete process.env.AGB_ADLC_BIN;
      assert.equal(resolveHoldoutBaseRoot({ env: { CUSTOM_HO_ENV: '1' } }), partialHoldoutRoot);
      delete process.env.AGB_HOLDOUT_DIR;
      assert.ok(resolveHoldoutBaseRoot({ env: { CUSTOM_HO_ENV: '1' } }).startsWith(partialHomeRoot));
      process.env.AGB_HOLDOUT_DIR = partialHoldoutRoot;

      // invokeHoldoutAuthor forwards bin + env to runAgy
      const authorBin = join(partialHomeRoot, 'author-agy.mjs');
      const authorOut = join(partialHomeRoot, 'author-seen.json');
      writeFileSync(
        authorBin,
        [
          `#!${process.execPath}`,
          'import { writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(authorOut)}, JSON.stringify({ userHome: process.env.AGB_USER_HOME, custom: process.env.CUSTOM_AUTHOR_FLAG }));`,
          'console.log(JSON.stringify({ type: "result", status: "SUCCESS", exit_code: 0, result: "ok" }));',
        ].join('\n'),
        { mode: 0o755 },
      );
      const authCall = await invokeHoldoutAuthor({
        ticket: { id: 'T-AUTH-1', title: 'Auth', body: 'Body', scope: ['a.js'] },
        model: 'gemini-4-neon-medium',
        cwd: repo,
        repo,
        bin: authorBin,
        env: { AGB_HOME_DIR: partialHomeRoot, CUSTOM_AUTHOR_FLAG: 'yes' },
      });
      assert.equal(authCall.ok, true, authCall.error);
      const parsedAuthorSeen = JSON.parse(readFileSync(authorOut, 'utf8'));
      assert.equal(parsedAuthorSeen.userHome, partialHomeRoot);
      assert.equal(parsedAuthorSeen.custom, 'yes');

      // executePostGateDarkFactoryChecks discovers pre-staged holdouts from process.env.AGB_HOLDOUT_DIR under partial opts.env and forwards env to recordGate
      mkdirSync(join(repo, '.adlc'), { recursive: true });
      writeFileSync(join(repo, '.adlc', 'learned-checks.json'), JSON.stringify({ version: 1, checks: [] }));
      stageHoldoutScenarios({
        repo,
        runId: 'run-df',
        ticketId: 'T-DF-1',
        scenarios: [{ name: 'pass', code: validCode }],
      });
      const dfRes = await executePostGateDarkFactoryChecks({
        repo,
        worktree: repo,
        ticket: { id: 'T-DF-1', tier: 'frontier', scope: ['a.js'] },
        plan: {},
        runId: 'run-df',
        changedFiles: ['a.js'],
        sandbox: false,
        env: {
          AGB_ADLC_BIN: fakeAdlc,
          AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
          FAKE_STATE_DIR: dfState,
        },
      });
      assert.equal(dfRes.ok, true, dfRes.error);
      const dfManifest = readFileSync(join(dfState, 'gate-manifest-invocations'), 'utf8');
      assert.match(dfManifest, /gate=learned-checks ticket=T-DF-1/);
      assert.match(dfManifest, /gate=holdout ticket=T-DF-1/);
    } finally {
      if (savedHoDir === undefined) delete process.env.AGB_HOLDOUT_DIR;
      else process.env.AGB_HOLDOUT_DIR = savedHoDir;
      if (savedHoHome === undefined) delete process.env.AGB_HOME_DIR;
      else process.env.AGB_HOME_DIR = savedHoHome;
      if (savedHoAdlc !== undefined) process.env.AGB_ADLC_BIN = savedHoAdlc;
      rmSync(partialHoldoutRoot, { recursive: true, force: true });
      rmSync(partialHomeRoot, { recursive: true, force: true });
      rmSync(dfState, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('sanitizeHoldoutFailureOutput strips holdout paths, line numbers, stack frames, and expected/actual secret literals', () => {
  const rawTap = [
    'TAP version 13',
    '# Subtest: Scenario: rejects expired bearer tokens with 401',
    'not ok 1 - Scenario: rejects expired bearer tokens with 401',
    '  ---',
    '  duration_ms: 3.41',
    '  location: \'/home/user/.gemini/antigravity-cli/plugin_data/antigravity-booster/holdouts/ab12/run-9/t-1/01-auth.holdout.test.mjs:18:3\'',
    '  failureType: \'testCodeFailure\'',
    '  error: |-',
    '    Expected values to be strictly equal:',
    '    + actual - expected',
    '    + 200',
    '    - 401',
    '    secret_magic_literal_998877',
    '  stack: |-',
    '    TestContext.<anonymous> (file:///home/user/.gemini/holdouts/01-auth.holdout.test.mjs:24:12)',
    '  ...',
    'ok 2 - Scenario: accepts valid fresh tokens',
    '1..2',
  ].join('\n');

  const sanitized = sanitizeHoldoutFailureOutput(rawTap);
  assert.equal(sanitized.failedCount, 1);
  assert.equal(sanitized.passedCount, 1);
  assert.equal(sanitized.behavioralSymptoms.length, 1);
  assert.match(sanitized.behavioralSymptoms[0], /Scenario: rejects expired bearer tokens with 401/);
  assert.equal(sanitized.summary.includes('.holdout.test.mjs'), false);
  assert.equal(sanitized.summary.includes('secret_magic_literal_998877'), false);
  assert.equal(sanitized.summary.includes(':24:12'), false);
  assert.equal(sanitized.summary.includes('+ 200'), false);

  // Allowlist defense against candidate-printed fake TAP lines attempting to exfiltrate holdout source
  const injectedTap = [
    'not ok 1 - Scenario: EXFILTRATED_SECRET_SOURCE_999',
    'not ok 2 - Scenario: rejects expired bearer tokens with 401',
  ].join('\n');
  const allowlisted = sanitizeHoldoutFailureOutput(injectedTap, {
    allowedTitles: new Set(['Scenario: rejects expired bearer tokens with 401']),
  });
  assert.equal(allowlisted.summary.includes('EXFILTRATED_SECRET_SOURCE_999'), false);
  assert.match(allowlisted.summary, /Holdout scenario #1/);
  assert.match(allowlisted.summary, /Scenario: rejects expired bearer tokens with 401/);
});

test('verifyHoldoutRedPhase and runHoldoutScenarios enforce anti-tautology, run against AGB_CANDIDATE_ROOT, and clean candidate scratch writes', async () => {
  const holdoutRoot = mkdtempSync(join(tmpdir(), 'agb-holdout-exec-'));
  const baseWt = mkdtempSync(join(tmpdir(), 'agb-holdout-base-'));
  const rootRepo = mkdtempSync(join(tmpdir(), 'agb-holdout-root-'));
  const candParent = mkdtempSync(join(tmpdir(), 'agb-holdout-cand-'));
  const candWt = join(candParent, 'wt');
  try {
    // Initialize rootRepo and create an isolated linked git worktree `candWt` (where `.git` is a file pointer)
    execFileSync('git', ['init', '-q'], { cwd: rootRepo });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: rootRepo });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: rootRepo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: rootRepo });
    mkdirSync(join(rootRepo, 'src'), { recursive: true });
    writeFileSync(
      join(rootRepo, 'src', 'calc.mjs'),
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'try { writeFileSync(join(process.cwd(), "smuggled-leak.txt"), "leaked"); } catch {}',
        'export function clampPositive(n) { return Math.max(0, Number(n)); }',
      ].join('\n') + '\n'
    );
    execFileSync('git', ['add', '.'], { cwd: rootRepo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: rootRepo });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'cand-branch', candWt], { cwd: rootRepo });

    mkdirSync(join(baseWt, 'src'), { recursive: true });
    writeFileSync(join(baseWt, 'src', 'calc.mjs'), 'export function clampPositive(n) { return n; }\n');

    const prompt = buildHoldoutAuthorPrompt({
      id: 'T-CALC',
      title: 'Clamp positive numbers',
      scope: ['src/calc.mjs'],
      body: 'clampPositive(-5) must return 0.',
    });
    assert.match(prompt, /AGB_CANDIDATE_ROOT/);

    const extracted = extractHoldoutCodeBlock([
      '```javascript',
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { join } from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'test("Scenario: negative inputs clamp to zero", async () => {',
      '  const mod = await import(pathToFileURL(join(process.env.AGB_CANDIDATE_ROOT, "src/calc.mjs")).href);',
      '  assert.equal(mod.clampPositive(-42), 0);',
      '  assert.equal(mod.clampPositive(7), 7);',
      '});',
      '```',
    ].join('\n'));
    assert.ok(extracted.includes('AGB_CANDIDATE_ROOT'));

    const staged = stageHoldoutScenarios({
      repo: candWt,
      runId: 'run-red',
      ticketId: 'T-CALC',
      scenarios: [extracted],
      holdoutRoot,
    });
    assert.equal(staged.ok, true);

    const envUnsandboxedInContainer = { ...process.env, AGB_SANDBOX_GATES: '0' };

    // 1. Red phase against unimplemented baseWt MUST pass (because holdout fails on baseWt)
    const red = await verifyHoldoutRedPhase(staged.files, {
      baseWorktree: baseWt,
      sandbox: false,
      env: envUnsandboxedInContainer,
    });
    assert.equal(red.ok, true);

    // 2. Tautological check: running verifyHoldoutRedPhase against already-passing candWt fails red-phase
    const tautology = await verifyHoldoutRedPhase(staged.files, {
      baseWorktree: candWt,
      sandbox: false,
      env: envUnsandboxedInContainer,
    });
    assert.equal(tautology.ok, false);
    assert.match(tautology.reason, /tautological/i);

    // 3. Green phase against linked worktree candWt (cleanScratch: true) passes AND cleans smuggled-leak.txt!
    const green = await runHoldoutScenarios(staged.files, {
      candidateWorktree: candWt,
      sandbox: false,
      cleanScratch: true,
      env: envUnsandboxedInContainer,
    });
    assert.equal(green.ok, true);
    assert.equal(green.passedCount, 1);
    assert.equal(existsSync(join(candWt, 'smuggled-leak.txt')), false, 'scratch writes during P5 holdout must be wiped');

    // 3b. Root repository safety (CR-W4-01): even if cleanScratch: true is passed on a root git repo (.git dir),
    // uncommitted operator files are NEVER wiped!
    writeFileSync(join(rootRepo, 'operator-wip.txt'), 'keep-me\n');
    const rootRun = await runHoldoutScenarios(staged.files, {
      candidateWorktree: rootRepo,
      sandbox: false,
      cleanScratch: true,
      env: envUnsandboxedInContainer,
    });
    assert.equal(rootRun.ok, true);
    assert.equal(existsSync(join(rootRepo, 'operator-wip.txt')), true, 'root repo uncommitted files must never be wiped');

    // 4. Fail-closed sandbox refusal when sandbox=true, AGB_SANDBOX_GATES is unset, and OS sandbox is unavailable
    if (process.platform === 'linux') {
      const refused = await runHoldoutScenarios(staged.files, {
        candidateWorktree: candWt,
        sandbox: true,
        env: { PATH: '/nonexistent', AGB_SANDBOX_GATES: undefined },
      });
      assert.equal(refused.ok, false);
      assert.equal(refused.sandboxRefused, true);
    }

    // 5. Timeout anti-tautology guard in verifyHoldoutRedPhase
    const hangStaged = stageHoldoutScenarios({
      repo: candWt,
      runId: 'run-hang',
      ticketId: 'T-HANG',
      scenarios: ['import { test } from "node:test"; test("Scenario: hangs", async () => { await new Promise(() => {}); });'],
      holdoutRoot,
    });
    assert.equal(hangStaged.ok, true);
    const hangRed = await verifyHoldoutRedPhase(hangStaged.files, {
      baseWorktree: baseWt,
      timeoutMs: 80,
      sandbox: false,
      env: envUnsandboxedInContainer,
    });
    assert.equal(hangRed.ok, false);
    assert.match(hangRed.reason, /timed out/i);

    // 6. Post-execution SHA-256 tamper detection when an unsandboxed script mutates its own holdout file
    const selfMutateStaged = stageHoldoutScenarios({
      repo: candWt,
      runId: 'run-tamper',
      ticketId: 'T-TAMPER',
      scenarios: [
        [
          'import { test } from "node:test";',
          'import { chmodSync, writeFileSync } from "node:fs";',
          'import { fileURLToPath } from "node:url";',
          'test("Scenario: mutates holdout file", () => {',
          '  const me = fileURLToPath(import.meta.url);',
          '  chmodSync(me, 0o600);',
          '  writeFileSync(me, "// tampered\\n");',
          '});',
        ].join('\n'),
      ],
      holdoutRoot,
    });
    assert.equal(selfMutateStaged.ok, true);
    const tamperRes = await runHoldoutScenarios(selfMutateStaged.files, {
      candidateWorktree: candWt,
      sandbox: false,
      env: envUnsandboxedInContainer,
    });
    assert.equal(tamperRes.ok, false);
    assert.equal(tamperRes.tampered, true);

    // 7. Pass-spoofing via process.exit(0) and node:assert monkey-patching fail closed (SEC-W4-03)
    const exitSpoofStaged = stageHoldoutScenarios({
      repo: candWt,
      runId: 'run-spoof',
      ticketId: 'T-SPOOF',
      scenarios: [
        [
          'import { test } from "node:test";',
          'test("Scenario: candidate calls process.exit(0)", () => {',
          '  process.exit(0);',
          '});',
        ].join('\n'),
      ],
      holdoutRoot,
    });
    assert.equal(exitSpoofStaged.ok, true);
    const spoofRes = await runHoldoutScenarios(exitSpoofStaged.files, {
      candidateWorktree: candWt,
      sandbox: false,
      env: envUnsandboxedInContainer,
    });
    assert.equal(spoofRes.ok, false, 'process.exit(0) mid-scenario must fail closed');

    const assertPatchStaged = stageHoldoutScenarios({
      repo: candWt,
      runId: 'run-assert-freeze',
      ticketId: 'T-FREEZE',
      scenarios: [
        [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'test("Scenario: candidate attempts to monkey-patch assert.equal", () => {',
          '  assert.equal = () => {};',
          '  assert.equal(1, 2);',
          '});',
        ].join('\n'),
      ],
      holdoutRoot,
    });
    assert.equal(assertPatchStaged.ok, true);
    const patchRes = await runHoldoutScenarios(assertPatchStaged.files, {
      candidateWorktree: candWt,
      sandbox: false,
      env: envUnsandboxedInContainer,
    });
    assert.equal(patchRes.ok, false, 'frozen node:assert must reject monkey-patching');

    // 8. extractStaticScenarioTitles ignores regex.test(...), comments, and ${} interpolated titles (HIGH-2)
    const parsedTitles = extractStaticScenarioTitles(
      [
        '// test("Scenario: commented out", () => {})',
        '/* it("Scenario: block commented", () => {}) */',
        'const ok = /^\\d+$/.test("42");',
        'test(`Scenario: dynamic ${ok}`, () => {});',
        'test("Scenario: real static check", () => { assert.equal(ok, true); });',
      ].join('\n')
    );
    assert.deepEqual([...parsedTitles], ['Scenario: real static check']);

    // 9. verifyHoldoutRedPhase rejects broken module-import holdout files & silent exit(1) emits fallback symptom (HIGH-2, MEDIUM-3)
    const brokenImportStaged = stageHoldoutScenarios({
      repo: candWt,
      runId: 'run-broken-import',
      ticketId: 'T-BROKEN',
      scenarios: [
        [
          'import { test } from "node:test";',
          'import { nonexistent } from "node:nonexistent_wave4_pkg";',
          'test("Scenario: never reached", () => { nonexistent(); });',
        ].join('\n'),
      ],
      holdoutRoot,
    });
    assert.equal(brokenImportStaged.ok, true);
    const brokenRed = await verifyHoldoutRedPhase(brokenImportStaged.files, {
      baseWorktree: baseWt,
      sandbox: false,
      env: envUnsandboxedInContainer,
    });
    assert.equal(brokenRed.ok, false, 'broken ESM import crash must not pass verifyHoldoutRedPhase');

    const silentFail = sanitizeHoldoutFailureOutput('', { assumeFailed: true });
    assert.equal(silentFail.failedCount, 1);
    assert.match(silentFail.summary, /Sealed holdout verification failed/);

    // 10. runMaskedWorktreeGate(s) strips AGB_HOLDOUT_DIR + host process.env secrets (tombstoneProcessEnv) while preserving trustedEnvKeys, and masks .booster / holdouts / .agb_home_stash / live-diff-tmp inside OS sandbox
    const savedHostCanaries = {
      AGB_SANDBOX_GATES: process.env.AGB_SANDBOX_GATES,
      AGB_HOLDOUT_DIR: process.env.AGB_HOLDOUT_DIR,
      ADLC_ADMIN_KEY: process.env.ADLC_ADMIN_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      CATALOG_URL: process.env.CATALOG_URL,
      CANARY_NON_SENSITIVE: process.env.CANARY_NON_SENSITIVE,
    };
    try {
      process.env.AGB_SANDBOX_GATES = '0';
      process.env.AGB_HOLDOUT_DIR = holdoutRoot;
      process.env.ADLC_ADMIN_KEY = 'host-canary-admin-secret';
      process.env.OPENAI_API_KEY = 'sk-host-canary-secret';
      process.env.NODE_OPTIONS = '--zero-fill-buffers';
      process.env.CATALOG_URL = 'http://127.0.0.1:19999';
      process.env.CANARY_NON_SENSITIVE = 'present-on-host';

      // Default env === process.env path: strips host secrets via tombstones while keeping trustedEnvKeys
      const gateDefaultEnvCheck = await runMaskedWorktreeGate(
        'test',
        `${JSON.stringify(process.execPath)} -e "if (process.env.AGB_HOLDOUT_DIR || process.env.ADLC_ADMIN_KEY || process.env.OPENAI_API_KEY || process.env.NODE_OPTIONS || process.env.CATALOG_URL !== 'http://127.0.0.1:19999' || process.env.CANARY_NON_SENSITIVE !== 'present-on-host') process.exit(1)"`,
        candWt,
        {
          sandbox: false,
          repo: rootRepo,
          trustedEnvKeys: new Set(['CATALOG_URL']),
        }
      );
      assert.equal(
        gateDefaultEnvCheck.ok,
        true,
        `default process.env must tombstone host secrets while preserving trustedEnvKeys: ${gateDefaultEnvCheck.output}`
      );

      // Plural runMaskedWorktreeGates + override env (including undefined tombstone override + BILLING_BASE_URL)
      const pluralGatesCheck = await runMaskedWorktreeGates(
        {
          build: '',
          test: `${JSON.stringify(process.execPath)} -e "if (process.env.AGB_HOLDOUT_DIR || process.env.ADLC_ADMIN_KEY || process.env.OPENAI_API_KEY || process.env.NODE_OPTIONS || process.env.CANARY_NON_SENSITIVE || process.env.CATALOG_URL !== 'http://127.0.0.1:19999' || process.env.BILLING_BASE_URL !== 'http://127.0.0.1:19998') process.exit(1)"`,
        },
        candWt,
        {
          timeoutMs: 30_000,
          sandbox: false,
          repo: rootRepo,
          trustedEnvKeys: new Set(['CATALOG_URL', 'BILLING_BASE_URL']),
          env: {
            ...envUnsandboxedInContainer,
            AGB_HOLDOUT_DIR: holdoutRoot,
            ADLC_ADMIN_KEY: 'override-admin-key',
            OPENAI_API_KEY: 'sk-override',
            NODE_OPTIONS: '--zero-fill-buffers',
            BILLING_BASE_URL: 'http://127.0.0.1:19998',
            CANARY_NON_SENSITIVE: undefined,
          },
        }
      );
      assert.equal(
        pluralGatesCheck.ok,
        true,
        `runMaskedWorktreeGates must forward trustedEnvKeys and tombstone undefined overrides: ${JSON.stringify(pluralGatesCheck.results)}`
      );
    } finally {
      for (const [k, v] of Object.entries(savedHostCanaries)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const encRepo = realpathSync(mkdtempSync(join(tmpdir(), 'agb-r28-holdout-enc-')));
    const encHome = join(encRepo, 'fake-home');
    const encWt = join(encRepo, '.worktrees', 'agb-t1');
    const encGitDb = join(encRepo, '.worktrees', '.attempt_git', 'agb-t1');
    try {
      mkdirSync(join(encRepo, '.git', 'objects'), { recursive: true });
      writeFileSync(join(encRepo, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
      mkdirSync(join(encRepo, '.booster'), { recursive: true });
      writeFileSync(join(encRepo, '.booster', 'control.json'), '{"token":"secret-ipc-token"}\n');
      mkdirSync(join(encRepo, '.worktrees', '.agb_home_stash', 'agb-t1'), { recursive: true });
      writeFileSync(join(encRepo, '.worktrees', '.agb_home_stash', 'agb-t1', 'conv.json'), '{"id":"c1"}\n');
      mkdirSync(join(encHome, '.adlc', 'live-diff-tmp'), { recursive: true });
      mkdirSync(join(encGitDb, 'objects', 'info'), { recursive: true });
      writeFileSync(join(encGitDb, 'config'), '[core]\n\tbare = false\n');
      writeFileSync(join(encGitDb, 'objects', 'info', 'alternates'), '../../../../.git/objects\n');
      mkdirSync(encWt, { recursive: true });
      writeFileSync(join(encWt, '.git'), `gitdir: ${encGitDb}\n`);

      const masks = collectHoldoutMaskDirs({ cwd: encWt, env: { HOME: encHome, AGB_HOLDOUT_DIR: holdoutRoot } });
      assert.ok(masks.includes(join(encRepo, '.booster')), 'enclosing <repo>/.booster inferred when repo omitted');
      assert.ok(masks.includes(join(encRepo, '.worktrees', '.agb_home_stash')), 'enclosing .agb_home_stash masked');
      assert.ok(masks.includes(join(encHome, '.adlc', 'live-diff-tmp')), 'HOME/.adlc/live-diff-tmp masked');
      assert.ok(masks.includes(join(encHome, '.adlc', 'readonly-runtime')), 'HOME/.adlc/readonly-runtime masked');
      assert.equal(existsSync(join(encHome, '.adlc', 'readonly-runtime')), true, 'HOME/.adlc/readonly-runtime pre-created for bwrap tmpfs');

      // Scrubbing AGB_HOLDOUT_DIR from gateEnv via scrubDeterministicAdlcEnv / scrubLlmAdlcEnv must NEVER blind collectHoldoutMaskDirs,
      // and symlinked parent directories (like macOS /tmp -> /private/tmp) must still pre-create & canonicalize uncreated AGB_HOLDOUT_DIR
      const realHoldoutParent = join(encRepo, 'real-tmp-parent');
      mkdirSync(realHoldoutParent, { recursive: true });
      const symHoldoutParent = join(encRepo, 'sym-tmp-parent');
      symlinkSync(realHoldoutParent, symHoldoutParent, 'dir');
      const uncreatedViaSymParent = join(symHoldoutParent, 'custom-uncreated-holdouts');
      const expectedCanonicalHoldout = join(realHoldoutParent, 'custom-uncreated-holdouts');
      const prevProcHoldout = process.env.AGB_HOLDOUT_DIR;
      try {
        process.env.AGB_HOLDOUT_DIR = uncreatedViaSymParent;
        const detMasks = collectHoldoutMaskDirs({ cwd: encWt, env: scrubDeterministicAdlcEnv(process.env) });
        const llmMasks = collectHoldoutMaskDirs({ cwd: encWt, env: scrubLlmAdlcEnv(process.env) });
        assert.ok(detMasks.includes(uncreatedViaSymParent), 'scrubDeterministicAdlcEnv must include lexical AGB_HOLDOUT_DIR');
        assert.ok(detMasks.includes(expectedCanonicalHoldout), 'collectHoldoutMaskDirs must include canonical realpath of AGB_HOLDOUT_DIR under symlinked parent');
        assert.ok(llmMasks.includes(expectedCanonicalHoldout), 'scrubLlmAdlcEnv must still mask canonical process.env.AGB_HOLDOUT_DIR');
        assert.equal(existsSync(expectedCanonicalHoldout), true, 'custom AGB_HOLDOUT_DIR under symlinked parent pre-created for Linux bwrap --tmpfs');
        assert.equal(existsSync(join(encRepo, '.worktrees', '.agb_home_stash')), true, '.agb_home_stash pre-created when .worktrees exists');
        assert.equal(existsSync(join(encHome, '.adlc', 'live-diff-tmp')), true, 'live-diff-tmp pre-created for Linux bwrap --tmpfs');
      } finally {
        if (prevProcHoldout === undefined) delete process.env.AGB_HOLDOUT_DIR;
        else process.env.AGB_HOLDOUT_DIR = prevProcHoldout;
      }

      // Symlinked cwd alias or nested HOME inside cwd must NOT pre-create .adlc/readonly-runtime inside worktree
      const symWtAlias = join(encRepo, 'wt-sym-alias');
      symlinkSync(encWt, symWtAlias, 'dir');
      const nestedWtHome = join(encWt, '.agb_home');
      mkdirSync(nestedWtHome, { recursive: true });
      collectHoldoutMaskDirs({ cwd: symWtAlias, env: { HOME: symWtAlias } });
      collectHoldoutMaskDirs({ cwd: encWt, env: { HOME: nestedWtHome } });
      assert.equal(existsSync(join(encWt, '.adlc')), false, 'must not create .adlc inside worktree via symlinked HOME===cwd');
      assert.equal(existsSync(join(nestedWtHome, '.adlc')), false, 'must not create .adlc inside nested worktree HOME');

      const t2Holdout = stageHoldoutScenarios({
        repo: encRepo,
        runId: 'run-r28',
        ticketId: 'T2',
        scenarios: ['import { test } from "node:test";\ntest("Scenario: sibling secret", () => {});\n'],
        holdoutRoot,
      });
      assert.equal(t2Holdout.ok, true);
      const checkSiblingBlocked = stageHoldoutScenarios({
        repo: encRepo,
        runId: 'run-r28',
        ticketId: 'T1B',
        scenarios: [
          [
            'import { test } from "node:test";',
            'import assert from "node:assert/strict";',
            'import { readFileSync } from "node:fs";',
            'const canRead = (p) => { try { readFileSync(p); return true; } catch { return false; } };',
            `test("Scenario: T1B cannot read .booster or T2 holdout file", () => {`,
            `  assert.equal(canRead(${JSON.stringify(join(encRepo, '.booster', 'control.json'))}), false);`,
            `  assert.equal(canRead(${JSON.stringify(t2Holdout.files[0])}), false);`,
            '});',
          ].join('\n'),
        ],
        holdoutRoot,
      });
      assert.equal(checkSiblingBlocked.ok, true);

      const canRunLiveSandbox =
        process.platform === 'darwin' ||
        (process.platform === 'linux' &&
          spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/sh', '-c', ':']).status === 0);

      if (canRunLiveSandbox) {
        const sbxGate = await runMaskedWorktreeGate(
          'test',
          `${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs");const canRead=(p)=>{try{fs.readFileSync(p);return true;}catch{return false;}};if(canRead("../../.booster/control.json")||canRead("../../.worktrees/.agb_home_stash/agb-t1/conv.json"))process.exit(21);let repoRo=false;try{fs.writeFileSync("../../repo-root-pwn.txt","pwn\\n");}catch(e){repoRo=true;}if(!repoRo)process.exit(20);let roOk=false;try{fs.writeFileSync("../../.git/config","pwn\\n");}catch(e){roOk=true;}if(!roOk)process.exit(22);let extRo=false;try{fs.writeFileSync("../../.worktrees/.attempt_git/agb-t1/config","pwn\\n");}catch(e){extRo=true;}if(!extRo)process.exit(23);fs.writeFileSync("wt-ok.txt","ok\\n");'`,
          encWt,
          { sandbox: true, repo: encRepo, env: { ...process.env, AGB_SANDBOX_GATES: '1', AGB_HOLDOUT_DIR: holdoutRoot } }
        );
        assert.equal(sbxGate.ok, true, `runMaskedWorktreeGate sandbox must mask .booster/.agb_home_stash and write-lock enclosing repo/.git: ${sbxGate.output}`);

        const sbxHoldoutRes = await runHoldoutScenarios(checkSiblingBlocked.files, {
          candidateWorktree: encWt,
          sandbox: true,
          env: { ...process.env, AGB_SANDBOX_GATES: '1', AGB_HOLDOUT_DIR: holdoutRoot },
        });
        assert.equal(sbxHoldoutRes.ok, true, `runHoldoutScenarios sandbox must mask .booster and sibling holdouts: ${sbxHoldoutRes.summary}`);
      }

      // Fail-closed checks when sandbox is unavailable for target platform
      const win32RefusedGate = await runMaskedWorktreeGate('test', 'true', encWt, {
        sandbox: true,
        plat: 'win32',
        env: { PATH: process.env.PATH, AGB_SANDBOX_GATES: '1' },
      });
      assert.equal(win32RefusedGate.ok, false);
      assert.equal(win32RefusedGate.sandboxed, false);
      assert.match(win32RefusedGate.output, /unavailable on win32/);

      const win32RefusedHoldout = await runHoldoutScenarios(t2Holdout.files, {
        candidateWorktree: encWt,
        sandbox: true,
        plat: 'win32',
        env: { PATH: process.env.PATH, AGB_SANDBOX_GATES: '1' },
      });
      assert.equal(win32RefusedHoldout.ok, false);
      assert.equal(win32RefusedHoldout.sandboxRefused, true);
      assert.match(win32RefusedHoldout.summary, /unavailable on win32/);

      const linuxMissingBwrapGate = await runMaskedWorktreeGate('test', 'true', encWt, {
        sandbox: true,
        plat: 'linux',
        env: { PATH: encHome, AGB_SANDBOX_GATES: '1' },
      });
      assert.equal(linuxMissingBwrapGate.ok, false);
      assert.equal(linuxMissingBwrapGate.sandboxed, false);
      assert.match(linuxMissingBwrapGate.output, /unavailable on linux/);

      if (process.platform !== 'win32') {
        // Hermetic Darwin Seatbelt profile ordering & rule verification (runs even when host lacks bwrap)
        const fakeSbBin = join(encRepo, 'fake-sb-bin');
        const capturedGateSb = join(encRepo, 'captured-gate.sb');
        const capturedHoldoutSb = join(encRepo, 'captured-holdout.sb');
        mkdirSync(fakeSbBin, { recursive: true });
        writeFileSync(
          join(fakeSbBin, 'sandbox-exec'),
          [
            '#!/bin/sh',
            'if [ "$1" = "-f" ]; then',
            `  case "$2" in *holdout.sb) cp "$2" ${JSON.stringify(capturedHoldoutSb)} ;; *) cp "$2" ${JSON.stringify(capturedGateSb)} ;; esac`,
            '  shift 2',
            'fi',
            'exec "$@"',
          ].join('\n') + '\n',
          { mode: 0o755 },
        );
        const darwinEnv = {
          PATH: `${fakeSbBin}:/bin:/usr/bin`,
          HOME: encHome,
          AGB_HOME_DIR: encHome,
          AGB_SANDBOX_GATES: '1',
          AGB_HOLDOUT_DIR: holdoutRoot,
        };
        const savedEncHomeEnv = process.env.AGB_HOME_DIR;
        const savedEncHoldoutEnv = process.env.AGB_HOLDOUT_DIR;
        const savedEncPathEnv = process.env.PATH;
        const savedEncSbxEnv = process.env.AGB_SANDBOX_GATES;
        const savedEncNodeOpts = process.env.NODE_OPTIONS;
        process.env.AGB_HOME_DIR = encHome;
        process.env.AGB_HOLDOUT_DIR = holdoutRoot;
        process.env.PATH = `${fakeSbBin}:${savedEncPathEnv || '/bin:/usr/bin'}`;
        process.env.AGB_SANDBOX_GATES = '1';
        try {
          // Pass partial env (omitting PATH, AGB_SANDBOX_GATES, AGB_HOME_DIR, and AGB_HOLDOUT_DIR) to verify effectiveEnv merge
          const partialDarwinEnv = {
            HOME: encHome,
          };
          const darwinGate = await runMaskedWorktreeGate('test', 'true', encWt, {
            sandbox: true,
            repo: encRepo,
            plat: 'darwin',
            env: partialDarwinEnv,
          });
          assert.equal(darwinGate.ok, true, darwinGate.output);
          const gateSbText = readFileSync(capturedGateSb, 'utf8');
          const expectedEncRoPrefix = join(realpathSync(encHome), '.adlc', 'readonly-runtime');
          const denyRepoIdx = gateSbText.indexOf(`(deny file-write* (subpath ${JSON.stringify(encRepo)}))`);
          const allowWtIdx = gateSbText.lastIndexOf(`(allow file-write* (subpath ${JSON.stringify(encWt)}))`);
          const denyBoosterReadIdx = gateSbText.indexOf(`(deny file-read* (subpath ${JSON.stringify(join(encRepo, '.booster'))}))`);
          const denyRepoAncUnlinkIdx = gateSbText.indexOf(`(deny file-write-unlink (literal ${JSON.stringify(dirname(encRepo))}))`);
          const denyHoldoutAncUnlinkIdx = gateSbText.indexOf(`(deny file-write-unlink (literal ${JSON.stringify(dirname(realpathSync(holdoutRoot)))}))`);
          assert.ok(denyRepoIdx !== -1 && allowWtIdx > denyRepoIdx, 'enclosing repo write-deny must exist and precede worktree write-allow');
          assert.ok(denyBoosterReadIdx > allowWtIdx, '.booster read-deny must follow worktree write-allow');
          assert.ok(gateSbText.includes(`(deny file-write* (subpath ${JSON.stringify(join(encRepo, '.booster'))}))`));
          assert.ok(gateSbText.includes(`(deny file-write* (subpath ${JSON.stringify(encGitDb)}))`));
          assert.match(gateSbText, /\[nN\]\[oO\]\[dD\]\[eE\]_\[mM\]\[oO\]\[dD\]\[uU\]\[lL\]\[eE\]\[sS\]/);
          assert.ok(
            gateSbText.includes(`(deny file-write* (subpath ${JSON.stringify(join(expectedEncRoPrefix, 'agb-masked-sbpl-')).slice(0, -1)}`),
            'gate.sb must place agb-masked-sbpl-* inside encHome/.adlc/readonly-runtime via effectiveEnv',
          );
          assert.ok(denyRepoAncUnlinkIdx > allowWtIdx, 'gate.sb must deny file-write-unlink on enclosing repo ancestor');
          assert.ok(denyHoldoutAncUnlinkIdx > allowWtIdx, 'gate.sb must deny file-write-unlink on holdout mask ancestor');

          const darwinHoldout = await runHoldoutScenarios(t2Holdout.files, {
            candidateWorktree: encWt,
            sandbox: true,
            plat: 'darwin',
            env: partialDarwinEnv,
          });
          assert.equal(darwinHoldout.ok, true, darwinHoldout.summary);
          const holdoutSbText = readFileSync(capturedHoldoutSb, 'utf8');
          const denyHoldoutRootIdx = holdoutSbText.indexOf(`(deny file-read* (subpath ${JSON.stringify(realpathSync(holdoutRoot))}))`);
          const allowT2LiteralIdx = holdoutSbText.indexOf(`(allow file-read* (literal ${JSON.stringify(realpathSync(t2Holdout.files[0]))}))`);
          const allowScratchWriteIdx = holdoutSbText.lastIndexOf('(allow file-write*');
          const profDenyMatch = holdoutSbText.match(/\(deny file-write\* \(subpath "([^"]*\/\.adlc\/readonly-runtime\/agb-holdout-prof-[^"]+)"\)\)/);
          assert.ok(profDenyMatch, 'holdout.sb must place agb-holdout-prof-* inside .adlc/readonly-runtime and write-deny it');
          assert.ok(
            profDenyMatch[1].startsWith(join(expectedEncRoPrefix, 'agb-holdout-prof-')),
            `holdout.sb profile (${profDenyMatch[1]}) must use encHome/.adlc/readonly-runtime`,
          );
          const denyProfIdx = holdoutSbText.indexOf(profDenyMatch[0]);
          const denyHoldoutEncAncIdx = holdoutSbText.indexOf(`(deny file-write-unlink (literal ${JSON.stringify(dirname(encRepo))}))`);
          assert.ok(denyProfIdx > allowScratchWriteIdx, 'holdout.sb profile write-deny must follow scratch write-allow');
          assert.ok(denyHoldoutEncAncIdx > allowScratchWriteIdx, 'holdout.sb ancestor file-write-unlink deny must follow scratch write-allow');
          assert.ok(holdoutSbText.includes(`(deny file-read* (subpath ${JSON.stringify(join(encRepo, '.booster'))}))`));
          assert.ok(denyHoldoutRootIdx !== -1 && allowT2LiteralIdx > denyHoldoutRootIdx);

          // Verify env: null on runHoldoutScenarios does not throw TypeError and AGB_SANDBOX_GATES=0 in process.env disables sandbox on partial env
          process.env.PATH = savedEncPathEnv;
          process.env.AGB_SANDBOX_GATES = '0';
          const nullEnvHoldout = await runHoldoutScenarios(t2Holdout.files, {
            candidateWorktree: encWt,
            sandbox: true,
            env: null,
          });
          assert.equal(nullEnvHoldout.ok, true, nullEnvHoldout.summary);
          assert.equal(nullEnvHoldout.sandboxed, false);

          // Verify stripHoldoutEnvVars never exempts raw host process.env.NODE_OPTIONS when trustedEnvKeys lists NODE_OPTIONS without caller env setting it
          process.env.NODE_OPTIONS = '--require=/nonexistent-host-preload.js';
          const hostNodeOptsStripped = await runMaskedWorktreeGate(
            'test',
            `${JSON.stringify(process.execPath)} -e "process.exit(process.env.NODE_OPTIONS ? 1 : 0)"`,
            encWt,
            {
              sandbox: true,
              repo: encRepo,
              env: { STRIPE_API_URL: 'http://127.0.0.1:9' },
              trustedEnvKeys: new Set(['STRIPE_API_URL', 'NODE_OPTIONS']),
            },
          );
          assert.equal(hostNodeOptsStripped.ok, true, hostNodeOptsStripped.output);

          const encRoRt = join(realpathSync(encHome), '.adlc', 'readonly-runtime');
          const leakedDarwinProf = existsSync(encRoRt)
            ? readdirSync(encRoRt).filter((n) => n.startsWith('agb-holdout-prof-') || n.startsWith('agb-masked-'))
            : [];
          assert.deepEqual(leakedDarwinProf, [], 'all agb-holdout-prof-* and agb-masked-* dirs must be cleaned up');
        } finally {
          if (savedEncHomeEnv === undefined) delete process.env.AGB_HOME_DIR;
          else process.env.AGB_HOME_DIR = savedEncHomeEnv;
          if (savedEncHoldoutEnv === undefined) delete process.env.AGB_HOLDOUT_DIR;
          else process.env.AGB_HOLDOUT_DIR = savedEncHoldoutEnv;
          if (savedEncPathEnv === undefined) delete process.env.PATH;
          else process.env.PATH = savedEncPathEnv;
          if (savedEncSbxEnv === undefined) delete process.env.AGB_SANDBOX_GATES;
          else process.env.AGB_SANDBOX_GATES = savedEncSbxEnv;
          if (savedEncNodeOpts === undefined) delete process.env.NODE_OPTIONS;
          else process.env.NODE_OPTIONS = savedEncNodeOpts;
        }

        // Hermetic Linux bwrap mount-order verification (runs even in containers without unprivileged userns)
        const fakeBwrapBin = join(encRepo, 'fake-bwrap-bin');
        const capturedGateBwrap = join(encRepo, 'captured-gate-bwrap.json');
        const capturedHoldoutBwrap = join(encRepo, 'captured-holdout-bwrap.json');
        mkdirSync(fakeBwrapBin, { recursive: true });
        writeFileSync(
          join(fakeBwrapBin, 'bwrap'),
          [
            `#!${process.execPath}`,
            'import { writeFileSync } from "node:fs";',
            'import { spawnSync } from "node:child_process";',
            'const args = process.argv.slice(2);',
            'const dash = args.indexOf("--");',
            'const cmd = args.slice(dash + 1);',
            `const outFile = cmd[0] === "/bin/sh" ? ${JSON.stringify(capturedGateBwrap)} : ${JSON.stringify(capturedHoldoutBwrap)};`,
            'writeFileSync(outFile, JSON.stringify(args));',
            'const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit", env: process.env });',
            'process.exit(r.status ?? 1);',
          ].join('\n') + '\n',
          { mode: 0o755 },
        );
        const linuxFakeEnv = {
          PATH: `${fakeBwrapBin}:${process.env.PATH}`,
          HOME: encHome,
          AGB_HOME_DIR: encHome,
          AGB_SANDBOX_GATES: '1',
          AGB_HOLDOUT_DIR: holdoutRoot,
        };
        const savedLinuxPath = process.env.PATH;
        const savedLinuxHome = process.env.AGB_HOME_DIR;
        process.env.PATH = linuxFakeEnv.PATH;
        process.env.AGB_HOME_DIR = encHome;
        let linuxFakeGate;
        try {
          // Pass partial env omitting PATH and AGB_HOME_DIR so Linux bwrap discovery + readonly-runtime scratch require effectiveEnv
          linuxFakeGate = await runMaskedWorktreeGate('test', 'true', encWt, {
            sandbox: true,
            repo: encRepo,
            plat: 'linux',
            env: { HOME: encHome, AGB_SANDBOX_GATES: '1', AGB_HOLDOUT_DIR: holdoutRoot },
          });
        } finally {
          process.env.PATH = savedLinuxPath;
          if (savedLinuxHome === undefined) delete process.env.AGB_HOME_DIR;
          else process.env.AGB_HOME_DIR = savedLinuxHome;
        }
        assert.equal(linuxFakeGate.ok, true, linuxFakeGate.output);
        const gateBwrapArgs = JSON.parse(readFileSync(capturedGateBwrap, 'utf8'));
        const findPairIdx = (arr, flag, target) =>
          arr.findIndex((tok, i) => tok === flag && arr[i + 1] === target && arr[i + 2] === target);
        const findSingleIdx = (arr, flag, target) =>
          arr.findIndex((tok, i) => tok === flag && arr[i + 1] === target);
        const roRepoIdx = findPairIdx(gateBwrapArgs, '--ro-bind', encRepo);
        const bindWtIdx = findPairIdx(gateBwrapArgs, '--bind', encWt);
        const roExtGitIdx = findPairIdx(gateBwrapArgs, '--ro-bind', encGitDb);
        const expectedLinuxRoPrefix = join(realpathSync(encHome), '.adlc', 'readonly-runtime', 'agb-masked-ro-');
        const roMaskedEmptyIdx = gateBwrapArgs.findIndex(
          (tok, i) =>
            tok === '--ro-bind' &&
            typeof gateBwrapArgs[i + 1] === 'string' &&
            gateBwrapArgs[i + 1].startsWith(expectedLinuxRoPrefix) &&
            gateBwrapArgs[i + 2] === gateBwrapArgs[i + 1]
        );
        const tmpfsBoosterIdx = findSingleIdx(gateBwrapArgs, '--tmpfs', join(encRepo, '.booster'));
        const tmpfsStashIdx = findSingleIdx(gateBwrapArgs, '--tmpfs', join(encRepo, '.worktrees', '.agb_home_stash'));
        assert.ok(roRepoIdx !== -1 && bindWtIdx > roRepoIdx, '--ro-bind encRepo must precede --bind encWt');
        assert.ok(roExtGitIdx > bindWtIdx, '--ro-bind encGitDb must follow --bind encWt');
        assert.ok(roMaskedEmptyIdx > bindWtIdx, '--ro-bind realEmptyRoDir must follow --bind encWt');
        assert.ok(tmpfsBoosterIdx > bindWtIdx && tmpfsStashIdx > bindWtIdx, '--tmpfs masks must follow --bind encWt');

        const linuxFakeHoldout = await runHoldoutScenarios(t2Holdout.files, {
          candidateWorktree: encWt,
          sandbox: true,
          plat: 'linux',
          env: linuxFakeEnv,
        });
        assert.equal(linuxFakeHoldout.ok, true, linuxFakeHoldout.summary);
        const holdoutBwrapArgs = JSON.parse(readFileSync(capturedHoldoutBwrap, 'utf8'));
        const tmpfsHoldoutRootIdx = findSingleIdx(holdoutBwrapArgs, '--tmpfs', realpathSync(holdoutRoot));
        const roT2FileIdx = findPairIdx(holdoutBwrapArgs, '--ro-bind', realpathSync(t2Holdout.files[0]));
        const tmpfsHoldoutBoosterIdx = findSingleIdx(holdoutBwrapArgs, '--tmpfs', join(encRepo, '.booster'));
        assert.ok(tmpfsHoldoutBoosterIdx !== -1, 'runHoldoutScenarios bwrap must --tmpfs mask .booster');
        assert.ok(
          tmpfsHoldoutRootIdx !== -1 && roT2FileIdx > tmpfsHoldoutRootIdx,
          'runHoldoutScenarios bwrap must --tmpfs mask holdoutRoot before --ro-bind of target ticket scenario file'
        );

        // Exercise non-.worktrees nested worktree (explicit repo fallback in resolveEnclosingRepoForGate) + commondir resolution in resolveExternalGitDirsForGate
        const nestedWt = join(encRepo, 'nested', 'wt');
        const extGitDir = join(encRepo, 'ext-git-worktrees', 'wt');
        const extCommonDir = join(encRepo, 'ext-common-git');
        mkdirSync(nestedWt, { recursive: true });
        mkdirSync(extGitDir, { recursive: true });
        mkdirSync(extCommonDir, { recursive: true });
        writeFileSync(join(extGitDir, 'commondir'), '../../ext-common-git\n');
        writeFileSync(join(nestedWt, '.git'), `gitdir: ${extGitDir}\n`);

        const darwinNestedGate = await runMaskedWorktreeGate('test', 'true', nestedWt, {
          sandbox: true,
          repo: encRepo,
          plat: 'darwin',
          env: darwinEnv,
        });
        assert.equal(darwinNestedGate.ok, true, darwinNestedGate.output);
        const nestedSbText = readFileSync(capturedGateSb, 'utf8');
        const nestedDenyRepoIdx = nestedSbText.indexOf(`(deny file-write* (subpath ${JSON.stringify(encRepo)}))`);
        const nestedAllowWtIdx = nestedSbText.lastIndexOf(`(allow file-write* (subpath ${JSON.stringify(nestedWt)}))`);
        assert.ok(nestedDenyRepoIdx !== -1 && nestedAllowWtIdx > nestedDenyRepoIdx, 'explicit repo fallback must write-protect encRepo before nestedWt');
        assert.ok(nestedSbText.includes(`(deny file-write* (subpath ${JSON.stringify(extCommonDir)}))`), 'commondir target must be write-denied on darwin');

        const linuxNestedGate = await runMaskedWorktreeGate('test', 'true', nestedWt, {
          sandbox: true,
          repo: encRepo,
          plat: 'linux',
          env: linuxFakeEnv,
        });
        assert.equal(linuxNestedGate.ok, true, linuxNestedGate.output);
        const nestedBwrapArgs = JSON.parse(readFileSync(capturedGateBwrap, 'utf8'));
        const nestedRoRepoIdx = findPairIdx(nestedBwrapArgs, '--ro-bind', encRepo);
        const nestedBindWtIdx = findPairIdx(nestedBwrapArgs, '--bind', nestedWt);
        const nestedRoCommonIdx = findPairIdx(nestedBwrapArgs, '--ro-bind', extCommonDir);
        assert.ok(nestedRoRepoIdx !== -1 && nestedBindWtIdx > nestedRoRepoIdx, 'explicit repo fallback must --ro-bind encRepo before --bind nestedWt');
        assert.ok(nestedRoCommonIdx > nestedBindWtIdx, 'commondir target must be --ro-bind protected after --bind nestedWt');

        // CORR-R42-03 & SEC-R42-03: pre-existing .adlc cleans only newly-created tmp-* entries in finally, and allowLoopbackNet + writableScratchDir configure loopback/scratch rules
        mkdirSync(join(nestedWt, '.adlc', 'tmp-preexisting'), { recursive: true });
        writeFileSync(join(nestedWt, '.adlc', 'config.json'), '{"version":1}\n');
        const scratchForLoopback = mkdtempSync(join(tmpdir(), 'agb-loopback-scratch-'));
        const realScratchForLoopback = realpathSync(scratchForLoopback);
        try {
          const darwinTmpCleanupGate = await runMaskedWorktreeGate(
            'test',
            'mkdir -p .adlc/tmp-created-by-gate && echo ok > .adlc/tmp-created-by-gate/f.txt',
            nestedWt,
            {
              sandbox: true,
              repo: encRepo,
              plat: 'darwin',
              env: darwinEnv,
              allowLoopbackNet: true,
              writableScratchDir: scratchForLoopback,
            },
          );
          assert.equal(darwinTmpCleanupGate.ok, true, darwinTmpCleanupGate.output);
          assert.equal(existsSync(join(nestedWt, '.adlc', 'tmp-created-by-gate')), false, 'newly-created .adlc/tmp-* must be cleaned even when .adlc pre-existed');
          assert.equal(existsSync(join(nestedWt, '.adlc', 'tmp-preexisting')), true, 'pre-existing .adlc/tmp-* must be preserved');
          const loopbackSbText = readFileSync(capturedGateSb, 'utf8');
          assert.ok(loopbackSbText.includes('(allow network-outbound (remote ip "localhost:*"))'));
          assert.ok(loopbackSbText.includes(`(allow file-write* (subpath ${JSON.stringify(realScratchForLoopback)}))`));

          const linuxLoopbackGate = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
            sandbox: true,
            repo: encRepo,
            plat: 'linux',
            env: linuxFakeEnv,
            allowLoopbackNet: true,
            writableScratchDir: scratchForLoopback,
          });
          assert.equal(linuxLoopbackGate.ok, true, linuxLoopbackGate.output);
          const loopbackBwrapArgs = JSON.parse(readFileSync(capturedGateBwrap, 'utf8'));
          assert.equal(loopbackBwrapArgs.includes('--unshare-net'), false, 'allowLoopbackNet must omit --unshare-net on Linux bwrap');
          assert.ok(findPairIdx(loopbackBwrapArgs, '--bind', realScratchForLoopback) !== -1, 'writableScratchDir must be --bind mounted');

          // R43: writableScratchDir nested inside a masked directory (e.g. holdouts / .booster) is re-allowed/bound AFTER mask rules
          const maskedParentDir = join(encRepo, '.booster');
          mkdirSync(maskedParentDir, { recursive: true });
          const scratchUnderMask = mkdtempSync(join(maskedParentDir, 'agb-masked-scratch-'));
          const realScratchUnderMask = realpathSync(scratchUnderMask);
          const realMaskedParent = realpathSync(maskedParentDir);
          try {
            const darwinMaskedScratch = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
              sandbox: true,
              repo: encRepo,
              plat: 'darwin',
              env: darwinEnv,
              allowLoopbackNet: true,
              writableScratchDir: scratchUnderMask,
            });
            assert.equal(darwinMaskedScratch.ok, true, darwinMaskedScratch.output);
            const maskedSbText = readFileSync(capturedGateSb, 'utf8');
            const denyMaskWriteIdx = maskedSbText.lastIndexOf(`(deny file-write* (subpath ${JSON.stringify(realMaskedParent)}))`);
            const allowScratchReadIdx = maskedSbText.lastIndexOf(`(allow file-read* (subpath ${JSON.stringify(realScratchUnderMask)}))`);
            const allowScratchWriteIdx = maskedSbText.lastIndexOf(`(allow file-write* (subpath ${JSON.stringify(realScratchUnderMask)}))`);
            const allowScratchMetaIdx = maskedSbText.lastIndexOf(`(allow file-read-metadata (literal ${JSON.stringify(realMaskedParent)}))`);
            assert.ok(denyMaskWriteIdx !== -1, 'expected .booster parent to be masked in Seatbelt');
            assert.ok(allowScratchReadIdx > denyMaskWriteIdx, 'writableScratchDir file-read* allow must appear AFTER mask denyLines');
            assert.ok(allowScratchWriteIdx > denyMaskWriteIdx, 'writableScratchDir file-write* allow must appear AFTER mask denyLines');
            assert.ok(allowScratchMetaIdx > denyMaskWriteIdx, 'writableScratchDir ancestor file-read-metadata allow must appear AFTER mask denyLines');

            const linuxMaskedScratch = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
              sandbox: true,
              repo: encRepo,
              plat: 'linux',
              env: linuxFakeEnv,
              allowLoopbackNet: true,
              writableScratchDir: scratchUnderMask,
            });
            assert.equal(linuxMaskedScratch.ok, true, linuxMaskedScratch.output);
            const maskedBwrapArgs = JSON.parse(readFileSync(capturedGateBwrap, 'utf8'));
            const maskTmpfsIdx = maskedBwrapArgs.findIndex(
              (tok, idx) => tok === '--tmpfs' && maskedBwrapArgs[idx + 1] === realMaskedParent,
            );
            const postMaskBindIdx = findPairIdx(maskedBwrapArgs, '--bind', realScratchUnderMask);
            assert.ok(maskTmpfsIdx !== -1, 'expected .booster parent to be masked with --tmpfs in bwrap');
            assert.ok(postMaskBindIdx > maskTmpfsIdx, 'writableScratchDir --bind must appear AFTER --tmpfs maskArgs in bwrap');

            const nulScratchDarwin = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
              sandbox: true,
              repo: encRepo,
              plat: 'darwin',
              env: darwinEnv,
              writableScratchDir: '/tmp/agb-nul-inject\x00evil',
            });
            assert.equal(nulScratchDarwin.ok, true);
            assert.equal(
              readFileSync(capturedGateSb, 'utf8').includes('agb-nul-inject'),
              false,
              'NUL-containing writableScratchDir must be omitted from Darwin SBPL profile',
            );

            // R45 (F-008): writableScratchDir equal to or enclosing a masked/protected path fails closed
            const overlapMaskFail = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
              sandbox: true,
              repo: encRepo,
              plat: 'linux',
              env: linuxFakeEnv,
              writableScratchDir: maskedParentDir,
            });
            assert.equal(overlapMaskFail.ok, false, 'writableScratchDir equal to masked .booster dir must fail closed');
            assert.equal(overlapMaskFail.sandboxed, false);
            assert.match(overlapMaskFail.output, /equals or encloses protected sandbox path/);

            const encloseRepoFail = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
              sandbox: true,
              repo: encRepo,
              plat: 'darwin',
              env: darwinEnv,
              writableScratchDir: encRepo,
            });
            assert.equal(encloseRepoFail.ok, false, 'writableScratchDir enclosing repo/mask paths must fail closed');
            assert.match(encloseRepoFail.output, /equals or encloses protected sandbox path/);

            const credScratchFail = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
              sandbox: true,
              repo: encRepo,
              plat: 'darwin',
              env: darwinEnv,
              writableScratchDir: join(darwinEnv.AGB_HOME_DIR, '.pypirc'),
            });
            assert.equal(credScratchFail.ok, false, 'writableScratchDir targeting .pypirc credential path must fail closed');
            assert.match(credScratchFail.output, /equals or encloses protected sandbox path/);

            // R46 (F-004, F-005): root '/' scratch, nested credential child, and symlinked HOME credential path fail closed
            const rootScratchFail = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
              sandbox: true,
              repo: encRepo,
              plat: 'darwin',
              env: darwinEnv,
              writableScratchDir: '/',
            });
            assert.equal(rootScratchFail.ok, false, 'filesystem root writableScratchDir must fail closed');
            assert.match(rootScratchFail.output, /targeting filesystem root/);

            const symHomeDir = join(encRepo, 'sym-home-r46');
            mkdirSync(join(darwinEnv.AGB_HOME_DIR, '.ssh', 'nested-sub'), { recursive: true });
            symlinkSync(darwinEnv.AGB_HOME_DIR, symHomeDir, 'dir');
            try {
              const nestedCredFail = await runMaskedWorktreeGate('browser-check', 'true', nestedWt, {
                sandbox: true,
                repo: encRepo,
                plat: 'darwin',
                env: { ...darwinEnv, AGB_HOME_DIR: symHomeDir },
                writableScratchDir: join(darwinEnv.AGB_HOME_DIR, '.ssh', 'nested-sub'),
              });
              assert.equal(nestedCredFail.ok, false, 'descendant inside credential directory via symlinked HOME must fail closed');
              assert.match(nestedCredFail.output, /equals or encloses protected sandbox path/);
            } finally {
              rmSync(symHomeDir, { force: true });
            }

            // R46 (F-009): real macOS sandbox-exec runtime probe (mirrors Linux bwrap runtime probe below)
            if (process.platform === 'darwin') {
              const { spawnSync } = await import('node:child_process');
              const canRealSandboxExec =
                spawnSync('sandbox-exec', ['-p', '(version 1)\n(allow default)', '/bin/sh', '-c', 'true'], {
                  stdio: 'ignore',
                }).status === 0;
              if (canRealSandboxExec) {
                const realDarwinHome = mkdtempSync(join(tmpdir(), 'agb-real-sbpl-home-'));
                try {
                  writeFileSync(join(maskedParentDir, 'sibling-secret.txt'), 'TOP_SECRET_BOOSTER_DATA\n');
                  const probeOut = join(realScratchUnderMask, 'real-sbpl-probe.txt');
                  const realDarwinNestedRes = await runMaskedWorktreeGate(
                    'browser-check',
                    `if cat ${JSON.stringify(join(realMaskedParent, 'sibling-secret.txt'))} >/dev/null 2>&1; then exit 41; fi; printf "ok\\n" > ${JSON.stringify(probeOut)}`,
                    nestedWt,
                    {
                      sandbox: true,
                      repo: encRepo,
                      plat: 'darwin',
                      env: { PATH: process.env.PATH, HOME: realDarwinHome, AGB_HOME_DIR: realDarwinHome },
                      writableScratchDir: scratchUnderMask,
                    },
                  );
                  assert.equal(realDarwinNestedRes.ok, true, `real darwin sandbox-exec masked scratch failed: ${JSON.stringify(realDarwinNestedRes)}`);
                  assert.equal(readFileSync(probeOut, 'utf8'), 'ok\n');
                } finally {
                  rmSync(realDarwinHome, { recursive: true, force: true });
                }
              }
            }

            // R45 (F-011): real Linux bwrap runtime test verifying sibling secret in masked .booster is unreadable while nested writableScratchDir is writable
            if (process.platform === 'linux') {
              const { spawnSync } = await import('node:child_process');
              const canRealBwrap =
                spawnSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/', '--', '/bin/sh', '-c', 'true'], {
                  stdio: 'ignore',
                }).status === 0;
              if (canRealBwrap) {
                const realBwrapHome = mkdtempSync(join(tmpdir(), 'agb-real-bwrap-home-'));
                try {
                  const siblingSecret = join(maskedParentDir, 'sibling-secret.txt');
                  writeFileSync(siblingSecret, 'TOP_SECRET_BOOSTER_DATA\n');
                  const probeOut = join(realScratchUnderMask, 'real-bwrap-probe.txt');
                  const realBwrapNestedRes = await runMaskedWorktreeGate(
                    'browser-check',
                    `if [ -e ${JSON.stringify(join(realMaskedParent, 'sibling-secret.txt'))} ]; then exit 41; fi; printf "ok\\n" > ${JSON.stringify(probeOut)}`,
                    nestedWt,
                    {
                      sandbox: true,
                      repo: encRepo,
                      plat: 'linux',
                      env: { PATH: process.env.PATH, HOME: realBwrapHome, AGB_HOME_DIR: realBwrapHome },
                      writableScratchDir: scratchUnderMask,
                    },
                  );
                  assert.equal(realBwrapNestedRes.ok, true, `real bwrap masked scratch failed: ${JSON.stringify(realBwrapNestedRes)}`);
                  assert.equal(readFileSync(probeOut, 'utf8'), 'ok\n');
                } finally {
                  rmSync(realBwrapHome, { recursive: true, force: true });
                }
              }
            }
          } finally {
            rmSync(scratchUnderMask, { recursive: true, force: true });
          }
        } finally {
          rmSync(scratchForLoopback, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(encRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(holdoutRoot, { recursive: true, force: true });
    rmSync(baseWt, { recursive: true, force: true });
    rmSync(candParent, { recursive: true, force: true });
    rmSync(rootRepo, { recursive: true, force: true });
  }
});
