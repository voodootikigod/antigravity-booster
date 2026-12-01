import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeDirectoryStore, ticketFilename } from '@adlc/tickets';
import {
  hasFrontendChanges,
  isLoopbackBrowserUrl,
  resolveBrowserGateConfig,
  runBrowserGate,
} from '../lib/browser-gate.mjs';
import { runGateTicket } from '../lib/gate-ticket.mjs';

// Minimal valid 1x1 transparent PNG
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('hasFrontendChanges and isLoopbackBrowserUrl strictly classify frontend diffs and block non-loopback SSRF URLs', () => {
  assert.equal(hasFrontendChanges(null), false);
  assert.equal(hasFrontendChanges(['lib/scheduler.mjs', 'test/ui.test.tsx', 'components/Button.test.tsx', 'app/Card.spec.jsx']), false);
  assert.equal(hasFrontendChanges(['src/App.tsx']), true);
  assert.equal(hasFrontendChanges(['website/content/docs/index.mdx']), true);
  assert.equal(hasFrontendChanges(['styles/main.css']), true);

  const cwd = process.cwd();
  assert.equal(resolveBrowserGateConfig(cwd, {}, { changedFiles: ['src/App.tsx'], runId: 'run-29', env: {} }).runId, 'run-29');
  assert.equal(resolveBrowserGateConfig(cwd, {}, { changedFiles: ['src/App.tsx'], runId: 'r'.repeat(80), env: {} }).runId, 'r'.repeat(80));
  assert.equal(resolveBrowserGateConfig(cwd, {}, { changedFiles: ['src/App.tsx'], runId: 'r'.repeat(81), env: {} }).runId, 'gate-ticket');
  assert.equal(resolveBrowserGateConfig(cwd, {}, { changedFiles: ['src/App.tsx'], runId: '', env: {} }).runId, 'gate-ticket');

  assert.equal(isLoopbackBrowserUrl('http://127.0.0.1:3000'), true);
  assert.equal(isLoopbackBrowserUrl('http://localhost:4173/dashboard'), true);
  assert.equal(isLoopbackBrowserUrl('https://[::1]:8443'), true);
  assert.equal(isLoopbackBrowserUrl(''), false);
  assert.equal(isLoopbackBrowserUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isLoopbackBrowserUrl('https://example.com:3000'), false);
  assert.equal(isLoopbackBrowserUrl('http://user:pass@127.0.0.1:3000'), false);
  assert.equal(isLoopbackBrowserUrl('file:///etc/passwd'), false);
});

test('runBrowserGate enforces Wave 2 A9 policy (enforced vs advisory), captures screenshots safely, and integrates with runGateTicket', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agb-browser-gate-'));
  let mode = 'ok';
  const srv = createServer((req, res) => {
    if (mode === '500' || req.url === '/boom') {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
      return;
    }
    if (mode === 'console-err') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'x-agb-console-errors': '2' });
      res.end('<html></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>ok</body></html>');
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const localUrl = `http://127.0.0.1:${port}`;

  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    mkdirSync(join(repo, '.adlc'), { recursive: true });
    writeFileSync(join(repo, '.adlc', 'config.json'), JSON.stringify({ version: 1, securityMode: 'unsigned-fallback' }, null, 2) + '\n');
    initializeDirectoryStore(join(repo, '.adlc', 'tickets'));
    mkdirSync(join(repo, 'app'), { recursive: true });
    writeFileSync(join(repo, 'app', 'View.tsx'), 'export const View = () => null;\n');

    // 1. Non-frontend diff with no browserGate skips cleanly
    const skipRes = await runBrowserGate(repo, { id: 'T-BG' }, { changedFiles: ['lib/core.mjs'], env: {} });
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.skipped, true);

    // 2. Undeclared frontend diff without driver degrades cleanly on headless/SSH hosts (A9 advisory)
    const advUnconf = await runBrowserGate(repo, { id: 'T-BG' }, { changedFiles: ['app/View.tsx'], env: {} });
    assert.equal(advUnconf.ok, true);
    assert.equal(advUnconf.skipped, true);
    assert.equal(advUnconf.advisory, true);

    // 3. Explicit ticket.browserGate without driver FAILS CLOSED (A9 enforced)
    const enfUnconf = await runBrowserGate(
      repo,
      { id: 'T-BG', browserGate: { routes: ['/'] } },
      { changedFiles: ['app/View.tsx'], env: {} }
    );
    assert.equal(enfUnconf.ok, false);
    assert.equal(enfUnconf.enforced, true);
    assert.equal(enfUnconf.kind, 'browser_gate_unconfigured');

    // 4. Non-loopback URL is rejected even in advisory mode (SSRF defense)
    const ssrfRes = await runBrowserGate(
      repo,
      { id: 'T-BG' },
      { changedFiles: ['app/View.tsx'], browserUrl: 'http://10.0.0.1:8080', env: {} }
    );
    assert.equal(ssrfRes.ok, false);
    assert.equal(ssrfRes.kind, 'invalid_browser_url');

    // 5. Enforced browserGate fails closed on HTTP 5xx and console errors, and advisory returns ok:true with warning
    mode = '500';
    const enf500 = await runBrowserGate(
      repo,
      { id: 'T-BG', browserGate: { url: localUrl, routes: ['/'] } },
      { changedFiles: ['app/View.tsx'], env: {} }
    );
    assert.equal(enf500.ok, false);
    assert.equal(enf500.enforced, true);
    assert.equal(enf500.serverErrors.length, 1);

    const adv500 = await runBrowserGate(
      repo,
      { id: 'T-BG' },
      { changedFiles: ['app/View.tsx'], browserUrl: localUrl, env: {} }
    );
    assert.equal(adv500.ok, true);
    assert.equal(adv500.advisory, true);
    assert.match(adv500.warning, /HTTP 502/);

    mode = 'console-err';
    const enfConsole = await runBrowserGate(
      repo,
      { id: 'T-BG', browserGate: { url: localUrl, routes: ['dashboard'] } },
      { changedFiles: ['app/View.tsx'], env: {} }
    );
    assert.equal(enfConsole.ok, false);
    assert.equal(enfConsole.consoleErrors.length, 1);

    // 6. Clean pass with checkCmd + verified PNG screenshot capture + symlink rejection + runGateTicket integration
    mode = 'ok';
    const rawShotPath = join(repo, 'shot.png');
    writeFileSync(rawShotPath, ONE_PIXEL_PNG);
    const checkScript = `node -e 'console.log(JSON.stringify({ consoleErrors: [], serverErrors: [], screenshots: ["shot.png"] }))'`;

    writeFileSync(
      join(repo, '.adlc', 'tickets', ticketFilename('T-BG-1')),
      JSON.stringify(
        {
          id: 'T-BG-1',
          title: 'Frontend visual ticket',
          body: 'Update View.tsx',
          scope: ['app/**'],
          rails: [],
          edges: [],
          browserGate: { url: localUrl, routes: ['/'], checkCmd: checkScript },
        },
        null,
        2
      ) + '\n'
    );
    execFileSync('git', ['add', '.adlc/config.json', '.adlc/tickets', 'app/View.tsx'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repo });
    rmSync(rawShotPath, { force: true });
    const shotTmp = mkdtempSync(join(tmpdir(), 'agb-shot-src-'));
    const extShot = join(shotTmp, 'home.png');
    writeFileSync(extShot, ONE_PIXEL_PNG);

    try {
      // Update ticket checkCmd to point to extShot & modify app/View.tsx in scope
      writeFileSync(
        join(repo, '.adlc', 'tickets', ticketFilename('T-BG-1')),
        JSON.stringify(
          {
            id: 'T-BG-1',
            title: 'Frontend visual ticket',
            body: 'Update View.tsx',
            scope: ['app/**'],
            rails: [],
            edges: [],
            browserGate: {
              url: localUrl,
              routes: ['/'],
              checkCmd: `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({ consoleErrors: [], serverErrors: [], screenshots: [${JSON.stringify(extShot)}] }))'`,
            },
          },
          null,
          2
        ) + '\n'
      );
      writeFileSync(join(repo, 'app', 'View.tsx'), 'export const View = () => "updated";\n');

      const gtRes = await runGateTicket(repo, 'T-BG-1', {
        base: 'HEAD',
        testCmd: 'node -e "process.exit(0)"',
        sandbox: false,
        skipHollow: true,
        recordManifest: false,
      });
      assert.equal(gtRes.ok, true, JSON.stringify(gtRes));
      assert.equal(gtRes.stages.browserGate.ok, true);
      assert.equal(gtRes.stages.browserGate.enforced, true);
      assert.equal(gtRes.stages.browserGate.screenshots.length, 1);
      assert.equal(existsSync(join(repo, gtRes.stages.browserGate.screenshots[0].path)), true);

      // Enforced browserGate failure inside runGateTicket fails closed with ok: false
      mode = '500';
      const gtFail = await runGateTicket(repo, 'T-BG-1', {
        base: 'HEAD',
        testCmd: 'node -e "process.exit(0)"',
        sandbox: false,
        skipHollow: true,
        recordManifest: false,
      });
      assert.equal(gtFail.ok, false);
      assert.equal(gtFail.kind, 'browser_gate_failed');
      assert.match(gtFail.error, /HTTP 502/);

      // skipBrowser: true bypasses browserGate cleanly
      const gtSkip = await runGateTicket(repo, 'T-BG-1', {
        base: 'HEAD',
        testCmd: 'node -e "process.exit(0)"',
        sandbox: false,
        skipHollow: true,
        skipBrowser: true,
        recordManifest: false,
      });
      assert.equal(gtSkip.ok, true);
      assert.equal(gtSkip.stages.browserGate.skipped, true);
      assert.equal(gtSkip.stages.browserGate.reason, 'skipBrowser');
      mode = 'ok';

      // Symlinked screenshot source (leaf and symlinked ancestor directory) is rejected, and sensitive env vars are scrubbed from checkCmd (SEC-R42-03)
      const symShot = join(shotTmp, 'sym.png');
      symlinkSync(extShot, symShot);
      await assert.rejects(
        () =>
          runBrowserGate(
            repo,
            {
              id: 'T-BG-1',
              browserGate: {
                url: localUrl,
                checkCmd: `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({ screenshots: [${JSON.stringify(symShot)}] }))'`,
              },
            },
            { changedFiles: ['app/View.tsx'], env: {} }
          ),
        /symbolic link not allowed/i
      );

      const symParentDir = join(repo, 'sym-shot-dir');
      symlinkSync(shotTmp, symParentDir, 'dir');
      await assert.rejects(
        () =>
          runBrowserGate(
            repo,
            {
              id: 'T-BG-1',
              browserGate: {
                url: localUrl,
                checkCmd: `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({ screenshots: ["sym-shot-dir/home.png"] }))'`,
              },
            },
            { changedFiles: ['app/View.tsx'], env: {} }
          ),
        /symbolic link not allowed/i
      );
      rmSync(symParentDir, { force: true });

      const envScrubRes = await runBrowserGate(
        repo,
        {
          id: 'T-BG-1',
          browserGate: {
            url: localUrl,
            checkCmd: `${JSON.stringify(process.execPath)} -e 'if (process.env.ADLC_ADMIN_KEY || process.env.AGB_HOLDOUT_DIR || process.env.OPENAI_API_KEY) process.exit(9); console.log(JSON.stringify({ consoleErrors: [], serverErrors: [] }))'`,
          },
        },
        {
          changedFiles: ['app/View.tsx'],
          env: {
            ...process.env,
            ADLC_ADMIN_KEY: 'secret-admin-key',
            AGB_HOLDOUT_DIR: '/tmp/secret-holdouts',
            OPENAI_API_KEY: 'sk-secret',
          },
        },
      );
      assert.equal(envScrubRes.ok, true, `expected checkCmd env secrets to be scrubbed: ${JSON.stringify(envScrubRes)}`);

      // 7. R43: worktree-relative screenshot resolution (baseCwd = checkCwd) and out-of-bounds / .adlc screenshot rejection
      const origProcTmpDir = process.env.TMPDIR;
      const isolatedSysTmp = mkdtempSync(join(tmpdir(), 'agb-bg-isotmp-'));
      const bgWt = mkdtempSync(join(tmpdir(), 'agb-bg-wt-'));
      const nonTmpOutsideParent = mkdtempSync(join(tmpdir(), 'agb-bg-outside-'));
      try {
        process.env.TMPDIR = isolatedSysTmp;
        mkdirSync(join(bgWt, '.adlc'), { recursive: true });
        mkdirSync(join(bgWt, '.ADLC'), { recursive: true });
        mkdirSync(join(bgWt, '.BOOSTER'), { recursive: true });
        writeFileSync(join(bgWt, 'wt-rel.png'), ONE_PIXEL_PNG);
        writeFileSync(join(bgWt, '.adlc', 'adlc-secret.png'), ONE_PIXEL_PNG);
        writeFileSync(join(bgWt, '.ADLC', 'upper-adlc.png'), ONE_PIXEL_PNG);
        writeFileSync(join(bgWt, '.BOOSTER', 'upper-booster.png'), ONE_PIXEL_PNG);
        const outsideLeakShot = join(nonTmpOutsideParent, 'outside-leak.png');
        writeFileSync(outsideLeakShot, ONE_PIXEL_PNG);

        const wtShotRes = await runBrowserGate(
          repo,
          {
            id: 'T-BG-WT',
            browserGate: {
              url: localUrl,
              routes: ['/'],
              checkCmd: `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({ screenshots: ["wt-rel.png", ".adlc/adlc-secret.png", ".ADLC/upper-adlc.png", ".BOOSTER/upper-booster.png", ${JSON.stringify(outsideLeakShot)}] }))'`,
            },
          },
          {
            worktree: bgWt,
            changedFiles: ['app/View.tsx'],
            runId: 'r43-wt',
            env: {},
          },
        );
        assert.equal(wtShotRes.ok, true, JSON.stringify(wtShotRes));
        assert.equal(wtShotRes.screenshots.length, 1, 'must stage worktree-relative screenshot and ignore .adlc / out-of-bounds paths');
        assert.equal(wtShotRes.screenshots[0].name, '01-wt-rel.png');
        assert.equal(existsSync(join(repo, wtShotRes.screenshots[0].path)), true);

        if (process.platform === 'linux') {
          const { spawnSync } = await import('node:child_process');
          const canBwrap =
            spawnSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/', '--', '/bin/sh', '-c', 'true'], { stdio: 'ignore' }).status === 0;
          if (canBwrap) {
            const bgHome = mkdtempSync(join(tmpdir(), 'agb-bg-home-'));
            try {
              const sbxShotCmd = `${JSON.stringify(process.execPath)} -e 'const fs=require("fs"),p=require("path");const out=p.join(process.env.TMPDIR,"sbx.png");fs.writeFileSync(out,Buffer.from(${JSON.stringify(ONE_PIXEL_PNG.toString('base64'))},"base64"));console.log(JSON.stringify({screenshots:[out,${JSON.stringify(extShot)}]}))'`;
              const sbxShotRes = await runBrowserGate(
                repo,
                {
                  id: 'T-BG-SBX',
                  browserGate: {
                    url: localUrl,
                    routes: ['/'],
                    checkCmd: sbxShotCmd,
                  },
                },
                {
                  worktree: bgWt,
                  sandbox: true,
                  changedFiles: ['app/View.tsx'],
                  runId: 'r43-sbx',
                  env: { ...process.env, AGB_HOME_DIR: bgHome },
                },
              );
              assert.equal(sbxShotRes.ok, true, JSON.stringify(sbxShotRes));
              assert.equal(sbxShotRes.screenshots.length, 1, 'sandboxed browserGate must stage TMPDIR screenshot and drop host tmpdir path outside scratch');
              assert.equal(sbxShotRes.screenshots[0].name, '01-sbx.png');
            } finally {
              rmSync(bgHome, { recursive: true, force: true });
            }
          }
        }
      } finally {
        if (origProcTmpDir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = origProcTmpDir;
        rmSync(isolatedSysTmp, { recursive: true, force: true });
        rmSync(bgWt, { recursive: true, force: true });
        rmSync(nonTmpOutsideParent, { recursive: true, force: true });
      }
    } finally {
      rmSync(shotTmp, { recursive: true, force: true });
    }
  } finally {
    srv.close();
    rmSync(repo, { recursive: true, force: true });
  }
});
