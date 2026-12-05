import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeDecisionGemmaLive } from '../evals/probe-decisions.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('probeDecisionGemmaLive: --dry-run makes zero network calls and writes zero files even when GEMINI_API_KEY is set', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'agb-probe-dry-'));
  const origFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = async () => {
    fetchCalled += 1;
    throw new Error('globalThis.fetch must never be invoked in dryRun mode');
  };
  try {
    const res = await probeDecisionGemmaLive({
      dryRun: true,
      outDir,
      env: { GEMINI_API_KEY: 'AIzaSyFakeSecretKeyNeverSend123456' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.configured, true);
    assert.equal(res.provider, 'gemini-decisions');
    assert.equal(res.model, 'gemini-decision-1');
    assert.equal(res.envelopesVerified, 4);
    assert.equal(fetchCalled, 0, 'dryRun must never invoke globalThis.fetch');
    assert.deepEqual(readdirSync(outDir), [], 'dryRun must not write any files');
  } finally {
    globalThis.fetch = origFetch;
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('probeDecisionGemmaLive: skips cleanly offline when GEMINI_API_KEY is unset', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'agb-probe-skip-'));
  try {
    const res = await probeDecisionGemmaLive({
      dryRun: false,
      outDir,
      repo: outDir,
      env: {},
    });
    assert.equal(res.ok, true);
    assert.equal(res.skipped, true);
    assert.equal(typeof res.reason, 'string');
    assert.deepEqual(readdirSync(outDir), []);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('probeDecisionGemmaLive: custom transport executes 4 batches, verifies 0 output tokens, scrubs secrets, and writes receipt', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'agb-probe-live-'));
  const secretKey = 'AIzaSyTestSecretKeyForRedaction999999';
  const seenCounts = [];
  try {
    const res = await probeDecisionGemmaLive({
      dryRun: false,
      outDir,
      dateStr: '2026-12-05',
      env: { GEMINI_API_KEY: secretKey },
      transport: async (_url, init) => {
        assert.equal(init.headers['x-goog-api-key'], secretKey);
        const body = JSON.parse(init.body);
        const entries = Object.entries(body.questions);
        seenCounts.push(entries.length);
        const answers = {};
        for (const [id, q] of entries) {
          assert.equal(typeof q.instructions, 'string');
          assert.ok(q.instructions.trim().length > 0);
          if (q.type === 'noul') answers[id] = { type: 'noul', noul: 0.91, confidence: 0.94 };
          else if (q.type === 'choice') {
            const keys = Object.keys(q.criteria);
            answers[id] = { type: 'choice', choice: keys[0], confidence: 0.92 };
          }
          else if (q.type === 'score') {
            assert.ok(Array.isArray(q.criteria));
            answers[id] = {
              type: 'score',
              score: 3.25,
              confidence: 0.91,
              legend: { 0: q.criteria[0], [String(q.criteria.length - 1)]: q.criteria.at(-1) },
            };
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            usage: { total_input_tokens: 120 + entries.length * 10, total_output_tokens: 0 },
            answers,
          }),
        };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.skipped, false);
    assert.deepEqual(seenCounts, [1, 5, 20, 4]);
    assert.equal(res.totalOutputTokens, 0);
    assert.ok(res.totalInputTokens > 0);
    assert.ok(res.p50LatencyMs >= 1);
    assert.ok(res.p95LatencyMs >= res.p50LatencyMs);
    assert.equal(res.receiptPath, join(outDir, 'decisions-2026-12-05.md'));
    assert.equal(existsSync(res.receiptPath), true);

    const md = readFileSync(res.receiptPath, 'utf8');
    assert.match(md, /Decision Gemma \(`gemini-decision-1`\) Live Calibration — 2026-12-05/);
    assert.match(md, /## Batch Latency & Wire Telemetry/);
    assert.match(md, /Total Output Tokens.*`0`/);
    assert.equal(md.includes('[REDACTED]'), false, 'clean calibration markdown must not trigger false-positive redaction');
    assert.equal(md.includes(secretKey), false, 'API key must never appear in calibration markdown');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('probe-decisions CLI: --dry-run --json exits 0 without network calls, file writes, or secret leakage', () => {
  const secret = 'test-key-never-send-987654321';
  const r = spawnSync(
    process.execPath,
    ['evals/probe-decisions.mjs', '--dry-run', '--json'],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, GEMINI_API_KEY: secret },
      encoding: 'utf8',
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.includes(secret), false);
  assert.equal(r.stderr.includes(secret), false);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.configured, true);
  assert.equal(parsed.envelopesVerified, 4);
});
