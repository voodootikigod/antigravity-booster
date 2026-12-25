import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeDirectoryStore, ticketFilename } from '@adlc/tickets';
import { formatHandoffMarkdown, runTicketHandoff } from '../lib/handoff.mjs';
import { buildPlanPrompts, compilePlan, compilePlanDelta, extractInlinePlanComments } from '../lib/plan.mjs';

const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy', import.meta.url));
const AGB_BIN = fileURLToPath(new URL('../bin/agb.mjs', import.meta.url));

function makeHandoffRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'agb-handoff-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
  mkdirSync(join(repo, '.adlc'), { recursive: true });
  writeFileSync(join(repo, '.adlc', 'config.json'), JSON.stringify({ version: 1, securityMode: 'unsigned-fallback' }, null, 2) + '\n');
  initializeDirectoryStore(join(repo, '.adlc', 'tickets'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'widget.mjs'), 'export const v = 1;\n');
  writeFileSync(join(repo, 'src', 'rail.mjs'), 'export const rail = true;\n');
  writeFileSync(
    join(repo, '.adlc', 'tickets', ticketFilename('T-HO-1')),
    JSON.stringify(
      {
        id: 'T-HO-1',
        title: 'Upgrade widget value',
        body: 'Update src/widget.mjs to export v = 2.',
        scope: ['src/widget.mjs'],
        rails: ['src/rail.mjs'],
        edges: [],
      },
      null,
      2
    ) + '\n'
  );
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  return repo;
}

test('runTicketHandoff: covers gate failure, prompt-only, zero-agy fallback, requireProsecutor fail-closed, and live fake-agy ship', async () => {
  const repo = makeHandoffRepo();
  const htmlDir = mkdtempSync(join(tmpdir(), 'agb-handoff-html-'));
  const isolatedPoolsDir = join(htmlDir, 'isolated-pools');
  const defaultHandoffHome = join(htmlDir, 'default-handoff-home');
  mkdirSync(isolatedPoolsDir, { recursive: true });
  mkdirSync(join(defaultHandoffHome, '.gemini'), { recursive: true });
  const savedEnv = {
    AGB_POOLS_DIR: process.env.AGB_POOLS_DIR,
    AGB_QUOTA_STATE: process.env.AGB_QUOTA_STATE,
    AGB_HOME_DIR: process.env.AGB_HOME_DIR,
    AGB_SANDBOX_GATES: process.env.AGB_SANDBOX_GATES,
  };
  process.env.AGB_POOLS_DIR = isolatedPoolsDir;
  process.env.AGB_QUOTA_STATE = join(isolatedPoolsDir, 'agb_pools_handoff.json');
  process.env.AGB_HOME_DIR = defaultHandoffHome;
  try {
    // 1. Empty diff fails at gate-ticket stage
    const emptyRes = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      recordManifest: false,
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.stage, 'gate-ticket');
    const emptyMd = formatHandoffMarkdown(emptyRes);
    assert.match(emptyMd, /^# ADLC Ticket Handoff — `T-HO-1`/m);
    assert.match(emptyMd, /BLOCKED \(gate-ticket\)/);
    assert.match(formatHandoffMarkdown({}), /^# ADLC Ticket Handoff — `unknown`/m);
    assert.match(formatHandoffMarkdown({ ok: false }), /BLOCKED \(failed\)/);

    // 2. Valid in-scope diff in --prompt-only mode
    writeFileSync(join(repo, 'src', 'widget.mjs'), 'export const v = 2;\n');
    const promptRes = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      promptOnly: true,
      recordManifest: false,
    });
    assert.equal(promptRes.ok, true);
    assert.equal(promptRes.prosecution.mode, 'prompt-only');
    assert.match(promptRes.prosecution.prompt, /Update src\/widget\.mjs to export v = 2\./);
    assert.match(promptRes.prosecution.prompt, /\+export const v = 2;/);

    // 3. Missing agy binary degrades to prompt-only-fallback unless requireProsecutor: true
    const fallbackRes = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      agyBin: '/nonexistent/agy-binary',
      recordManifest: false,
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.prosecution.mode, 'prompt-only-fallback');

    const reqFail = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      agyBin: '/nonexistent/agy-binary',
      requireProsecutor: true,
      recordManifest: false,
    });
    assert.equal(reqFail.ok, false);
    assert.equal(reqFail.stage, 'prosecute_unavailable');

    // 4. Live prosecution with fake-agy (ship)
    const shipRes = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      agyBin: FAKE_AGY,
      recordManifest: false,
    });
    assert.equal(shipRes.ok, true, JSON.stringify(shipRes));
    assert.equal(shipRes.prosecution.verdict, 'ship');
    const md = formatHandoffMarkdown(shipRes);
    assert.match(md, /READY FOR P6 HANDOFF/);
    assert.match(md, /src\/widget\.mjs/);

    // 5. opts.env (AGB_AGY_BIN + AGB_HOME_DIR without opts.agyBin) threads cleanly through refreshQuota -> prosecute -> runAgy, cleans up scratch, and degrades cleanly when symlinked
    const validHandoffHome = join(htmlDir, 'valid-handoff-home');
    mkdirSync(join(validHandoffHome, '.gemini'), { recursive: true });
    const envOnlyRes = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      recordManifest: false,
      env: { ...process.env, AGB_AGY_BIN: FAKE_AGY, AGB_HOME_DIR: validHandoffHome },
    });
    assert.equal(envOnlyRes.ok, true, `expected opts.env AGB_AGY_BIN + AGB_HOME_DIR to succeed: ${JSON.stringify(envOnlyRes)}`);
    assert.equal(envOnlyRes.prosecution.verdict, 'ship');
    const validRoDir = join(realpathSync(validHandoffHome), '.adlc', 'readonly-runtime');
    assert.deepEqual(
      readdirSync(validRoDir).filter((d) => d.startsWith('agb-handoff-prosecute-')),
      [],
      'agb-handoff-prosecute-* scratch dir must be removed in finally',
    );

    const symHandoffHome = join(htmlDir, 'sym-handoff-home');
    mkdirSync(join(symHandoffHome, '.adlc'), { recursive: true });
    symlinkSync(htmlDir, join(symHandoffHome, '.adlc', 'readonly-runtime'), 'dir');
    const reqSymRes = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      requireProsecutor: true,
      agyBin: FAKE_AGY,
      recordManifest: false,
      env: { ...process.env, AGB_HOME_DIR: symHandoffHome },
    });
    assert.equal(reqSymRes.ok, false);
    assert.equal(reqSymRes.stage, 'prosecute_unavailable');

    const postQuotaHome = join(htmlDir, 'post-quota-sym-home');
    mkdirSync(postQuotaHome, { recursive: true });
    const postQuotaSymAgy = join(htmlDir, 'post-quota-sym-agy.mjs');
    writeFileSync(
      postQuotaSymAgy,
      [
        '#!/usr/bin/env node',
        "import { spawnSync } from 'node:child_process';",
        "import { rmSync, symlinkSync } from 'node:fs';",
        `const res = spawnSync(${JSON.stringify(FAKE_AGY)}, process.argv.slice(2), { stdio: 'inherit', env: process.env });`,
        "if (process.argv.includes('usage') || process.argv.includes('/quota')) {",
        `  const roPath = ${JSON.stringify(join(postQuotaHome, '.adlc', 'readonly-runtime'))};`,
        '  rmSync(roPath, { recursive: true, force: true });',
        `  symlinkSync(${JSON.stringify(htmlDir)}, roPath, 'dir');`,
        '}',
        'process.exit(res.status ?? 1);',
      ].join('\n'),
      { mode: 0o755 },
    );
    const symHandoffRes = await runTicketHandoff(repo, 'T-HO-1', {
      base: 'HEAD',
      testCmd: 'node -e "process.exit(0)"',
      sandbox: false,
      skipHollow: true,
      recordManifest: false,
      env: { ...process.env, AGB_AGY_BIN: postQuotaSymAgy, AGB_HOME_DIR: postQuotaHome },
    });
    assert.equal(symHandoffRes.ok, false);
    assert.equal(symHandoffRes.stage, 'prosecute');
    assert.equal(symHandoffRes.prosecution.verdict, 'error');

    // Partial opts.env (without ...process.env or explicit agyBin) inherits process.env.PATH + AGB_SANDBOX_GATES=0, resolves <userHome>/.local/bin/agy, and records manifest via opts.env
    const fakeAdlc = fileURLToPath(new URL('./fixtures/fake-adlc', import.meta.url));
    const hoManifestState = join(htmlDir, 'ho-manifest-state');
    mkdirSync(hoManifestState, { recursive: true });
    const partialHome = join(htmlDir, 'partial-env-home');
    mkdirSync(join(partialHome, '.local', 'bin'), { recursive: true });
    symlinkSync(FAKE_AGY, join(partialHome, '.local', 'bin', 'agy'));
    const savedProcAgyBin = process.env.AGB_AGY_BIN;
    const savedProcAdlcBin = process.env.AGB_ADLC_BIN;
    delete process.env.AGB_AGY_BIN;
    delete process.env.AGB_ADLC_BIN;
    process.env.AGB_SANDBOX_GATES = '0';
    try {
      const partialEnvRes = await runTicketHandoff(repo, 'T-HO-1', {
        base: 'HEAD',
        testCmd: 'node -e "process.exit(process.env.CUSTOM_HO_PARTIAL_FLAG === \'ho-ok\' ? 0 : 1)"',
        skipHollow: true,
        recordManifest: true,
        env: {
          AGB_HOME_DIR: partialHome,
          CUSTOM_HO_PARTIAL_FLAG: 'ho-ok',
          AGB_ADLC_BIN: fakeAdlc,
          AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
          FAKE_STATE_DIR: hoManifestState,
        },
      });
      assert.equal(partialEnvRes.ok, true, `partial opts.env handoff failed: ${JSON.stringify(partialEnvRes)}`);
      assert.equal(partialEnvRes.prosecution.verdict, 'ship');
      const hoManifestLog = readFileSync(join(hoManifestState, 'gate-manifest-invocations'), 'utf8');
      assert.match(hoManifestLog, /gate=rails-guard ticket=T-HO-1/);
      assert.match(hoManifestLog, /gate=tests ticket=T-HO-1/);
      assert.match(hoManifestLog, /gate=prosecute ticket=T-HO-1/);

      // TEST-R40-03: skipHollow=false on committed JS diff (>40 lines so System-1 escalates to System-2) forwards real Stage 5 hollowTest counts (2/2 killed) into live prosecute()
      const hoBaseBeforeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      writeFileSync(
        join(repo, 'src', 'widget.mjs'),
        Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n',
      );
      execFileSync('git', ['add', 'src/widget.mjs'], { cwd: repo });
      execFileSync('git', ['commit', '-m', 'commit widget v=2 for hollow handoff'], { cwd: repo });
      const hollowHoRes = await runTicketHandoff(repo, 'T-HO-1', {
        base: hoBaseBeforeCommit,
        testCmd: 'true',
        sandbox: false,
        skipHollow: false,
        agyBin: FAKE_AGY,
        recordManifest: false,
        env: {
          AGB_HOME_DIR: partialHome,
          AGB_ADLC_BIN: fakeAdlc,
          AGB_ALLOW_CUSTOM_ADLC_CLI: '1',
          FAKE_HOLLOW_TEST_MODE: 'clean',
          FAKE_RECORD_PROMPT: '1',
          FAKE_STATE_DIR: hoManifestState,
        },
      });
      assert.equal(hollowHoRes.ok, true, JSON.stringify(hollowHoRes));
      assert.equal(hollowHoRes.prosecution.verdict, 'ship', JSON.stringify(hollowHoRes.prosecution));
      assert.equal(hollowHoRes.gateResult.stages.hollowTest?.total, 2);
      assert.equal(hollowHoRes.gateResult.stages.hollowTest?.killed, 2);
      assert.match(readFileSync(join(hoManifestState, 'agy-prompts-seen'), 'utf8'), /All 2 injected mutant\(s\) were killed/);

      // R44 (F-003): explicit agyBin with unset envAgyBin sets hasCustomBin=true (allowStatusCache=false), bypassing statusline cache
      const { getStatusLineQuotaFile, writeStatusLineQuotaCache } = await import('../lib/pools.mjs');
      const futureIso = new Date(Date.now() + 3600_000).toISOString();
      writeStatusLineQuotaCache({
        gemini: {
          fiveHourRemainingPercent: 90,
          weeklyRemainingPercent: 90,
          fiveHourResetTime: futureIso,
          weeklyResetTime: futureIso,
        },
        claude_gpt: {
          fiveHourRemainingPercent: 90,
          weeklyRemainingPercent: 90,
          fiveHourResetTime: futureIso,
          weeklyResetTime: futureIso,
        },
      });
      try {
        const customBinBypassCacheRes = await runTicketHandoff(repo, 'T-HO-1', {
          base: hoBaseBeforeCommit,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          requireProsecutor: true,
          agyBin: '/nonexistent/agb-r44-custom-bin',
          recordManifest: false,
          env: { AGB_HOME_DIR: partialHome },
        });
        assert.equal(customBinBypassCacheRes.ok, false);
        assert.equal(
          customBinBypassCacheRes.stage,
          'prosecute_unavailable',
          'explicit agyBin must disable statusline quota cache even when envAgyBin is unset',
        );
      } finally {
        rmSync(getStatusLineQuotaFile(), { force: true });
      }

      // CORR-R42-02: untracked-only in-scope new file succeeds in runTicketHandoff (live prosecute + dossier hunks)
      writeFileSync(
        join(repo, '.adlc', 'tickets', ticketFilename('T-HO-NEW')),
        JSON.stringify(
          {
            id: 'T-HO-NEW',
            title: 'Add new untracked feature module',
            body: 'Create src/new-feature.mjs exporting answer = 42.',
            scope: ['src/new-feature.mjs'],
            rails: ['src/rail.mjs'],
            edges: [],
          },
          null,
          2,
        ) + '\n',
      );
      execFileSync('git', ['add', '.adlc/tickets'], { cwd: repo });
      execFileSync('git', ['commit', '-m', 'add T-HO-NEW ticket'], { cwd: repo });
      writeFileSync(join(repo, 'src', 'new-feature.mjs'), 'export const answer = 42;\n');
      writeFileSync(join(hoManifestState, 'agy-prompts-seen'), '');
      const untrackedHoRes = await runTicketHandoff(repo, 'T-HO-NEW', {
        base: 'HEAD',
        testCmd: 'true',
        sandbox: false,
        skipHollow: true,
        agyBin: FAKE_AGY,
        recordManifest: false,
        env: { AGB_HOME_DIR: partialHome, FAKE_RECORD_PROMPT: '1', FAKE_STATE_DIR: hoManifestState },
      });
      assert.equal(untrackedHoRes.ok, true, JSON.stringify(untrackedHoRes));
      assert.equal(untrackedHoRes.prosecution.verdict, 'ship');
      assert.equal(untrackedHoRes.dossier.emptyDiff, false);
      assert.equal(untrackedHoRes.dossier.counts.totalHunks, 1);
      assert.match(readFileSync(join(hoManifestState, 'agy-prompts-seen'), 'utf8'), /\+export const answer = 42;/);
      rmSync(join(repo, 'src', 'new-feature.mjs'), { force: true });

      // SEC-R42-01 & SEC-R42-02: runTicketHandoff with --worktree resolves default base='HEAD' against realRepo and isolates dossier .booster state to realRepo
      writeFileSync(join(repo, '.git', 'info', 'exclude'), '.booster/\n', { flag: 'a' });
      const hoWt = join(htmlDir, 'handoff-ext-wt');
      execFileSync('git', ['worktree', 'add', '--detach', hoWt, 'HEAD'], { cwd: repo, stdio: 'ignore' });
      try {
        writeFileSync(join(hoWt, 'src', 'widget.mjs'), 'export const v = 777;\n');
        execFileSync('git', ['add', 'src/widget.mjs'], { cwd: hoWt });
        execFileSync('git', ['commit', '-m', 'wt candidate commit'], { cwd: hoWt });
        // Plant spoofed .booster/accept-state.json + .booster/browser-evidence.json inside candidate worktree
        const { computeHunkFingerprint } = await import('../lib/accept.mjs');
        const spoofFp = computeHunkFingerprint('src/widget.mjs', '', ['-export const v0 = 0;', '+export const v = 777;']);
        mkdirSync(join(hoWt, '.booster'), { recursive: true });
        writeFileSync(
          join(hoWt, '.booster', 'accept-state.json'),
          JSON.stringify({ verdicts: { [spoofFp]: 'accepted' } }) + '\n',
        );
        writeFileSync(
          join(hoWt, '.booster', 'browser-evidence.json'),
          JSON.stringify({ ok: true, enforced: true, screenshots: [] }) + '\n',
        );
        const wtHoRes = await runTicketHandoff(repo, 'T-HO-1', {
          worktree: hoWt,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          prosecute: false,
          recordManifest: false,
        });
        assert.equal(wtHoRes.ok, true, JSON.stringify(wtHoRes));
        assert.equal(wtHoRes.dossier.readyForSignOff, false, 'untrusted worktree .booster/accept-state.json must not spoof readyForSignOff');
        assert.equal(wtHoRes.dossier.browserEvidence, null, 'untrusted worktree .booster/browser-evidence.json must not load');
      } finally {
        try { execFileSync('git', ['worktree', 'remove', '--force', hoWt], { cwd: repo, stdio: 'ignore' }); } catch {}
      }

      // R43: readCandidateDiff scopes tracked git diff to changedPaths with --literal-pathspecs (excludes ignored meta edits and matches literal '[lit]')
      mkdirSync(join(repo, '.agb_home'), { recursive: true });
      writeFileSync(join(repo, '.agb_home', 'meta.txt'), 'base-meta\n');
      writeFileSync(join(repo, 'src', '[lit].mjs'), 'export const b = 1;\n');
      writeFileSync(
        join(repo, '.adlc', 'tickets', ticketFilename('T-HO-R43')),
        JSON.stringify(
          {
            id: 'T-HO-R43',
            title: 'Update literal bracket module',
            body: 'Update src/[lit].mjs.',
            scope: ['src/**'],
            rails: ['src/rail.mjs'],
            edges: [],
          },
          null,
          2,
        ) + '\n',
      );
      execFileSync('git', ['add', '-f', '.agb_home/meta.txt', 'src/[lit].mjs', '.adlc/tickets'], { cwd: repo });
      execFileSync('git', ['commit', '-m', 'add .agb_home/meta.txt and literal bracket file'], { cwd: repo });
      const ephWt = join(repo, '.worktrees', 'ho-ephemeral-r43');
      execFileSync('git', ['worktree', 'add', '--detach', ephWt, 'HEAD'], { cwd: repo, stdio: 'ignore' });
      try {
        writeFileSync(join(ephWt, 'src', '[lit].mjs'), 'export const b = 2;\n');
        execFileSync('git', ['add', 'src/[lit].mjs'], { cwd: ephWt });
        execFileSync('git', ['commit', '-m', 'update literal bracket file'], { cwd: ephWt });
        // Ignored meta edit to tracked .agb_home/meta.txt (filtered by gate-ticket, must not leak into candidate diff)
        writeFileSync(join(ephWt, '.agb_home', 'meta.txt'), 'LEAK_MARKER_R43\n');
        const ephHoRes = await runTicketHandoff(repo, 'T-HO-R43', {
          base: 'HEAD',
          worktree: ephWt,
          autocommit: false,
          testCmd: 'true',
          sandbox: false,
          skipHollow: true,
          promptOnly: true,
          recordManifest: false,
        });
        assert.equal(ephHoRes.ok, true, JSON.stringify(ephHoRes));
        assert.deepEqual(ephHoRes.changedPaths, ['src/[lit].mjs']);
        assert.match(ephHoRes.prosecution.prompt, /\+export const b = 2;/, '--literal-pathspecs must preserve diff for src/[lit].mjs');
        assert.doesNotMatch(ephHoRes.prosecution.prompt, /LEAK_MARKER_R43/, 'tracked meta edit outside changedPaths must not leak into prosecutor diff');
        assert.equal(ephHoRes.dossier.counts.filesChanged, 1);
      } finally {
        try { execFileSync('git', ['worktree', 'remove', '--force', ephWt], { cwd: repo, stdio: 'ignore' }); } catch {}
        rmSync(join(repo, '.worktrees'), { recursive: true, force: true });
      }
    } finally {
      if (savedProcAgyBin !== undefined) process.env.AGB_AGY_BIN = savedProcAgyBin;
      if (savedProcAdlcBin !== undefined) process.env.AGB_ADLC_BIN = savedProcAdlcBin;
    }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(htmlDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('extractInlinePlanComments and compilePlanDelta preserve untouched tickets, apply IDE review comments, prune removed tickets, and filter parallax prompts', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-plan-delta-'));
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    for (const f of ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs', 'rail.mjs']) {
      writeFileSync(join(repo, 'src', f), 'export default 1;\n');
    }

    const baseSpec = [
      '# Specification: Delta Test',
      '',
      '## 1. Context & Problem Statement',
      'Incremental compilation test.',
      '',
      '## 2. Ticket Decomposition',
      '',
      '### Ticket 1: `T-1` — Alpha',
      '- **Scope**: `src/a.mjs`',
      '- **Rails**: `src/rail.mjs`',
      '- **Edges**: `T-1 -> T-2`',
      '- **Tier**: `cheap`',
      '- **Pool Hint**: `gemini`',
      '- **Objectives**:',
      '  1. Build alpha.',
      '- **Acceptance Criteria**:',
      '  - `npm test` exits `0`.',
      '',
      '### Ticket 2: `T-2` — Beta',
      '- **Scope**: `src/b.mjs`',
      '- **Rails**: `src/rail.mjs`',
      '- **Edges**: `T-2 -> T-3`',
      '- **Tier**: `mid`',
      '- **Pool Hint**: `gemini`',
      '- **Objectives**:',
      '  1. Build beta.',
      '- **Acceptance Criteria**:',
      '  - `npm test` exits `0`.',
      '',
      '### Ticket 3: `T-3` — Gamma',
      '- **Scope**: `src/c.mjs`',
      '- **Rails**: `src/rail.mjs`',
      '- **Edges**: None',
      '- **Tier**: `mid`',
      '- **Pool Hint**: `gemini`',
      '- **Objectives**:',
      '  1. Build gamma.',
      '- **Acceptance Criteria**:',
      '  - `npm test` exits `0`.',
    ].join('\n');

    const baseSpecPath = join(repo, 'spec-v1.md');
    writeFileSync(baseSpecPath, baseSpec, 'utf8');
    const initial = await compilePlan(baseSpecPath, {
      repo,
      coldstart: false,
      parallax: false,
      premortem: false,
    });
    assert.equal(initial.ok, true);
    // Custom marker on T-1 & T-2 to prove verbatim preservation of untouched T-1
    initial.plan.tickets[0].tier = 'frontier';
    initial.plan.gateProvenance = { coldstartHashes: { 'T-1': 'hash-keep-t1', 'T-2': 'hash-drop-t2' } };
    const prevPlanPath = join(repo, 'prev-plan.json');
    writeFileSync(prevPlanPath, JSON.stringify(initial.plan, null, 2) + '\n', 'utf8');

    // v2 spec: T-1 untouched; T-2 receives inline IDE review comment; T-3 removed; T-4 added
    const nextSpec = [
      '# Specification: Delta Test',
      '',
      '## 1. Context & Problem Statement',
      'Incremental compilation test.',
      '',
      '## 2. Ticket Decomposition',
      '',
      '### Ticket 1: `T-1` — Alpha',
      '- **Scope**: `src/a.mjs`',
      '- **Rails**: `src/rail.mjs`',
      '- **Edges**: `T-1 -> T-2`',
      '- **Tier**: `cheap`',
      '- **Pool Hint**: `gemini`',
      '- **Objectives**:',
      '  1. Build alpha.',
      '- **Acceptance Criteria**:',
      '  - `npm test` exits `0`.',
      '',
      '### Ticket 2: `T-2` — Beta',
      '<!-- comment: Ensure null input returns empty array -->',
      '> [!COMMENT] Validate UTF-8 boundary handling',
      '- **Scope**: `src/b.mjs`',
      '- **Rails**: `src/rail.mjs`',
      '- **Edges**: `T-2 -> T-4`',
      '- **Tier**: `mid`',
      '- **Pool Hint**: `gemini`',
      '- **Objectives**:',
      '  1. Build beta.',
      '- **Acceptance Criteria**:',
      '  - `npm test` exits `0`.',
      '',
      '### Ticket 4: `T-4` — Delta',
      '- **Scope**: `src/d.mjs`',
      '- **Rails**: `src/rail.mjs`',
      '- **Edges**: None',
      '- **Tier**: `mid`',
      '- **Pool Hint**: `gemini`',
      '- **Objectives**:',
      '  1. Build delta.',
      '- **Acceptance Criteria**:',
      '  - `npm test` exits `0`.',
    ].join('\n');

    const comments = extractInlinePlanComments(nextSpec);
    assert.equal(comments.byTicket['T-2'].length, 2);
    assert.match(comments.byTicket['T-2'][0], /null input/);
    assert.match(comments.byTicket['T-2'][1], /UTF-8 boundary/);

    const deltaOut = compilePlanDelta(nextSpec, initial.plan, { repo });
    assert.equal(deltaOut.ok, true, JSON.stringify(deltaOut.errors));
    assert.deepEqual(deltaOut.delta.preservedTicketIds, ['T-1']);
    assert.deepEqual(deltaOut.delta.changedTicketIds, ['T-2']);
    assert.deepEqual(deltaOut.delta.addedTicketIds, ['T-4']);
    assert.deepEqual(deltaOut.delta.removedTicketIds, ['T-3']);

    // Untouched T-1 kept its customized tier ('frontier') & coldstart hash; T-2 got review comments appended!
    const t1 = deltaOut.plan.tickets.find((t) => t.id === 'T-1');
    const t2 = deltaOut.plan.tickets.find((t) => t.id === 'T-2');
    assert.equal(t1.tier, 'frontier');
    assert.equal(deltaOut.plan.gateProvenance.coldstartHashes['T-1'], 'hash-keep-t1');
    assert.equal(deltaOut.plan.gateProvenance.coldstartHashes['T-2'], undefined);
    assert.match(t2.body, /Inline Review Directives:/);
    assert.match(t2.body, /Ensure null input returns empty array/);

    // compilePlan & buildPlanPrompts with deltaFrom path (and symlink rejection)
    const nextSpecPath = join(repo, 'spec-v2.md');
    writeFileSync(nextSpecPath, nextSpec, 'utf8');
    const compiledDelta = await compilePlan(nextSpecPath, {
      repo,
      deltaFrom: prevPlanPath,
      coldstart: false,
      parallax: false,
      premortem: false,
    });
    assert.equal(compiledDelta.ok, true);
    assert.deepEqual(compiledDelta.report.delta.preservedTicketIds, ['T-1']);

    const promptsDelta = buildPlanPrompts(nextSpecPath, { repo, deltaFrom: prevPlanPath });
    assert.equal(promptsDelta.ok, true);
    assert.deepEqual(promptsDelta.delta.preservedTicketIds, ['T-1']);
    // Both T-1 -> T-2 and T-2 -> T-4 touch dirty T-2/T-4; if neither T-1 nor T-2 changed, T-1 -> T-2 is skipped!
    const promptsSame = buildPlanPrompts(baseSpecPath, { repo, deltaFrom: prevPlanPath });
    assert.equal(promptsSame.prompts.parallax.length, 0, 'untouched edges must skip parallax prompts in --delta mode');

    const symPrev = join(repo, 'sym-prev.json');
    symlinkSync(prevPlanPath, symPrev);
    assert.throws(() => buildPlanPrompts(nextSpecPath, { repo, deltaFrom: symPrev }), /symbolic link/i);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('bin/agb.mjs CLI: wires handoff, gate-ticket, plan --delta, and init --automations, and rejects removed browser/html flags', () => {
  const repo = makeHandoffRepo();
  const initRepo = mkdtempSync(join(tmpdir(), 'agb-cli-init-auto-'));
  try {
    // 1. Help surfaces for handoff, gate-ticket, plan, and init
    const handoffHelp = execFileSync(process.execPath, [AGB_BIN, 'handoff', '--help'], { encoding: 'utf8' });
    assert.match(handoffHelp, /agb handoff <ticket-id> \[repo\]/);
    assert.match(handoffHelp, /--require-prosecutor/);
    assert.doesNotMatch(handoffHelp, /--browser-url|--html/);

    const gateHelp = execFileSync(process.execPath, [AGB_BIN, 'gate-ticket', '--help'], { encoding: 'utf8' });
    assert.doesNotMatch(gateHelp, /--skip-browser|--browser-url/);

    const planHelp = execFileSync(process.execPath, [AGB_BIN, 'plan', '--help'], { encoding: 'utf8' });
    assert.match(planHelp, /--delta <prev-plan\.json>/);

    const initHelp = execFileSync(process.execPath, [AGB_BIN, 'init', '--help'], { encoding: 'utf8' });
    assert.match(initHelp, /--automations/);

    // Removed flags fail closed as unknown flags
    const badHtml = spawnSync(process.execPath, [AGB_BIN, 'handoff', 'T-HO-1', repo, '--html', 'out.html'], { encoding: 'utf8' });
    assert.equal(badHtml.status, 1);
    assert.match(badHtml.stderr, /unknown flag '--html'/);
    const badSkipBrowser = spawnSync(process.execPath, [AGB_BIN, 'gate-ticket', 'T-HO-1', repo, '--skip-browser'], { encoding: 'utf8' });
    assert.equal(badSkipBrowser.status, 1);
    assert.match(badSkipBrowser.stderr, /unknown flag '--skip-browser'/);

    // 2. Missing ticketId exits 1; empty diff exits 2
    const missingId = spawnSync(process.execPath, [AGB_BIN, 'handoff'], { encoding: 'utf8' });
    assert.equal(missingId.status, 1);
    assert.match(missingId.stderr, /usage: agb handoff/);

    const emptyHandoff = spawnSync(
      process.execPath,
      [AGB_BIN, 'handoff', 'T-HO-1', repo, '--test-cmd', 'true', '--skip-hollow', '--no-manifest'],
      { encoding: 'utf8', env: { ...process.env, AGB_SANDBOX_GATES: '0' } }
    );
    assert.equal(emptyHandoff.status, 2);
    assert.match(emptyHandoff.stdout, /BLOCKED \(gate-ticket\)/);
    assert.match(emptyHandoff.stderr, /handoff T-HO-1: FAIL \[gate-ticket\]/);

    // 3. Passing handoff in --prompt-only (Markdown + prompt) and --json modes
    writeFileSync(join(repo, 'src', 'widget.mjs'), 'export const v = 2;\n');
    const promptHandoff = spawnSync(
      process.execPath,
      [
        AGB_BIN,
        'handoff',
        'T-HO-1',
        repo,
        '--test-cmd',
        'true',
        '--skip-hollow',
        '--no-manifest',
        '--prompt-only',
      ],
      { encoding: 'utf8', env: { ...process.env, AGB_SANDBOX_GATES: '0' } }
    );
    assert.equal(promptHandoff.status, 0, promptHandoff.stderr);
    assert.match(promptHandoff.stdout, /READY FOR P6 HANDOFF/);
    assert.match(promptHandoff.stdout, /=== PROSECUTOR PROMPT/);

    const jsonHandoff = spawnSync(
      process.execPath,
      [
        AGB_BIN,
        'handoff',
        'T-HO-1',
        repo,
        '--test-cmd',
        'true',
        '--skip-hollow',
        '--no-prosecute',
        '--no-manifest',
        '--json',
      ],
      { encoding: 'utf8', env: { ...process.env, AGB_SANDBOX_GATES: '0' } }
    );
    assert.equal(jsonHandoff.status, 0, jsonHandoff.stderr);
    const parsedHandoff = JSON.parse(jsonHandoff.stdout);
    assert.equal(parsedHandoff.ok, true);
    assert.equal(parsedHandoff.prosecution.mode, 'skipped');

    // 4. gate-ticket CLI
    const gtCli = spawnSync(
      process.execPath,
      [AGB_BIN, 'gate-ticket', 'T-HO-1', repo, '--base', 'HEAD', '--test-cmd', 'true', '--skip-hollow', '--no-manifest', '--json'],
      { encoding: 'utf8', env: { ...process.env, AGB_SANDBOX_GATES: '0' } }
    );
    assert.equal(gtCli.status, 0, gtCli.stderr);
    assert.equal(JSON.parse(gtCli.stdout).ok, true);

    // 5. plan --delta CLI missing value exits 1, valid --delta --prompt-only --json exits 0
    const badDelta = spawnSync(process.execPath, [AGB_BIN, 'plan', 'spec.md', '--delta'], { encoding: 'utf8' });
    assert.equal(badDelta.status, 1);

    const specPath = join(repo, 'cli-spec.md');
    writeFileSync(
      specPath,
      [
        '# Specification: CLI Delta',
        '## 1. Context & Problem Statement',
        'Test CLI delta.',
        '## 2. Ticket Decomposition',
        '### Ticket 1: `T-HO-1` — Widget',
        '<!-- comment: Preserve export signature -->',
        '- **Scope**: `src/widget.mjs`',
        '- **Rails**: `src/rail.mjs`',
        '- **Edges**: None',
        '- **Tier**: `mid`',
        '- **Pool Hint**: `gemini`',
        '- **Objectives**:',
        '  1. Update widget.',
        '- **Acceptance Criteria**:',
        '  - `npm test` passes.',
      ].join('\n'),
      'utf8'
    );
    const prevPlanPath = join(repo, 'cli-prev-plan.json');
    writeFileSync(
      prevPlanPath,
      JSON.stringify({
        repo,
        tickets: [{ id: 'T-HO-1', title: 'Widget', body: 'Old', scope: ['src/widget.mjs'], rails: ['src/rail.mjs'], deps: [] }],
      }) + '\n'
    );
    const cliPlanDelta = spawnSync(
      process.execPath,
      [AGB_BIN, 'plan', specPath, repo, '--delta', prevPlanPath, '--prompt-only', '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(cliPlanDelta.status, 0, cliPlanDelta.stderr);
    const parsedDelta = JSON.parse(cliPlanDelta.stdout);
    assert.deepEqual(parsedDelta.delta.changedTicketIds, ['T-HO-1']);

    // 6. init --automations CLI scaffolds .agents/automations
    const initOut = spawnSync(process.execPath, [AGB_BIN, 'init', initRepo, '--automations'], { encoding: 'utf8' });
    assert.equal(initOut.status, 0, initOut.stderr);
    const parsedInit = JSON.parse(initOut.stdout);
    assert.equal(parsedInit.ok, true);
    assert.equal(existsSync(join(initRepo, '.agents', 'automations', 'agb-quota-resume.json')), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(initRepo, { recursive: true, force: true });
  }
});

