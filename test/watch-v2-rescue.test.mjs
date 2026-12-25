import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAgy } from '../lib/agy.mjs';
import { runPlan, snapshotRootGit } from '../lib/scheduler.mjs';
import {
  writeRescueWorktreeLock,
  hasProtectedRescueWorktree,
} from '../lib/rescue.mjs';

process.env.AGB_QUOTA_STATE = join(tmpdir(), `agb_pools_watch_v2_test_${process.pid}.json`);

const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy', import.meta.url));

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'agb-watch-v2-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  writeFileSync(
    join(dir, '.gitignore'),
    [
      '.worktrees/',
      '.booster/',
      '.adlc/*',
      '!.adlc/tickets/',
      '!.adlc/tickets/**',
      '!.adlc/ticket-archive/',
      '!.adlc/ticket-archive/**',
      '!.adlc/specs/',
      '!.adlc/config.json',
      '',
    ].join('\n')
  );
  g('add', '-A');
  g('commit', '-qm', 'init');
  return dir;
}

function withEnv(env, fn) {
  const mergedEnv = { AGB_ALLOW_CUSTOM_ADLC_CLI: '1', ...env };
  const saved = {};
  for (const [k, v] of Object.entries(mergedEnv)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(() => fn())
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

const quiet = { log: () => {} };

test('runAgy onStep: taps both live agy 1.5.14 step_update envelopes and synthetic step_update / step envelopes', async () => {
  const mockDir = mkdtempSync(join(tmpdir(), 'agb-onstep-mock-'));
  try {
    const script = join(mockDir, 'mock-stream-agy.sh');
    const longMsg = 'Run   test   suite   ' + 'x'.repeat(280);
    writeFileSync(
      script,
      [
        '#!/usr/bin/env bash',
        `echo '{"event":"init","conversation_id":"conv-step-tap"}'`,
        `echo '{"event":"step_update","step_update":{"tool_info":{"name":"run_command","parameters":{"toolSummary":"${longMsg}","CommandLine":"npm test"}}}}'`,
        `echo '{"event":"step_update","step_update":{"tool_name":"edit_file","summary":"Update   lib/scheduler.mjs"}}'`,
        `echo '{"type":"step_update","step":1,"action":"working","tool_name":"write_file","tool_summary":"Write test file"}'`,
        `echo '{"step":{"name":"read_file","message":"Read   lib/tui.mjs"}}'`,
        `echo '{"event":"result","result":{"status":"SUCCESS","exit_code":0}}'`,
        '',
      ].join('\n'),
      { mode: 0o755 }
    );

    const steps = [];
    let callCount = 0;
    const res = await runAgy({
      bin: script,
      model: 'gemini-4-neon-high',
      prompt: 'test onStep callback',
      outputFormat: 'stream-json',
      sandbox: false,
      onStep: (step) => {
        callCount += 1;
        steps.push(step);
        if (callCount === 2) {
          throw new Error('user callback error must be swallowed');
        }
      },
    });

    assert.equal(res.ok, true, res.error);
    assert.equal(steps.length, 4);

    assert.equal(steps[0].toolName, 'run_command');
    assert.equal(steps[0].summary.length, 240);
    assert.match(steps[0].summary, /^Run test suite x+/);
    assert.equal(typeof steps[0].ts, 'string');
    assert.equal(steps[0].raw.event, 'step_update');

    assert.equal(steps[1].toolName, 'edit_file');
    assert.equal(steps[1].summary, 'Update lib/scheduler.mjs');

    assert.equal(steps[2].toolName, 'write_file');
    assert.equal(steps[2].summary, 'Write test file');

    assert.equal(steps[3].toolName, 'read_file');
    assert.equal(steps[3].summary, 'Read lib/tui.mjs');
  } finally {
    rmSync(mockDir, { recursive: true, force: true });
  }
});

test('runPlan: both normal runPlan and resume: true refuse to clobber protected rescue worktrees unless resetRescue: true', async () => {
  const repo = makeRepo();
  try {
    const wtDir = join(repo, '.worktrees', 'agb-t1');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, 'human-work.txt'), 'precious rescue edits\n');
    writeRescueWorktreeLock(repo, 'T1', { state: 'preserved', runId: 'run-prev' });
    assert.equal(hasProtectedRescueWorktree(repo, 'T1'), true);

    const plan = {
      repo,
      gate: { test: 'true' },
      tickets: [{ id: 'T1', title: 'one', body: 'write T1.txt', scope: ['T1.txt'] }],
    };

    // 1. Normal runPlan must refuse
    await assert.rejects(
      () =>
        withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
          runPlan(plan, quiet)
        ),
      /Refusing to clobber active or preserved rescue worktree \.worktrees\/agb-t1; complete 'agb rescue T1' or pass '--reset-rescue' first/
    );
    assert.equal(readFileSync(join(wtDir, 'human-work.txt'), 'utf8'), 'precious rescue edits\n');
    assert.equal(hasProtectedRescueWorktree(repo, 'T1'), true);

    // 2. Resume runPlan must ALSO refuse
    await assert.rejects(
      () =>
        withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
          runPlan(plan, { ...quiet, resume: true })
        ),
      /Refusing to clobber active or preserved rescue worktree \.worktrees\/agb-t1; complete 'agb rescue T1' or pass '--reset-rescue' first/
    );
    assert.equal(readFileSync(join(wtDir, 'human-work.txt'), 'utf8'), 'precious rescue edits\n');
    assert.equal(hasProtectedRescueWorktree(repo, 'T1'), true);

    // 3. resetRescue: true clears lock, cleans stale worktree, and merges T1
    const report = await withEnv({ AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' }, () =>
      runPlan(plan, { ...quiet, resetRescue: true })
    );
    assert.deepEqual(report.merged, ['T1']);
    assert.deepEqual(report.failed, {});
    assert.equal(hasProtectedRescueWorktree(repo, 'T1'), false);
    assert.equal(existsSync(join(repo, 'T1.txt')), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('runPlan: saves pure-FS rescue snapshot on failure with root git integrity intact, and resume: true skips verified merged upstream tickets', async () => {
  const repo = makeRepo();
  const stateDir = mkdtempSync(join(tmpdir(), 'agb-resume-state-'));
  const binDir = mkdtempSync(join(tmpdir(), 'agb-resume-bin-'));
  try {
    const plan = {
      repo,
      gate: {
        // T1 writes "did the work" -> passes; T2 under custom script writes "broken-t2" on run 1 -> fails gate!
        test: 'test ! -f T2.txt || grep -q "fixed-t2" T2.txt',
      },
      tickets: [
        { id: 'T1', title: 'upstream', body: 'write T1.txt', scope: ['T1.txt'], edges: [{ to: 'T2' }] },
        { id: 'T2', title: 'downstream', body: 'write T2.txt', scope: ['T2.txt'] },
      ],
    };

    // Separate binDir from FAKE_STATE_DIR so bwrap's --ro-bind on dirname(agyBin) never makes stateDir read-only
    const customBin = join(binDir, 'custom-agy.sh');
    writeFileSync(
      customBin,
      [
        '#!/usr/bin/env bash',
        'all_args="$*"',
        'if [[ "$all_args" == *"ticket T1"* ]] && [[ "$all_args" == *"TICKET-DONE or TICKET-BLOCKED"* ]]; then',
        `  echo "T1" >> "${stateDir}/built-tickets.log"`,
        '  echo "did the work" > T1.txt',
        '  echo \'{"type":"step_update","step":1,"action":"built-t1"}\'',
        '  echo \'{"type":"result","status":"SUCCESS","exit_code":0,"conversation_id":"c-t1"}\'',
        '  exit 0',
        'fi',
        'if [[ "$all_args" == *"ticket T2"* ]] && [[ "$all_args" == *"TICKET-DONE or TICKET-BLOCKED"* ]]; then',
        `  echo "T2" >> "${stateDir}/built-tickets.log"`,
        `  if [ "\${FAKE_T2_FIX:-0}" = "1" ]; then`,
        '    echo "fixed-t2" > T2.txt',
        '  else',
        '    echo "broken-t2-attempt" > T2.txt',
        '    echo "poison" > AGENTS.md',
        '  fi',
        '  echo \'{"type":"step_update","step":1,"action":"built-t2"}\'',
        '  echo \'{"type":"result","status":"SUCCESS","exit_code":0,"conversation_id":"c-t2"}\'',
        '  exit 0',
        'fi',
        `exec "${FAKE_AGY}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 }
    );

    const preRoot = snapshotRootGit(repo);

    // Run 1: T1 merges, T2 fails both strikes
    const report1 = await withEnv({ AGB_AGY_BIN: customBin, AGB_SANDBOX_GATES: '0', FAKE_STATE_DIR: stateDir }, () =>
      runPlan(plan, quiet)
    );
    assert.deepEqual(report1.merged, ['T1']);
    assert.ok(report1.failed.T2, 'T2 must fail on run 1');
    assert.equal(report1.compromised, null, 'run 1 must not compromise root git integrity');
    assert.equal(
      execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1'], { cwd: repo, encoding: 'utf8' }),
      '',
      'root working tree and index must remain completely clean after failed T2 snapshot'
    );

    // Verify rescue snapshot captured T2.txt before worktree removal and stripped AGENTS.md
    const latestSnapPath = join(repo, '.booster', 'rescue-latest', 't2.json');
    assert.equal(existsSync(latestSnapPath), true, 'rescue-latest/t2.json must exist');
    const snap = JSON.parse(readFileSync(latestSnapPath, 'utf8'));
    assert.equal(snap.ticketId, 'T2');
    assert.deepEqual(
      snap.files.map((f) => f.path),
      ['T2.txt']
    );
    assert.equal(
      Buffer.from(snap.files[0].contentBase64, 'base64').toString('utf8'),
      'broken-t2-attempt\n'
    );
    assert.match(snap.diff, /\+broken-t2-attempt/);

    // Reset build log before Run 2 with resume: true
    writeFileSync(join(stateDir, 'built-tickets.log'), '');

    // Run 2: resume: true must verify T1 on main, skip building T1, and build + merge only T2!
    const report2 = await withEnv(
      { AGB_AGY_BIN: customBin, AGB_SANDBOX_GATES: '0', FAKE_STATE_DIR: stateDir, FAKE_T2_FIX: '1' },
      () => runPlan(plan, { ...quiet, resume: true })
    );
    assert.deepEqual(report2.failed, {});
    assert.deepEqual(new Set(report2.merged), new Set(['T1', 'T2']));
    const builtInResume = readFileSync(join(stateDir, 'built-tickets.log'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.deepEqual(builtInResume, ['T2'], 'resume: true must not rebuild verified merged T1');
    assert.equal(readFileSync(join(repo, 'T2.txt'), 'utf8'), 'fixed-t2\n');

    const runJsonAfter = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    assert.equal(runJsonAfter.tickets.T1.phase, 'merged');
    assert.equal(runJsonAfter.tickets.T1.detail, 'resumed (already merged)');

    // Default (resume omitted -> false) must NOT skip an already-merged ticket
    writeFileSync(join(stateDir, 'built-tickets.log'), '');
    await withEnv(
      { AGB_AGY_BIN: customBin, AGB_SANDBOX_GATES: '0', FAKE_STATE_DIR: stateDir },
      () => runPlan({ ...plan, tickets: [{ id: 'T1', title: 'upstream', body: 'write T1.txt', scope: ['T1.txt'] }] }, quiet)
    );
    const builtWithoutResume = readFileSync(join(stateDir, 'built-tickets.log'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.ok(builtWithoutResume.includes('T1'), 'default resume=false must rebuild T1 even when already merged');
    const runJsonNoResume = JSON.parse(readFileSync(join(repo, '.booster', 'run.json'), 'utf8'));
    assert.notEqual(runJsonNoResume.tickets.T1.detail, 'resumed (already merged)');

    // Also verify unverified report.json claim is NOT trusted if commit is absent from base & manifest
    writeFileSync(
      join(repo, '.booster', 'report.json'),
      JSON.stringify({ runId: 'tampered', merged: ['T1', 'T2', 'T3'], failed: {} })
    );
    const planWithT3 = {
      ...plan,
      tickets: [
        ...plan.tickets,
        { id: 'T3', title: 'unmerged', body: 'write T3.txt', scope: ['T3.txt'] },
      ],
    };
    const report3 = await withEnv(
      { AGB_AGY_BIN: FAKE_AGY, AGB_SANDBOX_GATES: '0' },
      () => runPlan(planWithT3, { ...quiet, resume: true })
    );
    assert.equal(existsSync(join(repo, 'T3.txt')), true, 'unverified T3 must execute rather than being skipped');
    assert.deepEqual(new Set(report3.merged), new Set(['T1', 'T2', 'T3']));

    // Also verify reusing ticket ID T1 in a NEW plan with a different scope rebuilds T1 instead of skipping!
    writeFileSync(join(stateDir, 'built-tickets.log'), '');
    const customBinV2 = join(binDir, 'custom-agy-v2.sh');
    writeFileSync(
      customBinV2,
      [
        '#!/usr/bin/env bash',
        'all_args="$*"',
        'if [[ "$all_args" == *"ticket T1"* ]] && [[ "$all_args" == *"TICKET-DONE or TICKET-BLOCKED"* ]]; then',
        `  echo "T1-rebuilt" >> "${stateDir}/built-tickets.log"`,
        '  echo "v2" > T1-v2.txt',
        '  echo \'{"type":"result","status":"SUCCESS","exit_code":0,"conversation_id":"c-t1-v2"}\'',
        '  exit 0',
        'fi',
        `exec "${FAKE_AGY}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const newPlanReusingT1 = {
      repo,
      gate: { test: 'true' },
      tickets: [{ id: 'T1', title: 'new plan T1', body: 'write T1-v2.txt', scope: ['T1-v2.txt'] }],
    };
    const report4 = await withEnv(
      { AGB_AGY_BIN: customBinV2, AGB_SANDBOX_GATES: '0', FAKE_STATE_DIR: stateDir },
      () => runPlan(newPlanReusingT1, { ...quiet, resume: true })
    );
    assert.deepEqual(report4.merged, ['T1']);
    assert.equal(
      readFileSync(join(stateDir, 'built-tickets.log'), 'utf8').trim(),
      'T1-rebuilt',
      'Reusing ticket ID T1 with a new scope must rebuild T1 rather than skipping from stale run.json'
    );

    // Also verify that if T1's commit is reverted on main (`Revert "T1: ..."`), resume: true does NOT skip T1!
    execFileSync('git', ['revert', '--no-edit', 'HEAD'], { cwd: repo, encoding: 'utf8' });
    writeFileSync(join(stateDir, 'built-tickets.log'), '');
    const report5 = await withEnv(
      { AGB_AGY_BIN: customBinV2, AGB_SANDBOX_GATES: '0', FAKE_STATE_DIR: stateDir },
      () => runPlan(newPlanReusingT1, { ...quiet, resume: true })
    );
    assert.deepEqual(report5.merged, ['T1']);
    assert.equal(
      readFileSync(join(stateDir, 'built-tickets.log'), 'utf8').trim(),
      'T1-rebuilt',
      'Reverted commit on base must not be treated as landed during --resume'
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});
