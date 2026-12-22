import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RunStatus } from '../lib/status.mjs';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

test('events.jsonl schema replay contract: strike payload must have an error field', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-schema-'));
  try {
    const runId = 'schema_run';
    const status = new RunStatus(repo, runId);
    status.ticket('T1', { phase: 'build' });
    status.strike('T1', { error: 'test failure', model: 'test-model', strikes: 1 });
    // Ensure background writes flush
    await status.writePromise;

    const eventsFile = join(repo, '.booster', 'logs', runId, 'events.jsonl');
    const eventsData = readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);

    const strikeEvent = eventsData.find(e => e.type === 'strike');
    assert.ok(strikeEvent, 'Strike event must be emitted');
    assert.equal(strikeEvent.error, 'test failure', 'Strike event must have an error field to satisfy the schema');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
