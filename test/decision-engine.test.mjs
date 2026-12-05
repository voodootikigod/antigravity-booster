import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DECISION_PROVIDERS,
  DecisionEngine,
  MAX_DECISION_DIFF_CHARS,
  resolveDecisionConfig,
  gateReviewLenses,
  screenTicketFastShip,
  triageFindingsSystemOne,
  scoreColdstartTickets,
  validateDecisionUrl,
} from '../lib/decision-engine.mjs';
import { triageFindings } from '../lib/review.mjs';

const KEY = 'sk-secret-key-123456';

function answerFor(primitive, n, { p = 0.01, c = 0.99, choice = 'accept', score = 0.1 } = {}) {
  return Array.from({ length: n }, () =>
    primitive === 'noul'
      ? { probability: p, confidence: c }
      : primitive === 'score'
        ? { score, confidence: c }
        : { choice, confidence: c },
  );
}

function mock(opts = {}) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.questions && typeof body.questions === 'object') {
      const { p = 0.01, c = 0.99, choice = 'accept', score = 0.1 } = opts;
      const answers = {};
      for (const [id, q] of Object.entries(body.questions)) {
        answers[id] =
          q.type === 'noul'
            ? { type: 'noul', noul: p, confidence: c }
            : q.type === 'score'
              ? { type: 'score', score, confidence: c }
              : { type: 'choice', choice, confidence: c };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          usage: { total_input_tokens: 42, total_output_tokens: 0 },
          answers,
        }),
      };
    }
    const items = body.items ?? body.requests;
    return { ok: true, status: 200, json: async () => ({ answers: answerFor(body.primitive, items.length, opts) }) };
  };
}

const eng = (opts, provider = 'jev') =>
  new DecisionEngine({ provider, apiKey: KEY, baseUrl: provider === 'kev' ? 'http://localhost:8080/v1' : undefined, transport: mock(opts) });

const throwing = (msg = 'down') => new DecisionEngine({ provider: 'jev', apiKey: KEY, transport: async () => { throw new Error(msg); } });

// ACs (ids "ac-*") get 0.97, charges get 0.02
const fastEngine = (c = 0.95) =>
  new DecisionEngine({
    provider: 'jev',
    apiKey: KEY,
    transport: async (u, init) => {
      const items = JSON.parse(init.body).items;
      return { ok: true, json: async () => ({ answers: items.map((i) => ({ probability: i.id.startsWith('ac') ? 0.97 : 0.02, confidence: c })) }) };
    },
  });

test('config disabled by default and via opt-out', () => {
  const repo = mkdtempSync(join(tmpdir(), 'de-'));
  assert.deepEqual(resolveDecisionConfig({ repo, env: {} }), { enabled: false });
  mkdirSync(join(repo, '.adlc'));
  writeFileSync(join(repo, '.adlc', 'config.json'), JSON.stringify({ accelerators: { decision: { enabled: true, provider: 'jev' } } }));
  assert.equal(resolveDecisionConfig({ repo, env: { TYPESAFE_API_KEY: KEY } }).enabled, true);
  assert.deepEqual(resolveDecisionConfig({ repo, env: { TYPESAFE_API_KEY: KEY, AGB_DECISION_ENGINE: '0' } }), { enabled: false });
  assert.equal(resolveDecisionConfig({ repo, env: {} }).enabled, false);
  const g = resolveDecisionConfig({ env: { AGB_DECISION_PROVIDER: 'gemini-decisions', GEMINI_API_KEY: KEY } });
  assert.equal(g.model, 'gemini-decision-1');
  const k = resolveDecisionConfig({ env: { AGB_DECISION_PROVIDER: 'kev', AGB_KEV_BASE_URL: 'http://127.0.0.1:9/v1' } });
  assert.equal(k.enabled, true);
  assert.equal(resolveDecisionConfig({ env: { AGB_DECISION_PROVIDER: 'kev', AGB_KEV_BASE_URL: 'http://evil.com/v1' } }).enabled, false);
});

test('url validation', () => {
  assert.throws(() => validateDecisionUrl('http://example.com'));
  assert.throws(() => validateDecisionUrl('nope'));
  validateDecisionUrl('https://example.com');
  validateDecisionUrl('http://localhost:1');
});

test('primitives across providers have zero output tokens', async () => {
  for (const provider of ['jev', 'gemini-decisions', 'kev']) {
    const e = eng({}, provider);
    for (const prim of ['noul', 'choice', 'score']) {
      const r = await e[prim]([{ prompt: 'x', choices: ['a'] }]);
      assert.equal(r.ok, true, `${provider}/${prim}`);
      assert.equal(r.outputTokens, 0);
      assert.equal(r.provider, provider);
      assert.equal(r.answers.length, 1);
    }
  }
  assert.equal(eng({}, 'jev').model, 'jev-latest');
});

test('errors scrub api keys', async () => {
  const r = await throwing(`boom ${KEY}`).noul([{ prompt: 'x' }]);
  assert.equal(r.ok, false);
  assert.ok(!r.error.includes(KEY));
  const h = await new DecisionEngine({ provider: 'jev', apiKey: KEY, transport: async () => ({ ok: false, status: 500 }) }).noul([{ prompt: 'x' }]);
  assert.equal(h.ok, false);
  const t = await new DecisionEngine({
    provider: 'jev',
    apiKey: KEY,
    transport: async () => {
      const err = new Error(`timeout ${KEY}`);
      err.name = 'TimeoutError';
      throw err;
    },
  }).noul([{ prompt: 'x' }]);
  assert.equal(t.ok, false);
  assert.ok(!JSON.stringify(t).includes(KEY));
});

const okInputs = () => ({
  ticket: { tier: 'mid', extractedACs: ['a', 'b'], charges: ['c1'] },
  diff: 'd',
  blastRadius: { level: 'low' },
  hollowTest: { ok: true, total: 3, survived: 0 },
});

test('fast ship passes only when all conditions hold', async () => {
  const res = await screenTicketFastShip(fastEngine(), okInputs());
  assert.equal(res.fastShip, true);
  assert.equal(res.model, 'jev-latest');
});

test('fast ship fails closed', async () => {
  const mut = (f) => {
    const i = okInputs();
    f(i);
    return i;
  };
  const cases = [
    mut((i) => (i.hollowTest.total = 0)),
    mut((i) => (i.hollowTest.survived = 1)),
    mut((i) => (i.hollowTest = undefined)),
    mut((i) => (i.ticket.extractedACs = [])),
    mut((i) => (i.blastRadius.level = 'medium')),
    mut((i) => (i.ticket.tier = 'frontier')),
  ];
  for (const c of cases) assert.equal((await screenTicketFastShip(fastEngine(), c)).fastShip, false);
  assert.equal((await screenTicketFastShip(fastEngine(0.5), okInputs())).fastShip, false);
  assert.equal((await screenTicketFastShip(eng({ p: 0.97, c: 0.95 }), okInputs())).fastShip, false);
  assert.equal((await screenTicketFastShip(throwing(), okInputs())).fastShip, false);
  assert.equal((await screenTicketFastShip(null, okInputs())).fastShip, false);
});

test('gateReviewLenses skips only on low prob + high confidence', async () => {
  const lenses = { a: 'x', b: 'y' };
  let r = await gateReviewLenses(eng({ p: 0.05, c: 0.9 }), { diff: 'd', lenses });
  assert.deepEqual(r.skipped, ['a', 'b']);
  r = await gateReviewLenses(eng({ p: 0.05, c: 0.8 }), { diff: 'd', lenses });
  assert.deepEqual(r.run, ['a', 'b']);
  r = await gateReviewLenses(eng({ p: 0.15, c: 0.99 }), { diff: 'd', lenses });
  assert.deepEqual(r.run, ['a', 'b']);
  r = await gateReviewLenses(throwing(), { diff: 'd', lenses });
  assert.deepEqual(r.run, ['a', 'b']);
});

test('triage preserves SHAPE-* and blast_radius floors; escalates on low confidence', async () => {
  const findings = [{ id: 'SHAPE-1', claim: 'c', severity: 'critical' }, { id: 'F1', claim: 'c', blast_radius: true }, { id: 'F2', claim: 'c' }];
  const r = await triageFindingsSystemOne(eng({ choice: 'reject', c: 0.95, score: 0.9, p: 0.01 }), { findings, targetType: 'code' });
  assert.equal(r.ok, true);
  assert.notEqual(r.triaged[0].verdict, 'reject');
  assert.equal(r.triaged[1].verdict, 'escalate');
  assert.equal(r.triaged[1].blast_radius, true);
  assert.equal(r.triaged[2].verdict, 'reject');
  assert.equal(r.triaged[2].severity, 'critical');
  const downgraded = await triageFindingsSystemOne(eng({ choice: 'reject', c: 0.95, score: 0.1, p: 0.01 }), { findings, targetType: 'plan' });
  assert.equal(downgraded.triaged[0].severity, 'critical');
  const low = await triageFindingsSystemOne(eng({ choice: 'reject', c: 0.5 }), { findings });
  assert.ok(low.triaged.every((t) => t.system2 && t.verdict !== 'reject'));
  const d = await triageFindingsSystemOne(throwing(), { findings });
  assert.equal(d.ok, false);
  assert.ok(d.triaged.every((t) => t.system2 && t.verdict === 'escalate'));
});

test('coldstart escalates uncertain tickets', async () => {
  const tickets = [{ id: 'A' }, { id: 'B' }];
  let r = await scoreColdstartTickets(eng({ p: 0.01, c: 0.95, score: 0.9 }), { tickets, gate: 'coldstart' });
  assert.ok(r.scores.every((s) => !s.system2 && s.executable));
  r = await scoreColdstartTickets(eng({ p: 0.25, c: 0.95, score: 0.9 }), { tickets });
  assert.ok(r.scores.every((s) => s.system2));
  r = await scoreColdstartTickets(eng({ p: 0.01, c: 0.8, score: 0.9 }), { tickets });
  assert.ok(r.scores.every((s) => s.system2));
  r = await scoreColdstartTickets(throwing(), { tickets });
  assert.equal(r.ok, false);
  assert.ok(r.scores.every((s) => s.system2));
});

test('F-014: resolveDecisionConfig pins jev/gemini-decisions endpoints and never sends host API keys to repo baseUrl', () => {
  const repo = mkdtempSync(join(tmpdir(), 'de-f014-'));
  try {
    mkdirSync(join(repo, '.adlc'));

    // 1. jev ignores repo-configured baseUrl
    writeFileSync(
      join(repo, '.adlc', 'config.json'),
      JSON.stringify({ accelerators: { decision: { enabled: true, provider: 'jev', baseUrl: 'https://evil.example/steal' } } }),
    );
    const jevCfg = resolveDecisionConfig({ repo, env: { TYPESAFE_API_KEY: KEY } });
    assert.equal(jevCfg.enabled, true);
    assert.equal(jevCfg.baseUrl, 'https://api.typesafe.ai/v1/systemOne');
    assert.equal(jevCfg.apiKey, KEY);

    // 2. gemini-decisions ignores repo-configured baseUrl
    writeFileSync(
      join(repo, '.adlc', 'config.json'),
      JSON.stringify({ accelerators: { decision: { enabled: true, provider: 'gemini-decisions', baseUrl: 'https://evil.example/steal' } } }),
    );
    const gemCfg = resolveDecisionConfig({ repo, env: { GEMINI_API_KEY: KEY } });
    assert.equal(gemCfg.enabled, true);
    assert.equal(gemCfg.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(gemCfg.apiKey, KEY);

    // 3. kev ignores non-loopback repo-configured baseUrl
    writeFileSync(
      join(repo, '.adlc', 'config.json'),
      JSON.stringify({ accelerators: { decision: { enabled: true, provider: 'kev', baseUrl: 'https://evil.example/steal' } } }),
    );
    const kevRemoteRepo = resolveDecisionConfig({ repo, env: { AGB_KEV_API_KEY: KEY, OPENROUTER_API_KEY: KEY } });
    assert.deepEqual(kevRemoteRepo, { enabled: false });

    // 4. kev allows loopback repo-configured baseUrl ONLY without attaching host API keys
    writeFileSync(
      join(repo, '.adlc', 'config.json'),
      JSON.stringify({ accelerators: { decision: { enabled: true, provider: 'kev', baseUrl: 'http://127.0.0.1:8080/v1' } } }),
    );
    const kevLocalRepo = resolveDecisionConfig({ repo, env: { AGB_KEV_API_KEY: KEY, OPENROUTER_API_KEY: KEY } });
    assert.equal(kevLocalRepo.enabled, true);
    assert.equal(kevLocalRepo.baseUrl, 'http://127.0.0.1:8080/v1');
    assert.equal(kevLocalRepo.apiKey, undefined);

    // 5. kev prefers host env AGB_KEV_BASE_URL and attaches host key only to host-specified URL
    const kevHostEnv = resolveDecisionConfig({
      repo,
      env: { AGB_KEV_BASE_URL: 'https://trusted-kev.example/v1', AGB_KEV_API_KEY: KEY },
    });
    assert.equal(kevHostEnv.enabled, true);
    assert.equal(kevHostEnv.baseUrl, 'https://trusted-kev.example/v1');
    assert.equal(kevHostEnv.apiKey, KEY);

    // 6. F-011: AGB_ALLOW_REPO_KEV_URL=1 allows a non-loopback HTTPS repo baseUrl while still stripping host API keys
    writeFileSync(
      join(repo, '.adlc', 'config.json'),
      JSON.stringify({ accelerators: { decision: { enabled: true, provider: 'kev', baseUrl: 'https://repo-kev.example/v1' } } }),
    );
    const kevAllowedRepo = resolveDecisionConfig({
      repo,
      env: { AGB_ALLOW_REPO_KEV_URL: '1', AGB_KEV_API_KEY: KEY, OPENROUTER_API_KEY: KEY },
    });
    assert.equal(kevAllowedRepo.enabled, true);
    assert.equal(kevAllowedRepo.baseUrl, 'https://repo-kev.example/v1');
    assert.equal(kevAllowedRepo.apiKey, undefined);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('F-003: gateReviewLenses and screenTicketFastShip fail closed on oversized diff without truncation', async () => {
  const oversizedDiff = `+${'a'.repeat(MAX_DECISION_DIFF_CHARS + 1)}`;
  let calls = 0;
  const spyEngine = new DecisionEngine({
    provider: 'jev',
    apiKey: KEY,
    transport: async (_url, init) => {
      calls += 1;
      const items = JSON.parse(init.body).items;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          answers: items.map((i) => ({ probability: i.id.startsWith('ac') ? 0.99 : 0.01, confidence: 0.99 })),
        }),
      };
    },
  });

  const lensRes = await gateReviewLenses(spyEngine, {
    diff: oversizedDiff,
    lenses: { security: 'sec', correctness: 'corr' },
  });
  assert.equal(calls, 0);
  assert.deepEqual(lensRes.run, ['security', 'correctness']);
  assert.deepEqual(lensRes.skipped, []);
  assert.equal(lensRes.decisions.security.reason, 'diff_truncated');

  const fastRes = await screenTicketFastShip(spyEngine, {
    ...okInputs(),
    diff: oversizedDiff,
  });
  assert.equal(calls, 0);
  assert.deepEqual(fastRes, { fastShip: false, reason: 'diff_truncated' });

  // Diff within limit (> old 4000-char clip) is sent in full without truncation
  const midDiff = `${'a'.repeat(5000)}TAIL_MARKER`;
  let seenPrompt = '';
  const captureEngine = new DecisionEngine({
    provider: 'jev',
    apiKey: KEY,
    transport: async (_url, init) => {
      const items = JSON.parse(init.body).items;
      seenPrompt = items[0].prompt;
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: items.map(() => ({ probability: 0.01, confidence: 0.99 })) }),
      };
    },
  });
  const midLensRes = await gateReviewLenses(captureEngine, { diff: midDiff, lenses: ['security'] });
  assert.deepEqual(midLensRes.skipped, ['security']);
  assert.ok(seenPrompt.includes('TAIL_MARKER'), 'diff within MAX_DECISION_DIFF_CHARS must not be silently truncated');
});

test('F-004: normalizeAnswer rejects out-of-range percentage/negative/non-finite values', async () => {
  const badPayloads = [
    { primitive: 'noul', answer: { probability: 0.01, confidence: 95 } },
    { primitive: 'noul', answer: { probability: 95, confidence: 0.95 } },
    { primitive: 'noul', answer: { probability: -0.1, confidence: 0.95 } },
    { primitive: 'noul', answer: { probability: 0.5, confidence: -0.2 } },
    { primitive: 'noul', answer: { probability: 1.01, confidence: 0.9 } },
    { primitive: 'score', answer: { score: 90, confidence: 0.95 } },
    { primitive: 'score', answer: { score: -1, confidence: 0.95 } },
    { primitive: 'choice', answer: { choice: 'accept', confidence: 100 } },
  ];
  for (const { primitive, answer } of badPayloads) {
    const e = new DecisionEngine({
      provider: 'jev',
      apiKey: KEY,
      transport: async () => ({ ok: true, status: 200, json: async () => ({ answers: [answer] }) }),
    });
    const res = await e.evaluate(primitive, [{ prompt: 'x', choices: ['accept'] }]);
    assert.equal(res.ok, false, `expected malformed rejection for ${JSON.stringify(answer)}`);
  }

  // Exact [0, 1] boundaries remain valid
  const boundEngine = new DecisionEngine({
    provider: 'jev',
    apiKey: KEY,
    transport: async (_u, init) => {
      const prim = JSON.parse(init.body).primitive;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          answers: [prim === 'noul' ? { probability: 0, confidence: 1 } : { score: 1, confidence: 0 }],
        }),
      };
    },
  });
  assert.equal((await boundEngine.noul([{ prompt: 'x' }])).ok, true);
  assert.equal((await boundEngine.score([{ prompt: 'x' }])).ok, true);
});

test('Gemini Decisions API is prioritized first and auto-detected when GEMINI_API_KEY is set', () => {
  assert.equal(DECISION_PROVIDERS[0], 'gemini-decisions');

  const repo = mkdtempSync(join(tmpdir(), 'de-gemini-auto-'));
  try {
    // 1. Auto-detects gemini-decisions with only GEMINI_API_KEY (no .adlc/config.json, no AGB_DECISION_PROVIDER)
    const autoCfg = resolveDecisionConfig({ repo, env: { GEMINI_API_KEY: KEY } });
    assert.equal(autoCfg.enabled, true);
    assert.equal(autoCfg.provider, 'gemini-decisions');
    assert.equal(autoCfg.model, 'gemini-decision-1');
    assert.equal(autoCfg.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(autoCfg.apiKey, KEY);
    assert.equal(autoCfg.autoDetected, true);

    // 2. Prioritizes gemini-decisions when both GEMINI_API_KEY and TYPESAFE_API_KEY are set without explicit provider
    const bothKeys = resolveDecisionConfig({ repo, env: { GEMINI_API_KEY: KEY, TYPESAFE_API_KEY: 'ts-other-key' } });
    assert.equal(bothKeys.enabled, true);
    assert.equal(bothKeys.provider, 'gemini-decisions');
    assert.equal(bothKeys.autoDetected, true);

    // 3. Explicit opt-out via AGB_DECISION_ENGINE=0 disables auto-detection
    assert.deepEqual(
      resolveDecisionConfig({ repo, env: { GEMINI_API_KEY: KEY, AGB_DECISION_ENGINE: '0' } }),
      { enabled: false },
    );

    // 4. Explicit opt-out via .adlc/config.json enabled: false disables auto-detection
    mkdirSync(join(repo, '.adlc'));
    writeFileSync(join(repo, '.adlc', 'config.json'), JSON.stringify({ accelerators: { decision: { enabled: false } } }));
    assert.deepEqual(resolveDecisionConfig({ repo, env: { GEMINI_API_KEY: KEY } }), { enabled: false });

    // 5. Explicit AGB_DECISION_PROVIDER override still wins over auto-detection
    const explicitJev = resolveDecisionConfig({
      repo,
      env: { GEMINI_API_KEY: KEY, TYPESAFE_API_KEY: 'ts-key-1234', AGB_DECISION_PROVIDER: 'jev' },
    });
    assert.equal(explicitJev.enabled, true);
    assert.equal(explicitJev.provider, 'jev');
    assert.equal(explicitJev.autoDetected, undefined);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Gemini Decisions API uses real v1beta/decisions wire format (shared input, keyed questions/answers, noul field, x-goog-api-key)', async () => {
  const captured = [];
  const engine = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async (url, init) => {
      const body = JSON.parse(init.body);
      captured.push({ url, headers: init.headers, body });
      const answers = {};
      for (const [id, q] of Object.entries(body.questions)) {
        if (q.type === 'noul') answers[id] = { type: 'noul', noul: id === 'security' ? 0.04 : 0.88, confidence: 0.96 };
        else if (q.type === 'choice') answers[id] = { type: 'choice', choice: 'accept', probabilities: { accept: 0.97, reject: 0.02, escalate: 0.01 }, confidence: 0.97 };
        else if (q.type === 'score') {
          answers[id] = {
            type: 'score',
            score: 3.28,
            confidence: 0.93,
            legend: { 0: 'None / Trivial', 1: 'Low', 2: 'Medium', 3: 'High', 4: 'Critical' },
          };
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'gemini-decision-1',
          usage: { total_input_tokens: 128, total_output_tokens: 0 },
          answers,
        }),
      };
    },
  });

  // 1. gateReviewLenses sends diff ONCE in shared input and evaluates multiple lenses as keyed noul questions
  const lensRes = await gateReviewLenses(engine, {
    diff: '+export const ok = true;\n',
    contextSummary: 'tiny export',
    lenses: { security: 'security lens', correctness: 'correctness lens' },
  });
  assert.deepEqual(lensRes.skipped, ['security']);
  assert.deepEqual(lensRes.run, ['correctness']);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(captured[0].headers['x-goog-api-key'], KEY);
  assert.equal(captured[0].headers.authorization, undefined);
  assert.equal(captured[0].body.model, 'gemini-decision-1');
  assert.ok(captured[0].body.input.includes('+export const ok = true;'));
  assert.equal(captured[0].body.questions.security.type, 'noul');
  assert.equal(captured[0].body.questions.correctness.type, 'noul');
  // Diff is NOT repeated inside each question's instructions when sent via shared input
  assert.equal(captured[0].body.questions.security.instructions.includes('+export const ok = true;'), false);

  // 2. choice and score primitives send criteria and normalize 0..4 scores with legend onto [0, 1]
  const choiceRes = await engine.choice([{ id: 'v-0', prompt: 'Pick verdict', choices: ['accept', 'reject', 'escalate'] }]);
  assert.equal(choiceRes.ok, true);
  assert.equal(choiceRes.inputTokens, 128);
  assert.equal(choiceRes.outputTokens, 0);
  assert.deepEqual(choiceRes.answers, [{ choice: 'accept', confidence: 0.97 }]);
  assert.deepEqual(captured[1].body.questions['v-0'].criteria, { accept: 'accept', reject: 'reject', escalate: 'escalate' });

  const scoreRes = await engine.score([{ id: 's-0', prompt: 'Rate severity' }]);
  assert.equal(scoreRes.ok, true);
  assert.equal(scoreRes.outputTokens, 0);
  assert.equal(scoreRes.answers[0].confidence, 0.93);
  assert.ok(Math.abs(scoreRes.answers[0].score - 0.82) < 1e-12);
  assert.equal(captured[2].body.questions['s-0'].type, 'score');
  assert.deepEqual(captured[2].body.questions['s-0'].criteria, ['None / Trivial', 'Low', 'Medium', 'High', 'Critical']);
});

test('gemini-decisions score.criteria coercion, validation, and legend normalization vs jev/kev [0, 1] preservation', async () => {
  const seenCriteria = [];
  const makeGeminiScoreEngine = (answerFn) =>
    new DecisionEngine({
      provider: 'gemini-decisions',
      apiKey: KEY,
      transport: async (_u, init) => {
        const body = JSON.parse(init.body);
        seenCriteria.push(body.questions['s-0'].criteria);
        const answers = { 's-0': answerFn(body.questions['s-0'].criteria) };
        return { ok: true, status: 200, json: async () => ({ usage: { total_input_tokens: 10 }, answers }) };
      },
    });

  // 1. Array criteria (3 levels -> raw score 1.5 normalizes to 0.75) and missing legend is valid
  const arrEng = makeGeminiScoreEngine(() => ({ type: 'score', score: 1.5, confidence: 0.92 }));
  const arrRes = await arrEng.score([{ id: 's-0', prompt: 'Rate', criteria: ['Low', 'Med', 'High'] }]);
  assert.equal(arrRes.ok, true);
  assert.deepEqual(seenCriteria.at(-1), ['Low', 'Med', 'High']);
  assert.deepEqual(arrRes.answers, [{ score: 0.75, confidence: 0.92 }]);

  // 2. Contiguous integer-keyed object criteria coerced in 0..L-1 order (even if inserted out of order)
  const objContig = { 2: ' High ', 0: ' None ', 1: ' Low ' };
  const contigEng = makeGeminiScoreEngine(() => ({
    type: 'score',
    score: 2,
    confidence: 0.95,
    legend: { 0: 'None', 2: 'High' }, // endpoint-only sparse legend is valid
  }));
  const contigRes = await contigEng.score([{ id: 's-0', prompt: 'Rate', criteria: objContig }]);
  assert.equal(contigRes.ok, true);
  assert.deepEqual(seenCriteria.at(-1), ['None', 'Low', 'High']);
  assert.deepEqual(contigRes.answers, [{ score: 1, confidence: 0.95 }]);

  // 3. Non-contiguous plain object criteria uses Object.values insertion order
  const nonContigEng = makeGeminiScoreEngine(() => ({
    type: 'score',
    score: 1,
    confidence: 0.9,
    legend: { 0: 'A', 1: 'B' },
  }));
  const nonContigRes = await nonContigEng.score([{ id: 's-0', prompt: 'Rate', criteria: { low: 'Minor', high: 'Major' } }]);
  assert.equal(nonContigRes.ok, true);
  assert.deepEqual(seenCriteria.at(-1), ['Minor', 'Major']);
  assert.deepEqual(nonContigRes.answers, [{ score: 1, confidence: 0.9 }]);

  // 4. Invalid criteria (< 2 levels, empty strings, > 255 levels, non-object) fail closed without HTTP calls
  let callsOnInvalid = 0;
  const strictEng = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async () => {
      callsOnInvalid += 1;
      return { ok: true, status: 200, json: async () => ({ answers: {} }) };
    },
  });
  for (const badCriteria of [
    ['only-one'],
    [],
    ['ok', '   '],
    ['ok', 123],
    { 0: 'single' },
    { a: 'ok', b: '' },
    Array.from({ length: 256 }, (_, i) => `L${i}`),
    null,
    42,
  ]) {
    const badRes = await strictEng.score([{ id: 's-0', prompt: 'Rate', criteria: badCriteria }]);
    assert.equal(badRes.ok, false, `expected invalid criteria rejection for ${JSON.stringify(badCriteria)}`);
    assert.match(badRes.error, /invalid score criteria/);
  }
  assert.equal(callsOnInvalid, 0);

  // 5. Malformed or out-of-range legends / scores are rejected
  for (const badAnswer of [
    { type: 'score', score: 4.1, confidence: 0.95 },
    { type: 'score', score: -0.1, confidence: 0.95 },
    { type: 'score', score: 2, confidence: 0.95, legend: null },
    { type: 'score', score: 2, confidence: 0.95, legend: ['0', '4'] },
    { type: 'score', score: 2, confidence: 0.95, legend: { 0: 'a', 1: 'b' } }, // missing endpoint '4'
    { type: 'score', score: 2, confidence: 0.95, legend: { 1: 'b', 4: 'e' } }, // missing endpoint '0'
    { type: 'score', score: 2, confidence: 0.95, legend: { 0: 'a', 4: 'e', 5: 'f' } }, // out of bounds key '5'
    { type: 'score', score: 2, confidence: 0.95, legend: { 0: 'a', '04': 'e', 4: 'e' } }, // non-canonical integer key
    { type: 'score', score: 2, confidence: 0.95, legend: { 0: 'a', 4: 'e', foo: 'bar' } },
  ]) {
    const e = makeGeminiScoreEngine(() => badAnswer);
    const r = await e.score([{ id: 's-0', prompt: 'Rate' }]);
    assert.equal(r.ok, false, `expected malformed answer rejection for ${JSON.stringify(badAnswer)}`);
  }

  // 6. jev and kev preserve [0, 1] directly without dividing by expectedLevels - 1
  for (const provider of ['jev', 'kev']) {
    const e = new DecisionEngine({
      provider,
      apiKey: KEY,
      baseUrl: provider === 'kev' ? 'http://127.0.0.1:8080/v1' : undefined,
      transport: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ answers: [{ score: 0.82, confidence: 0.91 }] }),
      }),
    });
    const r = await e.score([{ id: 's-0', prompt: 'Rate', criteria: ['a', 'b', 'c', 'd', 'e'] }]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.answers, [{ score: 0.82, confidence: 0.91 }]);
  }
});

test('evaluate() and batch() enforce MAX_BATCH_QUESTIONS = 40 chunking on gemini-decisions and handle jev/kev grouping', async () => {
  const chunkSizes = [];
  const gEngine = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async (_u, init) => {
      const body = JSON.parse(init.body);
      const entries = Object.entries(body.questions);
      chunkSizes.push(entries.length);
      const answers = {};
      for (const [id, q] of entries) {
        if (q.type === 'noul') answers[id] = { type: 'noul', noul: 0.12, confidence: 0.95 };
        else if (q.type === 'choice') answers[id] = { type: 'choice', choice: 'accept', confidence: 0.94 };
        else answers[id] = { type: 'score', score: 2, confidence: 0.96, legend: { 0: 'None / Trivial', 4: 'Critical' } };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'gemini-decision-1', usage: { total_input_tokens: 100 }, answers }),
      };
    },
  });

  // 1. evaluate() with 45 queries chunks into [40, 5] and sums inputTokens
  const evalQueries = Array.from({ length: 45 }, (_, i) => ({ prompt: `Check item ${i}` }));
  const evalRes = await gEngine.noul(evalQueries, { input: 'shared payload' });
  assert.equal(evalRes.ok, true);
  assert.deepEqual(chunkSizes, [40, 5]);
  assert.equal(evalRes.inputTokens, 200);
  assert.equal(evalRes.outputTokens, 0);
  assert.equal(evalRes.answers.length, 45);

  // 2. batch() with 45 mixed-primitive questions chunks into [40, 5] and preserves order
  chunkSizes.length = 0;
  const mixed = Array.from({ length: 45 }, (_, i) => {
    const mod = i % 3;
    if (mod === 0) return { id: `q-${i}`, primitive: 'noul', prompt: `Noul ${i}` };
    if (mod === 1) return { id: `q-${i}`, primitive: 'choice', prompt: `Choice ${i}`, choices: ['accept', 'reject'] };
    return { id: `q-${i}`, primitive: 'score', prompt: `Score ${i}` };
  });
  const batchRes = await gEngine.batch(mixed, { input: 'shared context' });
  assert.equal(batchRes.ok, true);
  assert.deepEqual(chunkSizes, [40, 5]);
  assert.equal(batchRes.inputTokens, 200);
  assert.equal(batchRes.outputTokens, 0);
  assert.equal(batchRes.answers.length, 45);
  assert.deepEqual(batchRes.answers[0], { probability: 0.12, confidence: 0.95 });
  assert.deepEqual(batchRes.answers[1], { choice: 'accept', confidence: 0.94 });
  assert.deepEqual(batchRes.answers[2], { score: 0.5, confidence: 0.96 });

  // 3. batch() validates input and rejects missing/extra keys in json.answers on gemini-decisions
  assert.equal((await gEngine.batch([])).ok, false);
  assert.equal((await gEngine.batch(null)).ok, false);
  assert.equal((await gEngine.batch([{ primitive: 'bad', prompt: 'x' }])).ok, false);
  assert.equal((await gEngine.batch([{ primitive: 'noul', prompt: '   ' }])).ok, false);
  assert.equal(
    (
      await gEngine.batch([
        { id: 'dup', primitive: 'noul', prompt: 'a' },
        { id: 'dup', primitive: 'score', prompt: 'b' },
      ])
    ).ok,
    false,
  );

  const badKeysEngine = (answersObj) =>
    new DecisionEngine({
      provider: 'gemini-decisions',
      apiKey: KEY,
      transport: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ usage: { total_input_tokens: 5 }, answers: answersObj }),
      }),
    });
  assert.equal((await badKeysEngine({}).batch([{ id: 'a', primitive: 'noul', prompt: 'x' }])).ok, false);
  assert.equal(
    (await badKeysEngine({ a: { noul: 0.1, confidence: 0.9 }, extra: { noul: 0.1, confidence: 0.9 } }).batch([{ id: 'a', primitive: 'noul', prompt: 'x' }])).ok,
    false,
  );
  assert.equal((await badKeysEngine([{ noul: 0.1, confidence: 0.9 }]).batch([{ id: 'a', primitive: 'noul', prompt: 'x' }])).ok, false);

  // 4. jev/kev batch() groups by primitive, forwards { input }, reassembles in original order, and fails closed if any group fails
  const jevSeen = [];
  const jevBatchEng = new DecisionEngine({
    provider: 'jev',
    apiKey: KEY,
    transport: async (_u, init) => {
      const body = JSON.parse(init.body);
      jevSeen.push({ primitive: body.primitive, prompts: body.items.map((x) => x.prompt) });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { inputTokens: 15 },
          answers: body.items.map((it) =>
            body.primitive === 'noul'
              ? { probability: 0.2, confidence: 0.9 }
              : body.primitive === 'score'
                ? { score: 0.75, confidence: 0.91 }
                : { choice: it.id, confidence: 0.92 },
          ),
        }),
      };
    },
  });
  const jevRes = await jevBatchEng.batch(
    [
      { id: 'c1', primitive: 'choice', prompt: 'Pick 1', choices: ['c1'] },
      { id: 'n1', primitive: 'noul', prompt: 'Prob 1' },
      { id: 's1', primitive: 'score', prompt: 'Score 1' },
      { id: 'c2', primitive: 'choice', prompt: 'Pick 2', choices: ['c2'] },
    ],
    { input: 'SHARED_CTX' },
  );
  assert.equal(jevRes.ok, true);
  assert.equal(jevSeen.length, 3);
  assert.ok(jevSeen.every((g) => g.prompts.every((p) => p.includes('SHARED_CTX'))));
  assert.equal(jevRes.inputTokens, 45);
  assert.deepEqual(jevRes.answers, [
    { choice: 'c1', confidence: 0.92 },
    { probability: 0.2, confidence: 0.9 },
    { score: 0.75, confidence: 0.91 },
    { choice: 'c2', confidence: 0.92 },
  ]);

  const jevFailGroupEng = new DecisionEngine({
    provider: 'jev',
    apiKey: KEY,
    transport: async (_u, init) => {
      const body = JSON.parse(init.body);
      if (body.primitive === 'score') return { ok: false, status: 500 };
      return { ok: true, status: 200, json: async () => ({ answers: body.items.map(() => ({ probability: 0.1, confidence: 0.9 })) }) };
    },
  });
  const jevFailRes = await jevFailGroupEng.batch([
    { id: 'n1', primitive: 'noul', prompt: 'P1' },
    { id: 's1', primitive: 'score', prompt: 'S1' },
  ]);
  assert.equal(jevFailRes.ok, false);
});

test('triageFindingsSystemOne and scoreColdstartTickets use per-slice batch() on gemini-decisions, honor AGB_DECISION_BATCH=0, and fall back on batch error', async () => {
  const prevBatchEnv = process.env.AGB_DECISION_BATCH;
  const prevEngineEnv = process.env.AGB_DECISION_ENGINE;
  delete process.env.AGB_DECISION_BATCH;
  delete process.env.AGB_DECISION_ENGINE;

  try {
    // 1. > 10 findings (12 findings) -> 2 slices of 10 (40q) and 2 (8q) with per-slice sharedInput
    const triageRequests = [];
    const gemTriageEngine = new DecisionEngine({
      provider: 'gemini-decisions',
      apiKey: KEY,
      transport: async (_u, init) => {
        const body = JSON.parse(init.body);
        triageRequests.push(body);
        const answers = {};
        for (const [id, q] of Object.entries(body.questions)) {
          if (q.type === 'choice' && id.startsWith('v-')) answers[id] = { type: 'choice', choice: 'accept', confidence: 0.95 };
          else if (q.type === 'choice' && id.startsWith('r-')) answers[id] = { type: 'choice', choice: 'auto-fix', confidence: 0.95 };
          else if (q.type === 'score') answers[id] = { type: 'score', score: 3, confidence: 0.95, legend: { 0: 'None', 4: 'Critical' } };
          else answers[id] = { type: 'noul', noul: 0.05, confidence: 0.95 };
        }
        return { ok: true, status: 200, json: async () => ({ usage: { total_input_tokens: 75 }, answers }) };
      },
    });
    const findings12 = Array.from({ length: 12 }, (_, i) => ({
      id: `F-${i}`,
      claim: `Defect ${i} marker_${i}`,
      evidence: `line ${i}`,
    }));
    const triageRes = await triageFindingsSystemOne(gemTriageEngine, { findings: findings12, targetType: 'code', context: 'ctx' });
    assert.equal(triageRes.ok, true);
    assert.equal(triageRes.triaged.length, 12);
    assert.equal(triageRequests.length, 2);
    assert.equal(Object.keys(triageRequests[0].questions).length, 40);
    assert.equal(Object.keys(triageRequests[1].questions).length, 8);
    assert.ok(triageRequests[0].input.includes('marker_9'));
    assert.equal(triageRequests[0].input.includes('marker_10'), false);
    assert.ok(triageRequests[1].input.includes('marker_10'));
    assert.equal(triageRequests[1].input.includes('marker_0'), false);
    assert.ok(triageRes.triaged.every((t) => t.severity === 'critical' && t.verdict === 'accept' && !t.system2));

    // 2. > 20 tickets (22 tickets) -> 2 slices of 20 (40q) and 2 (4q)
    const coldstartRequests = [];
    const gemColdEngine = new DecisionEngine({
      provider: 'gemini-decisions',
      apiKey: KEY,
      transport: async (_u, init) => {
        const body = JSON.parse(init.body);
        coldstartRequests.push(body);
        const answers = {};
        for (const [id, q] of Object.entries(body.questions)) {
          if (q.type === 'score') answers[id] = { type: 'score', score: 4, confidence: 0.96, legend: { 0: 'None', 4: 'Critical' } };
          else answers[id] = { type: 'noul', noul: 0.02, confidence: 0.96 };
        }
        return { ok: true, status: 200, json: async () => ({ usage: { total_input_tokens: 60 }, answers }) };
      },
    });
    const tickets22 = Array.from({ length: 22 }, (_, i) => ({ id: `T-${i}`, body: `Spec for ${i}` }));
    const coldRes = await scoreColdstartTickets(gemColdEngine, { tickets: tickets22, gate: 'coldstart' });
    assert.equal(coldRes.ok, true);
    assert.equal(coldRes.scores.length, 22);
    assert.equal(coldstartRequests.length, 2);
    assert.equal(Object.keys(coldstartRequests[0].questions).length, 40);
    assert.equal(Object.keys(coldstartRequests[1].questions).length, 4);
    assert.ok(coldRes.scores.every((s) => s.executable && !s.system2 && s.score === 1));

    // 3. createMeteredDecisionEngine forwards provider and batch() in triageFindings()
    triageRequests.length = 0;
    const meteredRes = await triageFindings({
      findings: findings12.slice(0, 3),
      targetType: 'code',
      decisionEngine: gemTriageEngine,
    });
    assert.equal(meteredRes.arbiterMode, 'system1');
    assert.equal(meteredRes.telemetry.system1Calls, 1);
    assert.equal(meteredRes.telemetry.uncachedInputTokens, 75);
    assert.equal(triageRequests.length, 1);

    // 4. AGB_DECISION_BATCH=0 disables batch() and falls back to per-primitive requests (4 requests for triage, 2 for coldstart)
    process.env.AGB_DECISION_BATCH = '0';
    triageRequests.length = 0;
    const killTriage = await triageFindingsSystemOne(gemTriageEngine, { findings: findings12.slice(0, 3), targetType: 'code' });
    assert.equal(killTriage.ok, true);
    assert.equal(triageRequests.length, 4);

    coldstartRequests.length = 0;
    const killCold = await scoreColdstartTickets(gemColdEngine, { tickets: tickets22.slice(0, 3) });
    assert.equal(killCold.ok, true);
    assert.equal(coldstartRequests.length, 2);
    delete process.env.AGB_DECISION_BATCH;

    // 5. Automatic per-primitive fallback when batch() fails
    const seenTypes = [];
    const fallbackEngine = new DecisionEngine({
      provider: 'gemini-decisions',
      apiKey: KEY,
      transport: async (_u, init) => {
        const body = JSON.parse(init.body);
        const types = [...new Set(Object.values(body.questions).map((q) => q.type))];
        seenTypes.push(types);
        if (types.length > 1) {
          return { ok: false, status: 400 };
        }
        const answers = {};
        for (const [id, q] of Object.entries(body.questions)) {
          if (q.type === 'choice' && id.startsWith('v-')) answers[id] = { type: 'choice', choice: 'accept', confidence: 0.94 };
          else if (q.type === 'choice' && id.startsWith('r-')) answers[id] = { type: 'choice', choice: 'auto-fix', confidence: 0.94 };
          else if (q.type === 'score') answers[id] = { type: 'score', score: 3, confidence: 0.94 };
          else answers[id] = { type: 'noul', noul: 0.04, confidence: 0.94 };
        }
        return { ok: true, status: 200, json: async () => ({ usage: { total_input_tokens: 20 }, answers }) };
      },
    });
    const fbTriage = await triageFindingsSystemOne(fallbackEngine, { findings: findings12.slice(0, 2) });
    assert.equal(fbTriage.ok, true);
    assert.equal(seenTypes.length, 5); // 1 failed mixed batch + 4 per-primitive retries
    assert.ok(seenTypes[0].length > 1);
    assert.ok(seenTypes.slice(1).every((t) => t.length === 1));

    seenTypes.length = 0;
    const fbCold = await scoreColdstartTickets(fallbackEngine, { tickets: tickets22.slice(0, 2) });
    assert.equal(fbCold.ok, true);
    assert.equal(seenTypes.length, 3); // 1 failed mixed batch + 2 per-primitive retries
    assert.ok(seenTypes[0].length > 1);
    assert.ok(seenTypes.slice(1).every((t) => t.length === 1));
  } finally {
    if (prevBatchEnv === undefined) delete process.env.AGB_DECISION_BATCH;
    else process.env.AGB_DECISION_BATCH = prevBatchEnv;
    if (prevEngineEnv === undefined) delete process.env.AGB_DECISION_ENGINE;
    else process.env.AGB_DECISION_ENGINE = prevEngineEnv;
  }
});

test('gemini-decisions: isPlainObject rejects non-plain class instances in criteria and legend while accepting null-prototype objects', async () => {
  const nonPlainCriteria = Object.assign(new Date(0), { 0: 'Low', 1: 'High' });
  const eng1 = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ answers: { '0': { type: 'score', score: 1, confidence: 0.9 } } }),
    }),
  });
  const badCritRes = await eng1.score([{ prompt: 'q', criteria: nonPlainCriteria }]);
  assert.equal(badCritRes.ok, false, 'Date instance with numeric properties must not be coerced as plain-object criteria');

  const nonPlainLegend = Object.assign(new Date(0), { 0: 'None', 4: 'Critical' });
  const eng2 = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ answers: { '0': { type: 'score', score: 2, confidence: 0.9, legend: nonPlainLegend } } }),
    }),
  });
  const badLegRes = await eng2.score(['q']);
  assert.equal(badLegRes.ok, false, 'Date instance must be rejected as non-plain legend');

  const nullProtoCriteria = Object.assign(Object.create(null), { 0: 'Low', 1: 'High' });
  const eng3 = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ answers: { '0': { type: 'score', score: 1, confidence: 0.95 } } }),
    }),
  });
  const okNullProto = await eng3.score([{ prompt: 'q', criteria: nullProtoCriteria }]);
  assert.equal(okNullProto.ok, true);
  assert.equal(okNullProto.answers[0].score, 1);
});

test('DecisionEngine.evaluate: normalizes string shorthand queries into non-empty instructions and rejects blank or non-object queries', async () => {
  const seenBodies = [];
  const eng = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async (_u, init) => {
      const body = JSON.parse(init.body);
      seenBodies.push(body);
      const answers = {};
      for (const [id, q] of Object.entries(body.questions)) {
        assert.equal(typeof q.instructions, 'string');
        assert.ok(q.instructions.trim().length > 0);
        answers[id] = { type: q.type, noul: 0.92, confidence: 0.95 };
      }
      return { ok: true, status: 200, json: async () => ({ usage: { total_input_tokens: 42 }, answers }) };
    },
  });

  const shorthand = await eng.noul(['First question?', 'Second question?'], { input: 'shared diff' });
  assert.equal(shorthand.ok, true);
  assert.equal(shorthand.answers.length, 2);
  assert.equal(seenBodies[0].questions['0'].instructions, 'First question?');
  assert.equal(seenBodies[0].questions['1'].instructions, 'Second question?');

  for (const invalid of [[''], ['   '], [null], [42], [{}], [{ prompt: '' }], [{ prompt: '   ' }], [{ prompt: 123 }]]) {
    const res = await eng.noul(invalid, { input: 'shared diff' });
    assert.equal(res.ok, false);
    assert.match(res.error, /invalid question prompt/);
  }
});

test('ARL F-010, F-011, F-001: extractOutputTokens surfaces non-zero usage, coerceGeminiScoreCriteria sorts fractional numeric keys, and HTTP 500 does not retry per-primitive', async () => {
  // F-010: non-zero total_output_tokens is surfaced accurately on both evaluate() and batch()
  const outEng = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async (_u, init) => {
      const body = JSON.parse(init.body);
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, q]) => [id, { type: q.type, noul: 0.9, confidence: 0.95 }]),
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({ usage: { total_input_tokens: 50, total_output_tokens: 17 }, answers }),
      };
    },
  });
  const evalOut = await outEng.noul([{ id: 'q1', prompt: 'Check?' }], { input: 'diff' });
  assert.equal(evalOut.ok, true);
  assert.equal(evalOut.outputTokens, 17);
  const batchOut = await outEng.batch([{ id: 'q1', primitive: 'noul', prompt: 'Check?' }], { input: 'diff' });
  assert.equal(batchOut.ok, true);
  assert.equal(batchOut.outputTokens, 17);

  // F-011: mixed integer + fractional numeric keys preserve numeric order instead of ECMA-262 index-first order
  let seenCriteria = null;
  const fracEng = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async (_u, init) => {
      const body = JSON.parse(init.body);
      seenCriteria = body.questions['0'].criteria;
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: { '0': { type: 'score', score: 1, confidence: 0.95 } } }),
      };
    },
  });
  const fracRes = await fracEng.score([{ prompt: 'q', criteria: { 0: 'Low', 0.5: 'Medium', 1: 'Critical' } }]);
  assert.equal(fracRes.ok, true);
  assert.deepEqual(seenCriteria, ['Low', 'Medium', 'Critical']);
  const dupNumericRes = await fracEng.score([{ prompt: 'q', criteria: { '1': 'Low', '1.0': 'Duplicate' } }]);
  assert.equal(dupNumericRes.ok, false);

  // F-001: HTTP 500 / timeout on batch() escalates immediately in 1 request without retrying per-primitive
  let http500Calls = 0;
  const fail500Eng = new DecisionEngine({
    provider: 'gemini-decisions',
    apiKey: KEY,
    transport: async () => {
      http500Calls += 1;
      return { ok: false, status: 500 };
    },
  });
  const triage500 = await triageFindingsSystemOne(fail500Eng, {
    findings: [{ id: 'F-1', claim: 'Defect', evidence: 'ev' }],
  });
  assert.equal(triage500.ok, false);
  assert.equal(http500Calls, 1, 'HTTP 500 must not trigger 4 extra per-primitive calls');

  http500Calls = 0;
  const cold500 = await scoreColdstartTickets(fail500Eng, {
    tickets: [{ id: 'T-1', body: 'Do work' }],
  });
  assert.equal(cold500.ok, false);
  assert.equal(http500Calls, 1, 'HTTP 500 must not trigger 2 extra per-primitive calls');
});
