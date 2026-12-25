import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, lstatSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanOldLogs, renderStatus, RunStatus } from '../lib/status.mjs';

test('renderStatus: renders default text, compact, and json views for completed and empty runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-render-status-'));
  try {
    const emptyOut = renderStatus(dir);
    assert.match(emptyOut, /no run found/i);
    const emptyJson = JSON.parse(renderStatus(dir, { json: true }));
    assert.equal(emptyJson.ok, false);

    const s = new RunStatus(dir, 'test-run-render');
    s.ticket('T1', { phase: 'merged', model: 'gemini-4-neon-high' });
    s.report({ failed: {}, merged: ['T1'], requests: {} });

    const text = renderStatus(dir);
    assert.match(text, /test-run-render/);
    assert.match(text, /T1/);

    const compact = renderStatus(dir, { compact: true });
    assert.match(compact, /test-run-render/);
    assert.match(compact, /merged|1\/1|DONE/i);

    const parsed = JSON.parse(renderStatus(dir, { json: true }));
    assert.equal(parsed.runId, 'test-run-render');
    assert.equal(parsed.tickets.T1.phase, 'merged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RunStatus constructor refuses symlinked .booster directory before removing report.json', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-status-symdir-repo-'));
  const victimDir = mkdtempSync(join(tmpdir(), 'agb-status-symdir-victim-'));
  try {
    const victimReport = join(victimDir, 'report.json');
    writeFileSync(victimReport, '{"victim":true}');
    symlinkSync(victimDir, join(repo, '.booster'), 'dir');

    assert.throws(
      () => new RunStatus(repo, 'run-sym-dir'),
      /Security violation.*symbolic link/i,
    );
    assert.equal(existsSync(victimReport), true, 'victim report.json must not be unlinked through symlinked .booster');
    assert.equal(readFileSync(victimReport, 'utf8'), '{"victim":true}');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(victimDir, { recursive: true, force: true });
  }
});

test('RunStatus constructor refuses symlinked .booster/report.json before unlinking it', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-status-symfile-repo-'));
  const victimDir = mkdtempSync(join(tmpdir(), 'agb-status-symfile-victim-'));
  try {
    const boosterDir = join(repo, '.booster');
    mkdirSync(boosterDir, { recursive: true });
    const victimFile = join(victimDir, 'secret-report.json');
    writeFileSync(victimFile, '{"victim":true}');
    const reportLink = join(boosterDir, 'report.json');
    symlinkSync(victimFile, reportLink);

    assert.throws(
      () => new RunStatus(repo, 'run-sym-file'),
      /Security violation.*symbolic link/i,
    );
    assert.equal(lstatSync(reportLink).isSymbolicLink(), true, 'symlinked report.json must not be unlinked');
    assert.equal(existsSync(victimFile), true, 'symlink target must remain intact');
    assert.equal(readFileSync(victimFile, 'utf8'), '{"victim":true}');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(victimDir, { recursive: true, force: true });
  }
});

test('RunStatus constructor rejects dangling symlinks on .booster and .booster/report.json', () => {
  const repo1 = mkdtempSync(join(tmpdir(), 'agb-status-dangling1-'));
  const repo2 = mkdtempSync(join(tmpdir(), 'agb-status-dangling2-'));
  try {
    symlinkSync(join(repo1, 'nonexistent-dir'), join(repo1, '.booster'));
    assert.throws(
      () => new RunStatus(repo1, 'run-dangling-dir'),
      /Security violation.*symbolic link/i,
    );

    mkdirSync(join(repo2, '.booster'), { recursive: true });
    symlinkSync(join(repo2, 'nonexistent-file'), join(repo2, '.booster', 'report.json'));
    assert.throws(
      () => new RunStatus(repo2, 'run-dangling-file'),
      /Security violation.*symbolic link/i,
    );
  } finally {
    rmSync(repo1, { recursive: true, force: true });
    rmSync(repo2, { recursive: true, force: true });
  }
});

test('RunStatus.runway: persists runway forecast and runwayWarning boolean into .booster/run.json', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-status-runway-'));
  try {
    const s = new RunStatus(repo, 'run-runway-1');
    s.flush();
    const initial = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    assert.equal(initial.runway, null);
    assert.equal(initial.runwayWarning, false);

    s.runway({
      ok: true,
      willExhaust: true,
      bottleneckPool: 'gemini',
      exhaustingWave: 2,
      totals: { gemini: 24, claude_gpt: 8 },
    });
    const warned = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    assert.equal(warned.runwayWarning, true);
    assert.equal(warned.runway.bottleneckPool, 'gemini');
    assert.equal(warned.runway.exhaustingWave, 2);

    s.runway({ ok: true, willExhaust: false, totals: { gemini: 0, claude_gpt: 0 } });
    const cleared = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    assert.equal(cleared.runwayWarning, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('cleanOldLogs removes expired logs, preserves fresh ones, and refuses symlinked .booster/logs', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-status-cleanlogs-'));
  const victim = mkdtempSync(join(tmpdir(), 'agb-status-cleanlogs-victim-'));
  const symRepo = mkdtempSync(join(tmpdir(), 'agb-status-cleanlogs-sym-'));
  try {
    const logsDir = join(repo, '.booster', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const oldLog = join(logsDir, 'old-run.log');
    const freshLog = join(logsDir, 'fresh-run.log');
    writeFileSync(oldLog, 'old');
    writeFileSync(freshLog, 'fresh');
    const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    utimesSync(oldLog, oldDate, oldDate);

    const removed = cleanOldLogs(repo);
    assert.deepEqual(removed, ['old-run.log']);
    assert.equal(existsSync(oldLog), false);
    assert.equal(existsSync(freshLog), true);

    const victimLog = join(victim, 'secret.log');
    writeFileSync(victimLog, 'keep');
    utimesSync(victimLog, oldDate, oldDate);
    mkdirSync(join(symRepo, '.booster'), { recursive: true });
    symlinkSync(victim, join(symRepo, '.booster', 'logs'));
    assert.deepEqual(cleanOldLogs(symRepo), []);
    assert.equal(existsSync(victimLog), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(victim, { recursive: true, force: true });
    rmSync(symRepo, { recursive: true, force: true });
  }
});
