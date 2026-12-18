import test from 'node:test';
import assert from 'node:assert';
import { checkNodeVersion, checkAgyBinary, checkAgyAuth, checkModelCatalog, parseAgyModels, compareModelCatalog, checkAdlcBinary, checkSandbox, checkBrainDir, checkPlugin, checkTicketStore, checkKernelContainment, runDoctor, runInit, MIN_AGY_VERSION, RECOMMENDED_AGY_VERSION, checkHookLogDir, healthLogPath } from '../lib/doctor.mjs';
import { resolveAdlcBinary, MIN_ADLC_CLI_VERSION } from '../lib/adlc-bridge.mjs';
import { spawnSync } from 'child_process';
import { join, delimiter } from 'path';
import { tmpdir } from 'os';
import { writeFileSync, readFileSync, chmodSync, rmSync, mkdirSync, mkdtempSync, existsSync, symlinkSync, cpSync } from 'fs';

// AGB_PLUGIN_ROOT: vendor-less fixture: these suites exercise the legacy (unbundled)
// adlc tiers, which spec Appendix A.6 item 12 reaches only without vendor/adlc.
process.env.AGB_PLUGIN_ROOT ??= (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'agb-no-vendor-'));

test('checkNodeVersion: passes on v22.19.0+ and fails on older versions', async () => {
  const current = await checkNodeVersion();
  assert.equal(current.level, 'pass');

  const v2219 = await checkNodeVersion({ version: 'v22.19.0' });
  assert.equal(v2219.level, 'pass');

  const v24 = await checkNodeVersion({ version: 'v24.14.1' });
  assert.equal(v24.level, 'pass');

  const v18 = await checkNodeVersion({ version: 'v18.20.0' });
  assert.equal(v18.level, 'fail');
  assert.match(v18.fix, /Upgrade Node\.js to v22\.19\.0 or newer/);

  const v20 = await checkNodeVersion({ version: 'v20.10.0' });
  assert.equal(v20.level, 'fail');

  const v2218 = await checkNodeVersion({ version: 'v22.18.9' });
  assert.equal(v2218.level, 'fail');
});

test('checkAgyBinary: passes when fake-agy is provided', async () => {
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');
  const res = await checkAgyBinary({ env: { AGB_AGY_BIN: FAKE_AGY } });
  assert.equal(res.level, 'pass');
  assert.match(res.detail, /^vagy version/);
  assert.equal(res.version, RECOMMENDED_AGY_VERSION);
});

test('checkAgyBinary: version floor (< 1.5.30 fail, >= 1.5.30 pass)', async () => {
  assert.equal(MIN_AGY_VERSION, '1.5.30');
  assert.equal(RECOMMENDED_AGY_VERSION, '1.5.30');
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');
  const at = (v) => checkAgyBinary({ env: { AGB_AGY_BIN: FAKE_AGY, FAKE_AGY_VERSION: v } });

  for (const v of ['1.2.6', '1.5.17', '1.5.25', '1.5.29']) {
    const fail = await at(v);
    assert.equal(fail.level, 'fail', v);
    assert.equal(fail.version, v);
    assert.match(fail.detail, /required >= v1\.5\.30/);
    assert.match(fail.fix, /Upgrade agy to >= 1\.5\.30.*ACP settings\.json permissions/);
  }
  for (const v of ['1.5.30', '1.6.0']) {
    const pass = await at(v);
    assert.equal(pass.level, 'pass', v);
    assert.equal(pass.version, v);
    assert.equal(pass.fix, null);
  }

  const homeWithBin = mkdtempSync(join(tmpdir(), 'agb-home-bin-'));
  try {
    mkdirSync(join(homeWithBin, '.local', 'bin'), { recursive: true });
    symlinkSync(FAKE_AGY, join(homeWithBin, '.local', 'bin', 'agy'));
    const viaHomeEnv = await checkAgyBinary({
      env: { HOME: homeWithBin, PATH: '/usr/bin:/bin', FAKE_AGY_VERSION: '9.9.9' },
    });
    assert.equal(viaHomeEnv.level, 'pass');
    assert.equal(viaHomeEnv.version, '9.9.9');
  } finally {
    rmSync(homeWithBin, { recursive: true, force: true });
  }

  const malformed = await at('dev-snapshot');
  assert.equal(malformed.level, 'fail');
  assert.match(malformed.detail, /unrecognized version output/);
});

test('checkHookLogDir: pass when healthy, warn on marker or symlinked log dir/file', () => {
  const home = mkdtempSync(join(tmpdir(), 'agb-hooklog-'));
  try {
    const cli = join(home, '.gemini', 'antigravity-cli');
    const logDir = join(cli, 'plugin_data', 'antigravity-booster', 'logs');
    mkdirSync(logDir, { recursive: true });
    assert.deepEqual(checkHookLogDir({ env: {}, home }), { name: 'Hook audit log', level: 'pass', detail: 'healthy', fix: null });

    const marker = join(cli, '.agb-hook-log-degraded');
    writeFileSync(marker, '');
    const degraded = checkHookLogDir({ env: {}, home });
    assert.equal(degraded.level, 'warn');
    assert.equal(degraded.detail, 'audit log degraded or symlinked');
    assert.match(degraded.fix, /remove .*\.agb-hook-log-degraded/);
    rmSync(marker);

    const target = join(home, 'elsewhere.log');
    writeFileSync(target, '');
    symlinkSync(target, join(logDir, 'hooks.log'));
    assert.equal(checkHookLogDir({ env: {}, home }).level, 'warn');
    rmSync(join(logDir, 'hooks.log'));

    const realLogs = join(home, 'real-logs');
    mkdirSync(realLogs);
    rmSync(logDir, { recursive: true });
    symlinkSync(realLogs, logDir);
    assert.equal(checkHookLogDir({ env: {}, home }).level, 'warn');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('checkAgyBinary: fails when not found', async () => {
  const res = await checkAgyBinary({ env: { AGB_AGY_BIN: '/does/not/exist' } });
  assert.equal(res.level, 'fail');
});

test('checkAgyAuth: fails when FAKE_AGY_MODE=empty', async () => {
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');
  const res = await checkAgyAuth({ env: { AGB_AGY_BIN: FAKE_AGY, FAKE_AGY_MODE: 'empty' } });
  assert.equal(res.level, 'fail');
});

test('checkAgyAuth: fails when agy models prints only banner/error prose without model rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-auth-banner-'));
  const bin = join(dir, 'agy');
  writeFileSync(bin, '#!/bin/sh\necho "Fetching available models..."\necho "Error: not signed in"\n', { mode: 0o755 });
  try {
    const res = await checkAgyAuth({ env: { AGB_AGY_BIN: bin } });
    assert.equal(res.level, 'fail');
    assert.equal(res.detail, 'no models returned');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkAdlcBinary: warns when missing', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-missing-adlc-'));
  try {
    const res = await checkAdlcBinary({ cwd: d, env: {} });
    assert.equal(res.level, 'warn');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkSandbox: bypassed via env', async () => {
  const res = await checkSandbox({ env: { AGB_SANDBOX_GATES: '0' }, platform: 'linux' });
  assert.equal(res.level, 'warn');
  assert.match(res.fix, /Unset AGB_SANDBOX_GATES/);
});

test('checkSandbox: fails on unsupported platform without bypass', async () => {
  const res = await checkSandbox({ env: {}, platform: 'win32' });
  assert.equal(res.level, 'fail');
});

test('checkSandbox: linux passes if bwrap is present', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-bwrap-test-'));
  try {
    writeFileSync(join(dir, 'which'), '#!/bin/sh\nexit 0');
    chmodSync(join(dir, 'which'), 0o755);
    writeFileSync(join(dir, 'bwrap'), '#!/bin/sh\nexit 0');
    chmodSync(join(dir, 'bwrap'), 0o755);
    const res = await checkSandbox({ env: { PATH: dir }, platform: 'linux' });
    assert.equal(res.level, 'pass');
    assert.equal(res.detail, 'bwrap available');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkSandbox: linux fails if bwrap is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-nobwrap-test-'));
  try {
    writeFileSync(join(dir, 'which'), '#!/bin/sh\nif [ "$1" = "bwrap" ]; then exit 1; fi\nexit 0');
    chmodSync(join(dir, 'which'), 0o755);
    const res = await checkSandbox({ env: { PATH: dir }, platform: 'linux' });
    assert.equal(res.level, 'fail');
    assert.ok(res.detail.includes('bwrap missing'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkSandbox: linux fails if bwrap is present but fails usability probe (namespaces restricted)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-unusable-bwrap-test-'));
  try {
    writeFileSync(join(dir, 'bwrap'), '#!/bin/sh\necho "bwrap: No permissions to create new namespace" >&2\nexit 1');
    chmodSync(join(dir, 'bwrap'), 0o755);
    const res = await checkSandbox({ env: { PATH: dir }, platform: 'linux' });
    assert.equal(res.level, 'fail');
    assert.ok(res.detail.includes('bwrap unusable'));
    assert.ok(res.fix.includes('user namespaces'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkBrainDir: passes when dir exists', async () => {
  const d = join(tmpdir(), 'agb-test-brain');
  mkdirSync(d, { recursive: true });
  try {
    const res = await checkBrainDir({ env: { AGB_BRAIN_DIR: d } });
    assert.equal(res.level, 'pass');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

// checkPlugin evaluates the STAGED plugin (~/.gemini/config/plugins/
// adlc-antigravity) per the §4.4 decision table; full row coverage is in
// test/doctor-contract.test.mjs.
async function checkStaged(manifest) {
  const home = mkdtempSync(join(tmpdir(), 'agb-test-plugin-home-'));
  try {
    const dir = join(home, '.gemini', 'config', 'plugins', 'adlc-antigravity');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest));
    return await checkPlugin({ home });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('checkPlugin: warns when a newer plugin declares no contract (tolerant)', async () => {
  const res = await checkStaged({ version: '2.0.0' });
  assert.equal(res.level, 'warn');
  assert.equal(res.detail, 'tolerant (unconfirmed-contract)');
});

test('checkPlugin: passes when a newer plugin declares contract 1', async () => {
  const res = await checkStaged({ version: '1.8.0', adlcContract: 1 });
  assert.equal(res.level, 'pass');
  assert.equal(res.detail, 'compatible (newer-unpinned: v1.8.0)');
});

test('checkPlugin: fails when the contract is incompatible', async () => {
  const res = await checkStaged({ version: '1.8.0', adlcContract: 999 });
  assert.equal(res.level, 'fail');
  assert.equal(res.detail, 'incompatible-contract');
  assert.match(res.fix, /--force-reinstall/);
});

// --- checkTicketStore: the repo's ADLC ticket backend ---
// The directory store (.adlc/tickets/ + .store.json) is canonical; the single
// tickets.json is the 1.x legacy bridge. Both present at once is a fail-closed
// state for the adlc-antigravity plugin's reader, so doctor must FAIL on it.

test('checkTicketStore: no store is a pass (created on first projection)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-store-none-'));
  try {
    const res = await checkTicketStore({ cwd: d });
    assert.equal(res.level, 'pass');
    assert.match(res.detail, /none/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: reports the directory backend (warns when unverified)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-store-dir-'));
  try {
    mkdirSync(join(d, '.adlc', 'tickets'), { recursive: true });
    writeFileSync(join(d, '.adlc', 'tickets', '.store.json'), '{"format":"adlc-ticket-directory","version":1}\n');
    const res = await checkTicketStore({ cwd: d });
    assert.equal(res.level, 'warn');
    assert.match(res.detail, /directory.*unverified/i);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: FAILS on the retired legacy backend with the migrate instruction', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-store-legacy-'));
  try {
    mkdirSync(join(d, '.adlc'), { recursive: true });
    writeFileSync(join(d, '.adlc', 'tickets.json'), '{"tickets":[]}\n');
    const res = await checkTicketStore({ cwd: d });
    assert.equal(res.level, 'fail');
    assert.match(res.detail, /legacy/);
    assert.match(res.fix, /adlc ticket store migrate/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: FAILS when both stores exist (plugin fails closed on this)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-store-both-'));
  try {
    mkdirSync(join(d, '.adlc', 'tickets'), { recursive: true });
    writeFileSync(join(d, '.adlc', 'tickets', '.store.json'), '{"format":"adlc-ticket-directory","version":1}\n');
    writeFileSync(join(d, '.adlc', 'tickets.json'), '{"tickets":[]}\n');
    const res = await checkTicketStore({ cwd: d });
    assert.equal(res.level, 'fail');
    assert.ok(res.fix, 'both-stores failure carries fix text');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: warns on an orphaned directory store (dir without .store.json)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-store-orphan-'));
  try {
    mkdirSync(join(d, '.adlc', 'tickets'), { recursive: true });
    const res = await checkTicketStore({ cwd: d });
    assert.equal(res.level, 'warn');
    assert.match(res.detail, /orphaned/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: FAILS on a dangling or symlinked .adlc store path', async () => {
  const { symlinkSync } = await import('node:fs');
  const d = mkdtempSync(join(tmpdir(), 'agb-test-store-symlink-'));
  try {
    symlinkSync(join(d, 'nonexistent-adlc'), join(d, '.adlc'));
    const res = await checkTicketStore({ cwd: d });
    assert.equal(res.level, 'fail');
    assert.match(res.detail, /symlinked ADLC ticket store path/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('resolveAdlcBinary: resolves project-local @adlc/cli and validates version floor', () => {
  const res = resolveAdlcBinary({ repo: process.cwd() });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'project-local');
  assert.match(res.version, /^1\.13\./);
});

test('resolveAdlcBinary: fails closed when local dependency is missing', () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-no-adlc-'));
  try {
    const res = resolveAdlcBinary({ repo: d });
    assert.equal(res.ok, false);
    assert.match(res.error, /missing or unverified/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('resolveAdlcBinary: fails when package version is below floor', () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-old-adlc-'));
  try {
    const pkgDir = join(d, 'node_modules', '@adlc', 'cli');
    const binDir = join(d, 'node_modules', '.bin');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@adlc/cli', version: '1.6.0', bin: { adlc: './bin.js' } }));
    writeFileSync(join(pkgDir, 'bin.js'), '#!/usr/bin/env node\n');
    chmodSync(join(pkgDir, 'bin.js'), 0o755);
    writeFileSync(join(binDir, 'adlc'), '#!/usr/bin/env node\n');
    chmodSync(join(binDir, 'adlc'), 0o755);

    const res = resolveAdlcBinary({ repo: d });
    assert.equal(res.ok, false);
    assert.match(res.error, /does not meet floor/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkAdlcBinary: passes on current repo with local @adlc/cli', async () => {
  const res = await checkAdlcBinary({ cwd: process.cwd() });
  assert.equal(res.level, 'pass');
  assert.match(res.detail, /^v1\.13\./);
});

test('checkAdlcBinary: fails when local @adlc/cli fails package manifest authentication', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-auth-fail-'));
  try {
    const pkgDir = join(d, 'node_modules', '@adlc', 'cli');
    const binDir = join(d, 'node_modules', '.bin');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    // Invalid version < 1.11.1
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@adlc/cli', version: '1.6.0', bin: { adlc: './bin.js' } }));
    writeFileSync(join(pkgDir, 'bin.js'), '#!/usr/bin/env node\n');
    chmodSync(join(pkgDir, 'bin.js'), 0o755);
    writeFileSync(join(binDir, 'adlc'), '#!/usr/bin/env node\n');
    chmodSync(join(binDir, 'adlc'), 0o755);

    const res = await checkAdlcBinary({ cwd: d, env: {} });
    assert.equal(res.level, 'fail');
    assert.match(res.detail, /package manifest authentication failed/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkAdlcBinary: fails when custom adlc binary resides in temporary directory', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-temp-bin-'));
  try {
    const fakeBin = join(d, 'fake-adlc');
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-adlc' } }));
    writeFileSync(fakeBin, '#!/bin/sh\necho "1.13.0"\n');
    chmodSync(fakeBin, 0o755);

    const res = await checkAdlcBinary({ cwd: d, env: { AGB_ADLC_BIN: fakeBin, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' } });
    assert.equal(res.level, 'fail');
    assert.match(res.detail, /temporary directory/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkAdlcBinary: fails when adlc version is below floor', async () => {
  const d = mkdtempSync(join(process.cwd(), '.test-adlc-old-ver-'));
  try {
    const fakeBin = join(d, 'fake-old-adlc');
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-old-adlc' } }));
    writeFileSync(fakeBin, '#!/bin/sh\necho "1.6.0"\n');
    chmodSync(fakeBin, 0o755);

    const res = await checkAdlcBinary({ cwd: d, env: { AGB_ADLC_BIN: fakeBin, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' } });
    assert.equal(res.level, 'fail');
    assert.match(res.detail, /required >= v1\.11\.1/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkAdlcBinary: fails when authenticated binary fails to execute', async () => {
  const d = mkdtempSync(join(process.cwd(), '.test-adlc-exec-fail-'));
  try {
    const fakeBin = join(d, 'fake-broken-adlc');
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name: '@adlc/cli', version: '1.13.0', bin: { adlc: './fake-broken-adlc' } }));
    writeFileSync(fakeBin, '#!/bin/sh\nexit 1\n');
    chmodSync(fakeBin, 0o755);

    const res = await checkAdlcBinary({ cwd: d, env: { AGB_ADLC_BIN: fakeBin, AGB_ALLOW_CUSTOM_ADLC_CLI: '1' } });
    assert.equal(res.level, 'fail');
    assert.match(res.detail, /execution failed/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: reports store corruption when adlc ticket doctor exits non-zero', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-corrupt-store-'));
  const FAKE_ADLC = join(process.cwd(), 'test/fixtures/fake-adlc');
  try {
    mkdirSync(join(d, '.adlc', 'tickets'), { recursive: true });
    writeFileSync(join(d, '.adlc', 'tickets', '.store.json'), '{"format":"adlc-ticket-directory","version":1}\n');

    const res = await checkTicketStore({ cwd: d, env: { AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1', FAKE_TICKET_DOCTOR_MODE: 'fail' } });
    assert.equal(res.level, 'fail');
    assert.match(res.detail, /store corruption/);
    assert.match(res.detail, /orphan shard detected/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: passes when adlc ticket doctor exits zero', async () => {
  const d = mkdtempSync(join(tmpdir(), 'agb-test-pass-store-'));
  const FAKE_ADLC = join(process.cwd(), 'test/fixtures/fake-adlc');
  try {
    mkdirSync(join(d, '.adlc', 'tickets'), { recursive: true });
    writeFileSync(join(d, '.adlc', 'tickets', '.store.json'), '{"format":"adlc-ticket-directory","version":1}\n');

    const res = await checkTicketStore({ cwd: d, env: { AGB_ADLC_BIN: FAKE_ADLC, AGB_ALLOW_CUSTOM_ADLC_CLI: '1', FAKE_TICKET_DOCTOR_MODE: 'pass' } });
    assert.equal(res.level, 'pass');
    assert.match(res.detail, /directory backend/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('checkTicketStore: runs cleanly on current repo with project-local @adlc/cli', async () => {
  const res = await checkTicketStore({ cwd: process.cwd() });
  assert.equal(res.level, 'pass');
  assert.match(res.detail, /directory backend/);
});

test('checkKernelContainment: ignores mocks outside test mode when NODE_ENV is production', () => {
  // Outside test mode (NODE_ENV=production), mocks must be ignored
  const resUnavailable = checkKernelContainment('unsupported_test_os', {
    env: { NODE_ENV: 'production', AGB_MOCK_CONTAINMENT_UNAVAILABLE: '1' },
  });
  assert.equal(resUnavailable.kind, 'unsupported_platform');
  assert.notEqual(resUnavailable.kind, 'mock_unavailable');

  const resMechanism = checkKernelContainment('unsupported_test_os', {
    env: { NODE_ENV: 'production', AGB_MOCK_CONTAINMENT_MECHANISM: 'mock_custom' },
  });
  assert.equal(resMechanism.kind, 'unsupported_platform');
  assert.notEqual(resMechanism.mechanism, 'mock_custom');

  // Verify that inside test mode, mocks are respected
  const resMocked = checkKernelContainment('unsupported_test_os', {
    env: { AGB_MOCK_CONTAINMENT_UNAVAILABLE: '1' },
  });
  assert.equal(resMocked.kind, 'mock_unavailable');
});

test('checkAdlcBinary & checkTicketStore: warn accurately when adlc CLI is unverified unbundled, and isTestExecution ignores NODE_ENV=test outside node --test / bundled', async () => {
  const { checkAdlcBinary, isTestExecution } = await import('../lib/doctor.mjs');
  const tmpPlugin = mkdtempSync(join(tmpdir(), 'agb-noadlc-plugin-'));
  const tmpRepo = mkdtempSync(join(tmpdir(), 'agb-noadlc-repo-'));
  const prevPluginRoot = process.env.AGB_PLUGIN_ROOT;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    mkdirSync(join(tmpRepo, '.adlc', 'tickets'), { recursive: true });
    writeFileSync(join(tmpRepo, '.adlc', 'tickets', '.store.json'), '{"format":"adlc-ticket-directory","version":1}\n');
    process.env.AGB_PLUGIN_ROOT = tmpPlugin;

    const adlcRes = await checkAdlcBinary({ env: { PATH: '/usr/bin:/bin', AGB_PLUGIN_ROOT: tmpPlugin }, cwd: tmpRepo });
    assert.equal(adlcRes.level, 'warn');
    assert.doesNotMatch(adlcRes.detail, /will be installed by bootstrap/i);

    const storeRes = await checkTicketStore({ cwd: tmpRepo, env: { PATH: '/usr/bin:/bin', AGB_PLUGIN_ROOT: tmpPlugin } });
    assert.equal(storeRes.level, 'warn');
    assert.match(storeRes.detail, /unverified/i);

    // Running a plain Node process with NODE_ENV=test (without --test / NODE_TEST_CONTEXT) returns false
    const plainCheck = spawnSync(
      process.execPath,
      ['-e', 'import("./lib/doctor.mjs").then(m => console.log(m.isTestExecution()))'],
      { cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'test', NODE_TEST_CONTEXT: '' }, encoding: 'utf8' },
    );
    assert.equal(plainCheck.status, 0, plainCheck.stderr);
    assert.equal(plainCheck.stdout.trim(), 'false');
    assert.equal(typeof isTestExecution(), 'boolean');

    // __AGB_BUNDLED__ === true always short-circuits isTestExecution() to false
    const prevBundled = globalThis.__AGB_BUNDLED__;
    try {
      globalThis.__AGB_BUNDLED__ = true;
      assert.equal(isTestExecution(), false);
    } finally {
      if (prevBundled === undefined) delete globalThis.__AGB_BUNDLED__;
      else globalThis.__AGB_BUNDLED__ = prevBundled;
    }
  } finally {
    if (prevPluginRoot === undefined) delete process.env.AGB_PLUGIN_ROOT; else process.env.AGB_PLUGIN_ROOT = prevPluginRoot;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
    rmSync(tmpPlugin, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});


// --- model catalog drift ---

function fakeAgyModels(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'agb-doctor-models-'));
  const bin = join(dir, 'agy');
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "models" ]; then\ncat <<'EOT'\n${lines.join('\n')}\nEOT\nfi\n`);
  chmodSync(bin, 0o755);
  return { bin, dir };
}

test('parseAgyModels: keeps slug column, ignores the status line, blanks, and CRLF', () => {
  const out = 'Fetching available models...\r\ngemini-4-argon-low\tGemini 4 Argon (Low)\r\n\r\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n';
  assert.deepStrictEqual(parseAgyModels(out), ['gemini-4-argon-low', 'gpt-oss-120b-medium']);
  assert.deepStrictEqual(parseAgyModels('Fetching available models...\n'), []);
  assert.deepStrictEqual(parseAgyModels(''), []);
});

test('compareModelCatalog: reports retired (known, not live) and unrecognized (live, not known)', () => {
  const r = compareModelCatalog(['a', 'b', 'x'], ['a', 'b', 'c']);
  assert.deepStrictEqual(r, { retired: ['c'], unrecognized: ['x'] });
  assert.deepStrictEqual(compareModelCatalog(['a'], ['a']), { retired: [], unrecognized: [] });
});

test('checkModelCatalog: passes against the live-catalog fixture', async () => {
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');
  const res = await checkModelCatalog({ env: { AGB_AGY_BIN: FAKE_AGY } });
  assert.strictEqual(res.name, 'Model catalog');
  assert.strictEqual(res.level, 'pass');
  assert.strictEqual(res.detail, '23 models match');
  assert.strictEqual(res.fix, null);
});

test('checkModelCatalog: falls back to a direct run when the pty wrapper is unavailable', async () => {
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');
  // No PATH entry holds `script`, so the pty run fails and the direct run must be used.
  const res = await checkModelCatalog({ env: { AGB_AGY_BIN: FAKE_AGY, PATH: '/nonexistent' } });
  assert.strictEqual(res.level, 'pass');
});

test('checkModelCatalog: warns and names drifted slugs in both directions', async () => {
  const { bin, dir } = fakeAgyModels([
    'Fetching available models...',
    'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
    'gemini-9-nova-high\tGemini 9 Nova (High)',
  ]);
  try {
    const res = await checkModelCatalog({ env: { AGB_AGY_BIN: bin } });
    assert.strictEqual(res.level, 'warn');
    assert.match(res.detail, /gemini-9-nova-high/);
    assert.match(res.detail, /claude-opus-5-5-high/);
    assert.match(res.detail, /unrecognized/);
    assert.match(res.detail, /retired/);
    assert.ok(res.fix);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkModelCatalog: unavailable agy degrades to a warning, never throws', async () => {
  const res = await checkModelCatalog({ env: { AGB_AGY_BIN: '/does/not/exist' } });
  assert.strictEqual(res.level, 'warn');
  assert.match(res.detail, /could not list models/);
});

test('checkModelCatalog: output with no model rows is a warning, not a pass', async () => {
  const { bin, dir } = fakeAgyModels(['Fetching available models...']);
  try {
    const res = await checkModelCatalog({ env: { AGB_AGY_BIN: bin } });
    assert.strictEqual(res.level, 'warn');
    assert.match(res.detail, /no models/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseAgyModels: parses a real pty capture (spinner, ANSI, CR overwrite, TAB expanded to spaces)', () => {
  const pty =
    '\u001b[>c\r⠋ Fetching available models...\r⠙ Fetching available models...\r\u001b[K' +
    'gemini-4-argon-medium     Gemini 4 Argon (Medium)\r\n' +
    'gemini-3.8-flash-high     Gemini 3.8 Flash (High)\r\n' +
    'claude-opus-5-5-low       Claude Opus 5.5 (Low)\r\n' +
    'gpt-oss-120b-medium       GPT-OSS 120B (Medium)\r\n';
  assert.deepStrictEqual(parseAgyModels(pty), [
    'gemini-4-argon-medium', 'gemini-3.8-flash-high', 'claude-opus-5-5-low', 'gpt-oss-120b-medium',
  ]);
});

test('parseAgyModels: ignores prose that merely resembles a row', () => {
  assert.deepStrictEqual(parseAgyModels('Fetching available models...\nError: not signed in\nTotal 3 models\n'), []);
});

test('parseAgyModels: strips colour and cursor escapes, accepts a 2-space or TAB column gap', () => {
  const out =
    '\u001b[?25l\u001b[0mgemini-4-argon-low  Gemini 4 Argon (Low)\u001b[0m\n' +
    '\u001b[1;32mclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n';
  assert.deepStrictEqual(parseAgyModels(out), ['gemini-4-argon-low', 'claude-opus-5-5-high']);
  // A single space is prose, not a column gap.
  assert.deepStrictEqual(parseAgyModels('gemini-4-argon-low Gemini\n'), []);
});

test('checkModelCatalog: retired-only and unrecognized-only drift each warn on their own', async () => {
  const { MODELS } = await import('../lib/models.mjs');
  const all = Object.values(MODELS).flat();
  const row = (s) => `${s}\t${s}`;

  const retiredOnly = fakeAgyModels(all.slice(1).map(row));
  const unknownOnly = fakeAgyModels([...all, 'gemini-9-nova-high'].map(row));
  try {
    const a = await checkModelCatalog({ env: { AGB_AGY_BIN: retiredOnly.bin } });
    assert.strictEqual(a.level, 'warn');
    assert.strictEqual(a.detail, `retired: ${all[0]}`);
    const b = await checkModelCatalog({ env: { AGB_AGY_BIN: unknownOnly.bin } });
    assert.strictEqual(b.level, 'warn');
    assert.strictEqual(b.detail, 'unrecognized: gemini-9-nova-high');
  } finally {
    rmSync(retiredOnly.dir, { recursive: true, force: true });
    rmSync(unknownOnly.dir, { recursive: true, force: true });
  }
});

test('checkModelCatalog: passes when all ALL_MODELS match plus known Enterprise or sunset-overlap aliases', async () => {
  const { MODELS } = await import('../lib/models.mjs');
  const all = Object.values(MODELS).flat();
  const row = (s) => `${s}\t${s}`;
  const withCompat = fakeAgyModels([
    ...all.map(row),
    row('gemini-3.7-flash-high'),
    row('gemini-3.1-pro-high'),
    row('gemini-4-argon-high'),
    row('gemini-3.8-flash-high'),
    row('gpt-oss-120b-medium'),
  ]);
  const fakeBadAgentDir = mkdtempSync(join(tmpdir(), 'agb-fake-plugin-bad-tier-'));
  try {
    const res = await checkModelCatalog({ env: { AGB_AGY_BIN: withCompat.bin } });
    assert.strictEqual(res.level, 'pass');
    assert.match(res.detail, /23 models match \(\+5 compat\/sunset aliases\)/);
    assert.strictEqual(res.fix, null);

    // Duplicate PTY rows of an existing ALL_MODELS slug must NOT report false compat/sunset aliases.
    const dupOnly = await checkModelCatalog({
      env: {},
      modelsPromise: Promise.resolve([...all, all[0], all[1]].map(row).join('\n')),
    });
    assert.strictEqual(dupOnly.level, 'pass');
    assert.strictEqual(dupOnly.detail, '23 models match');

    // Also verify fake-agy plugin validate --json enforces valid agent model tiers like agy 1.5.20.
    writeFileSync(join(fakeBadAgentDir, 'plugin.json'), '{"name":"bad-tier"}\n');
    mkdirSync(join(fakeBadAgentDir, 'agents'), { recursive: true });
    writeFileSync(
      join(fakeBadAgentDir, 'agents', 'bad.md'),
      '---\nname: bad\ndescription: test\nmodel: gemini-4-neon-high\n---\nprompt\n',
    );
    const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');
    const vRes = spawnSync(FAKE_AGY, ['plugin', 'validate', '--strict', '--json', fakeBadAgentDir], { encoding: 'utf8' });
    assert.strictEqual(vRes.status, 1);
    const parsed = JSON.parse(vRes.stdout);
    assert.strictEqual(parsed.valid, false);
    assert.strictEqual(parsed.components.agents, 0);
    assert.strictEqual(parsed.findings.length, 1);
    assert.match(parsed.findings[0].message, /Invalid model tier gemini-4-neon-high/);
  } finally {
    rmSync(withCompat.dir, { recursive: true, force: true });
    rmSync(fakeBadAgentDir, { recursive: true, force: true });
  }
});

test('checkModelCatalog: runs agy under a pty on linux, without leaving a script log behind', { skip: process.platform !== 'linux' || spawnSync('script', ['--version'], { stdio: 'ignore' }).error !== undefined }, async () => {
  const { MODELS } = await import('../lib/models.mjs');
  const all = Object.values(MODELS).flat();
  const dir = mkdtempSync(join(tmpdir(), 'agb-doctor-tty-'));
  const bin = join(dir, 'agy');
  // Only prints models when stdout is a terminal, like the real agy.
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "models" ]; then\n  if [ -t 1 ]; then\n${all.map((s) => `    printf '%s\\t%s\\n' '${s}' '${s}'`).join('\n')}\n  else\n    echo "stdout is not a terminal"\n  fi\nfi\n`);
  chmodSync(bin, 0o755);
  try {
    const res = await checkModelCatalog({ env: { AGB_AGY_BIN: bin } });
    assert.strictEqual(res.level, 'pass', res.detail);
    assert.strictEqual(existsSync(join(process.cwd(), 'typescript')), false, '`script` must log to /dev/null, not ./typescript');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(process.cwd(), 'typescript'), { force: true });
  }
});

test('parseAgyModels: strips a device-attributes query (ESC[>c) that sits directly before a slug', () => {
  assert.deepStrictEqual(parseAgyModels('\u001b[>cgemini-4-argon-low  Gemini 4 Argon (Low)\n'), ['gemini-4-argon-low']);
});

test('parseAgyModels: error text and table headers are not models', () => {
  for (const line of [
    'error   Failed to fetch models',
    'name    description',
    'unauthorized  please run agy login',
    'a.b  c',
    'Fetching available models...',
  ]) {
    assert.deepStrictEqual(parseAgyModels(`${line}\r\n`), [], line);
  }
  // ...while real hyphenated slugs, including dotted versions, still parse.
  assert.deepStrictEqual(parseAgyModels('gemini-3.8-flash-low  Gemini 3.8 Flash (Low)\n'), ['gemini-3.8-flash-low']);
});

test('checkModelCatalog: error text instead of a listing stays "no models returned"', async () => {
  const { bin, dir } = fakeAgyModels(['error   Failed to fetch models']);
  try {
    const res = await checkModelCatalog({ env: { AGB_AGY_BIN: bin } });
    assert.strictEqual(res.level, 'warn');
    assert.match(res.detail, /no models returned/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- runDoctor integration: offline catalog, --fix legacy store, home/env forwarding ---

function makeSelftestPluginRoot(baseDir) {
  const root = join(baseDir, 'plugin-root');
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(join(root, 'dist', 'hooks'), { recursive: true });
  cpSync(join(process.cwd(), 'hooks.json'), join(root, 'hooks.json'));
  cpSync(join(process.cwd(), 'bin', 'hook-runner.sh'), join(root, 'bin', 'hook-runner.sh'));
  cpSync(join(process.cwd(), 'dist', 'hooks', 'pre-tool-use.bundle.mjs'), join(root, 'dist', 'hooks', 'pre-tool-use.bundle.mjs'));
  writeFileSync(
    join(root, 'bin', 'node-launcher.sh'),
    `#!/bin/sh\nROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)"\nS="$1"; shift\nexec "${process.execPath}" "$ROOT/$S" "$@"\n`
  );
  chmodSync(join(root, 'bin', 'node-launcher.sh'), 0o755);
  return root;
}

async function captureConsoleLog(fn) {
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const result = await fn();
    return { result, output: lines.join('\n') };
  } finally {
    console.log = origLog;
  }
}

test('runDoctor: honors AGB_SYNC_MODELS_OFFLINE=1 with INFO offline diagnostic instead of false-green models match', async () => {
  const base = mkdtempSync(join(tmpdir(), 'agb-doctor-offline-'));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  // Stage a compatible newer-unpinned plugin and brain dir so doctor passes cleanly
  const pluginDir = join(home, '.gemini', 'config', 'plugins', 'adlc-antigravity');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ version: '1.8.0', adlcContract: 1 }));
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
  const pluginRoot = makeSelftestPluginRoot(base);
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');

  try {
    const { result: exitCode, output } = await captureConsoleLog(() =>
      runDoctor({
        cwd: repo,
        pluginRoot,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          AGB_AGY_BIN: FAKE_AGY,
          AGB_SANDBOX_GATES: '0',
          AGB_SYNC_MODELS_OFFLINE: '1',
        },
      })
    );
    assert.strictEqual(exitCode, 0, output);
    assert.match(output, /Model catalog\s+\|\s+INFO\s+\|\s+offline \(skipped live check/);
    assert.doesNotMatch(output, /models match/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('runDoctor: --fix catches LEGACY_TICKET_STORE cleanly and prints structured diagnostic', async () => {
  const base = mkdtempSync(join(tmpdir(), 'agb-doctor-fix-legacy-'));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, '.adlc'), { recursive: true });
  writeFileSync(join(repo, '.adlc', 'tickets.json'), '{"tickets":[]}\n');
  const pluginRoot = makeSelftestPluginRoot(base);
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');

  try {
    const { result: exitCode, output } = await captureConsoleLog(() =>
      runDoctor({
        fix: true,
        cwd: repo,
        pluginRoot,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          AGB_AGY_BIN: FAKE_AGY,
          AGB_SANDBOX_GATES: '0',
          AGB_SYNC_MODELS_OFFLINE: '1',
        },
      })
    );
    assert.strictEqual(exitCode, 1);
    assert.match(output, /Environment Diagnostic:/);
    assert.match(output, /Self-healing \(--fix\)\s+\|\s+FAIL\s+\|.*legacy \.adlc\/tickets\.json/);
    assert.match(output, /adlc ticket store migrate/);
    assert.match(output, /Ticket Store\s+\|\s+FAIL\s+\|\s+legacy single-file store/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('runDoctor: forwards resolved { home, env } to all 6 home-scoped checks', async () => {
  const base = mkdtempSync(join(tmpdir(), 'agb-doctor-home-forward-'));
  const customHome = join(base, 'custom-home');
  const repo = join(base, 'repo');
  const secondaryBin = join(base, 'secondary-bin');
  mkdirSync(customHome, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(secondaryBin, { recursive: true });

  // 1. checkPlugin: compatible newer-unpinned plugin in customHome
  const stagedPlugin = join(customHome, '.gemini', 'config', 'plugins', 'adlc-antigravity');
  mkdirSync(stagedPlugin, { recursive: true });
  writeFileSync(join(stagedPlugin, 'plugin.json'), JSON.stringify({ version: '1.9.1', adlcContract: 1 }));

  // 2. checkBrainDir: brain dir in customHome (no AGB_BRAIN_DIR env)
  mkdirSync(join(customHome, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });

  // 3. checkPolicyGuard: will write healthLogPath(customHome)
  const pluginRoot = makeSelftestPluginRoot(base);

  // 4. checkSecondaryInstall: secondary agb on env.PATH outside customHome/.local/bin/agb
  const shimDir = join(customHome, '.local', 'bin');
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(join(shimDir, 'agb'), '#!/bin/sh\n');
  chmodSync(join(shimDir, 'agb'), 0o755);
  writeFileSync(join(secondaryBin, 'agb'), '#!/bin/sh\n');
  chmodSync(join(secondaryBin, 'agb'), 0o755);

  // 5. checkKillswitchUsage: bypass notice in customHome hooks.log
  const hookLogDir = join(customHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-booster', 'logs');
  mkdirSync(hookLogDir, { recursive: true });
  writeFileSync(
    join(hookLogDir, 'hooks.log'),
    '2026-11-22: [CRITICAL NOTICE] AGB_HOOK_DISABLE is active; bypassed.\n'
  );

  // 6. checkProbePlugins: probe-* plugin in customHome
  mkdirSync(join(customHome, '.gemini', 'config', 'plugins', 'probe-home-forward'), { recursive: true });

  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');

  try {
    // Deliberately omit opts.home so runDoctor must resolve home from env.HOME
    // and forward { ...opts, home, env } to all 6 home-scoped checks.
    const { result: exitCode, output } = await captureConsoleLog(() =>
      runDoctor({
        cwd: repo,
        pluginRoot,
        env: {
          HOME: customHome,
          PATH: [secondaryBin, shimDir, process.env.PATH].filter(Boolean).join(delimiter),
          AGB_AGY_BIN: FAKE_AGY,
          AGB_SANDBOX_GATES: '0',
          AGB_SYNC_MODELS_OFFLINE: '1',
        },
      })
    );

    assert.strictEqual(exitCode, 0, output);
    // 1. checkPlugin read customHome
    assert.match(output, /adlc-antigravity plugin\s+\|\s+PASS\s+\|\s+compatible \(newer-unpinned: v1\.9\.1\)/);
    // 2. checkBrainDir read customHome
    assert.match(output, /Brain Dir\s+\|\s+PASS\s+\|\s+exists/);
    // 3. checkPolicyGuard wrote health log into customHome
    assert.strictEqual(existsSync(healthLogPath(customHome)), true, 'checkPolicyGuard must write health log under resolved home');
    // 4. checkSecondaryInstall used resolved home + env.PATH
    assert.match(output, /agb install\s+\|\s+WARN\s+\|\s+secondary install detected:/);
    assert.ok(output.includes(join(secondaryBin, 'agb')));
    // 5. checkKillswitchUsage read customHome hooks.log
    assert.match(output, /Hook killswitch\s+\|\s+WARN\s+\|\s+1 AGB_HOOK_DISABLE bypass notice\(s\)/);
    // 6. checkProbePlugins read customHome plugins dir
    assert.match(output, /Probe plugins\s+\|\s+WARN\s+\|\s+installed: probe-home-forward/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T-TE-7a: checkCodegraph reports advisory INFO/PASS/WARN without failing unconfigured repos', async () => {
  const { checkCodegraph } = await import('../lib/doctor.mjs');
  const base = mkdtempSync(join(tmpdir(), 'agb-doctor-cg-'));
  try {
    // 1. Uninitialized repo -> INFO (never fail)
    const rNone = await checkCodegraph({ cwd: base, env: { PATH: process.env.PATH } });
    assert.strictEqual(rNone.name, 'CodeGraph index');
    assert.strictEqual(rNone.level, 'info');
    assert.match(rNone.detail, /not initialized/);

    // 2. Disabled via env -> INFO
    const rDisabled = await checkCodegraph({ cwd: base, env: { AGB_CODEGRAPH: '0' } });
    assert.strictEqual(rDisabled.level, 'info');

    // 3. Present .codegraph + healthy mock CLI -> PASS
    mkdirSync(join(base, '.codegraph'), { recursive: true });
    const mockOk = join(base, 'mock-cg-ok.sh');
    writeFileSync(mockOk, '#!/bin/sh\necho "up-to-date (42 symbols)"\nexit 0\n');
    chmodSync(mockOk, 0o755);
    const rPass = await checkCodegraph({ cwd: base, codegraphBin: mockOk, env: { PATH: process.env.PATH } });
    assert.strictEqual(rPass.level, 'pass');
    assert.match(rPass.detail, /indexed/);

    // 4. Present .codegraph + stale mock CLI -> WARN
    const mockStale = join(base, 'mock-cg-stale.sh');
    writeFileSync(mockStale, '#!/bin/sh\necho "index is stale: 3 files changed"\nexit 0\n');
    chmodSync(mockStale, 0o755);
    const rStale = await checkCodegraph({ cwd: base, codegraphBin: mockStale, env: { PATH: process.env.PATH } });
    assert.strictEqual(rStale.level, 'warn');
    assert.match(rStale.detail, /stale/);

    // 5. Present .codegraph + missing CLI -> WARN (never fail)
    const rMissing = await checkCodegraph({ cwd: base, codegraphBin: join(base, 'no-such-codegraph'), env: { PATH: '' } });
    assert.strictEqual(rMissing.level, 'warn');
    assert.match(rMissing.detail, /CLI not installed/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T-TE-7a: checkDecisionEngine reports advisory readiness and never leaks secrets', async () => {
  const { checkDecisionEngine } = await import('../lib/doctor.mjs');
  const base = mkdtempSync(join(tmpdir(), 'agb-doctor-de-'));
  try {
    // 1. Unconfigured -> INFO
    const rNone = await checkDecisionEngine({ cwd: base, env: {} });
    assert.strictEqual(rNone.name, 'Decision Engine');
    assert.strictEqual(rNone.level, 'info');
    assert.match(rNone.detail, /opt-in, not configured/);

    // 2. Disabled via env -> INFO
    const rDisabled = await checkDecisionEngine({ cwd: base, env: { AGB_DECISION_ENGINE: '0', AGB_DECISION_PROVIDER: 'jev' } });
    assert.strictEqual(rDisabled.level, 'info');

    // 3. Configured jev missing key -> WARN
    mkdirSync(join(base, '.adlc'), { recursive: true });
    writeFileSync(
      join(base, '.adlc', 'config.json'),
      JSON.stringify({ version: 1, accelerators: { decision: { enabled: true, provider: 'jev' } } })
    );
    const rMissingKey = await checkDecisionEngine({ cwd: base, env: {} });
    assert.strictEqual(rMissingKey.level, 'warn');
    assert.match(rMissingKey.detail, /missing TYPESAFE_API_KEY/);

    // 4. Configured jev with secret key -> PASS, secret never printed
    const secret = 'ts_super_secret_token_987654321';
    const rReady = await checkDecisionEngine({ cwd: base, env: { TYPESAFE_API_KEY: secret } });
    assert.strictEqual(rReady.level, 'pass');
    assert.match(rReady.detail, /jev \(jev-latest\)/);
    assert.strictEqual(JSON.stringify(rReady).includes(secret), false, 'must never leak API key');

    // 5. Configured kev: missing base URL -> WARN, valid loopback -> PASS, invalid http -> WARN
    const rKevMissing = await checkDecisionEngine({ cwd: base, env: { AGB_DECISION_PROVIDER: 'kev' } });
    assert.strictEqual(rKevMissing.level, 'warn');
    assert.match(rKevMissing.detail, /missing base URL/);

    const rKevOk = await checkDecisionEngine({
      cwd: base,
      env: { AGB_DECISION_PROVIDER: 'kev', AGB_KEV_BASE_URL: 'http://127.0.0.1:8787/decide' },
    });
    assert.strictEqual(rKevOk.level, 'pass');

    const rKevBadUrl = await checkDecisionEngine({
      cwd: base,
      env: { AGB_DECISION_PROVIDER: 'kev', AGB_KEV_BASE_URL: 'http://example.com/decide' },
    });
    assert.strictEqual(rKevBadUrl.level, 'warn');
    assert.match(rKevBadUrl.detail, /invalid endpoint URL/);

    // 6. Auto-detected Gemini Decisions API when GEMINI_API_KEY is set (no config needed)
    const emptyRepo = mkdtempSync(join(tmpdir(), 'agb-doctor-de-gemini-'));
    try {
      const geminiSecret = 'AIzaSyFakeGeminiKeyForDoctorTest12345';
      const rGeminiAuto = await checkDecisionEngine({ cwd: emptyRepo, env: { GEMINI_API_KEY: geminiSecret } });
      assert.strictEqual(rGeminiAuto.level, 'pass');
      assert.match(rGeminiAuto.detail, /gemini-decisions \(gemini-decision-1, auto-detected via GEMINI_API_KEY\)/);
      assert.strictEqual(JSON.stringify(rGeminiAuto).includes(geminiSecret), false, 'must never leak GEMINI_API_KEY');
    } finally {
      rmSync(emptyRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T-TE-7a: runDoctor surfaces CodeGraph and Decision Engine advisory checks without failing unconfigured repos', async () => {
  const base = mkdtempSync(join(tmpdir(), 'agb-doctor-accel-e2e-'));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const pluginDir = join(home, '.gemini', 'config', 'plugins', 'adlc-antigravity');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ version: '1.8.0', adlcContract: 1 }));
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
  const pluginRoot = makeSelftestPluginRoot(base);
  const FAKE_AGY = join(process.cwd(), 'test/fixtures/fake-agy');

  try {
    const { result: exitCode, output } = await captureConsoleLog(() =>
      runDoctor({
        cwd: repo,
        pluginRoot,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          AGB_AGY_BIN: FAKE_AGY,
          AGB_SANDBOX_GATES: '0',
          AGB_SYNC_MODELS_OFFLINE: '1',
        },
      })
    );
    assert.strictEqual(exitCode, 0, output);
    assert.match(output, /CodeGraph index\s+\|\s+INFO\s+\|\s+not initialized \(opt-in\)/);
    assert.match(output, /Decision Engine\s+\|\s+INFO\s+\|\s+opt-in, not configured/);
    assert.match(output, /CLI settings\s+\|\s+PASS\s+\|\s+defaults \(no settings\.json\)/);

    // Verify runDoctor resolves workspace root from a nested subdirectory and forwards it into checkCliSettings
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, '.gemini'), { recursive: true });
    const nestedCwd = join(repo, 'packages', 'sub');
    mkdirSync(nestedCwd, { recursive: true });
    writeFileSync(
      join(repo, '.gemini', 'hooks.json'),
      JSON.stringify({ PreToolUse: [{ command: 'sh -c "exit 2"' }] }),
    );
    const { result: exitCode2, output: output2 } = await captureConsoleLog(() =>
      runDoctor({
        cwd: nestedCwd,
        pluginRoot,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          AGB_AGY_BIN: FAKE_AGY,
          AGB_SANDBOX_GATES: '0',
          AGB_SYNC_MODELS_OFFLINE: '1',
        },
      })
    );
    assert.strictEqual(exitCode2, 0, output2);
    assert.match(output2, /CLI settings\s+\|\s+WARN\s+\|\s+workspace \.gemini\/hooks\.json PreToolUse hook relies on non-zero exit/);

    // Non-existent leaf cwd inside a git repo falls back from realpathSync to resolve() and still finds <repo>/.gemini/hooks.json
    const { result: ecMissingLeaf, output: outMissingLeaf } = await captureConsoleLog(() =>
      runDoctor({
        cwd: join(repo, 'uncreated-subdir'),
        pluginRoot,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          AGB_AGY_BIN: FAKE_AGY,
          AGB_SANDBOX_GATES: '0',
          AGB_SYNC_MODELS_OFFLINE: '1',
        },
      })
    );
    assert.strictEqual(ecMissingLeaf, 0, outMissingLeaf);
    assert.match(outMissingLeaf, /CLI settings\s+\|\s+WARN\s+\|\s+workspace \.gemini\/hooks\.json PreToolUse hook relies on non-zero exit/);

    // Non-git directory under $HOME, cwd === $HOME (even with .git), and symlinked $HOME never misattribute ~/.gemini/hooks.json as workspace hooks
    mkdirSync(join(home, '.adlc'), { recursive: true });
    mkdirSync(join(home, '.git'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'hooks.json'), JSON.stringify({ PreToolUse: [{ command: 'sh -c "exit 9"' }] }));
    const nonGitSub = join(home, 'Downloads', 'scratch');
    mkdirSync(nonGitSub, { recursive: true });
    const symlinkHome = join(base, 'home-link');
    symlinkSync(home, symlinkHome);
    for (const [testCwd, testHome] of [
      [nonGitSub, home],
      [home, home],
      [home, symlinkHome],
    ]) {
      const { result: ec, output: out } = await captureConsoleLog(() =>
        runDoctor({
          cwd: testCwd,
          home: testHome,
          pluginRoot,
          env: {
            HOME: testHome,
            PATH: process.env.PATH,
            AGB_AGY_BIN: FAKE_AGY,
            AGB_SANDBOX_GATES: '0',
            AGB_SYNC_MODELS_OFFLINE: '1',
          },
        })
      );
      assert.strictEqual(ec, 0, out);
      assert.match(out, /CLI settings\s+\|\s+PASS\s+\|\s+defaults \(no settings\.json\)/);
    }

    // Outside $HOME with no .git ancestor also resolves null without misattributing
    const outsideNonRepo = join(base, 'outside-scratch');
    mkdirSync(outsideNonRepo, { recursive: true });
    const { result: ecOut, output: outOutside } = await captureConsoleLog(() =>
      runDoctor({
        cwd: outsideNonRepo,
        home,
        pluginRoot,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          AGB_AGY_BIN: FAKE_AGY,
          AGB_SANDBOX_GATES: '0',
          AGB_SYNC_MODELS_OFFLINE: '1',
        },
      })
    );
    assert.strictEqual(ecOut, 0, outOutside);
    assert.match(outOutside, /CLI settings\s+\|\s+PASS\s+\|\s+defaults \(no settings\.json\)/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('F-010: runInit fails closed on malformed or non-object .adlc/config.json when --with-codegraph or --decision-provider is passed', () => {
  const base = mkdtempSync(join(tmpdir(), 'agb-init-malformed-'));
  try {
    const adlcDir = join(base, '.adlc');
    mkdirSync(adlcDir, { recursive: true });
    const configPath = join(adlcDir, 'config.json');
    const malformed = '{ "version": 1, "securityMode": "signed", "signingKey": "preserve-me", ';
    writeFileSync(configPath, malformed, 'utf8');

    const resCg = runInit({ repo: base, withCodegraph: true });
    assert.strictEqual(resCg.ok, false);
    assert.match(resCg.error, /Malformed \.adlc\/config\.json/i);
    assert.strictEqual(
      readFileSync(configPath, 'utf8'),
      malformed,
      'runInit --with-codegraph must not overwrite malformed .adlc/config.json'
    );

    const resDp = runInit({ repo: base, decisionProvider: 'gemini-decisions' });
    assert.strictEqual(resDp.ok, false);
    assert.match(resDp.error, /Malformed \.adlc\/config\.json/i);
    assert.strictEqual(
      readFileSync(configPath, 'utf8'),
      malformed,
      'runInit --decision-provider must not overwrite malformed .adlc/config.json'
    );

    const nonObject = '[1, 2, 3]\n';
    writeFileSync(configPath, nonObject, 'utf8');
    const resArr = runInit({ repo: base, withCodegraph: true });
    assert.strictEqual(resArr.ok, false);
    assert.match(resArr.error, /Invalid \.adlc\/config\.json/i);
    assert.strictEqual(
      readFileSync(configPath, 'utf8'),
      nonObject,
      'runInit must not overwrite non-object .adlc/config.json'
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
