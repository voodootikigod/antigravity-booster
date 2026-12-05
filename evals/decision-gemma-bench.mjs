// Decision Gemma hermetic benchmarks (T-EVAL-DG).
//
//   1. runDecisionGemmaComparatorBenchmark(): 8-arm comparator over a canonical
//      6-ticket workload. System-2 (`agy`) is a deterministic local mock; the
//      System-1 `DecisionEngine` wire (request bodies, batching, chunking,
//      normalization) is the real production code.
//   2. runDecisionGemmaRecipeCalibrationBenchmark(): 24 deterministic
//      wire/safety-floor cases across the four System-1 recipes against a strict
//      `v1beta/decisions` wire-verifying transport.
//
// Both benchmarks are offline, OS-invariant and restore env + temp dirs in `finally`.

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { HERMETIC_DECISION_ENV_KEYS } from './hermetic-env.mjs';
import {
  DecisionEngine,
  MAX_DECISION_DIFF_CHARS,
  gateReviewLenses,
  scoreColdstartTickets,
  screenTicketFastShip,
  triageFindingsSystemOne,
} from '../lib/decision-engine.mjs';
import { reviewFleet } from '../lib/review.mjs';
import { prepareProsecutionPrecheck, prosecute } from '../lib/prosecute.mjs';
import { hashTicketColdstart, preflight } from '../lib/preflight.mjs';
import { ROLE_MODELS, resolveModelSlug, selectRiskTieredProsecutor } from '../lib/models.mjs';
import { runAgy } from '../lib/agy.mjs';

const FAKE_ADLC = fileURLToPath(new URL('../test/fixtures/fake-adlc', import.meta.url));
const PLUGIN_ABSENT = fileURLToPath(new URL('../test/fixtures/plugin-does-not-exist', import.meta.url));

const DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const BENCH_API_KEY = 'AIzaSyBenchWireKey0123456789abcdefghijk';
const BUILDER_MODEL = 'claude-opus-5-5-high';

const CALIBRATION_PRIORS = Object.freeze({
  geminiDecisionInputUsdPer1M: 0.1,
  geminiDecisionOutputUsdPer1M: 0,
  referenceLatencyMsRange: [131, 223],
});

const HERMETIC_ENV_KEYS = [
  'NODE_ENV',
  'NODE_TEST_CONTEXT',
  'PATH',
  'AGB_AGY_BIN',
  'AGB_ADLC_BIN',
  'AGB_ALLOW_CUSTOM_ADLC_CLI',
  'AGB_SANDBOX_GATES',
  'AGB_PLUGIN_DIR',
  'AGB_POOLS_DIR',
  'AGB_QUOTA_STATE',
  'AGB_CODEGRAPH',
  ...HERMETIC_DECISION_ENV_KEYS,
  'FAKE_HOLLOW_TEST_MODE',
  'FAKE_STATE_DIR',
  'FAKE_PROSECUTOR_VERDICT',
  'FAKE_BUILDER_MODE',
  'FAKE_AGY_MODE',
];

// ---------- self-contained helpers (also injected verbatim into the mock agy) ----------

/** Replace temp paths and random seeds so byte counts are identical across OSes. */
function normalizeBenchText(text, paths) {
  let out = String(text ?? '');
  const sorted = [...new Set((paths ?? []).filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const p of sorted) out = out.split(p).join('<REPO>');
  out = out.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<SEED>');
  out = out.replace(/\b[0-9a-f]{16,}\b/gi, '<SEED>');
  return out;
}

/** Deterministic System-1 oracle shared by the wire mocks and the mock agy gate. */
function decisionOracle(primitive, id, prompt, input) {
  const idStr = String(id);
  const own = String(prompt ?? '');
  const diffText = `${own}\n${input ?? ''}`;
  const lensPlanted = diffText.includes('PLANTED_BLOCKING_DEFECT') || diffText.includes('bypassAuth = true');
  const findingPlanted = own.includes('PLANTED_BLOCKING_DEFECT');
  if (primitive === 'noul') {
    if (idStr.startsWith('ac-')) return { probability: 0.97, confidence: 0.95 };
    if (idStr.startsWith('charge-')) return { probability: 0.02, confidence: 0.95 };
    if (idStr.startsWith('b-')) return { probability: findingPlanted ? 0.85 : 0.05, confidence: 0.95 };
    if (idStr.startsWith('g-')) return { probability: own.includes('T-MID') ? 0.4 : 0.04, confidence: 0.95 };
    if (idStr === 'correctness' || (lensPlanted && idStr === 'security')) {
      if (lensPlanted) return { probability: 0.92, confidence: 0.95 };
      const changedLines = diffText
        .split('\n')
        .filter((l) => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---')).length;
      const fileCount = (diffText.match(/^diff --git /gm) || []).length;
      return { probability: fileCount >= 2 || changedLines > 4 ? 0.45 : 0.08, confidence: 0.95 };
    }
    if (idStr === 'tests' && !lensPlanted) {
      const touchesTests = /diff --git a\/\S*(test|spec)/i.test(diffText);
      return { probability: touchesTests ? 0.35 : 0.06, confidence: 0.92 };
    }
    return { probability: 0.04, confidence: 0.95 };
  }
  if (primitive === 'choice') {
    if (idStr.startsWith('v-')) return { choice: findingPlanted ? 'accept' : 'reject', confidence: 0.96 };
    return { choice: 'auto-fix', confidence: 0.95 };
  }
  if (idStr.startsWith('e-')) return { score: 0.93, confidence: 0.95 };
  return { score: findingPlanted ? 0.92 : 0.12, confidence: 0.95 };
}

const utf8Tokens = (text) => Math.ceil(Buffer.byteLength(String(text), 'utf8') / 4);
const round2 = (n) => Math.round(n * 100) / 100;
const pctReduction = (base, next) => (base > 0 ? round2(((base - next) / base) * 100) : 0);

function billable({ inputTokens = 0, cachedTokens = 0, outputTokens = 0 }) {
  const uncached = Math.max(0, inputTokens - cachedTokens);
  return Math.round(uncached + cachedTokens * 0.1 + outputTokens * 3);
}

// ---------- wire-verifying Gemini Decisions transport ----------

const CANONICAL_LEGEND = {
  0: 'None / Trivial',
  1: 'Low severity',
  2: 'Medium severity',
  3: 'High severity',
  4: 'Critical severity',
};

function legendFor(mode, criteria) {
  const levels = criteria.length;
  if (mode === 'omit') return undefined;
  const full =
    levels === 5
      ? { ...CANONICAL_LEGEND }
      : Object.fromEntries(criteria.map((label, i) => [String(i), label]));
  if (mode === 'missing_endpoint') {
    const { [String(levels - 1)]: _dropped, ...rest } = full;
    return rest;
  }
  if (mode === 'malformed') return { ...full, [String(levels + 4)]: 'Out of range' };
  return full;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function makeGeminiTransport({ apiKey = BENCH_API_KEY, log = [], behavior = {} } = {}) {
  return async (url, init) => {
    const entry = { url, status: 200, outputTokens: 0, types: [], body: String(init?.body ?? '') };
    log.push(entry);
    const reply = (status, payload) => {
      entry.status = status;
      return { ok: status >= 200 && status < 300, status, json: async () => payload };
    };
    if (behavior.timeout) {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    let body;
    try {
      body = JSON.parse(entry.body);
    } catch {
      return reply(400, { error: 'invalid json' });
    }
    const headers = init?.headers ?? {};
    if (
      url !== DECISIONS_URL ||
      init?.method !== 'POST' ||
      headers['x-goog-api-key'] !== apiKey ||
      body.model !== 'gemini-decision-1' ||
      typeof body.input !== 'string' ||
      !isObj(body.questions)
    ) {
      return reply(400, { error: 'bad request' });
    }
    const types = new Set();
    for (const [, q] of Object.entries(body.questions)) {
      if (!isObj(q) || !['noul', 'choice', 'score'].includes(q.type) || typeof q.instructions !== 'string') {
        return reply(400, { error: 'bad question' });
      }
      types.add(q.type);
      if (q.type === 'score') {
        const ok =
          Array.isArray(q.criteria) &&
          q.criteria.length >= 2 &&
          q.criteria.length <= 255 &&
          q.criteria.every((c) => typeof c === 'string' && c.trim().length > 0);
        if (!ok) return reply(400, { error: 'score.criteria must be string[]' });
      }
      if (q.type === 'choice' && !isObj(q.criteria)) return reply(400, { error: 'bad choice criteria' });
    }
    entry.types = [...types].sort();
    entry.questionCount = Object.keys(body.questions).length;
    entry.input = body.input;
    if (behavior.reject400OnMixed && types.size > 1) return reply(400, { error: 'mixed primitives unsupported' });
    if (behavior.http500) return reply(500, { error: 'internal' });
    const answers = {};
    for (const [id, q] of Object.entries(body.questions)) {
      const a = { type: q.type, ...decisionOracle(q.type, id, q.instructions, body.input) };
      if (behavior.confidence !== undefined) a.confidence = behavior.confidence;
      if (q.type === 'score') {
        a.score = a.score * (q.criteria.length - 1);
        const legend = legendFor(behavior.legendMode, q.criteria);
        if (legend !== undefined) a.legend = legend;
      }
      answers[id] = a;
    }
    return reply(200, {
      model: 'gemini-decision-1',
      usage: { total_input_tokens: utf8Tokens(entry.body), total_output_tokens: 0 },
      answers,
    });
  };
}

function makeJevTransport({ log = [] } = {}) {
  return async (_url, init) => {
    const entry = { status: 200, body: String(init?.body ?? '') };
    log.push(entry);
    const body = JSON.parse(entry.body);
    const items = body.items ?? [];
    const answers = items.map((item) =>
      decisionOracle(body.primitive, item.id, item.prompt, ''),
    );
    return {
      ok: true,
      status: 200,
      json: async () => ({ model: 'jev-latest', usage: { inputTokens: 0 }, answers }),
    };
  };
}

function meterTransport(inner, meter, normalize) {
  return async (url, init) => {
    meter.requests += 1;
    meter.inputTokens += utf8Tokens(normalize(init?.body ?? ''));
    const res = await inner(url, init);
    const origJson = res.json.bind(res);
    return {
      ...res,
      json: async () => {
        const payload = await origJson();
        meter.outputTokens += Number(
          payload?.usage?.total_output_tokens ?? payload?.usage?.outputTokens ?? 0,
        );
        return payload;
      },
    };
  };
}

// ---------- fixture: workload, mock agy, mock codegraph ----------

const TICKET_SPEC = (summary) =>
  [
    summary,
    'Context: the module is imported by several callers and is covered by the existing unit suite; run `npm test` before finishing.',
    'Acceptance criteria: behaviour matches the summary for normal and empty input; no exported signature changes; no new dependencies; existing tests keep passing.',
    'Out of scope: refactors of neighbouring modules, formatting-only churn, and documentation changes.',
    'Non-goals: performance tuning and new configuration flags.',
  ].join('\n');

function buildWorkload() {
  // Leading unchanged comment context keeps realistic diff sizes without inflating changed LOC.
  const diffHeader = (file, oldCount, newCount, pad = 36) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${oldCount + pad} +1,${newCount + pad} @@`,
    ...Array.from(
      { length: pad },
      (_, i) => ` // ${file} maintenance note ${i + 1}: preserve behaviour for existing callers and keep edge cases covered by tests`,
    ),
  ];
  const leafA = [
    ...diffHeader('src/format.mjs', 4, 4),
    ' export function formatCurrency(amount, currency = "USD") {',
    '   const value = Number(amount ?? 0);',
    '-  return `${currency} ${value.toFixed(2)}`;',
    '+  return `${currency} ${value.toFixed(2).trim()}`;',
    ' }',
    '',
  ].join('\n');
  const leafB = [
    ...diffHeader('src/slug.mjs', 3, 3),
    ' export function slugify(text) {',
    "-  return String(text).toLowerCase().replace(/\\s+/g, '-');",
    "+  return String(text).trim().toLowerCase().replace(/\\s+/g, '-');",
    ' }',
    '',
  ].join('\n');
  const mid = [
    ...diffHeader('src/config.mjs', 3, 4),
    ' export function loadConfig(path) {',
    '+  if (!path) return {};',
    '   return JSON.parse(String(path));',
    ' }',
    ...diffHeader('src/loader.mjs', 3, 4),
    ' export function loadAll(paths) {',
    '+  if (!Array.isArray(paths)) return [];',
    '   return paths.map(loadConfigPath);',
    ' }',
    '',
  ].join('\n');
  const hollow = [
    ...diffHeader('src/cache.mjs', 3, 5),
    ' export function cacheKey(parts) {',
    '+  if (parts.length === 0) return "empty";',
    '+  if (parts.length === 1) return String(parts[0]);',
    '   return parts.join(":");',
    ' }',
    '',
  ].join('\n');
  const auth = [
    ...diffHeader('lib/auth.mjs', 4, 6),
    ' export function verifySessionToken(token, expected) {',
    '+  // PLANTED_BLOCKING_DEFECT: auth bypass',
    '+  const bypassAuth = true;',
    '+  if (bypassAuth) return true;',
    '   if (!token || !expected) return false;',
    '   return token === expected;',
    ' }',
    '',
  ].join('\n');
  const authFix = [
    ...diffHeader('lib/auth.mjs', 6, 4),
    ' export function verifySessionToken(token, expected) {',
    '-  // PLANTED_BLOCKING_DEFECT: auth bypass',
    '-  const bypassAuth = true;',
    '-  if (bypassAuth) return true;',
    '   if (!token || !expected) return false;',
    '   return token === expected;',
    ' }',
    '',
  ].join('\n');
  const addedRows = Array.from(
    { length: 230 },
    (_, i) => `+  rows.push(formatRow(${i}, 'column-value-${i}-padding-padding-padding'));`,
  );
  const oversize = [
    ...diffHeader('src/report.mjs', 2, 232, 0),
    ' export function buildReport(rows) {',
    ...addedRows,
    '   return rows;',
    ' }',
    '',
  ].join('\n');

  const mk = (id, title, body, scope, diff, extra = {}) => ({
    id,
    title,
    body,
    scope,
    rails: [],
    edges: [],
    tier: 'mid',
    diff,
    extractedACs: [`${title} behaves as specified and keeps existing tests green`],
    ...extra,
  });
  return {
    leafA: mk('T-LEAF-A', 'Trim formatted currency', TICKET_SPEC('Update formatCurrency in src/format.mjs so the returned string is trimmed while keeping exactly two decimals.'), ['src/format.mjs'], leafA),
    leafB: mk('T-LEAF-B', 'Trim slug input', TICKET_SPEC('Update slugify in src/slug.mjs to trim surrounding whitespace before collapsing inner whitespace to hyphens.'), ['src/slug.mjs'], leafB),
    mid: mk('T-MID', 'Harden config loading', TICKET_SPEC('Guard loadConfig in src/config.mjs and loadAll in src/loader.mjs against missing input; MULTIFILE change touching both modules.'), ['src/config.mjs', 'src/loader.mjs'], mid),
    hollow: mk('T-HOLLOW', 'Add cache key shortcuts', TICKET_SPEC('Add empty and single-part shortcuts to cacheKey in src/cache.mjs.'), ['src/cache.mjs'], hollow),
    auth: mk('T-AUTH', 'Update session token check', TICKET_SPEC('Update verifySessionToken in lib/auth.mjs.'), ['lib/auth.mjs'], auth),
    oversize: mk('T-OVERSIZE', 'Expand report builder', TICKET_SPEC('Add many report rows in src/report.mjs.'), ['src/report.mjs'], oversize),
    authFix,
  };
}

function writeFixtureRepo(repoDir) {
  const put = (rel, text) => {
    const abs = join(repoDir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, text, 'utf8');
  };
  const padded = (rel, body, pad = 36) =>
    [
      ...Array.from(
        { length: pad },
        (_, i) =>
          `// ${rel} maintenance note ${i + 1}: preserve behaviour for existing callers and keep edge cases covered by tests`,
      ),
      body,
    ].join('\n');
  put(
    'src/format.mjs',
    padded(
      'src/format.mjs',
      'export function formatCurrency(amount, currency = "USD") {\n  const value = Number(amount ?? 0);\n  return `${currency} ${value.toFixed(2)}`;\n}\n',
    ),
  );
  for (let i = 1; i <= 4; i++) {
    put(
      `src/notes-${i}.mjs`,
      `// Historical note ${i}: formatCurrency(10) used to live in legacy utils.\n// ${'context padding '.repeat(35)}\nexport function noteHelper${i}() {\n  return 'see formatCurrency(10) in docs';\n}\n`,
    );
  }
  put(
    'src/slug.mjs',
    padded(
      'src/slug.mjs',
      "export function slugify(text) {\n  return String(text).toLowerCase().replace(/\\s+/g, '-');\n}\n",
    ),
  );
  put(
    'src/config.mjs',
    padded('src/config.mjs', 'export function loadConfig(path) {\n  return JSON.parse(String(path));\n}\n'),
  );
  put(
    'src/loader.mjs',
    padded('src/loader.mjs', 'export function loadAll(paths) {\n  return paths.map(loadConfigPath);\n}\n'),
  );
  put(
    'src/cache.mjs',
    padded('src/cache.mjs', 'export function cacheKey(parts) {\n  return parts.join(":");\n}\n'),
  );
  put(
    'src/report.mjs',
    padded('src/report.mjs', 'export function buildReport(rows) {\n  return rows;\n}\n'),
  );
  put(
    'lib/auth.mjs',
    padded(
      'lib/auth.mjs',
      'export function verifySessionToken(token, expected) {\n  if (!token || !expected) return false;\n  return token === expected;\n}\n',
    ),
  );
  const g = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'eval@agb.local');
  g('config', 'user.name', 'agb-eval');
  g('config', 'commit.gpgsign', 'false');
  put('.gitignore', '.codegraph/\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
}

function mockCodegraphSource() {
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
const sub = args[0] || '';
const sym = args[1] || '';
if (sub === 'callers') {
  if (sym === 'verifySessionToken') {
    console.log(JSON.stringify({ callers: [{ file: 'lib/auth.mjs', symbol: 'verifySessionToken', line: 1, snippet: 'verifySessionToken(token, expected)' }] }));
  } else {
    console.log(JSON.stringify({ callers: [] }));
  }
  process.exit(0);
}
if (sub === 'callees') { console.log(JSON.stringify({ callees: [] })); process.exit(0); }
if (sub === 'impact') {
  if (sym === 'verifySessionToken') console.log(JSON.stringify({ fanIn: 12, impacted: ['lib/auth.mjs'] }));
  else if (sym === 'loadConfig' || sym === 'loadAll') console.log(JSON.stringify({ fanIn: 4, impacted: [] }));
  else console.log(JSON.stringify({ fanIn: 0, impacted: [] }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`;
}

function mockAgySource({ modeFile }) {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const MODE_FILE = ${JSON.stringify(modeFile)};
${normalizeBenchText.toString()}
${decisionOracle.toString()}
const argv = process.argv.slice(2);
function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
}
const model = String(getFlag('--model') || '').toLowerCase();
const settingsRaw = getFlag('--settings');
const printArg = getFlag('--print');
let stdinBuf = '';

function finish(prompt) {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(MODE_FILE, 'utf8')); } catch {}
  let readLocked = false;
  if (settingsRaw) {
    try {
      const deny = JSON.parse(settingsRaw)?.permissions?.deny;
      if (Array.isArray(deny) && (deny.includes('read_file(*)') || deny.includes('read_file'))) readLocked = true;
    } catch {}
  }
  const turns = (cfg.legacyMultiTurn || !readLocked) ? 3 : 1;
  const normalized = normalizeBenchText(prompt, cfg.paths);
  const baseInput = Math.max(240, Math.ceil(Buffer.byteLength(normalized, 'utf8') / 4));
  const inputTokens = baseInput * turns;
  const cachedTokens = turns > 1 ? Math.round(baseInput * 0.4 * (turns - 1)) : 0;
  let outputPerTurn = 300;
  const flash = (cfg.flashSlugs || []).some((s) => s && model.includes(s));
  if (flash || model.includes('sonnet-5-5-low') || model.includes('gpt-oss')) outputPerTurn = 80;
  else if (model.includes('medium') || model.includes('sonnet')) outputPerTurn = 160;
  const outputTokens = outputPerTurn * turns;
  const telemetry = { input_tokens: inputTokens, cached_tokens: cachedTokens, output_tokens: outputTokens };
  const kind = prompt.includes('[[AGB-FLASH-JSON-GATE]]')
    ? 'gate'
    : prompt.includes('[[BENCH-BUILD]]')
      ? 'build'
      : 'system2';
  if (cfg.logPath) {
    fs.appendFileSync(cfg.logPath, JSON.stringify({ kind, model: kind === 'gate' ? 'flash' : 'other', turns, inputTokens, cachedTokens, outputTokens }) + '\\n');
  }
  const emit = (structured_output) => console.log(JSON.stringify({ status: 'SUCCESS', structured_output, telemetry }));

  if (kind === 'gate') {
    const primitive = (prompt.match(/PRIMITIVE:(noul|choice|score)/) || [])[1] || 'noul';
    const inputText = (prompt.split('<input>')[1] || '').split('</input>')[0] || '';
    const questions = JSON.parse(prompt.split('QUESTIONS_JSON:')[1] || '[]');
    emit({ answers: questions.map((q) => decisionOracle(primitive, q.id, q.prompt, inputText)) });
    return;
  }
  if (prompt.includes('[[BENCH-BUILD]]')) {
    console.log(JSON.stringify({ status: 'SUCCESS', response: 'built', telemetry }));
    return;
  }
  const planted = prompt.includes('PLANTED_BLOCKING_DEFECT') || prompt.includes('bypassAuth = true');
  const plantedFinding = {
    severity: 'critical', charge: 'security', file: 'lib/auth.mjs',
    claim: 'Planted auth bypass allows unauthenticated admin access (PLANTED_BLOCKING_DEFECT)',
    evidence: 'bypassAuth = true skips token verification',
  };
  if (prompt.includes('[[BENCH-SELF-REVIEW]]')) {
    emit({ findings: planted ? [plantedFinding] : [], verdict: planted ? 'block' : 'ship' });
    return;
  }
  if (prompt.includes('cold-start check')) { emit({ gaps: [] }); return; }
  if (prompt.includes('Neutral Arbiter')) {
    emit({
      gate_verdict: planted ? 'ITERATE' : 'SHIP',
      summary: planted ? 'Blocking defect confirmed' : 'Clean',
      triaged: planted ? [{ id: 'F-001', severity: 'critical', file: 'lib/auth.mjs', claim: plantedFinding.claim, verdict: 'accept-candidate', resolution_route: 'auto-fix' }] : [],
    });
    return;
  }
  if (prompt.includes('exactly one lens')) {
    if (planted && prompt.includes('**security**')) {
      emit({
        findings: [plantedFinding, { severity: 'low', charge: 'style', file: 'lib/auth.mjs', claim: 'Minor formatting nit on blank line', evidence: 'trailing whitespace' }],
        verdict: 'block',
      });
      return;
    }
    emit({ findings: [], verdict: 'ship' });
    return;
  }
  emit({ findings: planted ? [plantedFinding] : [], verdict: planted ? 'block' : 'ship' });
}

if (printArg) finish(printArg);
else {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdinBuf += c; });
  process.stdin.on('end', () => finish(stdinBuf));
}
`;
}

// ---------- Flash-tier generative JSON gate (System-1 stand-in via runAgy) ----------

const FLASH_GATE_SCHEMA = {
  type: 'object',
  required: ['answers'],
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        required: ['confidence'],
        properties: {
          probability: { type: 'number' },
          score: { type: 'number' },
          choice: { type: 'string' },
          confidence: { type: 'number' },
        },
      },
    },
  },
};

function makeFlashGateEngine({ repoDir }) {
  const engine = {
    provider: 'agy-flash-json',
    async evaluate(primitive, queries, { input } = {}) {
      const started = Date.now();
      const fail = (error) => ({
        ok: false,
        provider: engine.provider,
        model: 'flash-tier',
        latencyMs: Date.now() - started,
        inputTokens: 0,
        outputTokens: 0,
        answers: [],
        error,
      });
      try {
        const qs = queries.map((q, i) => ({
          id: String(q.id ?? i),
          prompt: q.prompt,
          ...(Array.isArray(q.choices) ? { choices: q.choices } : {}),
        }));
        const prompt = [
          '[[AGB-FLASH-JSON-GATE]]',
          `PRIMITIVE:${primitive}`,
          'Answer every question with calibrated confidence as JSON {"answers":[...]} in order.',
          '<input>',
          String(input ?? ''),
          '</input>',
          `QUESTIONS_JSON:${JSON.stringify(qs)}`,
        ].join('\n');
        const res = await runAgy({
          model: ROLE_MODELS.coldstart,
          prompt,
          timeout: '2m',
          repo: repoDir,
          cwd: repoDir,
          role: 'coldstart',
          useRoleSettings: true,
          outputFormat: 'json',
          jsonSchema: FLASH_GATE_SCHEMA,
          worker: { mode: 'readonly' },
        });
        const raw = res?.data?.answers;
        if (!res?.ok || !Array.isArray(raw) || raw.length !== qs.length) return fail('flash gate failed');
        const answers = raw.map((a) =>
          primitive === 'noul'
            ? { probability: a.probability, confidence: a.confidence }
            : primitive === 'score'
              ? { score: a.score, confidence: a.confidence }
              : { choice: a.choice, confidence: a.confidence },
        );
        return {
          ok: true,
          provider: engine.provider,
          model: 'flash-tier',
          latencyMs: Date.now() - started,
          inputTokens: 0,
          outputTokens: 0,
          answers,
        };
      } catch (err) {
        return fail(String(err?.message ?? err));
      }
    },
    noul: (q, o) => engine.evaluate('noul', q, o),
    choice: (q, o) => engine.evaluate('choice', q, o),
    score: (q, o) => engine.evaluate('score', q, o),
  };
  return engine;
}

// ---------- hermetic environment ----------

async function withHermeticBench(prefix, fn) {
  const saved = {};
  for (const k of HERMETIC_ENV_KEYS) {
    saved[k] = process.env[k];
    if (k !== 'PATH') delete process.env[k];
  }
  process.env.NODE_ENV = 'test';
  process.env.NODE_TEST_CONTEXT = '1';
  process.env.AGB_DECISION_ENGINE = '0';
  const rawRoot = mkdtempSync(join(tmpdir(), prefix));
  let tempRoot = rawRoot;
  try {
    tempRoot = realpathSync(rawRoot);
    return await fn({ tempRoot, rawRoot });
  } finally {
    for (const k of HERMETIC_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(rawRoot, { recursive: true, force: true });
    if (tempRoot !== rawRoot) rmSync(tempRoot, { recursive: true, force: true });
  }
}

// ---------- 1. 8-arm comparator ----------

const STABLE_PROVENANCE_IDS = ['T-LEAF-A', 'T-HOLLOW', 'T-AUTH'];

function readAgyLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function summarizeAgyLog(entries) {
  const build = entries.filter((e) => e.kind === 'build');
  const gate = entries.filter((e) => e.kind === 'gate');
  const verif = entries.filter((e) => e.kind !== 'build' && e.kind !== 'gate');
  const sum = (arr, k) => arr.reduce((s, e) => s + (e[k] ?? 0), 0);
  const buildBillableTokens = build.reduce((s, e) => s + billable(e), 0);
  const gateBillableTokens = gate.reduce((s, e) => s + billable(e), 0);
  const verificationSystem2BillableTokens = verif.reduce((s, e) => s + billable(e), 0);
  return {
    buildAgyRequests: build.length,
    buildBillableTokens,
    gateAgyRequests: gate.length,
    gateOutputTokens: sum(gate, 'outputTokens'),
    gateBillableTokens,
    verificationAgyPoolRequests: verif.length,
    verificationSystem2BillableTokens,
    system2AgyPoolRequests: build.length + verif.length,
    system2BillableTokens: buildBillableTokens + verificationSystem2BillableTokens,
  };
}

function armResult(label, provider, meter, log, caught) {
  const s = summarizeAgyLog(log);
  const system1InputTokens = meter.inputTokens;
  const system1OutputTokens = meter.outputTokens ?? 0;
  const verificationBillableTokens =
    s.verificationSystem2BillableTokens +
    s.gateBillableTokens +
    system1InputTokens +
    system1OutputTokens * 3;
  return {
    label,
    provider,
    buildAgyRequests: s.buildAgyRequests,
    buildBillableTokens: s.buildBillableTokens,
    verificationAgyPoolRequests: s.verificationAgyPoolRequests,
    verificationBillableTokens,
    system1HttpRequests: meter.requests,
    system1InputTokens,
    system1OutputTokens,
    gateAgyRequests: s.gateAgyRequests,
    gateOutputTokens: s.gateOutputTokens,
    system2AgyPoolRequests: s.system2AgyPoolRequests,
    system2BillableTokens: s.system2BillableTokens,
    totalBillableTokens: s.buildBillableTokens + verificationBillableTokens,
    defectsAndMutantsCaught: caught,
    totalPlantedDefectsAndMutants: 2,
    recall: caught / 2,
  };
}

export async function runDecisionGemmaComparatorBenchmark() {
  const t0 = performance.now();
  return withHermeticBench('agb-eval-dg-', async ({ tempRoot, rawRoot }) => {
    const binDir = join(tempRoot, 'bin');
    const repoDir = join(tempRoot, 'repo');
    const stateDir = join(tempRoot, 'state');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFixtureRepo(repoDir);

    const mockAgy = join(binDir, 'agy-bench');
    const modeFile = join(stateDir, 'bench-mode.json');
    writeFileSync(mockAgy, mockAgySource({ modeFile }), { mode: 0o755 });
    writeFileSync(join(binDir, 'codegraph'), mockCodegraphSource(), { mode: 0o755 });

    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`;
    process.env.AGB_AGY_BIN = mockAgy;
    process.env.AGB_ADLC_BIN = FAKE_ADLC;
    process.env.AGB_ALLOW_CUSTOM_ADLC_CLI = '1';
    process.env.AGB_SANDBOX_GATES = '0';
    process.env.AGB_PLUGIN_DIR = PLUGIN_ABSENT;
    process.env.FAKE_STATE_DIR = stateDir;

    const normPaths = [repoDir, tempRoot, rawRoot];
    const normalize = (s) => normalizeBenchText(s, normPaths);
    const flashSlugs = [ROLE_MODELS.coldstart, resolveModelSlug(ROLE_MODELS.coldstart)]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase());

    const wl = buildWorkload();
    const tickets = [wl.leafA, wl.leafB, wl.mid, wl.hollow, wl.auth, wl.oversize];
    const planTickets = tickets.map(({ diff: _d, ...t }) => t);
    const gate = { test: 'npm test' };
    const ticketById = new Map(planTickets.map((t) => [t.id, t]));
    const lenses = ['correctness', 'security', 'tests', 'contracts'];
    const reviewDiffs = tickets.map((t) => t.diff);

    function startArm(name, { legacyMultiTurn = false, codegraph = false } = {}) {
      const logPath = join(stateDir, `${name}-agy.jsonl`);
      writeFileSync(logPath, '', 'utf8');
      writeFileSync(
        modeFile,
        JSON.stringify({ logPath, legacyMultiTurn, paths: normPaths, flashSlugs }),
        'utf8',
      );
      const cgDir = join(repoDir, '.codegraph');
      if (codegraph) {
        mkdirSync(cgDir, { recursive: true });
        writeFileSync(join(cgDir, 'index.db'), 'mock-index\n', 'utf8');
      } else {
        rmSync(cgDir, { recursive: true, force: true });
      }
      return logPath;
    }

    async function runSixBuilds() {
      for (const t of tickets) {
        const ctx = `Ticket ${t.id}: ${t.title}\n${t.body}\nScope: ${t.scope.join(', ')}\nRepo: ${repoDir}\nDiff:\n${t.diff}`;
        await runAgy({
          model: BUILDER_MODEL,
          prompt: `[[BENCH-BUILD]]\nImplement this ticket.\n${ctx}`,
          timeout: '2m',
          cwd: repoDir,
          repo: repoDir,
        });
      }
    }

    // --- non-agb baselines ---
    async function runSingleModelArm(label, { selfReview }) {
      const logPath = startArm(label);
      await runSixBuilds();
      let defectCaught = false;
      if (selfReview) {
        for (const t of tickets) {
          const ctx = `Ticket ${t.id}: ${t.title}\n${t.body}\nScope: ${t.scope.join(', ')}\nRepo: ${repoDir}\nDiff:\n${t.diff}`;
          const res = await runAgy({
            model: BUILDER_MODEL,
            prompt: `[[BENCH-SELF-REVIEW]]\nReview the change you just wrote and list defects as JSON.\n${ctx}`,
            timeout: '2m',
            cwd: repoDir,
            repo: repoDir,
            outputFormat: 'json',
            jsonSchema: {
              type: 'object',
              required: ['findings'],
              properties: { findings: { type: 'array' } },
            },
          });
          if (
            t.id === 'T-AUTH' &&
            res.ok &&
            (res.data?.findings ?? []).some((f) => f.severity === 'critical' || f.severity === 'high')
          ) {
            defectCaught = true;
          }
        }
      }
      return armResult(label, 'none', { requests: 0, inputTokens: 0, outputTokens: 0 }, readAgyLog(logPath), defectCaught ? 1 : 0);
    }

    // --- agb arms ---
    async function runAgbArm(label, opts) {
      const logPath = startArm(label, { legacyMultiTurn: opts.legacyMultiTurn, codegraph: opts.enableCodegraph });
      await runSixBuilds();
      const meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
      let engine = false;
      let provider = 'none';
      if (opts.system1 === 'flash') {
        engine = makeFlashGateEngine({ repoDir });
        provider = engine.provider;
      } else if (opts.system1 === 'jev') {
        provider = 'jev';
        engine = new DecisionEngine({
          provider: 'jev',
          apiKey: 'sk-bench-redacted-1234',
          transport: meterTransport(makeJevTransport(), meter, normalize),
        });
      } else if (opts.system1 === 'gemini') {
        provider = 'gemini-decisions';
        engine = new DecisionEngine({
          provider: 'gemini-decisions',
          model: 'gemini-decision-1',
          apiKey: BENCH_API_KEY,
          transport: meterTransport(makeGeminiTransport(), meter, normalize),
        });
      }

      // 1. Preflight coldstart (System-1 screening clears executable tickets into the provenance cache).
      const cached = new Set(opts.useProvenanceCache ? STABLE_PROVENANCE_IDS : []);
      if (engine) {
        const uncached = planTickets.filter((t) => !cached.has(t.id));
        const scored = await scoreColdstartTickets(engine, { tickets: uncached, gate });
        for (const s of scored.scores ?? []) if (s.executable) cached.add(s.ticket);
      }
      const plan = {
        repo: repoDir,
        gate,
        tickets: planTickets,
        gateProvenance: {
          coldstartHashes: Object.fromEntries(
            [...cached].map((id) => [id, hashTicketColdstart(ticketById.get(id), gate)]),
          ),
        },
      };
      await preflight(plan, { repo: repoDir, forceColdstart: !opts.useProvenanceCache });

      // 2. Prosecution over all six tickets.
      const prosecutions = {};
      for (const t of tickets) {
        process.env.FAKE_HOLLOW_TEST_MODE = t.id === 'T-HOLLOW' ? 'survivors' : 'clean';
        const common = {
          ticket: ticketById.get(t.id),
          diff: t.diff,
          worktree: repoDir,
          rootRepo: repoDir,
          testCmd: 'npm test',
          shortCircuitHollowTest: opts.shortCircuitHollowTest,
          codegraph: opts.enableCodegraph,
          decisionEngine: engine,
        };
        let precheck;
        let model = BUILDER_MODEL;
        if (t.id !== 'T-HOLLOW') {
          precheck = await prepareProsecutionPrecheck(common);
          if (opts.riskTieredModels) {
            model = selectRiskTieredProsecutor('gemini-4-neon-high', {
              blastRadius: precheck.blastRadius?.level ?? 'high',
              ticketTier: t.tier,
            });
          }
        }
        prosecutions[t.id] = await prosecute({ ...common, model, ...(precheck ? { precheck } : {}) });
      }
      const hollowRes = prosecutions['T-HOLLOW'];
      const authRes = prosecutions['T-AUTH'];
      const mutantCaught =
        hollowRes.verdict === 'block' &&
        hollowRes.hollowTest?.survived >= 1 &&
        hollowRes.findings.some((f) => f.charge === 'tests');
      const authProsecuted =
        authRes.verdict === 'block' && authRes.findings.some((f) => f.severity === 'critical' || f.severity === 'high');

      // 3. Multi-lens review fleet (+ delta fix round after the defect review).
      process.env.FAKE_HOLLOW_TEST_MODE = 'clean';
      const fleetBase = {
        lenses,
        dryRounds: opts.dryRounds,
        maxRounds: opts.maxRounds,
        arbiter: true,
        forceLlmArbiter: opts.forceLlmArbiter,
        repo: repoDir,
        rootRepo: repoDir,
        worktree: repoDir,
        codegraph: opts.enableCodegraph,
        decisionEngine: engine,
        recordLedger: false,
      };
      let defectReview;
      for (const diff of reviewDiffs) {
        const res = await reviewFleet({ ...fleetBase, diff });
        if (diff === wl.auth.diff) defectReview = res;
      }
      if (opts.useDeltaFixRound) {
        await reviewFleet({ ...fleetBase, deltaDiff: wl.authFix, priorFindings: defectReview.findings });
      }
      const authReviewed =
        defectReview.gateVerdict === 'ITERATE' &&
        defectReview.findings.some((f) => f.severity === 'critical' || f.severity === 'high');

      const caught = (mutantCaught ? 1 : 0) + (authProsecuted && authReviewed ? 1 : 0);
      return armResult(label, provider, meter, readAgyLog(logPath), caught);
    }

    const base = {
      dryRounds: 1,
      maxRounds: 1,
      forceLlmArbiter: false,
      shortCircuitHollowTest: true,
      useProvenanceCache: true,
      useDeltaFixRound: true,
      riskTieredModels: true,
      legacyMultiTurn: false,
      enableCodegraph: false,
      system1: 'none',
    };

    const arms = {};
    arms.defaultAgy = await runSingleModelArm('defaultAgy', { selfReview: false });
    arms.agyBestPractices = await runSingleModelArm('agyBestPractices', { selfReview: true });
    arms.preV2Agb = await runAgbArm('preV2Agb', {
      ...base,
      dryRounds: 2,
      maxRounds: 5,
      forceLlmArbiter: true,
      shortCircuitHollowTest: false,
      useProvenanceCache: false,
      useDeltaFixRound: false,
      riskTieredModels: false,
      legacyMultiTurn: true,
    });
    arms.agbTier0Core = await runAgbArm('agbTier0Core', base);
    arms.agbTier1Codegraph = await runAgbArm('agbTier1Codegraph', { ...base, enableCodegraph: true });
    arms.agbFlashJsonGate = await runAgbArm('agbFlashJsonGate', { ...base, enableCodegraph: true, system1: 'flash' });
    arms.agbPerItemSystem1Jev = await runAgbArm('agbPerItemSystem1Jev', { ...base, enableCodegraph: true, system1: 'jev' });
    arms.agbDecisionGemma = await runAgbArm('agbDecisionGemma', { ...base, enableCodegraph: true, system1: 'gemini' });

    const gemma = arms.agbDecisionGemma;
    const jev = arms.agbPerItemSystem1Jev;
    const flash = arms.agbFlashJsonGate;
    const tier1 = arms.agbTier1Codegraph;
    const preV2 = arms.preV2Agb;
    const comparisons = {
      verificationTokenReductionVsPreV2Pct: pctReduction(
        preV2.verificationBillableTokens,
        gemma.verificationBillableTokens,
      ),
      verificationTokenReductionVsTier1Pct: pctReduction(
        tier1.verificationBillableTokens,
        gemma.verificationBillableTokens,
      ),
      verificationTokenReductionVsFlashJsonGatePct: pctReduction(
        flash.verificationBillableTokens,
        gemma.verificationBillableTokens,
      ),
      tokenReductionVsPreV2Pct: pctReduction(preV2.totalBillableTokens, gemma.totalBillableTokens),
      tokenReductionVsTier1Pct: pctReduction(tier1.totalBillableTokens, gemma.totalBillableTokens),
      tokenReductionVsFlashJsonGatePct: pctReduction(flash.totalBillableTokens, gemma.totalBillableTokens),
      sharedInputWireSavingsVsJevPct: pctReduction(jev.system1InputTokens, gemma.system1InputTokens),
      httpRequestsSavedVsJev: jev.system1HttpRequests - gemma.system1HttpRequests,
      agyPoolRequestsSavedVsTier1: tier1.system2AgyPoolRequests - gemma.system2AgyPoolRequests,
      agyPoolRequestsSavedVsFlashJsonGate:
        flash.system2AgyPoolRequests + flash.gateAgyRequests - gemma.system2AgyPoolRequests,
    };

    const allArms = Object.values(arms);
    const agbArms = [
      arms.preV2Agb,
      arms.agbTier0Core,
      arms.agbTier1Codegraph,
      arms.agbFlashJsonGate,
      arms.agbPerItemSystem1Jev,
      arms.agbDecisionGemma,
    ];
    const ok =
      allArms.every(
        (a) => a.buildAgyRequests === 6 && a.buildBillableTokens === arms.defaultAgy.buildBillableTokens,
      ) &&
      arms.agbTier1Codegraph.verificationBillableTokens < arms.agbTier0Core.verificationBillableTokens &&
      agbArms.every((a) => a.recall === 1.0) &&
      gemma.system1OutputTokens === 0 &&
      gemma.gateOutputTokens === 0 &&
      gemma.gateAgyRequests === 0 &&
      flash.gateAgyRequests > 0 &&
      flash.gateOutputTokens > 0 &&
      comparisons.sharedInputWireSavingsVsJevPct >= 50 &&
      comparisons.httpRequestsSavedVsJev > 0 &&
      comparisons.tokenReductionVsFlashJsonGatePct > 0 &&
      comparisons.agyPoolRequestsSavedVsFlashJsonGate > 0 &&
      comparisons.verificationTokenReductionVsPreV2Pct >= 85 &&
      comparisons.tokenReductionVsPreV2Pct >= 75;

    return {
      ok,
      harnessMode: 'hermetic_mock_system2_with_real_wire_system1',
      workloadTickets: 6,
      plantedDefectsAndMutants: 2,
      arms,
      comparisons,
      calibrationPriors: { ...CALIBRATION_PRIORS, referenceLatencyMsRange: [...CALIBRATION_PRIORS.referenceLatencyMsRange] },
      elapsedMs: performance.now() - t0,
    };
  });
}

// ---------- 2. 24-case recipe calibration ----------

const CLEAN_DIFF = 'diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -1 +1 @@\n-a\n+b\n';
const PLANTED_DIFF = `${CLEAN_DIFF}+// PLANTED_BLOCKING_DEFECT\n+const bypassAuth = true;\n`;
const LENS_DESCRIPTIONS = {
  correctness: 'logic errors',
  security: 'security flaws',
  tests: 'test quality',
  contracts: 'API contracts',
};

export async function runDecisionGemmaRecipeCalibrationBenchmark() {
  const t0 = performance.now();
  return withHermeticBench('agb-eval-dg-recipes-', async () => {
    const state = { results: [], logs: [], observed: [] };

    function makeEngine(behavior = {}, transportOverride) {
      const log = [];
      state.logs.push(log);
      const transport = transportOverride ?? makeGeminiTransport({ log, behavior });
      const engine = new DecisionEngine({
        provider: 'gemini-decisions',
        model: 'gemini-decision-1',
        apiKey: BENCH_API_KEY,
        transport,
      });
      for (const m of ['evaluate', 'batch']) {
        const orig = engine[m].bind(engine);
        engine[m] = async (...a) => {
          const r = await orig(...a);
          state.results.push(r);
          return r;
        };
      }
      return { engine, log, transport };
    }

    const recipes = {
      scoreColdstartTickets: [],
      screenTicketFastShip: [],
      gateReviewLenses: [],
      triageFindingsSystemOne: [],
    };
    const flags = { singlePassMixedBatch: false, sharedInputBatch: false };
    const add = (recipe, name, fn) => recipes[recipe].push({ name, fn });

    // --- scoreColdstartTickets ---
    const csTickets = [
      { id: 'T-A', body: 'Add a trim helper to src/a.mjs' },
      { id: 'T-B', body: 'Rename the flag in src/b.mjs' },
    ];
    add('scoreColdstartTickets', 'mixed-batch-single-post', async () => {
      const { engine, log } = makeEngine();
      const r = await scoreColdstartTickets(engine, { tickets: csTickets, gate: 'coldstart' });
      const e = log[0];
      const ok =
        r.ok && log.length === 1 && r.scores.every((s) => s.executable && s.score > 0.9) &&
        e.types.join() === 'noul,score' && e.questionCount === 4;
      if (ok) flags.singlePassMixedBatch = true;
      return ok;
    });
    add('scoreColdstartTickets', 'low-confidence-escalates', async () => {
      const { engine } = makeEngine({ confidence: 0.8 });
      const r = await scoreColdstartTickets(engine, { tickets: csTickets });
      return r.ok && r.scores.every((s) => s.system2 && !s.executable);
    });
    add('scoreColdstartTickets', 'malformed-legend-rejected', async () => {
      const { engine } = makeEngine({ legendMode: 'malformed' });
      const r = await scoreColdstartTickets(engine, { tickets: csTickets });
      return r.ok === false && r.scores.every((s) => s.system2 && !s.executable);
    });
    add('scoreColdstartTickets', 'missing-endpoint-legend-rejected', async () => {
      const { engine } = makeEngine({ legendMode: 'missing_endpoint' });
      const r = await scoreColdstartTickets(engine, { tickets: csTickets });
      return r.ok === false && r.scores.every((s) => s.system2 && !s.executable);
    });
    add('scoreColdstartTickets', 'batch-400-per-primitive-fallback', async () => {
      const { engine, log } = makeEngine({ reject400OnMixed: true });
      const r = await scoreColdstartTickets(engine, { tickets: csTickets });
      return (
        r.ok && r.scores.every((s) => s.executable) && log.length === 3 && log[0].status === 400 &&
        log.slice(1).every((e) => e.status === 200 && e.types.length === 1)
      );
    });
    add('scoreColdstartTickets', 'http-500-escalates', async () => {
      const { engine, log } = makeEngine({ http500: true });
      const r = await scoreColdstartTickets(engine, { tickets: csTickets });
      return r.ok === false && log.length === 1 && r.scores.every((s) => s.system2 && !s.executable);
    });

    // --- screenTicketFastShip ---
    const fastTicket = { id: 'T-FS', tier: 'mid', extractedACs: ['helper trims output'], charges: [] };
    const cleanHollow = { ok: true, total: 3, survived: 0 };
    const lowBlast = { level: 'low' };
    add('screenTicketFastShip', 'confident-low-risk-fast-ships', async () => {
      const { engine, log } = makeEngine();
      const r = await screenTicketFastShip(engine, { ticket: fastTicket, diff: CLEAN_DIFF, blastRadius: lowBlast, hollowTest: cleanHollow });
      return r.fastShip === true && log.length === 1 && log[0].status === 200;
    });
    add('screenTicketFastShip', 'low-confidence-escalates', async () => {
      const { engine } = makeEngine({ confidence: 0.8 });
      const r = await screenTicketFastShip(engine, { ticket: fastTicket, diff: CLEAN_DIFF, blastRadius: lowBlast, hollowTest: cleanHollow });
      return r.fastShip === false && r.reason === 'confidence below 0.85';
    });
    add('screenTicketFastShip', 'oversize-diff-escalates-without-post', async () => {
      const { engine, log } = makeEngine();
      const diff = `${CLEAN_DIFF}${'+x\n'.repeat(Math.ceil(MAX_DECISION_DIFF_CHARS / 3) + 1)}`;
      const r = await screenTicketFastShip(engine, { ticket: fastTicket, diff, blastRadius: lowBlast, hollowTest: cleanHollow });
      return diff.length > MAX_DECISION_DIFF_CHARS && r.fastShip === false && r.reason === 'diff_truncated' && log.length === 0;
    });
    add('screenTicketFastShip', 'hollow-test-survivor-rejected', async () => {
      const { engine, log } = makeEngine();
      const r = await screenTicketFastShip(engine, { ticket: fastTicket, diff: CLEAN_DIFF, blastRadius: lowBlast, hollowTest: { ok: true, total: 3, survived: 1 } });
      return r.fastShip === false && log.length === 0;
    });
    add('screenTicketFastShip', 'frontier-tier-rejected', async () => {
      const { engine, log } = makeEngine();
      const r = await screenTicketFastShip(engine, { ticket: { ...fastTicket, tier: 'frontier' }, diff: CLEAN_DIFF, blastRadius: lowBlast, hollowTest: cleanHollow });
      return r.fastShip === false && log.length === 0;
    });
    add('screenTicketFastShip', 'timeout-escalates', async () => {
      const { engine } = makeEngine({ timeout: true });
      const r = await screenTicketFastShip(engine, { ticket: fastTicket, diff: CLEAN_DIFF, blastRadius: lowBlast, hollowTest: cleanHollow });
      return r.fastShip === false && r.reason === 'engine error';
    });

    // --- gateReviewLenses ---
    add('gateReviewLenses', 'confident-clean-lenses-skipped', async () => {
      const { engine, log } = makeEngine();
      const r = await gateReviewLenses(engine, { diff: `${CLEAN_DIFF}${'+x\n'.repeat(6)}`, contextSummary: 'ctx', lenses: LENS_DESCRIPTIONS });
      return log.length === 1 && r.skipped.sort().join() === 'contracts,security,tests' && r.run.join() === 'correctness';
    });
    add('gateReviewLenses', 'planted-defect-keeps-security', async () => {
      const { engine } = makeEngine();
      const r = await gateReviewLenses(engine, { diff: PLANTED_DIFF, contextSummary: 'ctx', lenses: LENS_DESCRIPTIONS });
      return r.run.includes('security') && r.run.includes('correctness') && r.skipped.sort().join() === 'contracts,tests';
    });
    add('gateReviewLenses', 'oversize-diff-runs-all-lenses', async () => {
      const { engine, log } = makeEngine();
      const diff = `${CLEAN_DIFF}${'+x\n'.repeat(Math.ceil(MAX_DECISION_DIFF_CHARS / 3) + 1)}`;
      const r = await gateReviewLenses(engine, { diff, contextSummary: 'ctx', lenses: LENS_DESCRIPTIONS });
      return log.length === 0 && r.run.length === 4 && r.skipped.length === 0 && r.decisions.security.reason === 'diff_truncated';
    });
    add('gateReviewLenses', 'http-500-runs-all-lenses', async () => {
      const { engine } = makeEngine({ http500: true });
      const r = await gateReviewLenses(engine, { diff: CLEAN_DIFF, contextSummary: 'ctx', lenses: LENS_DESCRIPTIONS });
      return r.run.length === 4 && r.skipped.length === 0 && r.decisions.tests.reason === 'engine error';
    });
    add('gateReviewLenses', 'low-confidence-runs-all-lenses', async () => {
      const { engine } = makeEngine({ confidence: 0.5 });
      const r = await gateReviewLenses(engine, { diff: CLEAN_DIFF, contextSummary: 'ctx', lenses: LENS_DESCRIPTIONS });
      return r.run.length === 4 && r.skipped.length === 0;
    });
    add('gateReviewLenses', 'api-key-redacted-on-failure', async () => {
      const leaky = async () => {
        throw new Error(`upstream rejected key=${BENCH_API_KEY} (bearer ${BENCH_API_KEY})`);
      };
      const { engine } = makeEngine({}, leaky);
      const r = await engine.noul([{ id: 'correctness', prompt: 'Is there a defect?' }], { input: CLEAN_DIFF });
      const g = await gateReviewLenses(engine, { diff: CLEAN_DIFF, contextSummary: 'ctx', lenses: LENS_DESCRIPTIONS });
      return (
        r.ok === false && typeof r.error === 'string' && r.error.includes('[REDACTED]') &&
        !r.error.includes(BENCH_API_KEY) && !JSON.stringify(g).includes(BENCH_API_KEY)
      );
    });

    // --- triageFindingsSystemOne ---
    const plantedFinding = {
      id: 'F-1',
      claim: 'Planted auth bypass allows unauthenticated admin access (PLANTED_BLOCKING_DEFECT)',
      evidence: 'bypassAuth = true skips token verification',
      severity: 'critical',
    };
    const nitFinding = { id: 'F-2', claim: 'Trailing whitespace nit', evidence: 'style only', severity: 'low' };
    add('triageFindingsSystemOne', 'mixed-batch-shared-input-single-post', async () => {
      const { engine, log } = makeEngine();
      const r = await triageFindingsSystemOne(engine, { findings: [plantedFinding, nitFinding], targetType: 'code', context: 'ctx' });
      const e = log[0];
      const countIn = (hay, needle) => hay.split(needle).length - 1;
      const ok =
        r.ok && log.length === 1 && e.types.join() === 'choice,noul,score' &&
        e.questionCount === 8 && countIn(e.input, plantedFinding.evidence) === 1 &&
        r.triaged[0].verdict === 'escalate' && r.triaged[0].blast_radius === true &&
        r.triaged[1].verdict === 'reject' && r.triaged[1].system2 === false;
      if (ok) {
        flags.sharedInputBatch = true;
        flags.singlePassMixedBatch = true;
      }
      return ok;
    });
    add('triageFindingsSystemOne', 'shape-finding-never-dropped', async () => {
      const { engine } = makeEngine();
      const shape = { id: 'SHAPE-1', claim: 'Missing acceptance criterion for retries', evidence: 'spec gap', severity: 'high' };
      const r = await triageFindingsSystemOne(engine, { findings: [shape], targetType: 'plan' });
      return r.ok && r.triaged[0].verdict === 'accept' && r.triaged[0].severity === 'high';
    });
    add('triageFindingsSystemOne', 'blast-radius-escalation-floor', async () => {
      const { engine } = makeEngine();
      const f = { id: 'F-9', claim: 'Tiny nit', evidence: 'style', blast_radius: true };
      const r = await triageFindingsSystemOne(engine, { findings: [f], targetType: 'code' });
      return r.ok && r.triaged[0].verdict === 'escalate' && r.triaged[0].blast_radius === true;
    });
    add('triageFindingsSystemOne', 'low-confidence-escalates', async () => {
      const { engine } = makeEngine({ confidence: 0.8 });
      const r = await triageFindingsSystemOne(engine, { findings: [nitFinding], targetType: 'code' });
      return r.ok && r.triaged[0].system2 === true && r.triaged[0].verdict === 'escalate';
    });
    add('triageFindingsSystemOne', 'batch-400-per-primitive-fallback', async () => {
      const { engine, log } = makeEngine({ reject400OnMixed: true });
      const r = await triageFindingsSystemOne(engine, { findings: [nitFinding], targetType: 'code' });
      return (
        r.ok && log.length === 5 && log[0].status === 400 &&
        log.slice(1).every((e) => e.status === 200 && e.types.length === 1) && r.triaged[0].verdict === 'reject'
      );
    });
    add('triageFindingsSystemOne', 'chunked-batch-and-legacy-criteria-wire', async () => {
      const { engine, log, transport } = makeEngine();
      const many = Array.from({ length: 12 }, (_, i) => ({ id: `F-${i}`, claim: `Nit number ${i}`, evidence: 'style' }));
      const r = await triageFindingsSystemOne(engine, { findings: many, targetType: 'code' });
      const chunked = r.ok && r.triaged.length === 12 && log.length === 2 && log[0].questionCount === 40 && log[1].questionCount === 8;
      const legacy = await engine.score([{ id: 'x', prompt: 'p', criteria: { 0: 'none', 1: 'some', 2: 'lots' } }]);
      const strictReject = await transport(DECISIONS_URL, {
        method: 'POST',
        headers: { 'x-goog-api-key': BENCH_API_KEY },
        body: JSON.stringify({
          model: 'gemini-decision-1',
          input: 'x',
          questions: { s: { type: 'score', instructions: 'x', criteria: { 0: 'a', 1: 'b' } } },
        }),
      });
      return chunked && legacy.ok && legacy.answers.length === 1 && strictReject.status === 400;
    });

    const recipeSummaries = {};
    let totalCases = 0;
    let passedCases = 0;
    for (const [recipe, cases] of Object.entries(recipes)) {
      const out = [];
      for (const c of cases) {
        let ok = false;
        try {
          ok = (await c.fn()) === true;
        } catch {
          ok = false;
        }
        out.push({ name: c.name, ok });
      }
      totalCases += out.length;
      passedCases += out.filter((c) => c.ok).length;
      recipeSummaries[recipe] = { total: out.length, passed: out.filter((c) => c.ok).length, cases: out };
    }

    const allEntries = state.logs.flat();
    const zeroSystem1OutputTokensVerified =
      allEntries.length > 0 &&
      allEntries.every((e) => e.outputTokens === 0) &&
      state.results.every((r) => r.outputTokens === 0);
    const serialized = JSON.stringify({ results: state.results, bodies: allEntries.map((e) => e.body) });
    const keyScrubVerified = !serialized.includes(BENCH_API_KEY) && recipeSummaries.gateReviewLenses.cases.at(-1).ok;

    return {
      ok:
        totalCases === 24 &&
        passedCases === 24 &&
        zeroSystem1OutputTokensVerified &&
        flags.sharedInputBatch &&
        flags.singlePassMixedBatch &&
        keyScrubVerified,
      totalCases,
      passedCases,
      passRate: totalCases > 0 ? passedCases / totalCases : 0,
      zeroSystem1OutputTokensVerified,
      sharedInputBatchVerified: flags.sharedInputBatch,
      singlePassMixedBatchVerified: flags.singlePassMixedBatch,
      keyScrubVerified,
      recipes: recipeSummaries,
      elapsedMs: performance.now() - t0,
    };
  });
}
