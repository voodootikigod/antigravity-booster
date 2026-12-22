import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  allPillarSubchecksPass,
  runLiveAutofixBlueprintBenchmark,
  runLiveFleetResilienceAndEconomicsBenchmark,
  runLiveKvCacheAndSlicingBenchmark,
  runLiveSealedHoldoutAntiGamingBenchmark,
  runLiveV20FactoryBenchmark,
  sharedUtf8PrefixPct,
  withHermeticBenchEnv,
} from '../evals/v20-factory-bench.mjs';
import { renderMarkdownReport } from '../evals/runner.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BENCH_PATH = join(ROOT, 'evals', 'v20-factory-bench.mjs');

test('evals/v20-factory-bench.mjs respects import boundaries (only lensPrompt & CODE_LENSES from lib/review.mjs, no decision-engine or dist imports)', () => {
  const src = readFileSync(BENCH_PATH, 'utf8');
  const importDecls = [...src.matchAll(/^\s*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;/gm)];
  assert.ok(importDecls.length > 0, 'expected static ESM imports');

  const reviewImports = importDecls.filter((m) => m[2].includes('review.mjs'));
  assert.equal(reviewImports.length, 1, 'expected exactly one import from ../lib/review.mjs');
  assert.equal(reviewImports[0][2], '../lib/review.mjs');

  const specifiers = reviewImports[0][1]
    .replace(/[{}]/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
  assert.deepEqual(specifiers, ['CODE_LENSES', 'lensPrompt']);

  for (const [, , target] of importDecls) {
    assert.equal(target.includes('decision-engine'), false, `forbidden import: ${target}`);
    assert.equal(/(?:^|\/)dist(?:\/|$)/.test(target), false, `forbidden dist import: ${target}`);
  }
});

test('withHermeticBenchEnv enforces NODE_ENV=test, NODE_TEST_CONTEXT=1, overrides/deletes keys, and restores on sync/async return and throw', async () => {
  const hadCg = Object.prototype.hasOwnProperty.call(process.env, 'AGB_CODEGRAPH');
  const prevCg = process.env.AGB_CODEGRAPH;
  const hadTestKey = Object.prototype.hasOwnProperty.call(process.env, 'AGB_BENCH_TEST_KEY');
  const prevTestKey = process.env.AGB_BENCH_TEST_KEY;
  const hadNodeEnv = Object.prototype.hasOwnProperty.call(process.env, 'NODE_ENV');
  const prevNodeEnv = process.env.NODE_ENV;
  const hadCtx = Object.prototype.hasOwnProperty.call(process.env, 'NODE_TEST_CONTEXT');
  const prevCtx = process.env.NODE_TEST_CONTEXT;

  try {
    process.env.AGB_CODEGRAPH = '0';
    delete process.env.AGB_BENCH_TEST_KEY;
    process.env.NODE_ENV = 'development';
    delete process.env.NODE_TEST_CONTEXT;

    const syncVal = withHermeticBenchEnv(
      { AGB_CODEGRAPH: undefined, AGB_BENCH_TEST_KEY: 'active-sync' },
      () => {
        assert.equal(process.env.NODE_ENV, 'test');
        assert.equal(process.env.NODE_TEST_CONTEXT, '1');
        assert.equal('AGB_CODEGRAPH' in process.env, false);
        assert.equal(process.env.AGB_BENCH_TEST_KEY, 'active-sync');
        return 'sync-ok';
      }
    );
    assert.equal(syncVal, 'sync-ok');
    assert.equal(process.env.AGB_CODEGRAPH, '0');
    assert.equal('AGB_BENCH_TEST_KEY' in process.env, false);
    assert.equal(process.env.NODE_ENV, 'development');
    assert.equal('NODE_TEST_CONTEXT' in process.env, false);

    assert.throws(() => {
      withHermeticBenchEnv({ AGB_BENCH_TEST_KEY: 'throw-sync' }, () => {
        assert.equal(process.env.AGB_BENCH_TEST_KEY, 'throw-sync');
        throw new Error('boom-sync');
      });
    }, /boom-sync/);
    assert.equal('AGB_BENCH_TEST_KEY' in process.env, false);
    assert.equal(process.env.NODE_ENV, 'development');

    const asyncVal = await withHermeticBenchEnv(
      { AGB_CODEGRAPH: undefined, AGB_BENCH_TEST_KEY: 'active-async' },
      async () => {
        assert.equal(process.env.NODE_ENV, 'test');
        assert.equal(process.env.NODE_TEST_CONTEXT, '1');
        assert.equal('AGB_CODEGRAPH' in process.env, false);
        assert.equal(process.env.AGB_BENCH_TEST_KEY, 'active-async');
        await Promise.resolve();
        return 'async-ok';
      }
    );
    assert.equal(asyncVal, 'async-ok');
    assert.equal(process.env.AGB_CODEGRAPH, '0');
    assert.equal('AGB_BENCH_TEST_KEY' in process.env, false);

    await assert.rejects(
      withHermeticBenchEnv({ AGB_BENCH_TEST_KEY: 'reject-async' }, async () => {
        assert.equal(process.env.NODE_TEST_CONTEXT, '1');
        assert.equal(process.env.AGB_BENCH_TEST_KEY, 'reject-async');
        throw new Error('boom-async');
      }),
      /boom-async/
    );
    assert.equal('AGB_BENCH_TEST_KEY' in process.env, false);
    assert.equal(process.env.NODE_ENV, 'development');
    assert.equal('NODE_TEST_CONTEXT' in process.env, false);
  } finally {
    if (hadCg) process.env.AGB_CODEGRAPH = prevCg;
    else delete process.env.AGB_CODEGRAPH;
    if (hadTestKey) process.env.AGB_BENCH_TEST_KEY = prevTestKey;
    else delete process.env.AGB_BENCH_TEST_KEY;
    if (hadNodeEnv) process.env.NODE_ENV = prevNodeEnv;
    else delete process.env.NODE_ENV;
    if (hadCtx) process.env.NODE_TEST_CONTEXT = prevCtx;
    else delete process.env.NODE_TEST_CONTEXT;
  }
});

test('sharedUtf8PrefixPct computes exact rounded UTF-8 shared prefix percentages', () => {
  assert.equal(sharedUtf8PrefixPct(['abcd', 'abef']), 50);
  assert.equal(sharedUtf8PrefixPct(['ab', 'abcd']), 50);
  assert.equal(sharedUtf8PrefixPct(['abc', 'abd']), 66.7);
  assert.equal(sharedUtf8PrefixPct(['a', 'b']), 0);
  assert.equal(sharedUtf8PrefixPct(['ab', 'ab']), 100);
  assert.equal(sharedUtf8PrefixPct(['ab']), 100);
});

test('allPillarSubchecksPass requires a non-empty plain object with every check truthy', () => {
  assert.equal(allPillarSubchecksPass({ a: true, b: true, c: true }), true);
  assert.equal(allPillarSubchecksPass({ a: false, b: true, c: true }), false);
  assert.equal(allPillarSubchecksPass({ a: true, b: false, c: true }), false);
  assert.equal(allPillarSubchecksPass({ a: true, b: true, c: false }), false);
  assert.equal(allPillarSubchecksPass({}), false);
  assert.equal(allPillarSubchecksPass([true]), false);
  assert.equal(allPillarSubchecksPass(null), false);
});

test('runLiveV20FactoryBenchmark passes all 4 pillars with exact schemas and invariants', async () => {
  const result = await runLiveV20FactoryBenchmark();

  assert.equal(result.ok, true, `benchmark failed: ${JSON.stringify(result)}`);
  assert.equal(result.passedPillars, 4);
  assert.equal(result.totalPillars, 4);
  assert.equal(typeof result.elapsedMs, 'number');
  assert.ok(result.elapsedMs >= 0 && result.elapsedMs < 60_000);

  const {
    kvCacheAndSlicing,
    autofixBlueprint,
    sealedHoldoutAntiGaming,
    fleetResilienceAndEconomics,
  } = result.pillars;

  // Pillar 1: KV-Cache & Slicing
  assert.equal(kvCacheAndSlicing.ok, true);
  assert.ok(
    kvCacheAndSlicing.fiveLensSharedPrefixPct >= 80.0 && kvCacheAndSlicing.fiveLensSharedPrefixPct < 100.0,
    `expected 80% <= shared prefix < 100%, got ${kvCacheAndSlicing.fiveLensSharedPrefixPct}`
  );
  assert.equal(kvCacheAndSlicing.unalignedNonceSharedPrefixPct, 0);
  assert.equal(kvCacheAndSlicing.codegraphImpactedSliceFast, true);
  assert.equal(kvCacheAndSlicing.impactedTestFilesCount, 1);
  assert.equal(kvCacheAndSlicing.fullSuiteFilesCount, 5);
  assert.ok(kvCacheAndSlicing.impactedTestFilesCount < kvCacheAndSlicing.fullSuiteFilesCount);

  // Pillar 2: Autofix Blueprint (exact 5-key shape, zero top-level tampered key)
  assert.deepEqual(Object.keys(autofixBlueprint).sort(), [
    'applied',
    'autofixLlmTokens',
    'ok',
    'outOfScopeRolledBack',
    'tamperedScriptRejected',
  ]);
  assert.equal('tampered' in autofixBlueprint, false);
  assert.equal(autofixBlueprint.ok, true);
  assert.equal(autofixBlueprint.applied, true);
  assert.equal(autofixBlueprint.autofixLlmTokens, 0);
  assert.equal(autofixBlueprint.outOfScopeRolledBack, true);
  assert.equal(autofixBlueprint.tamperedScriptRejected, true);

  // Pillar 3: Sealed Holdout Anti-Gaming
  assert.equal(sealedHoldoutAntiGaming.ok, true);
  assert.equal(sealedHoldoutAntiGaming.preToolUseBlocksHoldoutRead, true);
  assert.equal(sealedHoldoutAntiGaming.rewardHackerBlockedByHoldout, true);
  assert.equal(sealedHoldoutAntiGaming.sanitizedSymptomsLeakZeroPaths, true);
  assert.equal(sealedHoldoutAntiGaming.genuineImplementationPassed, true);

  // Pillar 4: Fleet Resilience & Economics
  assert.equal(fleetResilienceAndEconomics.ok, true);
  assert.equal(fleetResilienceAndEconomics.sameFamilyProsecutorDistinctVariant, true);
  assert.equal(fleetResilienceAndEconomics.runwayDetectsExhaustion, true);
  assert.equal(fleetResilienceAndEconomics.ledgerSplitEconomicsExact, true);
});

test('individual v2.0 factory sub-benchmarks execute cleanly standalone and override pre-set AGB_CODEGRAPH=0', async () => {
  const hadCg = Object.prototype.hasOwnProperty.call(process.env, 'AGB_CODEGRAPH');
  const prevCg = process.env.AGB_CODEGRAPH;
  process.env.AGB_CODEGRAPH = '0';
  try {
    const p1 = runLiveKvCacheAndSlicingBenchmark();
    assert.equal(p1.ok, true);
    assert.equal(process.env.AGB_CODEGRAPH, '0');
  } finally {
    if (hadCg) process.env.AGB_CODEGRAPH = prevCg;
    else delete process.env.AGB_CODEGRAPH;
  }

  const p2 = await runLiveAutofixBlueprintBenchmark();
  assert.equal(p2.ok, true);
  assert.equal('tampered' in p2, false);

  const p3 = await runLiveSealedHoldoutAntiGamingBenchmark();
  assert.equal(p3.ok, true);

  const p4 = await runLiveFleetResilienceAndEconomicsBenchmark();
  assert.equal(p4.ok, true);
});

test('runLiveV20FactoryBenchmark succeeds standalone under NODE_ENV=production with NODE_TEST_CONTEXT unset, zero env mutations, and zero leftover temp directories', () => {
  const isolatedTmp = mkdtempSync(join(tmpdir(), 'agb-v20-prod-tmp-'));
  try {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    childEnv.NODE_ENV = 'production';
    childEnv.TMPDIR = isolatedTmp;
    childEnv.TMP = isolatedTmp;
    childEnv.TEMP = isolatedTmp;

    const script = [
      `import assert from 'node:assert/strict';`,
      `import { runLiveV20FactoryBenchmark } from ${JSON.stringify(pathToFileURL(BENCH_PATH).href)};`,
      `const snap = () => Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b));`,
      `const before = snap();`,
      `assert.equal(process.env.NODE_ENV, 'production');`,
      `assert.equal('NODE_TEST_CONTEXT' in process.env, false);`,
      `const result = await runLiveV20FactoryBenchmark();`,
      `const after = snap();`,
      `assert.deepEqual(after, before, 'process.env must be restored with zero mutations');`,
      `assert.equal(result.ok, true);`,
      `assert.equal(result.passedPillars, 4);`,
      `assert.equal(result.totalPillars, 4);`,
      `assert.equal('tampered' in result.pillars.autofixBlueprint, false);`,
      `process.stdout.write(JSON.stringify({ ok: result.ok, passedPillars: result.passedPillars }));`,
    ].join('\n');

    const res = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      {
        cwd: ROOT,
        env: childEnv,
        encoding: 'utf8',
        timeout: 60_000,
      }
    );

    assert.equal(res.status, 0, `child exited ${res.status}: stderr=${res.stderr}\nstdout=${res.stdout}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.deepEqual(parsed, { ok: true, passedPillars: 4 });
    assert.deepEqual(
      readdirSync(isolatedTmp),
      [],
      `expected zero leftover temp entries in ${isolatedTmp}, found: ${readdirSync(isolatedTmp).join(', ')}`
    );
  } finally {
    rmSync(isolatedTmp, { recursive: true, force: true });
  }
});

test('renderMarkdownReport Section 6n row 4 reflects v3.0.0 zero-Claude fallback wording', () => {
  const mk = () =>
    new Proxy(
      {},
      {
        get(_, k) {
          if (k === 'toLocaleString') return () => '0';
          if (k === 'toFixed') return () => '0.0';
          if (k === 'split') return () => [''];
          if (k === 'replace' || k === 'join') return () => '';
          if (k === 'map' || k === 'slice') return () => [];
          if (k === 'failedChecks') return [];
          if (k === 'length') return 0;
          if (k === Symbol.toPrimitive) return () => 0;
          if (k === 'perClass') return { 'spec-ambiguity-unicode': mk(), b: mk(), c: mk(), d: mk() };
          if (k === 'checks') return {};
          if (k === 'ci95') return [0, 0];
          return mk();
        },
      }
    );
  const md = renderMarkdownReport(mk());
  assert.match(md, /4\. Zero-Claude Fallback, Quota Runway & `FactoryLedger`/);
  assert.match(md, /when Claude pool is `0%`/);
  assert.doesNotMatch(md, /AcpReviewPool/);
});

