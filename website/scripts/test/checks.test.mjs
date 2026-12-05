// §7.12: each check script against a passing and a failing fixture under fixtures/.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const run = (script, ...args) =>
  spawnSync(process.execPath, [path.join(HERE, '..', script), ...args], { encoding: 'utf8' });

for (const script of [
  'check-stale-claims.mjs',
  'check-evidence.mjs',
  'check-known-issues.mjs',
  'check-schema-drift.mjs',
])
  test(`${script} passes on the real site`, () => {
    const r = run(script);
    assert.equal(r.status, 0, r.stderr);
  });

test('check-stale-claims: pass fixture (design-history excluded), with and without --with-root', () => {
  for (const extra of [[], ['--with-root']]) {
    const r = run('check-stale-claims.mjs', '--repo', path.join(FIX, 'stale-claims/pass'), ...extra);
    assert.equal(r.status, 0, r.stderr);
  }
});

test('check-stale-claims: fail fixture reports file:line and claim id', () => {
  const r = run('check-stale-claims.mjs', '--repo', path.join(FIX, 'stale-claims/fail'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /website\/content\/docs\/a\.mdx:5: stale claim C1/);
  assert.match(r.stderr, /website\/content\/docs\/a\.mdx:6: stale claim C16/);
  assert.doesNotMatch(r.stderr, /README\.md/);
  const root = run('check-stale-claims.mjs', '--repo', path.join(FIX, 'stale-claims/fail'), '--with-root');
  assert.match(root.stderr, /README\.md:1: stale claim C30/);
});

test('check-stale-claims --final requires every claim id C1–C35', () => {
  const r = run('check-stale-claims.mjs', '--repo', path.join(FIX, 'stale-claims/pass'), '--final');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /C1 is not in any non-placeholder page's claims:/);
  assert.match(r.stderr, /C35 is not in any/);
});

test('check-evidence: pass fixture (placeholder claims skipped, plain blob/main file links allowed)', () => {
  const r = run('check-evidence.mjs', '--repo', path.join(FIX, 'evidence/pass'));
  assert.equal(r.status, 0, r.stderr);
});

test('check-evidence: fail fixture reports missing permalink and blob/main line anchors', () => {
  const r = run('check-evidence.mjs', '--repo', path.join(FIX, 'evidence/fail'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /website\/content\/docs\/a\.mdx:1: claim C5 has no \[C5\]/);
  assert.doesNotMatch(r.stderr, /claim C4/);
  assert.match(r.stderr, /website\/content\/docs\/a\.mdx:6: blob\/main link with a line anchor/);
  assert.match(r.stderr, /website\/generated\/x\.mdx:1: blob\/main link with a line anchor/);
});

test('check-known-issues: pass while T-CODE-FIXES-AUDIT is not archived', () => {
  const r = run('check-known-issues.mjs', '--repo', path.join(FIX, 'known-issues/pass'));
  assert.equal(r.status, 0, r.stderr);
});

test('check-known-issues: fails once the ticket is archived, and on an out-of-range item', () => {
  const a = run('check-known-issues.mjs', '--repo', path.join(FIX, 'known-issues/fail-archived'));
  assert.equal(a.status, 1);
  assert.match(a.stderr, /a\.mdx:5: T-CODE-FIXES-AUDIT is archived/);
  const b = run('check-known-issues.mjs', '--repo', path.join(FIX, 'known-issues/fail-item'));
  assert.equal(b.status, 1);
  assert.match(b.stderr, /a\.mdx:5: Known issue callout needs "item N" with N in 1–9/);
});

test('check-schema-drift: pass fixture (placeholder page skipped)', () => {
  const r = run('check-schema-drift.mjs', '--repo', path.join(FIX, 'schema-drift/pass'));
  assert.equal(r.status, 0, r.stderr);
});

test('check-schema-drift: fail fixture names the missing field with file:line', () => {
  const r = run('check-schema-drift.mjs', '--repo', path.join(FIX, 'schema-drift/fail'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /plan-schema\.mdx:7: TypeTable field ghostField not found in lib\/plan\.mjs/);
  assert.doesNotMatch(r.stderr, /field repo/);
});

test('homepage and docs intro benchmark summaries stay aligned with canonical benchmarks.mdx and evals/baseline.json', () => {
  const websiteRoot = path.join(HERE, '..', '..');
  const homePage = readFileSync(path.join(websiteRoot, 'app', '(home)', 'page.tsx'), 'utf8');
  const docsIndex = readFileSync(path.join(websiteRoot, 'content', 'docs', 'index.mdx'), 'utf8');
  const tokenEffDoc = readFileSync(
    path.join(websiteRoot, 'content', 'docs', 'concepts', 'token-efficiency.mdx'),
    'utf8',
  );
  const benchmarksDoc = readFileSync(path.join(websiteRoot, 'content', 'docs', 'reference', 'benchmarks.mdx'), 'utf8');
  const baseline = JSON.parse(readFileSync(path.join(websiteRoot, '..', 'evals', 'baseline.json'), 'utf8'));

  assert.equal(Object.keys(baseline.ratchets).length, 34, 'expected 34 CI ratchets in evals/baseline.json');
  const dgVerif = baseline.referenceMetrics.decisionGemmaVerificationBillableTokens.toLocaleString('en-US');
  const dgBillable = baseline.referenceMetrics.decisionGemmaTotalBillableTokens.toLocaleString('en-US');
  const dgInput = baseline.referenceMetrics.decisionGemmaSystem1InputTokens.toLocaleString('en-US');
  const dgWireSave = `${baseline.referenceMetrics.decisionGemmaSharedInputWireSavingsVsJevPct.toFixed(2)}%`;
  const dgVerifPreV2Save = `${baseline.referenceMetrics.decisionGemmaVerificationTokenReductionVsPreV2Pct.toFixed(2)}%`;
  const dgPreV2Save = `${baseline.referenceMetrics.decisionGemmaTokenReductionVsPreV2Pct.toFixed(2)}%`;
  const kvPrefixPct = `${baseline.referenceMetrics.v20KvCacheSharedPrefixPct.toFixed(1)}%`;

  const recallPct = `${(baseline.referenceMetrics.accProsecutionRecall * 100).toFixed(1)}%`;
  const escapePct = `${(baseline.referenceMetrics.accProsecutionEscapeRate * 100).toFixed(1)}%`;
  const safetyPct = `${(baseline.referenceMetrics.accSafetyHazardBlockRate * 100).toFixed(1)}%`;

  for (const token of [
    '138.5s',
    '132.0s',
    '2.08x faster',
    '7.40 / min',
    `${recallPct} caught`,
    `${escapePct} escape`,
    `${safetyPct} blocked`,
    '156/156 attacks stopped',
    'Parametric model · 100 trials × 5 defect classes (500 draws)',
    'Where do the 500 bug draws come from?',
    '73.1s saved · 51.4%',
    '33.5s saved · 23.6%',
    'Baseline specification &amp; benchmark receipts',
    '20261030',
    'docs/calibration',
    'evals/scenarios.mjs',
    'evals/baseline.json',
    '34 CI ratchets',
    'gemini-decision-1',
    'agbFlashJsonGate',
    dgVerif,
    dgBillable,
    dgInput,
    dgWireSave,
    dgVerifPreV2Save,
    dgPreV2Save,
    kvPrefixPct,
    'agb holdout',
  ]) {
    assert.ok(homePage.includes(token), `expected website/app/(home)/page.tsx to include "${token}"`);
  }

  for (const token of [
    '138.5s',
    '132.0s',
    '2.08x',
    recallPct,
    escapePct,
    safetyPct,
    '156/156',
    '20261030',
    'gemini-decision-1',
    'agbFlashJsonGate',
    dgVerif,
    dgBillable,
    dgWireSave,
    dgVerifPreV2Save,
    dgPreV2Save,
    kvPrefixPct,
    'agb holdout',
    '34',
  ]) {
    assert.ok(docsIndex.includes(token), `expected website/content/docs/index.mdx to include "${token}"`);
  }

  for (const token of [
    'gemini-decision-1',
    'agbFlashJsonGate',
    'agbPerItemSystem1Jev',
    'agbDecisionGemma',
    dgVerif,
    dgBillable,
    dgInput,
    dgWireSave,
    dgVerifPreV2Save,
    dgPreV2Save,
    '24 / 24',
    'npm run eval:decisions',
  ]) {
    assert.ok(
      tokenEffDoc.includes(token),
      `expected website/content/docs/concepts/token-efficiency.mdx to include "${token}"`,
    );
  }

  for (const docToken of [
    '138.5s',
    '132.0s',
    recallPct,
    escapePct,
    safetyPct,
    '73.1s',
    '33.5s',
    '100` attack + `20` benign',
    'Baseline Models, Controlled Variables, and Evidence Receipts',
    'Where Do the "500 Defects" and "300 Safety Hazards" Come From?',
    'No external 500-diff SWE-bench-style bug dataset is claimed.',
    '8-Arm Decision Gemma and Token-Efficiency Comparator',
    'v2.0 Software Factory Live Capability Benchmarks',
    'agbFlashJsonGate',
    dgVerif,
    dgBillable,
    dgInput,
    dgWireSave,
    dgVerifPreV2Save,
    dgPreV2Save,
    kvPrefixPct,
    'agb holdout',
    '34',
  ]) {
    assert.ok(benchmarksDoc.includes(docToken), `expected benchmarks.mdx to include "${docToken}"`);
  }

  // Verify every /docs/reference/benchmarks#<fragment> link resolves to a real heading slug in benchmarks.mdx
  const slugifyHeading = (heading) =>
    heading
      .trim()
      .toLowerCase()
      .replace(/[`*"'.,?!:;()[\]{}/\\]/g, '')
      .replace(/\s+/g, '-');
  const benchmarkHeadingSlugs = new Set(
    [...benchmarksDoc.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slugifyHeading(m[1])),
  );
  for (const [label, source] of [
    ['page.tsx', homePage],
    ['index.mdx', docsIndex],
    ['token-efficiency.mdx', tokenEffDoc],
  ]) {
    for (const m of source.matchAll(/\/docs\/reference\/benchmarks#([a-z0-9-]+)/g)) {
      assert.ok(benchmarkHeadingSlugs.has(m[1]), `${label} links to missing benchmarks.mdx heading anchor #${m[1]}`);
    }
  }

  // F-014: verify every arm's verification and end-to-end token cells across page.tsx, token-efficiency.mdx, and benchmarks.mdx
  // match the generated Section 6l table in docs/benchmarks/marketplace-eval-report.md.
  const evalReport = readFileSync(
    path.join(websiteRoot, '..', 'docs', 'benchmarks', 'marketplace-eval-report.md'),
    'utf8',
  );
  const section6l = evalReport.split('### 6l. 8-Arm Decision Gemma')[1]?.split('### 6m.')[0] ?? '';
  const stripMd = (s) => s.replace(/\*\*/g, '').replace(/`/g, '').trim();
  const parsedRows = [...section6l.matchAll(/^\|\s*\*\*\d+\.\s*`([A-Za-z0-9]+)`[^|]*\|(.+)\|$/gm)].map((m) => {
    const cells = m[2].split('|').map(stripMd);
    return {
      arm: m[1],
      buildPlusVerif: cells[0],
      gateReqs: cells[1],
      httpPosts: cells[2],
      sys1In: cells[3],
      outTok: cells[4],
      verifTok: cells[5],
      totalTok: cells[6],
    };
  });
  assert.equal(parsedRows.length, 8, 'expected 8 comparator rows in marketplace-eval-report.md Section 6l');
  for (const row of parsedRows) {
    for (const [docName, docText] of [
      ['page.tsx', homePage],
      ['token-efficiency.mdx', tokenEffDoc],
      ['benchmarks.mdx', benchmarksDoc],
    ]) {
      assert.ok(docText.includes(row.arm), `expected ${docName} to include arm ${row.arm}`);
      assert.ok(
        docText.includes(row.verifTok),
        `expected ${docName} to include verification tokens ${row.verifTok} for ${row.arm}`,
      );
      assert.ok(
        docText.includes(row.totalTok),
        `expected ${docName} to include end-to-end tokens ${row.totalTok} for ${row.arm}`,
      );
    }
  }
});
