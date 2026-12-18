import test from 'node:test';
import assert from 'node:assert/strict';
import { constants, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkCliSettings, checkHooksConfig, readSafeJsonConfigFile, stripJsonc } from '../lib/doctor-settings.mjs';
import { applyDoctorFixes } from '../lib/doctor.mjs';

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'agb-settings-test-'));
  const cliDir = join(dir, '.gemini', 'antigravity-cli');
  mkdirSync(cliDir, { recursive: true });
  return { dir, cliDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('stripJsonc handles comments, escapes, strings and BOM correctly', () => {
  assert.equal(stripJsonc('"" // comment'), '"" ');
  assert.equal(stripJsonc('"\\"" // comment'), '"\\"" ');
  assert.equal(stripJsonc('"\\\\" // comment'), '"\\\\" ');
  assert.equal(stripJsonc('// line comment\n{"a": 1}'), '\n{"a": 1}');
  assert.equal(stripJsonc('// line comment\r\n{"a": 1}'), '\r\n{"a": 1}');
  assert.equal(stripJsonc('/* block */{"a": 1}'), '{"a": 1}');
  assert.equal(stripJsonc('{"url": "https://example.com/api/*", "slash": "//"}'), '{"url": "https://example.com/api/*", "slash": "//"}');
  assert.equal(stripJsonc('\uFEFF{"a": ""}\n'), '{"a": ""}\n');
  assert.equal(stripJsonc(''), '');
  assert.equal(stripJsonc(null), '');
});

test('checkCliSettings: returns pass with defaults when settings.json is absent', () => {
  const { dir, cleanup } = makeHome();
  try {
    const res = checkCliSettings({ home: dir });
    assert.deepEqual(res, { name: 'CLI settings', level: 'pass', detail: 'defaults (no settings.json)', fix: null });
  } finally { cleanup(); }
});

test('checkCliSettings: resolves home via env.HOME when home is omitted', () => {
  const { dir, cleanup } = makeHome();
  try {
    const res = checkCliSettings({ env: { HOME: dir } });
    assert.equal(res.level, 'pass');
    assert.equal(res.detail, 'defaults (no settings.json)');
  } finally { cleanup(); }
});

test('checkCliSettings: warns on non-ENOENT error (ENOTDIR)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-enotdir-'));
  try {
    writeFileSync(join(dir, '.gemini'), 'regular-file-not-directory');
    const res = checkCliSettings({ home: dir });
    assert.equal(res.level, 'warn');
    assert.match(res.detail, /^unreadable settings:/);
    assert.ok(res.fix);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('checkCliSettings: warns on symbolic link, non-regular file, and size limits', () => {
  const { dir, cliDir, cleanup } = makeHome();
  try {
    const realSettings = join(dir, 'real-settings.json');
    writeFileSync(realSettings, '{}');
    symlinkSync(realSettings, join(cliDir, 'settings.json'));
    const symRes = checkCliSettings({ home: dir });
    assert.equal(symRes.level, 'warn');
    assert.equal(symRes.detail, 'settings.json is a symbolic link');

    rmSync(join(cliDir, 'settings.json'));
    mkdirSync(join(cliDir, 'settings.json'));
    const dirRes = checkCliSettings({ home: dir });
    assert.equal(dirRes.level, 'warn');
    assert.equal(dirRes.detail, 'settings.json is not a regular file');
    rmSync(join(cliDir, 'settings.json'), { recursive: true });

    const maxBytes = 1024 * 1024;
    const padLen = maxBytes - '{\n  "pad": ""\n}\n'.length;
    const exact1Mb = `{\n  "pad": "${'a'.repeat(padLen)}"\n}\n`;
    assert.equal(Buffer.byteLength(exact1Mb), maxBytes);
    writeFileSync(join(cliDir, 'settings.json'), exact1Mb);
    const passRes = checkCliSettings({ home: dir });
    assert.equal(passRes.level, 'pass');
    assert.equal(passRes.detail, 'guardrails intact');

    const over1Mb = `{\n  "pad": "${'a'.repeat(padLen + 1)}"\n}\n`;
    assert.equal(Buffer.byteLength(over1Mb), maxBytes + 1);
    writeFileSync(join(cliDir, 'settings.json'), over1Mb);
    const overRes = checkCliSettings({ home: dir });
    assert.equal(overRes.level, 'warn');
    assert.equal(overRes.detail, 'settings.json exceeds 1MB limit');
  } finally { cleanup(); }
});

test('checkCliSettings: warns on invalid JSON syntax and non-object root', () => {
  const { dir, cliDir, cleanup } = makeHome();
  try {
    writeFileSync(join(cliDir, 'settings.json'), '{ invalid json');
    const invRes = checkCliSettings({ home: dir });
    assert.equal(invRes.level, 'warn');
    assert.match(invRes.detail, /^invalid JSON:/);

    for (const val of ['[]', '"hello"', '123', 'null', 'true']) {
      writeFileSync(join(cliDir, 'settings.json'), val);
      const res = checkCliSettings({ home: dir });
      assert.equal(res.level, 'warn');
      assert.equal(res.detail, 'settings must be a JSON object');
    }
  } finally { cleanup(); }
});

test('checkCliSettings: warns on toolPermission=always-proceed and allowNonWorkspaceAccess=true', () => {
  const { dir, cliDir, cleanup } = makeHome();
  try {
    writeFileSync(join(cliDir, 'settings.json'), '{"toolPermission": "always-proceed"}');
    const tpRes = checkCliSettings({ home: dir });
    assert.equal(tpRes.level, 'warn');
    assert.match(tpRes.detail, /toolPermission is 'always-proceed'/);

    writeFileSync(join(cliDir, 'settings.json'), '{"allowNonWorkspaceAccess": true}');
    const anwaRes = checkCliSettings({ home: dir });
    assert.equal(anwaRes.level, 'warn');
    assert.match(anwaRes.detail, /allowNonWorkspaceAccess is enabled/);
  } finally { cleanup(); }
});

test('checkCliSettings: validates permissions object, bucket arrays, and rules', () => {
  const { dir, cliDir, cleanup } = makeHome();
  try {
    writeFileSync(join(cliDir, 'settings.json'), '{"permissions": "not-an-object"}');
    assert.equal(checkCliSettings({ home: dir }).detail, 'permissions must be an object');

    writeFileSync(join(cliDir, 'settings.json'), '{"permissions": []}');
    assert.equal(checkCliSettings({ home: dir }).detail, 'permissions must be an object');

    for (const bucket of ['allow', 'ask', 'deny']) {
      writeFileSync(join(cliDir, 'settings.json'), JSON.stringify({ permissions: { [bucket]: 'not-array' } }));
      assert.equal(checkCliSettings({ home: dir }).detail, `permissions.${bucket} must be an array`);

      writeFileSync(join(cliDir, 'settings.json'), JSON.stringify({ permissions: { [bucket]: ['bad rule'] } }));
      assert.match(checkCliSettings({ home: dir }).detail, new RegExp(`invalid permission rule in permissions\\.${bucket}: bad rule`));
    }
  } finally { cleanup(); }
});

test('checkCliSettings: passes on valid settings with JSONC comments and permissions', () => {
  const { dir, cliDir, cleanup } = makeHome();
  try {
    const validConfig = `// Leading comment
{
  /* Block comment */
  "allowNonWorkspaceAccess": false,
  "toolPermission": "ask",
  "permissions": {
    "allow": ["read_file(*)"],
    "ask": ["command(*)"],
    "deny": [
      "write_file(.git/)",
      "command(rm -rf)" // trailing comment
    ]
  }
}
`;
    writeFileSync(join(cliDir, 'settings.json'), validConfig);
    const res = checkCliSettings({ home: dir });
    assert.deepEqual(res, { name: 'CLI settings', level: 'pass', detail: 'guardrails intact', fix: null });
  } finally { cleanup(); }
});

test('applyDoctorFixes: never mutates or creates settings.json', async () => {
  const { dir, cliDir, cleanup } = makeHome();
  const repoDir = mkdtempSync(join(tmpdir(), 'agb-fix-repo-'));
  try {
    const settingsPath = join(cliDir, 'settings.json');
    await applyDoctorFixes({ cwd: repoDir, home: dir, env: { HOME: dir } });
    assert.equal((await import('node:fs')).existsSync(settingsPath), false);

    writeFileSync(settingsPath, '{"toolPermission": "always-proceed"}');
    const contentBefore = (await import('node:fs')).readFileSync(settingsPath, 'utf8');
    await applyDoctorFixes({ cwd: repoDir, home: dir, env: { HOME: dir } });
    const contentAfter = (await import('node:fs')).readFileSync(settingsPath, 'utf8');
    assert.equal(contentBefore, contentAfter);
  } finally {
    cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('checkHooksConfig & checkCliSettings: validates user and workspace hooks.json PreToolUse fail-open hygiene (agy >= 1.5.25)', () => {
  const { dir, cliDir, cleanup } = makeHome();
  const repoDir = mkdtempSync(join(tmpdir(), 'agb-hooks-repo-'));
  try {
    // 1. Clean absence in both home and workspace passes
    assert.deepEqual(checkHooksConfig({ home: dir, repo: repoDir }), { ok: true, warnings: [] });
    assert.deepEqual(checkHooksConfig({ env: { HOME: dir } }), { ok: true, warnings: [] });

    // 2. Symlink, directory, and 1MB boundary on user hooks.json
    const realHooks = join(dir, 'real-hooks.json');
    writeFileSync(realHooks, '{}');
    symlinkSync(realHooks, join(cliDir, 'hooks.json'));
    assert.equal(checkCliSettings({ home: dir }).level, 'warn');
    assert.equal(checkCliSettings({ home: dir }).detail, 'user hooks.json is a symbolic link');
    rmSync(join(cliDir, 'hooks.json'));

    mkdirSync(join(cliDir, 'hooks.json'));
    assert.equal(checkCliSettings({ home: dir }).detail, 'user hooks.json is not a regular file');
    rmSync(join(cliDir, 'hooks.json'), { recursive: true });

    const maxBytes = 1024 * 1024;
    const padLen = maxBytes - '{\n  "pad": ""\n}\n'.length;
    writeFileSync(join(cliDir, 'hooks.json'), `{\n  "pad": "${'a'.repeat(padLen)}"\n}\n`);
    assert.equal(checkCliSettings({ home: dir }).level, 'pass');
    writeFileSync(join(cliDir, 'hooks.json'), `{\n  "pad": "${'a'.repeat(padLen + 1)}"\n}\n`);
    assert.equal(checkCliSettings({ home: dir }).detail, 'user hooks.json exceeds 1MB limit');

    // 3. Invalid JSON and non-object roots
    writeFileSync(join(cliDir, 'hooks.json'), '{ bad json');
    assert.match(checkCliSettings({ home: dir }).detail, /^invalid JSON in user hooks\.json:/);
    for (const rootVal of ['[]', 'null', '123', '"str"']) {
      writeFileSync(join(cliDir, 'hooks.json'), rootVal);
      assert.equal(checkCliSettings({ home: dir }).detail, 'user hooks.json must contain a JSON object');
    }

    // 4. Valid grouped & top-level PreToolUse hooks (including JSONC, timeout=60, exit 0, and exit 2 with decision)
    writeFileSync(
      join(cliDir, 'hooks.json'),
      `// user hooks
      {
        "PreToolUse": [
          null,
          "ignored-non-object",
          { "command": "sh -c 'exit 0'", "timeout": 60 },
          { "hooks": [null, { "command": "printf '{\\"decision\\":\\"deny\\"}' && exit 2", "timeout": "custom" }] }
        ],
        "custom-guard": {
          "PreToolUse": [
            { "matcher": "*", "hooks": [{ "command": "/bin/sh hook-runner.sh", "timeout": 15 }] }
          ]
        }
      }`,
    );
    assert.deepEqual(checkCliSettings({ home: dir }), {
      name: 'CLI settings',
      level: 'pass',
      detail: 'defaults (no settings.json)',
      fix: null,
    });

    // Also passes when valid settings.json is present alongside valid hooks.json
    writeFileSync(join(cliDir, 'settings.json'), '{"toolPermission": "ask"}');
    assert.deepEqual(checkCliSettings({ home: dir }), {
      name: 'CLI settings',
      level: 'pass',
      detail: 'guardrails intact',
      fix: null,
    });

    // 5. Missing/blank command (top-level and nested), timeout > 60, and inline non-zero exit (single & multi-digit)
    for (const badCmd of [123, '', '   ']) {
      writeFileSync(join(cliDir, 'hooks.json'), JSON.stringify({ PreToolUse: [{ command: badCmd }] }));
      const r = checkCliSettings({ home: dir });
      assert.equal(r.level, 'warn');
      assert.match(r.detail, /missing a valid command string/);
      assert.match(r.fix, /PreToolUse hooks in hooks\.json/);
    }

    writeFileSync(
      join(cliDir, 'hooks.json'),
      JSON.stringify({ group: { PreToolUse: [{ hooks: [{ command: 'echo hi', timeout: 61 }] }] } }),
    );
    assert.match(checkCliSettings({ home: dir }).detail, /timeout \(61s\) exceeds 60s/);

    for (const exitCmd of ["sh -c 'exit 2'", "sh -c 'exit 10'"]) {
      writeFileSync(join(cliDir, 'hooks.json'), JSON.stringify({ PreToolUse: [{ command: exitCmd }] }));
      assert.match(checkCliSettings({ home: dir }).detail, /relies on non-zero exit/);
    }
    rmSync(join(cliDir, 'hooks.json'));

    // 6. Workspace .gemini/hooks.json ENOTDIR, symlinked .gemini directory, and multi-warning aggregation
    writeFileSync(join(repoDir, '.gemini'), 'not-a-dir');
    assert.match(checkCliSettings({ home: dir, repo: repoDir }).detail, /^unreadable workspace \.gemini\/hooks\.json:/);
    rmSync(join(repoDir, '.gemini'));

    const externalDir = mkdtempSync(join(tmpdir(), 'agb-hooks-ext-'));
    try {
      writeFileSync(join(externalDir, 'hooks.json'), '{}');
      symlinkSync(externalDir, join(repoDir, '.gemini'));
      assert.equal(checkCliSettings({ home: dir, repo: repoDir }).detail, 'workspace .gemini directory is a symbolic link');
      rmSync(join(repoDir, '.gemini'));
    } finally {
      rmSync(externalDir, { recursive: true, force: true });
    }

    mkdirSync(join(repoDir, '.gemini'), { recursive: true });
    writeFileSync(
      join(repoDir, '.gemini', 'hooks.json'),
      JSON.stringify({
        PreToolUse: [
          { hooks: [{ command: 'bash -c "exit 1"', timeout: 90 }, { command: '' }] },
        ],
      }),
    );
    const wsWarn = checkCliSettings({ home: dir, repo: repoDir });
    assert.equal(wsWarn.level, 'warn');
    assert.match(wsWarn.detail, /timeout \(90s\) exceeds 60s/);
    assert.match(wsWarn.detail, /relies on non-zero exit/);
    assert.match(wsWarn.detail, /missing a valid command string/);
    // 7. Dotfile-manager symlinked ~/.gemini/antigravity-cli is allowed, combined settings+hooks warnings surface together, and O_NOFOLLOW=0 fallback works
    const stowHome = mkdtempSync(join(tmpdir(), 'agb-stow-home-'));
    const stowTarget = mkdtempSync(join(tmpdir(), 'agb-stow-target-'));
    try {
      mkdirSync(join(stowHome, '.gemini'), { recursive: true });
      writeFileSync(join(stowTarget, 'settings.json'), '{"toolPermission": "ask"}');
      writeFileSync(join(stowTarget, 'hooks.json'), '{"PreToolUse": [{"command": "sh -c \'exit 0\'"}]}');
      symlinkSync(stowTarget, join(stowHome, '.gemini', 'antigravity-cli'));
      assert.equal(checkCliSettings({ home: stowHome }).level, 'pass');

      // Direct unit coverage of readSafeJsonConfigFile for O_NOFOLLOW=0 fallback and ENOTDIR ancestor error
      const noNofollow = { ...constants, O_NOFOLLOW: 0 };
      assert.equal(readSafeJsonConfigFile(join(stowTarget, 'hooks.json'), 'user hooks.json', [], noNofollow).status, 'ok');
      rmSync(join(stowTarget, 'hooks.json'));
      const symTarget = join(stowTarget, 'real-hooks.json');
      writeFileSync(symTarget, '{}');
      symlinkSync(symTarget, join(stowTarget, 'hooks.json'));
      assert.equal(
        readSafeJsonConfigFile(join(stowTarget, 'hooks.json'), 'user hooks.json', [], noNofollow).detail,
        'user hooks.json is a symbolic link',
      );
      rmSync(join(stowTarget, 'hooks.json'));

      const fileNotDir = join(stowTarget, 'not-a-repo-dir');
      writeFileSync(fileNotDir, 'plain-file');
      const ancErr = readSafeJsonConfigFile(
        join(fileNotDir, '.gemini', 'hooks.json'),
        'workspace .gemini/hooks.json',
        [{ path: join(fileNotDir, '.gemini'), label: 'workspace .gemini directory' }],
      );
      assert.equal(ancErr.status, 'error');
      assert.equal(ancErr.code, 'unreadable');
      assert.match(ancErr.detail, /^unreadable workspace \.gemini\/hooks\.json:/);

      // Both settings.json warning AND hooks.json warning surface together without short-circuiting
      writeFileSync(join(stowTarget, 'settings.json'), '{"toolPermission": "always-proceed"}');
      writeFileSync(join(stowTarget, 'hooks.json'), '{"PreToolUse": [{"command": "sh -c \'exit 2\'"}]}');
      const combined = checkCliSettings({ home: stowHome });
      assert.equal(combined.level, 'warn');
      assert.match(combined.detail, /toolPermission is 'always-proceed'/);
      assert.match(combined.detail, /relies on non-zero exit/);
    } finally {
      rmSync(stowHome, { recursive: true, force: true });
      rmSync(stowTarget, { recursive: true, force: true });
    }
  } finally {
    cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('checkCliSettings: validates agy 1.5.28 usageIndicators setting', () => {
  const { dir, cliDir, cleanup } = makeHome();
  try {
    for (const okVal of ['off', false, [], ['context'], ['context', 'quota', 'reset']]) {
      writeFileSync(join(cliDir, 'settings.json'), JSON.stringify({ usageIndicators: okVal }));
      const res = checkCliSettings({ home: dir });
      assert.equal(res.level, 'pass', `expected pass for ${JSON.stringify(okVal)}`);
    }
    for (const badVal of ['on', true, 42, {}, ['unknown'], ['context', 123]]) {
      writeFileSync(join(cliDir, 'settings.json'), JSON.stringify({ usageIndicators: badVal }));
      const res = checkCliSettings({ home: dir });
      assert.equal(res.level, 'warn', `expected warn for ${JSON.stringify(badVal)}`);
      assert.match(res.detail, /usageIndicators must be/);
      assert.match(res.fix, /usageIndicators/);
    }
  } finally {
    cleanup();
  }
});

