import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDynamicEffort, TIER_CANDIDATES, escalateModelSlugInFamily } from '../lib/models.mjs';

const ROLE_MODELS_SAMPLE_MID = TIER_CANDIDATES.mid.find((m) => m.endsWith('-medium'));
const ROLE_MODELS_SAMPLE_HIGH = escalateModelSlugInFamily(ROLE_MODELS_SAMPLE_MID);

test('resolveDynamicEffort enforces precedence between warm Strike-1 resume and fresh-process xhigh escalation', () => {
  // Strike 0 (explicit and omitted default): medium for mid, high for frontier
  assert.deepEqual(resolveDynamicEffort({ tier: 'mid' }), {
    effort: 'medium',
    escalated: false,
    reuseWarmDaemon: false,
  });
  assert.deepEqual(resolveDynamicEffort({ tier: 'mid' }, { strike: 0 }), {
    effort: 'medium',
    escalated: false,
    reuseWarmDaemon: false,
  });
  assert.deepEqual(resolveDynamicEffort({ tier: 'frontier' }, { strike: 0, warmDaemonAlive: true }), {
    effort: 'high',
    escalated: false,
    reuseWarmDaemon: true,
  });

  // Strike 1 with healthy warm daemon (gate/prosecutor rejection): keep warm daemon & effort
  assert.deepEqual(
    resolveDynamicEffort({ tier: 'frontier' }, { strike: 1, warmDaemonAlive: true, aborted: false }),
    {
      effort: 'high',
      escalated: false,
      reuseWarmDaemon: true,
    }
  );

  // Strike 1 after abort, timeout, or dead daemon: spawn fresh process with xhigh/max
  assert.deepEqual(
    resolveDynamicEffort({ tier: 'frontier' }, { strike: 1, warmDaemonAlive: true, aborted: true }),
    {
      effort: 'xhigh',
      escalated: true,
      reuseWarmDaemon: false,
    }
  );
  assert.deepEqual(
    resolveDynamicEffort({ tier: 'mid' }, { strike: 1, warmDaemonAlive: false, allowMax: true }),
    {
      effort: 'max',
      escalated: true,
      reuseWarmDaemon: false,
    }
  );

  // Slug-aware extension when model is provided
  const warmSlug = resolveDynamicEffort(
    { tier: 'mid' },
    { model: ROLE_MODELS_SAMPLE_MID, strike: 1, warmDaemonAlive: true }
  );
  assert.equal(warmSlug.reuseWarmDaemon, true);
  assert.equal(warmSlug.escalated, false);
  assert.equal(warmSlug.resolvedModel, ROLE_MODELS_SAMPLE_MID);
  assert.equal(warmSlug.cliEffort, null);

  const coldSlug = resolveDynamicEffort(
    { tier: 'mid' },
    { model: ROLE_MODELS_SAMPLE_MID, strike: 1, warmDaemonAlive: false }
  );
  assert.equal(coldSlug.reuseWarmDaemon, false);
  assert.equal(coldSlug.escalated, true);
  assert.equal(coldSlug.resolvedModel, ROLE_MODELS_SAMPLE_HIGH);
  assert.equal(coldSlug.cliEffort, null);
});
