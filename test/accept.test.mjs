import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAcceptanceDossier,
  computeHunkFingerprint,
  formatAcceptanceDossierMarkdown,
  parseUnifiedDiffHunks,
  saveAcceptVerdicts,
  writeAcceptDossierFile,
} from '../lib/accept.mjs';
import { renderAcceptTuiFrame, runInteractiveAcceptTui } from '../lib/accept-tui.mjs';
import { stripOscAndAnsi } from '../lib/terminal-osc.mjs';

function makeAcceptRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'agb-accept-test-'));
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');

  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, '.adlc'), { recursive: true });
  writeFileSync(join(dir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(join(dir, 'src', 'caller.mjs'), 'import { add } from "./math.mjs";\nexport const sum = add(1, 2);\n');
  writeFileSync(
    join(dir, '.adlc', 'manifest.jsonl'),
    JSON.stringify({ seq: 1, gate: 'build', ticket: 'T1', ts: '2026-11-24T00:00:00Z', sig: 'abc' }) + '\n'
  );
  g('add', '-A');
  g('commit', '-qm', 'base');
  const baseSha = g('rev-parse', 'HEAD');

  // Candidate modifies exported add() in src/math.mjs
  writeFileSync(
    join(dir, 'src', 'math.mjs'),
    'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n'
  );
  g('add', 'src/math.mjs');
  g('commit', '-qm', 'candidate');
  const candSha = g('rev-parse', 'HEAD');
  return { dir, g, baseSha, candSha };
}

test('buildAcceptanceDossier, SHA-256 fingerprint invalidation, external callers, interactive TUI, and symlink rejection', async () => {
  const fx = makeAcceptRepo();
  try {
    // 1. Fingerprint survives pure line-number shifts when hunk content & heading match
    const fp1 = computeHunkFingerprint('src/math.mjs', 'export function add', ['-  return a + b;', '+  return Number(a) + Number(b);']);
    const fp2 = computeHunkFingerprint('src/math.mjs', 'export function add', ['-  return a + b;', '+  return Number(a) + Number(b);']);
    const fpModified = computeHunkFingerprint('src/math.mjs', 'export function add', ['-  return a + b;', '+  return Number(a) + Number(b) + 0;']);
    assert.equal(fp1, fp2);
    assert.notEqual(fp1, fpModified);
    assert.equal(parseUnifiedDiffHunks('').length, 0);

    // 1b. parseUnifiedDiffHunks handles newline-terminated diffs without trailing '' and treats '+++ b/...' inside hunks as added lines
    const trickyDiff = [
      'diff --git a/src/a.js b/src/a.js',
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -1,2 +1,3 @@',
      ' const x = 1;',
      '+++ b/spoofed.js',
      ' export default x;',
      '',
    ].join('\n');
    const trickyHunks = parseUnifiedDiffHunks(trickyDiff);
    assert.equal(trickyHunks.length, 1);
    assert.equal(trickyHunks[0].file, 'src/a.js');
    assert.equal(trickyHunks[0].addedCount, 1);
    assert.equal(trickyHunks[0].lines.includes('+++ b/spoofed.js'), true);
    assert.equal(trickyHunks[0].lines.at(-1), ' export default x;');

    // 1c. renderAcceptTuiFrame strips raw ESC/OSC injection sequences inside diff lines
    const oscFrame = renderAcceptTuiFrame({
      base: 'main\x1b]9;BAD\x07',
      counts: { filesChanged: 1, totalHunks: 1, acceptedHunks: 0, flaggedHunks: 0, pendingHunks: 1 },
      hunks: [{ id: 'H-001', file: 'src/a.js', newStart: 1, addedCount: 1, removedCount: 0, header: '@@ -1 +1 @@', lines: ['+safe\x1b]9;PWNED\x07line'] }],
    }).join('\n');
    assert.doesNotMatch(oscFrame, /PWNED|BAD/);
    assert.match(stripOscAndAnsi(oscFrame), /\+safeline/);

    // 2. Build initial dossier: 1 pending hunk, detects external caller in src/caller.mjs, reads manifest.jsonl
    const d1 = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
    assert.equal(d1.ok, true);
    assert.equal(d1.readyForSignOff, false);
    assert.equal(d1.counts.totalHunks, 1);
    assert.equal(d1.counts.pendingHunks, 1);
    assert.equal(d1.externalCallers.callers.some((c) => c.file === 'src/caller.mjs'), true);
    assert.equal(d1.gateManifest.totalEntries, 1);

    // 2b. TEST-R42-01: git diff hardening in buildAcceptanceDossier blocks git-replace spoofing and textconv/fsmonitor RCE
    const rceMarker = join(fx.dir, 'accept-rce-marker.txt');
    const rceScript = join(fx.dir, 'accept-evil.sh');
    writeFileSync(rceScript, `#!/bin/sh\nprintf 'pwned\\n' > ${JSON.stringify(rceMarker)}\ncat "$@"\n`, { mode: 0o755 });
    writeFileSync(join(fx.dir, '.gitattributes'), '*.mjs diff=evil\n');
    fx.g('config', 'diff.evil.textconv', rceScript);
    fx.g('config', 'core.fsmonitor', rceScript);
    fx.g('replace', fx.baseSha, fx.candSha);
    try {
      const dHardened = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
      assert.equal(existsSync(rceMarker), false, 'buildAcceptanceDossier must disable textconv and core.fsmonitor');
      assert.equal(dHardened.emptyDiff, false, 'buildAcceptanceDossier must ignore refs/replace spoofing');
      assert.equal(dHardened.counts.totalHunks, 1);
      assert.equal(
        dHardened.hunks.some((h) => h.file === 'src/math.mjs' && h.lines.some((l) => l.includes('Number(a)'))),
        true,
      );
    } finally {
      try { fx.g('replace', '-d', fx.baseSha); } catch {}
      try { fx.g('config', '--unset', 'diff.evil.textconv'); } catch {}
      try { fx.g('config', '--unset', 'core.fsmonitor'); } catch {}
      rmSync(join(fx.dir, '.gitattributes'), { force: true });
      rmSync(rceScript, { force: true });
      rmSync(rceMarker, { force: true });
    }

    // 3. Interactive TUI multi-hunk navigation ('j'/'k'), flagging ('f' blocks sign-off), and accepting ('a' + 'd' + 'q')
    writeFileSync(join(fx.dir, 'src', 'extra.mjs'), 'export const extra = 99;\n');
    const dMulti = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
    // Note: git diff against committed baseSha sees tracked src/math.mjs; add a second tracked file edit so we have 2 hunks!
    fx.g('add', 'src/extra.mjs');
    const dTwo = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
    assert.equal(dTwo.counts.totalHunks, 2);

    let rendered = '';
    const fakeStdout = {
      isTTY: true,
      columns: 100,
      write: (s) => {
        rendered += s;
      },
    };
    const fakeStdin1 = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {},
    });

    // Session A: accept hunk 1 ('a' auto-advances to hunk 2), flag hunk 2 ('f'), quit ('q') -> readyForSignOff MUST be false!
    const flagPromise = runInteractiveAcceptTui(dTwo, {
      repo: fx.dir,
      stdin: fakeStdin1,
      stdout: fakeStdout,
      osc8: true,
    });
    setTimeout(() => {
      fakeStdin1.emit('data', 'afq');
    }, 15);
    const flagRes = await flagPromise;
    assert.equal(flagRes.readyForSignOff, false, 'flagged hunk must block P6 sign-off');
    assert.equal(flagRes.counts.acceptedHunks, 1);
    assert.equal(flagRes.counts.flaggedHunks, 1);

    // Session B: Left-Arrow ('\x1b[D') and End ('\x1b[F') must NOT export dossier or toggle flag; 'j' -> 'a' -> 'd' -> 'q' completes sign-off
    const dReloaded = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
    const fakeStdin2 = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {},
    });
    const tuiPromise = runInteractiveAcceptTui(dReloaded, {
      repo: fx.dir,
      stdin: fakeStdin2,
      stdout: fakeStdout,
      osc8: true,
    });
    setTimeout(() => {
      fakeStdin2.emit('data', '\x1b[D\x1b[Fjkjadq');
    }, 15);
    const tuiRes = await tuiPromise;
    assert.equal(tuiRes.ok, true);
    assert.equal(tuiRes.readyForSignOff, true);
    assert.equal(tuiRes.counts.acceptedHunks, 2);
    assert.equal(tuiRes.counts.flaggedHunks, 0);
    assert.ok(tuiRes.dossierPath && existsSync(tuiRes.dossierPath));
    assert.match(rendered, /\x1b\]8;;file:\/\//, 'expected OSC 8 clickable file link in TTY frame');
    assert.match(stripOscAndAnsi(rendered), /P6 SIGN-OFF READY/);
    assert.equal(fx.g('rev-parse', 'HEAD'), fx.candSha, 'git HEAD must never be mutated by agb accept');
    fx.g('reset', '-q', 'HEAD', '--', 'src/extra.mjs');
    rmSync(join(fx.dir, 'src', 'extra.mjs'), { force: true });

    const md = formatAcceptanceDossierMarkdown(dReloaded);
    assert.match(md, /READY FOR P6 MERGE SIGN-OFF/);
    assert.match(md, /src\/caller\.mjs/);

    // 4. Modifying hunk content auto-invalidates prior SHA-256 fingerprint verdict back to 'pending'
    writeFileSync(
      join(fx.dir, 'src', 'math.mjs'),
      'export function add(a, b) {\n  return Number(a ?? 0) + Number(b ?? 0);\n}\n'
    );
    const dAfterEdit = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
    assert.equal(dAfterEdit.counts.acceptedHunks, 0);
    assert.equal(dAfterEdit.counts.pendingHunks, 1);
    assert.equal(dAfterEdit.readyForSignOff, false);

    // 4b. R43: changedPaths scopes tracked git diff with --literal-pathspecs and handles empty changedPaths=[]
    writeFileSync(join(fx.dir, 'src', '[lit].mjs'), 'export const lit = 1;\n');
    writeFileSync(join(fx.dir, 'src', 'l.mjs'), 'export const l = 1;\n');
    fx.g('add', 'src/[lit].mjs', 'src/l.mjs');
    fx.g('commit', '-m', 'add bracket literal and plain files');
    const preBracketSha = fx.g('rev-parse', 'HEAD');
    writeFileSync(join(fx.dir, 'src', '[lit].mjs'), 'export const lit = 2;\n');
    writeFileSync(join(fx.dir, 'src', 'l.mjs'), 'export const l = 2;\n');
    writeFileSync(join(fx.dir, 'src', 'caller.mjs'), 'import { add } from "./math.mjs";\nexport const run = () => add(9, 9);\n');
    const dScopedBracket = buildAcceptanceDossier({
      repo: fx.dir,
      base: preBracketSha,
      changedPaths: ['src/[lit].mjs'],
    });
    assert.equal(dScopedBracket.counts.filesChanged, 1, 'changedPaths must exclude unrelated dirty tracked files and match bracket path literally');
    assert.equal(dScopedBracket.hunks.length, 1);
    assert.equal(dScopedBracket.hunks[0].file, 'src/[lit].mjs');
    const dScopedEmpty = buildAcceptanceDossier({
      repo: fx.dir,
      base: preBracketSha,
      changedPaths: [],
    });
    assert.equal(dScopedEmpty.emptyDiff, true, 'empty changedPaths=[] must produce empty diff even when repo has dirty tracked files');
    assert.equal(dScopedEmpty.hunks.length, 0);
    fx.g('reset', '--hard', fx.candSha);

    // 4c. R44/R45 (F-005, F-006, F-008, F-010): formatUntrackedCandidateDiff renders contained untracked 120000 symlinks, rejects newline/dangling/escaping symlinks, and enforces exact 4194304-byte boundary
    const { formatUntrackedCandidateDiff } = await import('../lib/accept.mjs');
    const { truncateSync } = await import('node:fs');
    symlinkSync('math.mjs', join(fx.dir, 'src', 'untracked-inrepo-link.mjs'));
    const hugeUntracked = join(fx.dir, 'src', 'huge-untracked.bin');
    writeFileSync(hugeUntracked, '');
    truncateSync(hugeUntracked, 4 * 1024 * 1024 + 1);
    const exactCapUntracked = join(fx.dir, 'src', 'exact-cap.txt');
    writeFileSync(exactCapUntracked, `${'a'.repeat(4 * 1024 * 1024 - 1)}\n`);
    const untrackedDiffR44 = formatUntrackedCandidateDiff(fx.dir, [
      'src/untracked-inrepo-link.mjs',
      'src/huge-untracked.bin',
      'src/exact-cap.txt',
    ]);
    assert.match(untrackedDiffR44, /diff --git a\/src\/untracked-inrepo-link\.mjs b\/src\/untracked-inrepo-link\.mjs\nnew file mode 120000/);
    assert.match(untrackedDiffR44, /\+math\.mjs/);
    assert.match(untrackedDiffR44, /diff --git a\/src\/huge-untracked\.bin b\/src\/huge-untracked\.bin[\s\S]*exceeds 4194304-byte cap/);
    assert.ok(
      untrackedDiffR44.includes('diff --git a/src/exact-cap.txt b/src/exact-cap.txt') &&
        !untrackedDiffR44.includes('src/exact-cap.txt\nnew file mode 100644\n--- /dev/null\n+++ b/src/exact-cap.txt\n@@ -0,0 +1 @@\n+[untracked file omitted'),
      'exact 4194304-byte file must be rendered inline rather than omitted',
    );

    const r44Outside = mkdtempSync(join(tmpdir(), 'agb-accept-r44-out-'));
    try {
      writeFileSync(join(r44Outside, 'secret.txt'), 'secret\n');
      symlinkSync(join(r44Outside, 'secret.txt'), join(fx.dir, 'src', 'escaping-link.txt'));
      assert.throws(
        () => formatUntrackedCandidateDiff(fx.dir, ['src/escaping-link.txt']),
        /Refusing symbolic link escaping repository/,
      );
      symlinkSync('nonexistent-target.mjs', join(fx.dir, 'src', 'dangling-link.mjs'));
      assert.throws(
        () => formatUntrackedCandidateDiff(fx.dir, ['src/dangling-link.mjs']),
        /Refusing broken or unreadable symbolic link/,
      );
      symlinkSync('math.mjs\n@@ -0,0 +1 @@\n+FORGED', join(fx.dir, 'src', 'newline-link.mjs'));
      assert.throws(
        () => formatUntrackedCandidateDiff(fx.dir, ['src/newline-link.mjs']),
        /Refusing symbolic link target containing newline characters/,
      );
    } finally {
      rmSync(join(fx.dir, 'src', 'newline-link.mjs'), { force: true });
      rmSync(join(fx.dir, 'src', 'dangling-link.mjs'), { force: true });
      rmSync(join(fx.dir, 'src', 'escaping-link.txt'), { force: true });
      rmSync(join(fx.dir, 'src', 'untracked-inrepo-link.mjs'), { force: true });
      rmSync(hugeUntracked, { force: true });
      rmSync(exactCapUntracked, { force: true });
      rmSync(r44Outside, { recursive: true, force: true });
    }

    // 5. Empty diff against HEAD is never readyForSignOff; rejects '-' ref, intermediate symlink in writeAcceptDossierFile, and symlinked .booster
    const emptyDossier = buildAcceptanceDossier({ repo: fx.dir, base: 'HEAD' });
    // Reset math.mjs to HEAD first to verify zero-hunk empty diff
    fx.g('checkout', '--', 'src/math.mjs');
    const cleanHeadDossier = buildAcceptanceDossier({ repo: fx.dir, base: 'HEAD' });
    assert.equal(cleanHeadDossier.emptyDiff, true);
    assert.equal(cleanHeadDossier.readyForSignOff, false, 'empty diff must not report readyForSignOff');
    assert.ok(emptyDossier);
    assert.throws(() => buildAcceptanceDossier({ repo: fx.dir, base: '--output=/tmp/pwn' }), /Invalid git base ref/);
    rmSync(join(fx.dir, '.booster'), { recursive: true, force: true });
    const outside = mkdtempSync(join(tmpdir(), 'agb-accept-outside-'));
    try {
      symlinkSync(outside, join(fx.dir, 'sym-out'), 'dir');
      assert.throws(() => writeAcceptDossierFile(fx.dir, '# md', 'sym-out/sub/dossier.md'), /symbolic link not allowed/i);
      rmSync(join(fx.dir, 'sym-out'), { force: true });
      symlinkSync(outside, join(fx.dir, '.booster'), 'dir');
      assert.throws(() => saveAcceptVerdicts(fx.dir, {}), /symbolic link not allowed/i);
      assert.throws(() => buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha }), /symbolic link not allowed/i);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('formatAcceptanceDossierHtml and writeAcceptHtmlFile escape untrusted XSS/OSC sequences and write Brain artifacts safely', async () => {
  const { formatAcceptanceDossierHtml, writeAcceptHtmlFile } = await import('../lib/accept.mjs');
  const fx = makeAcceptRepo();
  const brainOut = mkdtempSync(join(tmpdir(), 'agb-accept-brain-'));
  try {
    const html = formatAcceptanceDossierHtml({
      base: 'main"><script>alert(1)</script>',
      readyForSignOff: true,
      counts: { filesChanged: 1, totalHunks: 1, acceptedHunks: 1, flaggedHunks: 0, pendingHunks: 0 },
      gateManifest: { totalEntries: 2, gatesByType: { tests: 1, 'hollow-test': 1 } },
      externalCallers: { callers: [{ file: 'src/caller.mjs', line: 2, symbol: 'add', snippet: '<img src=x onerror=alert(2)>' }] },
      hunks: [
        {
          id: 'H-001',
          file: 'src/math.mjs',
          newStart: 1,
          addedCount: 1,
          removedCount: 0,
          fingerprint: 'abcdef1234567890',
          verdict: 'accepted',
          lines: ['+const evil = "\x1b[0m<script>pwn()</script>\x1b]9;BAD\x07";'],
        },
      ],
    });
    assert.match(html, /READY FOR P6 MERGE SIGN-OFF/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>|<script>pwn\(\)<\/script>|<img src=x|\x1b|\[0m/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /data-filter="accepted"/);

    // Default .booster/accept-dossier.html write + external Brain artifact dir write
    const defaultHtmlPath = writeAcceptHtmlFile(fx.dir, html);
    assert.equal(existsSync(defaultHtmlPath), true);

    const extHtmlPath = writeAcceptHtmlFile(fx.dir, html, join(brainOut, 'nested', 'accept-cockpit.html'));
    assert.equal(existsSync(extHtmlPath), true);
    assert.match(readFileSync(extHtmlPath, 'utf8'), /ADLC P6 Sign-Off Evidence Dossier/);

    // Rejects symlinked target file in external Brain dir
    const secretTarget = join(brainOut, 'secret.txt');
    writeFileSync(secretTarget, 'secret');
    const symHtmlTarget = join(brainOut, 'sym.html');
    symlinkSync(secretTarget, symHtmlTarget);
    assert.throws(() => writeAcceptHtmlFile(fx.dir, html, symHtmlTarget), /symbolic link not allowed/i);

    // 7. Browser Prosecutor evidence + inline PNG data-URI preview in buildAcceptanceDossier, Markdown, and HTML
    const { buildAcceptanceDossier, formatAcceptanceDossierMarkdown } = await import('../lib/accept.mjs');
    const onePxPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const shotRel = '.booster/logs/gate-ticket/screenshots/01-home.png';
    mkdirSync(join(fx.dir, '.booster', 'logs', 'gate-ticket', 'screenshots'), { recursive: true });
    writeFileSync(join(fx.dir, shotRel), onePxPng);
    writeFileSync(
      join(fx.dir, '.booster', 'browser-evidence.json'),
      JSON.stringify({
        ok: true,
        enforced: true,
        advisory: false,
        ticketId: 'T-W2-1',
        url: 'http://127.0.0.1:3000',
        routes: [{ route: '/', statusCode: 200, ok: true }],
        consoleErrors: [],
        serverErrors: [],
        screenshots: [{ name: '01-home.png', path: shotRel, bytes: onePxPng.length, ext: '.png' }],
      }) + '\n'
    );
    const dWithBrowser = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
    assert.equal(dWithBrowser.browserEvidence.ok, true);
    assert.equal(dWithBrowser.browserEvidence.enforced, true);
    assert.match(dWithBrowser.browserEvidence.screenshots[0].dataUri, /^data:image\/png;base64,/);
    assert.match(formatAcceptanceDossierMarkdown(dWithBrowser), /Browser Prosecutor \(enforced\):.*PASS/);
    const htmlWithShot = formatAcceptanceDossierHtml(dWithBrowser);
    assert.match(htmlWithShot, /Browser Prosecutor \(Enforced\)/);
    assert.match(htmlWithShot, /<img src="data:image\/png;base64,/);

    // 8. SEC-R42-02: readBrowserEvidenceSummary blocks non-.booster/logs paths (even valid .png), traversal segments, symlinked parent directories, and extension mismatch; controlRepo isolates verdicts/evidence from untrusted worktree
    writeFileSync(join(fx.dir, '.env'), 'TOP_SECRET_KEY=12345\n');
    writeFileSync(join(fx.dir, 'src', 'outside.png'), onePxPng);
    mkdirSync(join(fx.dir, '.booster', 'logs'), { recursive: true });
    symlinkSync(brainOut, join(fx.dir, '.booster', 'logs', 'sym-leak'), 'dir');
    writeFileSync(join(brainOut, 'leaked.png'), onePxPng);
    writeFileSync(
      join(fx.dir, '.booster', 'browser-evidence.json'),
      JSON.stringify({
        ok: true,
        enforced: true,
        advisory: false,
        screenshots: [
          { name: 'env', path: '.env', bytes: 20, ext: '.png' },
          { name: 'outside-png', path: 'src/outside.png', bytes: onePxPng.length, ext: '.png' },
          { name: 'traversal-png', path: '.booster/logs/../../src/outside.png', bytes: onePxPng.length, ext: '.png' },
          { name: 'sym', path: '.booster/logs/sym-leak/leaked.png', bytes: onePxPng.length, ext: '.png' },
          { name: 'mismatch', path: '.booster/logs/gate-ticket/screenshots/01-home.png', bytes: onePxPng.length, ext: '.jpg' },
        ],
      }) + '\n',
    );
    const dBlockedShots = buildAcceptanceDossier({ repo: fx.dir, base: fx.baseSha });
    assert.equal(dBlockedShots.browserEvidence.screenshots[0].dataUri, undefined, 'non-.booster/logs screenshot path must not be base64-embedded');
    assert.equal(dBlockedShots.browserEvidence.screenshots[1].dataUri, undefined, 'in-repo .png outside .booster/logs must not be base64-embedded');
    assert.equal(dBlockedShots.browserEvidence.screenshots[2].dataUri, undefined, 'traversal under .booster/logs must be rejected');
    assert.equal(dBlockedShots.browserEvidence.screenshots[3].dataUri, undefined, 'symlinked ancestor under .booster/logs must be rejected');
    assert.equal(dBlockedShots.browserEvidence.screenshots[4].dataUri, undefined, 'mismatched declared vs actual extension must be rejected');

    const trustedControlRepo = mkdtempSync(join(tmpdir(), 'agb-accept-ctrl-'));
    try {
      const candFp = dBlockedShots.hunks[0].fingerprint;
      saveAcceptVerdicts(fx.dir, { [candFp]: 'accepted' });
      const dIsolated = buildAcceptanceDossier({
        repo: fx.dir,
        controlRepo: trustedControlRepo,
        base: fx.baseSha,
      });
      assert.equal(dIsolated.readyForSignOff, false, 'controlRepo must prevent untrusted worktree .booster/accept-state.json from spoofing readyForSignOff');
      assert.equal(dIsolated.browserEvidence, null, 'controlRepo must prevent untrusted worktree .booster/browser-evidence.json from loading');
    } finally {
      rmSync(trustedControlRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(brainOut, { recursive: true, force: true });
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

