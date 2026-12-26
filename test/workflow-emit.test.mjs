import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  computeTopologicalWaves,
  compilePlanToWorkflow,
} from '../lib/workflow-emit.mjs';

test('compilePlanToWorkflow generates async /run-workflow waves, defaults to workspace="inherit", resists injection, and executes under python3', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-wf-'));
  try {
    const plan = {
      repo: dir,
      base: 'main',
      gate: { test: 'npm test' },
      tickets: [
        {
          id: 'T-1',
          title: 'Wave 1 ticket with tricky quotes """ \' $(whoami) `id`',
          body: 'Implement feature A\nLine 2 with \\backslash and "quotes"',
          scope: ['lib/a.mjs'],
          rails: ['lib/lock.mjs'],
          edges: [{ to: 'T-3' }],
          tier: 'cheap',
          pool_hint: 'gemini',
        },
        {
          id: 'T-2',
          title: 'Wave 1 parallel ticket',
          body: 'Implement feature B',
          scope: ['lib/b.mjs'],
          rails: ['lib/lock.mjs'],
          edges: [{ to: 'T-3' }],
          tier: 'mid',
          pool_hint: 'claude-gpt',
        },
        {
          id: 'T-3',
          title: 'Wave 2 join ticket',
          body: 'Combine A and B',
          scope: ['lib/c.mjs'],
          rails: ['lib/lock.mjs'],
          edges: [],
          tier: 'frontier',
          pool_hint: 'auto',
        },
      ],
    };

    const waves = computeTopologicalWaves(plan.tickets);
    assert.deepEqual(
      waves.map((w) => w.map((t) => t.id)),
      [['T-1', 'T-2'], ['T-3']]
    );

    const outPy = join(dir, 'workflow.py');
    const res = compilePlanToWorkflow(plan, { outPath: outPy });
    assert.equal(res.ok, true);
    assert.equal(res.workspaceMode, 'inherit');
    assert.equal(res.syntaxVerified, true);
    assert.ok(existsSync(outPy));
    assert.deepEqual(res.waves, [['T-1', 'T-2'], ['T-3']]);
    assert.match(res.script, /TICKET_RESULT_SCHEMA/);
    assert.match(res.script, /WORKSPACE_MODE = "inherit"/);

    // 1. Standalone dry-run execution via python3
    const pyOut = execFileSync('python3', [outPy], { encoding: 'utf8' }).trim();
    const parsed = JSON.parse(pyOut);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.workspace, 'inherit');
    assert.equal(parsed.waves, 2);
    assert.deepEqual(parsed.results[0].tickets, ['T-1', 'T-2']);
    assert.deepEqual(parsed.results[1].tickets, ['T-3']);
    assert.equal(parsed.results[0].outcomes[0].model, 'gemini-helium-medium');
    assert.equal(parsed.results[0].outcomes[1].model, 'claude-sonnet-5-5-medium');
    assert.equal(parsed.results[1].outcomes[0].model, 'gemini-4-neon-high');

    // 2. Simulated Antigravity /run-workflow execution with async parallel(items, fn) & async agent(..., schema=...)
    const harnessDriver = join(dir, 'run_harness_sim.py');
    writeFileSync(
      harnessDriver,
      [
        'import asyncio, importlib.util, json, sys',
        `spec = importlib.util.spec_from_file_location("wf", ${JSON.stringify(outPy)})`,
        'wf = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(wf)',
        'calls = []',
        'phases = []',
        'async def fake_phase(label):',
        '    phases.append(label)',
        'async def fake_parallel(items, fn):',
        '    return await asyncio.gather(*(fn(x) for x in items))',
        'async def fake_agent(*, prompt, schema, role, type_name, workspace, model):',
        '    calls.append({"role": role, "type_name": type_name, "workspace": workspace, "model": model, "schema_req": schema.get("required")})',
        '    return {"ticket_id": role.split()[-1], "status": "DONE", "summary": "ok"}',
        'out = asyncio.run(wf.execute_workflow_async(agent_fn=fake_agent, parallel_fn=fake_parallel, phase_fn=fake_phase))',
        'print(json.dumps({"out": out, "calls": calls, "phases": phases}))',
      ].join('\n'),
      'utf8'
    );
    const simOut = JSON.parse(execFileSync('python3', [harnessDriver], { encoding: 'utf8' }).trim());
    assert.equal(simOut.out.ok, true);
    assert.deepEqual(simOut.phases, ['Wave 1', 'Wave 2']);
    assert.equal(simOut.calls.length, 3);
    for (const c of simOut.calls) {
      assert.equal(c.workspace, 'inherit');
      assert.equal(c.type_name, 'self');
      assert.deepEqual(c.schema_req, ['ticket_id', 'status', 'summary']);
    }

    // 3. Supports 'share' and 'branch' workspace modes, mid-tier Gemini default, and rejects invalid workspaceMode and cycles
    assert.match(
      compilePlanToWorkflow({ repo: dir, gate: { test: 'npm test' }, tickets: [{ id: 'T-MID', title: 'm', body: 'b', scope: ['lib/m.mjs'] }] }).script,
      /gemini-4-neon-medium/
    );
    assert.equal(compilePlanToWorkflow(plan, { workspaceMode: 'share' }).workspaceMode, 'share');
    assert.equal(compilePlanToWorkflow(plan, { workspaceMode: 'branch' }).workspaceMode, 'branch');
    assert.throws(
      () => compilePlanToWorkflow(plan, { workspaceMode: 'invalid-mode' }),
      /Invalid workflow workspaceMode/
    );
    assert.throws(
      () =>
        computeTopologicalWaves([
          { id: 'A', edges: [{ to: 'B' }] },
          { id: 'B', edges: [{ to: 'A' }] },
        ]),
      /cycle detected/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compilePlanToWorkflow manage_worktrees provisions git worktree and invokes agb gate-ticket', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-wf-git-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    writeFileSync(join(repo, 'a.txt'), 'init\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const fakeAgb = join(repo, 'fake-agb.sh');
    writeFileSync(fakeAgb, '#!/bin/sh\nprintf \'{"ok":true,"args":"%s"}\\n\' "$*"\n', { mode: 0o755 });

    const plan = {
      repo,
      base: 'main',
      gate: { test: 'npm test' },
      tickets: [
        {
          id: 'T-WT1',
          title: 'Worktree test',
          body: 'Write a.txt',
          scope: ['a.txt'],
          rails: [],
          edges: [],
          tier: 'frontier',
          pool_hint: 'claude',
        },
      ],
    };

    const outPy = join(repo, 'wf-wt.py');
    compilePlanToWorkflow(plan, { outPath: outPy, agbBin: fakeAgb, workspaceMode: 'share' });
    const driver = join(repo, 'drive_wt.py');
    writeFileSync(
      driver,
      [
        'import importlib.util, json',
        `spec = importlib.util.spec_from_file_location("wf", ${JSON.stringify(outPy)})`,
        'wf = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(wf)',
        'def sync_agent(**kwargs):',
        '    return {"ticket_id": "T-WT1", "status": "DONE", "summary": kwargs["prompt"][:40]}',
        'res = wf.execute_workflow(agent_fn=sync_agent, manage_worktrees=True)',
        'outcome = res["results"][0]["outcomes"][0]',
        'wf.remove_ticket_worktree(outcome["worktree"])',
        'print(json.dumps(res))',
      ].join('\n'),
      'utf8'
    );
    const parsed = JSON.parse(execFileSync('python3', [driver], { encoding: 'utf8' }).trim());
    assert.equal(parsed.workspace, 'share');
    const outcome = parsed.results[0].outcomes[0];
    assert.equal(outcome.model, 'claude-sonnet-5-5-high');
    assert.equal(outcome.gate.ok, true);
    assert.match(outcome.gate.stdout, /gate-ticket T-WT1 --worktree/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('compilePlanToWorkflow supports topLevelAwait, guards active event loops, and runs auto_integrate', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-wf-tla-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    writeFileSync(join(repo, 'a.txt'), 'init\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const fakeAgb = join(repo, 'fake-agb.sh');
    writeFileSync(fakeAgb, '#!/bin/sh\nprintf \'{"ok":true,"args":"%s"}\\n\' "$*"\n', { mode: 0o755 });

    const plan = {
      repo,
      base: 'main',
      gate: { test: 'npm test' },
      tickets: [
        { id: 'T-AI-1', title: 'Auto integrate', body: 'Write a.txt', scope: ['a.txt'], rails: [], edges: [] },
      ],
    };

    const tlaPath = join(repo, 'wf-harness.py');
    const tlaRes = compilePlanToWorkflow(plan, { outPath: tlaPath, agbBin: fakeAgb, topLevelAwait: true });
    assert.equal(tlaRes.ok, true);
    assert.equal(tlaRes.topLevelAwait, true);
    assert.equal(tlaRes.syntaxVerified, true);
    assert.match(tlaRes.script, /WORKFLOW_SUMMARY = await execute_workflow_async\(manage_worktrees=True, auto_integrate=True\)/);
    assert.doesNotMatch(tlaRes.script, /if __name__ == "__main__":/);

    const stdPath = join(repo, 'wf-std.py');
    compilePlanToWorkflow(plan, { outPath: stdPath, agbBin: fakeAgb, topLevelAwait: false });
    const driver = join(repo, 'drive_guard_and_integrate.py');
    writeFileSync(
      driver,
      [
        'import asyncio, importlib.util, json',
        `spec = importlib.util.spec_from_file_location("wf", ${JSON.stringify(stdPath)})`,
        'wf = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(wf)',
        'async def main():',
        '    guard_err = None',
        '    try:',
        '        wf.execute_workflow()',
        '    except RuntimeError as e:',
        '        guard_err = str(e)',
        '    async def fake_agent(**kwargs):',
        '        return {"ticket_id": "T-AI-1", "status": "DONE", "summary": "ok"}',
        '    res = await wf.execute_workflow_async(agent_fn=fake_agent, manage_worktrees=True, auto_integrate=True)',
        '    outcome = res["results"][0]["outcomes"][0]',
        '    wf.remove_ticket_worktree(outcome["worktree"])',
        '    return {"guard_err": guard_err, "outcome": outcome}',
        'print(json.dumps(asyncio.run(main())))',
      ].join('\n'),
      'utf8'
    );
    const parsed = JSON.parse(execFileSync('python3', [driver], { encoding: 'utf8' }).trim());
    assert.match(parsed.guard_err, /active event loop/);
    assert.equal(parsed.outcome.gate.ok, true);
    assert.equal(parsed.outcome.integrate.ok, true);
    assert.match(parsed.outcome.integrate.stdout, /integrate T-AI-1 --worktree/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('agb plan --workflow-harness is accepted by CLI and emits top-level await script', () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-wf-cli-'));
  const agbBin = new URL('../bin/agb.mjs', import.meta.url).pathname;
  try {
    const help = execFileSync(process.execPath, [agbBin, '--help'], { encoding: 'utf8' });
    assert.match(help, /--workflow-harness/);
    assert.ok(help.includes('--delta <prev-plan.json>'));
    assert.ok(help.includes('--out <file>'));
    assert.ok(help.includes('--emit-workflow <file.py>'));

    const specPath = join(repo, 'spec.md');
    const outPlan = join(repo, 'plan.json');
    const outPy = join(repo, 'workflow.py');
    writeFileSync(
      specPath,
      [
        '# Demo Feature',
        '',
        '### T-CLI-1: Update alpha',
        '- **Scope**: `alpha.txt`',
        '- **Rails**: `rail.txt`',
        '- **Edges**: none',
        '- **Tier**: mid',
        '- **Pool Hint**: auto',
        '- **Objectives**: Update alpha.txt.',
        '- **Acceptance Criteria**: alpha.txt updated.',
        '',
      ].join('\n'),
      'utf8'
    );
    const fakeAgy = new URL('./fixtures/fake-agy', import.meta.url).pathname;
    execFileSync(
      process.execPath,
      [
        agbBin,
        'plan',
        specPath,
        repo,
        '--out',
        outPlan,
        '--emit-workflow',
        outPy,
        '--workflow-harness',
        '--no-coldstart',
        '--no-parallax',
        '--no-premortem',
        '--force',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, AGB_AGY_BIN: fakeAgy, AGB_POOLS_DIR: join(repo, '.pools'), AGB_DECISION_ENGINE: '0' },
      }
    );
    assert.equal(existsSync(outPy), true);
    assert.match(
      readFileSync(outPy, 'utf8'),
      /WORKFLOW_SUMMARY = await execute_workflow_async\(manage_worktrees=True, auto_integrate=True\)/
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});


