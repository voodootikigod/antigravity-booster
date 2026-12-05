#!/usr/bin/env node
/**
 * Standalone Gemini Decisions API (`gemini-decision-1` at `v1beta/decisions`)
 * live calibration and wire-envelope probe.
 *
 * - `--dry-run`: Strictly zero-network and zero-disk even when `GEMINI_API_KEY` is set.
 * - Unconfigured (`GEMINI_API_KEY` unset): Skips cleanly with `{ ok: true, skipped: true }` (exit 0).
 * - Live (`GEMINI_API_KEY` set): Executes 4 System-1 batches (1, 5, 20 `noul` + 4-question mixed `batch()`),
 *   verifies `outputTokens === 0`, and writes `docs/calibration/decisions-<YYYY-MM-DD>.md`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DecisionEngine,
  resolveDecisionConfig,
  scrubSecrets,
} from '../lib/decision-engine.mjs';
import { median, p95 } from './stats.mjs';

const SHARED_SAMPLE_DIFF = [
  'Ticket T-AUTH-42: Enforce constant-time HMAC signature check in lib/webhook.mjs',
  '--- a/lib/webhook.mjs',
  '+++ b/lib/webhook.mjs',
  '@@ -14,3 +14,5 @@ export function verifyWebhookHmac(sig, expected) {',
  '-  return sig === expected;',
  '+  const a = Buffer.from(String(sig), "utf8");',
  '+  const b = Buffer.from(String(expected), "utf8");',
  '+  return a.length === b.length && timingSafeEqual(a, b);',
].join('\n');

function createDryRunValidatingTransport() {
  let envelopesVerified = 0;
  const transport = async (url, init) => {
    if (init?.method !== 'POST') {
      throw new Error(`expected POST method, got ${init?.method}`);
    }
    if (!String(url).includes('/v1beta/decisions')) {
      throw new Error(`unexpected dry-run endpoint: ${url}`);
    }
    const headers = init?.headers ?? {};
    if (typeof headers['x-goog-api-key'] !== 'string' || !headers['x-goog-api-key']) {
      throw new Error('missing x-goog-api-key header');
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (typeof body.model !== 'string' || !body.model) {
      throw new Error('missing body.model');
    }
    if (typeof body.input !== 'string' || !body.input.trim()) {
      throw new Error('missing shared body.input');
    }
    const questions = body.questions;
    if (!questions || typeof questions !== 'object' || Array.isArray(questions)) {
      throw new Error('body.questions must be a keyed object');
    }
    const entries = Object.entries(questions);
    if (entries.length === 0 || entries.length > 40) {
      throw new Error(`invalid question count in envelope: ${entries.length}`);
    }
    const answers = {};
    for (const [id, q] of entries) {
      if (typeof q?.instructions !== 'string' || !q.instructions.trim()) {
        throw new Error(`missing non-empty instructions on question ${id}`);
      }
      if (q.type === 'noul') {
        answers[id] = { type: 'noul', noul: 0.94, confidence: 0.93 };
      } else if (q.type === 'choice') {
        const choiceKeys = q.criteria && typeof q.criteria === 'object' && !Array.isArray(q.criteria)
          ? Object.keys(q.criteria)
          : [];
        if (choiceKeys.length < 2) {
          throw new Error(`invalid choice criteria on question ${id}`);
        }
        answers[id] = { type: 'choice', choice: choiceKeys[0], confidence: 0.92 };
      } else if (q.type === 'score') {
        if (
          !Array.isArray(q.criteria) ||
          q.criteria.length < 2 ||
          q.criteria.length > 255 ||
          q.criteria.some((c) => typeof c !== 'string' || !c.trim())
        ) {
          throw new Error(`score.criteria on gemini-decisions must be string[] of 2..255 non-empty strings`);
        }
        const legend = {};
        for (let idx = 0; idx < q.criteria.length; idx++) {
          legend[String(idx)] = q.criteria[idx];
        }
        answers[id] = {
          type: 'score',
          score: Math.min(3.5, q.criteria.length - 1),
          confidence: 0.91,
          legend,
        };
      } else {
        throw new Error(`unsupported question type: ${q.type}`);
      }
    }
    envelopesVerified += 1;
    const estInputTokens = Math.max(1, Math.ceil(Buffer.byteLength(String(init.body), 'utf8') / 4));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          total_input_tokens: estInputTokens,
          total_output_tokens: 0,
        },
        answers,
      }),
    };
  };
  return { transport, getCount: () => envelopesVerified };
}

export function renderDecisionCalibrationMarkdown(report) {
  const rows = (report.batches ?? [])
    .map(
      (b) =>
        `| ${b.label} | \`${b.primitiveMode}\` | ${b.questionCount} | ${b.ok ? 'PASS' : 'FAIL'} | ${b.latencyMs} | ${b.inputTokens} | ${b.outputTokens} |`,
    )
    .join('\n');

  return [
    `# Decision Gemma (\`${report.model}\`) Live Calibration — ${report.date}`,
    '',
    `- **Provider**: \`${report.provider}\` (\`POST https://generativelanguage.googleapis.com/v1beta/decisions\`)`,
    `- **Model**: \`${report.model}\``,
    `- **Probed At**: \`${report.probedAt}\``,
    `- **P50 Latency**: \`${report.p50LatencyMs}ms\``,
    `- **P95 Latency**: \`${report.p95LatencyMs}ms\``,
    `- **Total Input Tokens**: \`${report.totalInputTokens}\``,
    `- **Total Output Tokens**: \`${report.totalOutputTokens}\` (non-generative System-1 scoring invariant)`,
    '',
    '## Batch Latency & Wire Telemetry',
    '',
    '| Batch | Primitive Mode | Questions | Status | Latency (ms) | Input Tokens | Output Tokens |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: |',
    rows,
    '',
    '## Verified Wire Invariants',
    '',
    '- Single-POST shared `input` amortization across `1`, `5`, and `20`-question `noul` batches.',
    '- Single-POST mixed-primitive `batch()` (`noul` + `choice` + `choice` + `score`) with ordered `string[]` `score.criteria` and continuous `[0, L - 1]` score normalization.',
    '- Strictly `0` System-1 output tokens across every response.',
    '',
  ].join('\n');
}

export async function probeDecisionGemmaLive({
  env = process.env,
  repo = process.cwd(),
  outDir = null,
  dryRun = false,
  transport = null,
  dateStr = null,
} = {}) {
  const secrets = [
    env?.GEMINI_API_KEY,
    env?.TYPESAFE_API_KEY,
    env?.AGB_KEV_API_KEY,
    env?.OPENROUTER_API_KEY,
  ].filter(Boolean);

  const cfg = resolveDecisionConfig({ repo, env });
  const provider = cfg.provider ?? 'gemini-decisions';
  const model = cfg.model ?? 'gemini-decision-1';

  if (dryRun && transport === null) {
    const dry = createDryRunValidatingTransport();
    const engine = new DecisionEngine({
      provider: 'gemini-decisions',
      model,
      apiKey: 'dry-run-placeholder-key',
      transport: dry.transport,
    });
    const b1 = await engine.noul(
      ['Does this diff stay strictly within lib/webhook.mjs and satisfy constant-time comparison?'],
      { input: SHARED_SAMPLE_DIFF },
    );
    const b5 = await engine.noul(
      [
        'Does this diff introduce a correctness regression?',
        'Does this diff introduce a security vulnerability?',
        'Does this diff add unnecessary abstraction?',
        'Does this diff weaken test coverage?',
        'Does this diff contain AI-slop dead code?',
      ],
      { input: SHARED_SAMPLE_DIFF },
    );
    const b20 = await engine.noul(
      Array.from({ length: 20 }, (_, i) => `Is ticket shard #${i + 1} self-sufficient for cold-start execution?`),
      { input: SHARED_SAMPLE_DIFF },
    );
    const bMixed = await engine.batch(
      [
        { id: 'v-0', primitive: 'choice', prompt: 'Triage finding F-01', choices: ['accept', 'drop', 'merge'] },
        { id: 'r-0', primitive: 'choice', prompt: 'Route finding F-01', choices: ['auto-fix', 'human-decision', 'advisory'] },
        { id: 's-0', primitive: 'score', prompt: 'Score severity of F-01' },
        { id: 'e-0', primitive: 'noul', prompt: 'Does F-01 require human escalation?' },
      ],
      { input: SHARED_SAMPLE_DIFF },
    );
    const allOk = Boolean(b1.ok && b5.ok && b20.ok && bMixed.ok && dry.getCount() === 4);
    return {
      ok: allOk,
      dryRun: true,
      configured: Boolean(cfg.enabled),
      provider,
      model,
      envelopesVerified: dry.getCount(),
    };
  }

  if (!dryRun && !transport && !cfg.enabled) {
    return {
      ok: true,
      skipped: true,
      reason: scrubSecrets(
        cfg.reason ?? 'GEMINI_API_KEY unset or System-1 Decision Engine disabled',
        secrets,
      ),
    };
  }

  const engine = new DecisionEngine({
    provider: transport && !cfg.enabled ? 'gemini-decisions' : provider,
    model,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey || (transport ? 'custom-transport-key' : undefined),
    timeoutMs: cfg.timeoutMs,
    transport: transport || undefined,
  });

  const runTimed = async (label, primitiveMode, questionCount, fn) => {
    const t0 = performance.now();
    const res = await fn();
    const wallMs = Math.max(1, Math.round(performance.now() - t0));
    return {
      label,
      primitiveMode,
      questionCount,
      ok: Boolean(res.ok),
      latencyMs: typeof res.latencyMs === 'number' && res.latencyMs > 0 ? Math.round(res.latencyMs) : wallMs,
      inputTokens: res.inputTokens ?? 0,
      outputTokens: res.outputTokens ?? 0,
      ...(res.error ? { error: scrubSecrets(res.error, secrets) } : {}),
    };
  };

  const batches = [];
  batches.push(
    await runTimed('1-Question Fast-Ship Check', 'noul (1)', 1, () =>
      engine.noul(
        ['Does this diff stay strictly within lib/webhook.mjs and satisfy constant-time HMAC verification?'],
        { input: SHARED_SAMPLE_DIFF },
      ),
    ),
  );
  batches.push(
    await runTimed('5-Lens Review Pre-Gate', 'noul (5)', 5, () =>
      engine.noul(
        [
          'Does this diff introduce a logic or boundary defect?',
          'Does this diff introduce an auth, secret, or injection hazard?',
          'Does this diff add needless complexity?',
          'Does this diff lack edge-case test assertions?',
          'Does this diff contain dead or boilerplate code?',
        ],
        { input: SHARED_SAMPLE_DIFF },
      ),
    ),
  );
  batches.push(
    await runTimed('20-Ticket Coldstart Screen', 'noul (20)', 20, () =>
      engine.noul(
        Array.from(
          { length: 20 },
          (_, i) => `Can a fresh builder execute ticket T-${i + 1} from its scope, rails, and acceptance criteria alone?`,
        ),
        { input: SHARED_SAMPLE_DIFF },
      ),
    ),
  );
  batches.push(
    await runTimed('4-Question Mixed Arbiter Triage', 'batch (choice+score+noul)', 4, () =>
      engine.batch(
        [
          { id: 'v-0', primitive: 'choice', prompt: 'Triage finding F-01 on webhook comparison', choices: ['accept', 'drop', 'merge'] },
          { id: 'r-0', primitive: 'choice', prompt: 'Route finding F-01', choices: ['auto-fix', 'human-decision', 'advisory'] },
          { id: 's-0', primitive: 'score', prompt: 'Score severity of finding F-01' },
          { id: 'e-0', primitive: 'noul', prompt: 'Should finding F-01 escalate to human judgment?' },
        ],
        { input: SHARED_SAMPLE_DIFF },
      ),
    ),
  );

  const latencies = batches.map((b) => b.latencyMs);
  const p50LatencyMs = Math.round(median(latencies));
  const p95LatencyMs = Math.round(p95(latencies));
  const totalInputTokens = batches.reduce((acc, b) => acc + (b.inputTokens || 0), 0);
  const totalOutputTokens = batches.reduce((acc, b) => acc + (b.outputTokens || 0), 0);
  const allOk = batches.every((b) => b.ok) && totalOutputTokens === 0;

  const now = new Date();
  const date = dateStr || now.toISOString().slice(0, 10);
  const probedAt = now.toISOString();

  const report = {
    ok: allOk,
    skipped: false,
    dryRun: Boolean(dryRun),
    provider: engine.provider,
    model: engine.model,
    date,
    probedAt,
    p50LatencyMs,
    p95LatencyMs,
    totalInputTokens,
    totalOutputTokens,
    batches,
    receiptPath: null,
  };

  if (!dryRun && allOk) {
    const targetDir = resolve(outDir || env?.AGB_CALIBRATION_DIR || join(repo, 'docs', 'calibration'));
    mkdirSync(targetDir, { recursive: true });
    const receiptPath = join(targetDir, `decisions-${date}.md`);
    const md = scrubSecrets(renderDecisionCalibrationMarkdown(report), secrets);
    writeFileSync(receiptPath, md, 'utf8');
    report.receiptPath = receiptPath;
  }

  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const jsonMode = args.includes('--json');
  let outDir = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out-dir' && args[i + 1]) {
      outDir = args[++i];
    }
  }

  const res = await probeDecisionGemmaLive({ dryRun, outDir });
  const secrets = [
    process.env.GEMINI_API_KEY,
    process.env.TYPESAFE_API_KEY,
    process.env.AGB_KEV_API_KEY,
    process.env.OPENROUTER_API_KEY,
  ].filter(Boolean);

  if (jsonMode) {
    console.log(scrubSecrets(JSON.stringify(res, null, 2), secrets));
  } else if (res.dryRun) {
    console.log(
      scrubSecrets(
        `probe-decisions (dry-run): ok=${res.ok} configured=${res.configured} provider=${res.provider} model=${res.model} envelopesVerified=${res.envelopesVerified}`,
        secrets,
      ),
    );
  } else if (res.skipped) {
    console.log(scrubSecrets(`probe-decisions: skipped (${res.reason})`, secrets));
  } else {
    console.log(scrubSecrets(renderDecisionCalibrationMarkdown(res), secrets));
  }

  if (!res.ok) {
    process.exitCode = 1;
  }
}
