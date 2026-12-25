import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shouldProjectCodegraphMcp } from '../lib/agy.mjs';

test('shouldProjectCodegraphMcp honors .adlc/config.json accelerators.codegraph, AGB_ALLOW_CODEGRAPH_MCP, AGB_CODEGRAPH=0, and rejects symlinked .codegraph', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-cg-proj-'));
  const outside = mkdtempSync(join(tmpdir(), 'agb-cg-out-'));
  try {
    assert.equal(shouldProjectCodegraphMcp(null, {}), false);
    assert.equal(shouldProjectCodegraphMcp(repo, { AGB_ALLOW_CODEGRAPH_MCP: '1' }), false);

    // Symlinked .codegraph is rejected even with AGB_ALLOW_CODEGRAPH_MCP=1
    symlinkSync(outside, join(repo, '.codegraph'));
    assert.equal(shouldProjectCodegraphMcp(repo, { AGB_ALLOW_CODEGRAPH_MCP: '1' }), false);
    rmSync(join(repo, '.codegraph'));

    // Physical .codegraph without config opt-in or env var stays false (no-mcp-storm invariant)
    mkdirSync(join(repo, '.codegraph'), { recursive: true });
    assert.equal(shouldProjectCodegraphMcp(repo, {}), false);
    assert.equal(shouldProjectCodegraphMcp(repo, { AGB_ALLOW_CODEGRAPH_MCP: '1' }), true);

    // Explicit .adlc/config.json accelerators.codegraph: true auto-enables projection
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    writeFileSync(
      join(repo, '.adlc', 'config.json'),
      JSON.stringify({ version: 1, accelerators: { codegraph: true } }, null, 2) + '\n'
    );
    assert.equal(shouldProjectCodegraphMcp(repo, {}), true);

    // Explicit opt-out flags override config
    assert.equal(shouldProjectCodegraphMcp(repo, { AGB_CODEGRAPH: '0' }), false);
    assert.equal(shouldProjectCodegraphMcp(repo, { AGB_ALLOW_CODEGRAPH_MCP: '0' }), false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
