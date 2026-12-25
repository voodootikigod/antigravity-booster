import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { extractNormalizedTokenTelemetry, killDaemonProcessTree } from '../lib/agy.mjs';

test('extractNormalizedTokenTelemetry normalizes stream-json and Anthropic cache envelopes', () => {
  assert.equal(extractNormalizedTokenTelemetry(null), null);
  assert.equal(extractNormalizedTokenTelemetry({ usage: {} }), null);
  assert.deepEqual(
    extractNormalizedTokenTelemetry({
      telemetry: { input_tokens: 1500, cached_tokens: 1200, output_tokens: 150 },
    }),
    {
      uncachedInputTokens: 300,
      cachedTokens: 1200,
      outputTokens: 150,
      inputTokens: 1500,
    }
  );
  assert.deepEqual(
    extractNormalizedTokenTelemetry({
      usage: { input_tokens: 500, cache_creation_input_tokens: 1500, output_tokens: 80 },
    }),
    {
      uncachedInputTokens: 2000,
      cachedTokens: 0,
      outputTokens: 80,
      inputTokens: 2000,
    }
  );
  assert.deepEqual(
    extractNormalizedTokenTelemetry({
      usage: { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 40 },
    }),
    {
      uncachedInputTokens: 300,
      cachedTokens: 800,
      outputTokens: 40,
      inputTokens: 1100,
    }
  );
});

test('killDaemonProcessTree terminates live process and ignores reaped handles', async () => {
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
    detached: process.platform !== 'win32',
  });
  try {
    assert.ok(parent.pid > 0);
    killDaemonProcessTree(parent, 'SIGKILL');
    await new Promise((r) => parent.once('close', r));
    assert.notEqual(parent.exitCode !== null || parent.signalCode !== null, false);
  } finally {
    // Calling again on an already-reaped handle must be a safe no-op
    killDaemonProcessTree(parent, 'SIGKILL');
  }
});
