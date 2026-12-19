import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ALL_MODELS,
  ENTERPRISE_MODEL_ALIASES,
  FRONTIER_NO_ORCHESTRATOR,
  MODELS,
  MODEL_ALIASES,
  RETIRED_MODEL_MAP,
  RETIRED_35_MAP,
  TIER_CANDIDATES,
  PROSECUTORS,
  PROSECUTOR_CANDIDATES,
  ROLE_MODELS,
  resolveModelSlug,
  poolOf,
  familyOf,
  sameFamilyProsecutorsFor,
  tierCandidates,
} from '../lib/models.mjs';

// Snapshot of `agy models` post-December 18, 2026 (Gemini Helium launch). Update together with lib/models.mjs;
// `agb doctor` (t-doctor-catalog-drift) reports drift against the live CLI.
const LIVE_CATALOG = [
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-high',
  'gemini-helium-low',
  'gemini-helium-medium',
  'gemini-helium-high',
  'gemini-helium-xhigh',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
];

const RETIRED_SLUGS = [
  'gemini-3.5-flash-low', 'gemini-3.5-flash-medium', 'gemini-3.5-flash-high',
  'gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high',
  'gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high',
  'gemini-pro-orchestrator-argon',
  'gpt-oss-120b-medium',
  'claude-sonnet-4-6', 'claude-opus-4-6-thinking',
];

describe('models-live-catalog: MODELS matches post-Dec-18 Antigravity catalog', () => {
  it('ALL_MODELS equals the live catalog exactly', () => {
    assert.deepEqual([...ALL_MODELS].sort(), [...LIVE_CATALOG].sort());
  });

  it('buckets the live models into the right pools and families (Helium & Hydrogen in gemini-flash)', () => {
    assert.equal(poolOf('gemini-4-carbon-high'), 'gemini-pro');
    assert.equal(familyOf('gemini-4-carbon-low'), 'gemini');
    assert.equal(poolOf('gemini-helium-xhigh'), 'gemini-flash');
    assert.equal(poolOf('gemini-helium-low'), 'gemini-flash');
    assert.equal(poolOf('helium-preview'), 'gemini-flash');
    assert.equal(familyOf('gemini-helium-medium'), 'gemini');
    assert.equal(poolOf('gemini-4-hydrogen-xhigh'), 'gemini-flash');
    assert.equal(poolOf('gemini-4-hydrogen-low'), 'gemini-flash');
    assert.equal(familyOf('gemini-4-hydrogen-medium'), 'gemini');
    assert.equal(poolOf('gemini-4-neon-xhigh'), 'gemini-pro');
    assert.equal(familyOf('gemini-4-neon-medium'), 'gemini');
    assert.equal(poolOf('gemini-pro-orchestrator'), 'gemini-pro');
    assert.equal(poolOf('gemini-pro-orchestrator-neon'), 'gemini-pro');
    assert.equal(poolOf('claude-opus-5-5-high'), 'claude');
    assert.equal(poolOf('claude-sonnet-5-5-medium'), 'claude');
  });

  it('places Orchestrator slugs on frontier builder tier (Neon first) while excluding them from cheap/mid, prosecutors, and roles', () => {
    assert.deepEqual(TIER_CANDIDATES.frontier, [
      'gemini-pro-orchestrator-neon',
      'claude-sonnet-5-5-high',
      'gemini-pro-orchestrator',
      'gemini-4-neon-high',
      'gemini-4-carbon-high',
      'claude-opus-5-5-high',
    ]);
    assert.deepEqual(FRONTIER_NO_ORCHESTRATOR, [
      'gemini-4-neon-high',
      'claude-sonnet-5-5-high',
      'gemini-4-carbon-high',
      'claude-opus-5-5-high',
    ]);
    assert.equal(tierCandidates('frontier', 'gemini').length, 4);
    for (const tier of ['cheap', 'mid']) {
      for (const m of TIER_CANDIDATES[tier]) assert.ok(!m.includes('orchestrator'), `${tier} must not schedule orchestrator ${m}`);
    }
    for (const m of FRONTIER_NO_ORCHESTRATOR) {
      assert.ok(!m.includes('orchestrator'), `FRONTIER_NO_ORCHESTRATOR must not schedule orchestrator ${m}`);
    }
    for (const m of Object.values(PROSECUTORS)) {
      assert.ok(!m.includes('orchestrator'), `PROSECUTORS must not schedule orchestrator ${m}`);
    }
    for (const list of Object.values(PROSECUTOR_CANDIDATES)) {
      for (const m of list) assert.ok(!m.includes('orchestrator'), `PROSECUTOR_CANDIDATES must not schedule orchestrator ${m}`);
    }
    for (const value of Object.values(ROLE_MODELS)) {
      for (const m of [value].flat()) {
        assert.ok(!resolveModelSlug(m).includes('orchestrator'), `ROLE_MODELS must not schedule orchestrator ${m}`);
      }
    }
  });
});

describe('models-live-catalog: no default points at a dead slug', () => {
  const live = new Set(LIVE_CATALOG);

  it('every tier candidate is live', () => {
    for (const [tier, list] of Object.entries(TIER_CANDIDATES)) {
      for (const m of list) assert.ok(live.has(m), `${tier} tier lists dead slug ${m}`);
    }
  });

  it('every prosecutor default, candidate, and same-family fallback is live and non-orchestrator', () => {
    for (const [fam, m] of Object.entries(PROSECUTORS)) assert.ok(live.has(m), `PROSECUTORS.${fam} -> ${m}`);
    for (const [fam, list] of Object.entries(PROSECUTOR_CANDIDATES)) {
      for (const m of list) assert.ok(live.has(m), `PROSECUTOR_CANDIDATES.${fam} lists ${m}`);
    }
    for (const builder of LIVE_CATALOG) {
      const sf = sameFamilyProsecutorsFor(builder);
      assert.ok(sf.length > 0, `${builder} must have same-family fallbacks`);
      for (const p of sf) {
        assert.ok(live.has(p), `sameFamilyProsecutorsFor(${builder}) -> ${p} not live`);
        assert.equal(familyOf(p), familyOf(builder));
        assert.notEqual(p, builder, `sameFamilyProsecutorsFor(${builder}) must not return builder itself`);
        assert.ok(!p.includes('orchestrator'));
      }
    }
  });

  it('every role model resolves to a live slug', () => {
    for (const [role, value] of Object.entries(ROLE_MODELS)) {
      for (const m of [value].flat()) {
        assert.ok(live.has(resolveModelSlug(m)), `ROLE_MODELS.${role} -> ${m}`);
      }
    }
  });

  it('prosecutors never share a family with the builder they cover', () => {
    for (const [fam, m] of Object.entries(PROSECUTORS)) assert.notEqual(familyOf(m), fam);
    for (const [fam, list] of Object.entries(PROSECUTOR_CANDIDATES)) {
      for (const m of list) assert.notEqual(familyOf(m), fam, `${m} covers its own family ${fam}`);
    }
  });

  it('Opus 5.5 is frontier-only; cheap stays Gemini-only', () => {
    assert.ok(TIER_CANDIDATES.frontier.some((m) => m.startsWith('claude-opus-5-5')));
    for (const tier of ['cheap', 'mid']) {
      assert.ok(!TIER_CANDIDATES[tier].some((m) => m.includes('opus')), `${tier} must not include Opus`);
    }
    assert.deepEqual(tierCandidates('cheap', 'claude-gpt'), []);
  });
});

describe('models-live-catalog: retired slugs migrate to live ones and Enterprise models pass through', () => {
  it('every retired slug resolves to a live slug and warns', () => {
    for (const retired of RETIRED_SLUGS) {
      const warnings = [];
      const orig = console.warn;
      console.warn = (msg) => warnings.push(msg);
      let resolved;
      try {
        resolved = resolveModelSlug(retired);
      } finally {
        console.warn = orig;
      }
      assert.ok(LIVE_CATALOG.includes(resolved), `${retired} -> ${resolved} is not live`);
      assert.equal(warnings.length, 1, `${retired} should warn once`);
      assert.match(warnings[0], /retired upstream/);
    }
  });

  it('maps Nov 30 and legacy retired slugs like-for-like in effort and family', () => {
    const map = {
      'gemini-3.8-flash-low': 'gemini-4-hydrogen-low',
      'gemini-3.8-flash-medium': 'gemini-4-hydrogen-medium',
      'gemini-3.8-flash-high': 'gemini-4-hydrogen-high',
      'gemini-3.5-flash-low': 'gemini-4-hydrogen-low',
      'gemini-4-argon-low': 'gemini-4-neon-low',
      'gemini-4-argon-medium': 'gemini-4-neon-medium',
      'gemini-4-argon-high': 'gemini-4-neon-high',
      'gemini-pro-orchestrator-argon': 'gemini-pro-orchestrator-neon',
      'gpt-oss-120b-medium': 'claude-sonnet-5-5-medium',
      'claude-sonnet-4-6': 'claude-sonnet-5-5-medium',
      'claude-opus-4-6-thinking': 'claude-opus-5-5-high',
    };
    for (const [from, to] of Object.entries(map)) {
      const orig = console.warn;
      console.warn = () => {};
      try {
        assert.equal(resolveModelSlug(from), to);
      } finally {
        console.warn = orig;
      }
    }
  });

  it('preserves Gemini Enterprise live models (3.7-flash, 3.6-flash, 3.1-pro) without retirement warnings', () => {
    assert.equal(Object.isFrozen(ENTERPRISE_MODEL_ALIASES), true);
    const warnings = [];
    const orig = console.warn;
    console.warn = (msg) => warnings.push(msg);
    try {
      assert.equal(resolveModelSlug('gemini-3.7-flash-medium'), 'gemini-3.7-flash-medium');
      assert.equal(resolveModelSlug('Gemini 3.7 Flash (Medium)'), 'gemini-3.7-flash-medium');
      assert.equal(resolveModelSlug('Gemini 3.6 Flash (Low)'), 'gemini-3.6-flash-low');
      assert.equal(resolveModelSlug('gemini-3.1-pro-high'), 'gemini-3.1-pro-high');
      assert.equal(resolveModelSlug('Gemini 3.1 Pro (High)'), 'gemini-3.1-pro-high');
      assert.equal(poolOf('gemini-3.7-flash-medium'), 'gemini-flash');
      assert.equal(poolOf('gemini-3.6-flash-low'), 'gemini-flash');
      assert.equal(poolOf('gemini-3.1-pro-high'), 'gemini-pro');
    } finally {
      console.warn = orig;
    }
    assert.deepEqual(warnings, []);
  });

  it('resolves retired display names case-insensitively', () => {
    const orig = console.warn;
    console.warn = () => {};
    try {
      assert.equal(resolveModelSlug('Gemini 4 Argon (High)'), 'gemini-4-neon-high');
      assert.equal(resolveModelSlug('Orchestrator (Argon)'), 'gemini-pro-orchestrator-neon');
      assert.equal(resolveModelSlug('GPT-OSS 120B (Medium)'), 'claude-sonnet-5-5-medium');
      assert.equal(resolveModelSlug('Claude Opus 4.6 (Thinking)'), 'claude-opus-5-5-high');
      assert.equal(resolveModelSlug('Gemini 3.8 Flash (High)'), 'gemini-4-hydrogen-high');
      assert.equal(resolveModelSlug('Gemini 3.5 Flash (Low)'), 'gemini-4-hydrogen-low');
    } finally {
      console.warn = orig;
    }
  });

  it('resolves live display names without warning', () => {
    const warnings = [];
    const orig = console.warn;
    console.warn = (msg) => warnings.push(msg);
    try {
      assert.equal(resolveModelSlug('Gemini 4 Neon (High)'), 'gemini-4-neon-high');
      assert.equal(resolveModelSlug('Claude Opus 5.5 (Low)'), 'claude-opus-5-5-low');
      assert.equal(resolveModelSlug('Claude Sonnet 5.5 (Medium)'), 'claude-sonnet-5-5-medium');
      assert.equal(resolveModelSlug('Gemini 4 Hydrogen (High)'), 'gemini-4-hydrogen-high');
    } finally {
      console.warn = orig;
    }
    assert.deepEqual(warnings, []);
  });

  it('every live slug resolves from its `agy models` display name, silently', () => {
    const display = {
      'gemini-4-neon-low': 'Gemini 4 Neon (Low)',
      'gemini-4-neon-medium': 'Gemini 4 Neon (Medium)',
      'gemini-4-neon-high': 'Gemini 4 Neon (High)',
      'gemini-4-neon-xhigh': 'Gemini 4 Neon (XHigh)',
      'gemini-4-carbon-low': 'Gemini 4 Carbon (Low)',
      'gemini-4-carbon-medium': 'Gemini 4 Carbon (Medium)',
      'gemini-4-carbon-high': 'Gemini 4 Carbon (High)',
      'gemini-helium-low': 'Gemini Helium (Low)',
      'gemini-helium-medium': 'Gemini Helium (Medium)',
      'gemini-helium-high': 'Gemini Helium (High)',
      'gemini-helium-xhigh': 'Gemini Helium (XHigh)',
      'gemini-4-hydrogen-low': 'Gemini 4 Hydrogen (Low)',
      'gemini-4-hydrogen-medium': 'Gemini 4 Hydrogen (Medium)',
      'gemini-4-hydrogen-high': 'Gemini 4 Hydrogen (High)',
      'gemini-4-hydrogen-xhigh': 'Gemini 4 Hydrogen (XHigh)',
      'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
      'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
      'claude-opus-5-5-low': 'Claude Opus 5.5 (Low)',
      'claude-opus-5-5-medium': 'Claude Opus 5.5 (Medium)',
      'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
      'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
      'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
      'claude-sonnet-5-5-high': 'Claude Sonnet 5.5 (High)',
    };
    assert.deepEqual(Object.keys(display).sort(), [...LIVE_CATALOG].sort());
    const warnings = [];
    const orig = console.warn;
    console.warn = (msg) => warnings.push(msg);
    try {
      for (const [slug, name] of Object.entries(display)) {
        assert.equal(resolveModelSlug(name), slug, name);
        assert.equal(resolveModelSlug(slug), slug, slug);
      }
    } finally {
      console.warn = orig;
    }
    assert.deepEqual(warnings, []);
  });

  it('retired map targets are live and never retired themselves; maps are frozen', () => {
    for (const [from, to] of Object.entries(RETIRED_MODEL_MAP)) {
      assert.ok(LIVE_CATALOG.includes(to), `${from} -> ${to}`);
      assert.ok(!(to in RETIRED_MODEL_MAP), `${to} must not itself be retired`);
    }
    assert.equal(Object.isFrozen(RETIRED_MODEL_MAP), true);
    assert.equal(RETIRED_35_MAP, RETIRED_MODEL_MAP, 'deprecated alias keeps the exported contract');
  });

  it('inherited object keys are unknown models, never aliases or retired remaps', () => {
    const warnings = [];
    const orig = console.warn;
    console.warn = (msg) => warnings.push(msg);
    try {
      for (const key of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', '  __PROTO__  ']) {
        assert.equal(resolveModelSlug(key), key, `${key} must pass through unchanged`);
        assert.throws(() => poolOf(key), /unknown model/, `${key} must not route`);
      }
    } finally {
      console.warn = orig;
    }
    assert.deepEqual(warnings, [], 'no false "retired upstream" warning');
  });

  it('pins which tier + pool_hint combinations have zero candidates', () => {
    const counts = {};
    for (const tier of ['cheap', 'mid', 'frontier']) {
      for (const hint of ['gemini', 'claude', 'claude-gpt', 'gpt-oss']) {
        counts[`${tier}+${hint}`] = tierCandidates(tier, hint).length;
      }
    }
    assert.deepEqual(counts, {
      'cheap+gemini': 4, 'cheap+claude': 0, 'cheap+claude-gpt': 0, 'cheap+gpt-oss': 0,
      'mid+gemini': 5, 'mid+claude': 1, 'mid+claude-gpt': 1, 'mid+gpt-oss': 0,
      'frontier+gemini': 4, 'frontier+claude': 2, 'frontier+claude-gpt': 2, 'frontier+gpt-oss': 0,
    });
  });

  it('no retired name remains a live alias or member', () => {
    for (const retired of RETIRED_SLUGS) {
      assert.ok(!ALL_MODELS.includes(retired));
      assert.ok(!(retired in MODEL_ALIASES));
    }
    assert.ok(Object.keys(MODELS).length > 0);
  });
});

