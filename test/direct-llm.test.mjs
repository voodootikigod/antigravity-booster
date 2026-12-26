import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeDirectoryStore, ticketFilename } from '@adlc/tickets';
import {
  isDirectLlmAvailable,
  sanitizeGeminiSchema,
  callDirectLlm,
} from '../lib/direct-llm.mjs';
import { prosecute } from '../lib/prosecute.mjs';
import { reviewFleet, triageFindings } from '../lib/review.mjs';
import { runTicketHandoff } from '../lib/handoff.mjs';
import { PROSECUTION_VERDICT_SCHEMA } from '../lib/schemas.mjs';

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch {}
      const out = await handler({ req, raw, body: parsed });
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('sanitizeGeminiSchema strips additionalProperties/$schema and converts nullable type arrays', () => {
  const cleaned = sanitizeGeminiSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'note'],
    properties: {
      verdict: { type: 'string', enum: ['ship', 'block'] },
      note: { type: ['string', 'null'], description: 'optional note' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { claim: { type: 'string' } },
        },
      },
    },
  });
  assert.equal('$schema' in cleaned, false);
  assert.equal('additionalProperties' in cleaned, false);
  assert.deepEqual(cleaned.properties.note, { type: 'string', nullable: true, description: 'optional note' });
  assert.equal('additionalProperties' in cleaned.properties.items.items, false);
});

test('isDirectLlmAvailable enforces opt-out, key presence, URL validation, and never exposes apiKey', () => {
  assert.deepEqual(
    isDirectLlmAvailable({ env: { GEMINI_API_KEY: 'AIzaTestSecret12345', AGB_DIRECT_LLM: '0' } }),
    { available: false, provider: null, directModel: null, reason: 'disabled' }
  );
  assert.equal(isDirectLlmAvailable({ env: {} }).available, false);
  const badUrl = isDirectLlmAvailable({
    env: { GEMINI_API_KEY: 'AIzaTestSecret12345', AGB_DIRECT_LLM_URL: 'http://example.com/v1' },
  });
  assert.equal(badUrl.available, false);
  assert.equal(badUrl.reason, 'invalid_url');

  const ok = isDirectLlmAvailable({
    model: 'gemini-helium-medium',
    env: { GEMINI_API_KEY: 'AIzaTestSecret12345' },
  });
  assert.equal(ok.available, true);
  assert.equal(ok.provider, 'gemini');
  assert.equal(ok.directModel, 'gemini-2.5-flash');
  assert.equal('apiKey' in ok, false);

  const claude = isDirectLlmAvailable({
    model: 'claude-opus-5-5-high',
    env: { ANTHROPIC_API_KEY: 'sk-ant-TestSecret123456' },
  });
  assert.equal(claude.provider, 'anthropic');
  assert.equal(claude.directModel, 'claude-opus-4-20250514');
});

test('callDirectLlm: Gemini and Anthropic happy paths, telemetry, schema check, 429, and secret scrubbing', async () => {
  const seen = [];
  let mode = 'gemini-ok';
  const { server, url } = await startMockServer(({ req, body }) => {
    seen.push({ headers: req.headers, body });
    if (mode === 'gemini-ok') {
      return {
        body: {
          candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: 'ship', findings: [] }) }] } }],
          usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 15 },
        },
      };
    }
    if (mode === 'anthropic-ok') {
      return {
        body: {
          content: [{ type: 'text', text: '```json\n{"verdict":"ship","findings":[]}\n```' }],
          usage: { input_tokens: 90, cache_read_input_tokens: 10, output_tokens: 12 },
        },
      };
    }
    if (mode === 'schema-bad') {
      return {
        body: {
          candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: 'maybe' }) }] } }],
        },
      };
    }
    if (mode === 'rate-limit') {
      return {
        status: 429,
        body: 'quota exceeded for AIza1234567890abcdef and sk-ant-secretkey123456789',
      };
    }
    return { status: 500, body: 'boom' };
  });

  try {
    const gemRes = await callDirectLlm({
      model: 'gemini-4-neon-high',
      prompt: 'audit diff',
      jsonSchema: PROSECUTION_VERDICT_SCHEMA,
      env: { GEMINI_API_KEY: 'AIzaGeminiKey12345', AGB_DIRECT_LLM_URL: url },
    });
    assert.equal(gemRes.ok, true, gemRes.error);
    assert.equal(gemRes.provider, 'direct-https');
    assert.equal(gemRes.directModel, 'gemini-2.5-pro');
    assert.deepEqual(gemRes.data, { verdict: 'ship', findings: [] });
    assert.deepEqual(gemRes.telemetry, { uncachedInputTokens: 100, cachedTokens: 20, outputTokens: 15 });
    assert.equal(seen[0].headers['x-goog-api-key'], 'AIzaGeminiKey12345');
    assert.equal('additionalProperties' in seen[0].body.generationConfig.responseSchema, false);

    mode = 'anthropic-ok';
    const antRes = await callDirectLlm({
      model: 'claude-sonnet-5-5-medium',
      prompt: 'audit diff',
      jsonSchema: PROSECUTION_VERDICT_SCHEMA,
      env: { ANTHROPIC_API_KEY: 'sk-ant-TestAnthropic99999', AGB_DIRECT_LLM_URL: url },
    });
    assert.equal(antRes.ok, true, antRes.error);
    assert.equal(antRes.directModel, 'claude-sonnet-4-20250514');
    assert.deepEqual(antRes.telemetry, { uncachedInputTokens: 90, cachedTokens: 10, outputTokens: 12 });
    assert.equal(seen[1].headers['x-api-key'], 'sk-ant-TestAnthropic99999');
    assert.equal(seen[1].headers['anthropic-version'], '2023-06-01');

    mode = 'schema-bad';
    const badSchema = await callDirectLlm({
      model: 'gemini-4-neon-high',
      prompt: 'audit diff',
      jsonSchema: PROSECUTION_VERDICT_SCHEMA,
      env: { GEMINI_API_KEY: 'AIzaGeminiKey12345', AGB_DIRECT_LLM_URL: url },
    });
    assert.equal(badSchema.ok, false);
    assert.equal(badSchema.kind, 'schema_violation');

    mode = 'rate-limit';
    const rl = await callDirectLlm({
      model: 'gemini-4-neon-high',
      prompt: 'audit diff',
      jsonSchema: PROSECUTION_VERDICT_SCHEMA,
      env: { GEMINI_API_KEY: 'AIzaGeminiKey12345', AGB_DIRECT_LLM_URL: url },
    });
    assert.equal(rl.ok, false);
    assert.equal(rl.rateLimited, true);
    assert.equal(rl.kind, 'rate_limit');
    assert.doesNotMatch(rl.error, /AIza1234567890abcdef/);
    assert.doesNotMatch(rl.error, /sk-ant-secretkey123456789/);
    assert.match(rl.error, /\[REDACTED\]/);
  } finally {
    await closeServer(server);
  }
});

test('prosecute(), reviewFleet() arbiter/lens, and runTicketHandoff() use direct HTTPS fallback when agy is unavailable or AGB_DIRECT_LLM=1', async () => {
  const seenPrompts = [];
  const { server, url } = await startMockServer(({ body }) => {
    const promptText = body?.contents?.[0]?.parts?.[0]?.text ?? '';
    seenPrompts.push(promptText);
    const props = body?.generationConfig?.responseSchema?.properties ?? {};
    const required = Array.isArray(body?.generationConfig?.responseSchema?.required)
      ? body.generationConfig.responseSchema.required
      : [];
    if (props.triaged) {
      return {
        body: {
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  gate_verdict: 'SHIP',
                  summary: 'direct arbiter ok',
                  triaged: [{ id: 'F-001', severity: 'low', claim: 'arbiter-check-token', verdict: 'drop', reason: 'minor style' }],
                }),
              }],
            },
          }],
          usageMetadata: { promptTokenCount: 30, cachedContentTokenCount: 0, candidatesTokenCount: 10 },
        },
      };
    }
    if (required.includes('verdict')) {
      return {
        body: {
          candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: 'ship', findings: [] }) }] } }],
          usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 0, candidatesTokenCount: 8 },
        },
      };
    }
    return {
      body: {
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                findings: [{ severity: 'high', file: 'src/widget.mjs', claim: 'missing edge check' }],
              }),
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 40, cachedContentTokenCount: 0, candidatesTokenCount: 10 },
      },
    };
  });

  const repo = mkdtempSync(join(tmpdir(), 'agb-dllm-'));
  const sideDir = mkdtempSync(join(tmpdir(), 'agb-dllm-side-'));
  const saved = {
    AGB_DIRECT_LLM: process.env.AGB_DIRECT_LLM,
    AGB_DIRECT_LLM_URL: process.env.AGB_DIRECT_LLM_URL,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    AGB_DECISION_ENGINE: process.env.AGB_DECISION_ENGINE,
    AGB_SANDBOX_GATES: process.env.AGB_SANDBOX_GATES,
    AGB_POOLS_DIR: process.env.AGB_POOLS_DIR,
    AGB_HOME_DIR: process.env.AGB_HOME_DIR,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  };

  try {
    const realRepo = realpathSync(repo);
    execFileSync('git', ['init', '-b', 'main'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realRepo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: realRepo });
    mkdirSync(join(realRepo, '.adlc'), { recursive: true });
    writeFileSync(join(realRepo, '.adlc', 'config.json'), JSON.stringify({ version: 1, securityMode: 'unsigned-fallback' }) + '\n');
    initializeDirectoryStore(join(realRepo, '.adlc', 'tickets'));
    writeFileSync(
      join(realRepo, '.adlc', 'tickets', ticketFilename('T-DL-1')),
      JSON.stringify({ id: 'T-DL-1', title: 'Update widget', body: 'Change v to 2', scope: ['src/widget.mjs'], rails: [], edges: [] }) + '\n'
    );
    mkdirSync(join(realRepo, 'src'), { recursive: true });
    writeFileSync(join(realRepo, 'package.json'), JSON.stringify({ name: 'tmp-dl', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }) + '\n');
    writeFileSync(join(realRepo, 'src', 'widget.mjs'), 'export const v = 1;\n');
    execFileSync('git', ['add', '-A'], { cwd: realRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepo });
    writeFileSync(join(realRepo, 'src', 'widget.mjs'), 'export const v = 2;\n');
    execFileSync('git', ['add', 'src/widget.mjs'], { cwd: realRepo });
    execFileSync('git', ['commit', '-m', 'change widget'], { cwd: realRepo });

    // 1. prosecute() spawn failure falls back cleanly to direct HTTPS
    const prosRes = await prosecute({
      ticket: { id: 'T-DL-1', title: 'Update widget', body: 'Change v to 2', scope: ['src/widget.mjs'] },
      diff: 'diff --git a/src/widget.mjs b/src/widget.mjs\n-export const v = 1;\n+export const v = 2;\n',
      model: 'gemini-4-neon-high',
      builderModel: 'claude-sonnet-5-5-medium',
      bin: '/nonexistent/agy-binary-missing',
      env: {
        GEMINI_API_KEY: 'AIzaFallbackKey12345',
        AGB_DIRECT_LLM_URL: url,
        AGB_DECISION_ENGINE: '0',
      },
      shortCircuitHollowTest: false,
    });
    assert.equal(prosRes.verdict, 'ship', JSON.stringify(prosRes));

    // 2. reviewFleet() with AGB_DIRECT_LLM=1 and arbiter=true bypasses agy for both lens and arbiter
    const isolatedPools = join(sideDir, 'isolated-pools');
    const isolatedHome = join(sideDir, 'isolated-home');
    mkdirSync(isolatedPools, { recursive: true });
    mkdirSync(join(isolatedHome, '.gemini'), { recursive: true });
    process.env.AGB_DIRECT_LLM = '1';
    process.env.AGB_DIRECT_LLM_URL = url;
    process.env.GEMINI_API_KEY = 'AIzaReviewKey12345';
    process.env.AGB_DECISION_ENGINE = '0';
    process.env.AGB_SANDBOX_GATES = '0';
    process.env.AGB_POOLS_DIR = isolatedPools;
    process.env.AGB_HOME_DIR = isolatedHome;
    delete process.env.NODE_TEST_CONTEXT;

    const revRes = await reviewFleet({
      diff: 'diff --git a/src/widget.mjs b/src/widget.mjs\n+export const v = 2;\n',
      repo: realRepo,
      lenses: ['correctness'],
      models: ['gemini-4-neon-high'],
      arbiter: false,
      decisionEngine: false,
      codegraph: false,
    });
    assert.equal(revRes.findings.length, 1, JSON.stringify(revRes));
    assert.equal(revRes.findings[0].claim, 'missing edge check');

    // 2b. triageFindings() with AGB_DIRECT_LLM=1 and forceLlmArbiter=true routes arbiter through direct HTTPS
    const promptsBeforeArb = seenPrompts.length;
    const triRes = await triageFindings({
      findings: [{ id: 'F-001', severity: 'high', file: 'src/widget.mjs', claim: 'arbiter-check-token', blast_radius: true }],
      model: 'gemini-4-neon-high',
      repo: realRepo,
      decisionEngine: false,
      forceLlmArbiter: true,
    });
    assert.equal(triRes.triaged.length, 1, JSON.stringify(triRes));
    assert.equal(triRes.arbiterMode, 'llm', JSON.stringify(triRes));
    assert.equal(triRes.gateVerdict, 'ITERATE', JSON.stringify(triRes));
    assert.equal(triRes.summary, 'direct arbiter ok');
    assert.ok(seenPrompts.length === promptsBeforeArb + 1, 'expected arbiter direct HTTPS call');
    assert.match(seenPrompts[promptsBeforeArb], /arbiter-check-token/);

    // 3. runTicketHandoff() forces AGB_DIRECT_LLM=1 when quota fails even if agy binary exists and would return block
    const blockAgy = join(sideDir, 'block-agy');
    writeFileSync(
      blockAgy,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "--quota" ]; then exit 1; fi',
        'done',
        'printf \'{"verdict":"block","findings":[{"severity":"critical","charge":"bug","claim":"block-agy-ran"}]}\\n\'',
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 }
    );
    delete process.env.AGB_DIRECT_LLM;
    const hoRes = await runTicketHandoff(realRepo, 'T-DL-1', {
      base: 'HEAD~1',
      testCmd: 'npm test',
      skipHollow: true,
      recordManifest: false,
      agyBin: blockAgy,
      env: {
        ...process.env,
        GEMINI_API_KEY: 'AIzaHandoffKey12345',
        AGB_DIRECT_LLM_URL: url,
        AGB_DECISION_ENGINE: '0',
        AGB_SANDBOX_GATES: '0',
      },
    });
    assert.equal(hoRes.ok, true, JSON.stringify(hoRes));
    assert.equal(hoRes.prosecution.mode, 'direct-https');
    assert.equal(hoRes.prosecution.verdict, 'ship');

    // 4. runTicketHandoff() without API key and missing agy falls through to prompt-only-fallback
    const fallbackHo = await runTicketHandoff(realRepo, 'T-DL-1', {
      base: 'HEAD~1',
      testCmd: 'npm test',
      skipHollow: true,
      recordManifest: false,
      agyBin: '/nonexistent/agy-binary-missing',
      env: {
        ...process.env,
        GEMINI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
        AGB_DECISION_ENGINE: '0',
        AGB_SANDBOX_GATES: '0',
      },
    });
    assert.equal(fallbackHo.ok, true, JSON.stringify(fallbackHo));
    assert.equal(fallbackHo.prosecution.mode, 'prompt-only-fallback');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(repo, { recursive: true, force: true });
    rmSync(sideDir, { recursive: true, force: true });
    await closeServer(server);
  }
});
