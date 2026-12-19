import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CACHED_MODELS_OUTPUT,
  parseAgyModelsOutput,
  auditModels,
  buildModelsReferencePayload,
  syncModels,
} from '../scripts/sync-models.mjs';
import { parseAgyModels, compareModelCatalog, checkModelCatalog } from '../lib/doctor-models.mjs';
import { ALL_MODELS } from '../lib/models.mjs';

test('parseAgyModels and parseAgyModelsOutput parse cached agy models table cleanly', () => {
  const slugs = parseAgyModels(CACHED_MODELS_OUTPUT);
  assert.equal(slugs.length, ALL_MODELS.length);
  const parsed = parseAgyModelsOutput(CACHED_MODELS_OUTPUT);
  assert.equal(parsed.length, ALL_MODELS.length);
  assert.ok(parsed.some((m) => m.slug === 'gemini-4-neon-high' && m.displayName === 'Gemini 4 Neon (High)'));
  assert.ok(parsed.some((m) => m.slug === 'gemini-4-neon-xhigh' && m.displayName === 'Gemini 4 Neon (XHigh)'));
  assert.ok(parsed.some((m) => m.slug === 'gemini-helium-high' && m.displayName === 'Gemini Helium (High)'));
  assert.ok(parsed.some((m) => m.slug === 'gemini-helium-xhigh' && m.displayName === 'Gemini Helium (XHigh)'));
  assert.ok(parsed.some((m) => m.slug === 'gemini-4-hydrogen-xhigh' && m.displayName === 'Gemini 4 Hydrogen (XHigh)'));
});

test('auditModels and compareModelCatalog report zero unmapped models on current catalog', () => {
  const live = parseAgyModelsOutput(CACHED_MODELS_OUTPUT);
  const audit = auditModels(live);
  assert.equal(audit.unmappedCount, 0);
  assert.deepEqual(audit.unmapped, []);

  const diff = compareModelCatalog(
    live.map((m) => m.slug),
    ALL_MODELS
  );
  assert.deepEqual(diff.retired, []);
  assert.deepEqual(diff.unrecognized, []);
});

test('syncModels --offline --write writes skills/adversarial-review/references/models.json in pure Node', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agb-sync-models-'));
  try {
    const res = syncModels({
      offline: true,
      check: true,
      write: true,
      rootDir: tmpRoot,
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    const outPath = join(tmpRoot, 'skills', 'adversarial-review', 'references', 'models.json');
    assert.ok(existsSync(outPath));
    const data = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(data.schema_version, '1.0');
    assert.equal(data.catalog.length, ALL_MODELS.length);
    assert.ok(data.code_lenses.correctness_redteam);
    assert.ok(data.plan_lenses.devils_advocate);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('checkModelCatalog honors AGB_SYNC_MODELS_OFFLINE=1 with explicit offline/info diagnostic', async () => {
  const res = await checkModelCatalog({
    env: { ...process.env, AGB_SYNC_MODELS_OFFLINE: '1' },
  });
  assert.equal(res.level, 'info');
  assert.match(res.detail, /offline/i);
  assert.match(res.detail, /skipped/i);
  assert.doesNotMatch(res.detail, /models match/);
  assert.match(res.fix, /AGB_SYNC_MODELS_OFFLINE/);

  // Also honors AGB_SYNC_MODELS_OFFLINE=1 even when a modelsPromise is supplied.
  const withPromise = await checkModelCatalog({
    env: { ...process.env, AGB_SYNC_MODELS_OFFLINE: '1' },
    modelsPromise: Promise.resolve('gemini-9-unknown-high\tGemini 9 Unknown (High)\n'),
  });
  assert.equal(withPromise.level, 'info');
  assert.match(withPromise.detail, /offline/i);
  assert.doesNotMatch(withPromise.detail, /models match/);
});

test('auditModels and buildModelsReferencePayload classify agy 1.5.20 sunset-overlap and enterprise slugs as ALIAS without polluting models.json', () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const live = parseAgyModelsOutput([
      CACHED_MODELS_OUTPUT,
      'gemini-4-argon-high\tGemini 4 Argon (High)',
      'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
      'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
      'gemini-3.7-flash-high\tGemini 3.7 Flash (High)',
    ].join('\n'));
    const audit = auditModels(live);
    assert.equal(audit.unmappedCount, 0);
    assert.deepEqual(audit.unmapped, []);
    assert.deepEqual(audit.unrecognized, []);
    assert.equal(warnings.length, 0, 'auditModels must not emit retirement stderr warnings');
    assert.equal(audit.report.find((r) => r.slug === 'gemini-4-argon-high')?.status, 'ALIAS');
    assert.equal(audit.report.find((r) => r.slug === 'gemini-3.7-flash-high')?.status, 'ALIAS');

    const payload = buildModelsReferencePayload(live);
    assert.equal(payload.catalog.length, ALL_MODELS.length, 'models.json catalog only emits canonical MAPPED models');
    assert.equal(payload.catalog.every((c) => c.status === 'MAPPED'), true);

    // Case-insensitive slug-only and displayName-only alias lookups both resolve to ALIAS.
    const mixedCaseAudit = auditModels([
      { slug: 'GEMINI-3.7-FLASH-HIGH', displayName: 'Unmapped Enterprise Label' },
      { slug: 'custom-vendor-slug', displayName: 'GEMINI 4 NEON (HIGH)' },
    ]);
    assert.equal(mixedCaseAudit.unmappedCount, 0);
    assert.equal(mixedCaseAudit.report[0].status, 'ALIAS');
    assert.equal(mixedCaseAudit.report[1].status, 'ALIAS');
  } finally {
    console.warn = origWarn;
  }
});
