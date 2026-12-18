// Native agy plugin layout (T-PLUGIN-01-CORE, spec §2.1, §4.1, §4.5, Appendix A D3/D7/D9).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import esbuild from 'esbuild';
import { stageMarketplacePlugin, validateStagedPluginStrict } from '../scripts/stage-marketplace-plugin.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));

const EXPECTED_COMMANDS = [
  'agb-bootstrap.md',
  'agb-doctor.md',
  'agb-handoff.md',
  'agb-migrate.md',
  'agb-plan.md',
  'agb-preflight.md',
  'agb-review.md',
  'agb-run.md',
  'agb-shape.md',
  'agb-sidecar.md',
  'agb-status.md',
  'agb-sync-models.md',
  'agb-watch.md',
  'agb.md',
  'code-review.md',
  'implement-and-review.md',
  'plan-review.md',
];
const EXPECTED_AGENTS = ['fleet-scheduler.md', 'prosecutor.md', 'spec-linter.md'];
const VALID_AGENT_MODEL_TIERS = new Set(['inherit', 'pro', 'flash', 'flash_lite']);

/** Parse a leading `---` YAML frontmatter block of flat `key: value` lines. */
export function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return { fields, body: m[2] };
}

test('layout: root plugin.json is a minimal valid manifest named antigravity-booster', () => {
  const manifest = readJson('plugin.json');
  assert.equal(manifest.name, 'antigravity-booster');
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length > 0);
  assert.equal(typeof manifest.author, 'string');
  assert.equal(manifest.sidecars, undefined, 'agy does not recognise a sidecars category (spec §2.1)');
  if (manifest.agents !== undefined) {
    for (const p of manifest.agents) {
      assert.ok(!String(p).includes('.agents'), `agents entry must not point into .agents/: ${p}`);
    }
  }
});

test('layout: hooks.json registers the 6-event agb-policy-guard lifecycle suite (spec §4.1 + v2 Wave 4 D3)', () => {
  assert.deepEqual(readJson('hooks.json'), {
    'agb-policy-guard': {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: '/bin/sh bin/hook-runner.sh --timeout 9 dist/hooks/pre-tool-use.bundle.mjs',
              timeout: 15,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: '/bin/sh bin/node-launcher.sh hooks/lifecycle.mjs PostToolUse',
              timeout: 10,
            },
          ],
        },
      ],
      SessionStart: [
        {
          type: 'command',
          command: '/bin/sh bin/node-launcher.sh hooks/session-start.mjs',
          timeout: 10,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: '/bin/sh bin/node-launcher.sh hooks/lifecycle.mjs PreInvocation',
          timeout: 10,
        },
      ],
      PostInvocation: [
        {
          type: 'command',
          command: '/bin/sh bin/node-launcher.sh hooks/lifecycle.mjs PostInvocation',
          timeout: 10,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: '/bin/sh bin/node-launcher.sh hooks/lifecycle.mjs Stop',
          timeout: 10,
        },
      ],
    },
  });
});

test('layout: mcp_config.json launches the bundled MCP server via node with timeoutSeconds: -1 and background/eager tool hints', () => {
  const mcpCfg = readJson('mcp_config.json');
  assert.deepEqual(mcpCfg, {
    mcpServers: {
      agb: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/dist/mcp-server.mjs'],
        timeoutSeconds: -1,
        tools: {
          agb_run: { background: 'always' },
          agb_status: { eager: true },
          agb_doctor: { eager: true },
        },
      },
    },
  });
  const manifest = readJson('plugin.json');
  const mcpServerSrc = readFileSync(join(ROOT, 'mcp', 'server.mjs'), 'utf8');
  const registeredTools = [...mcpServerSrc.matchAll(/name:\s*['"](agb_[a-z0-9_]+)['"]/g)].map((m) => m[1]);
  assert.ok(registeredTools.length >= 15, 'must extract MCP tools from mcp/server.mjs');
  for (const [srv, srvCfg] of Object.entries(mcpCfg.mcpServers)) {
    const allTools = new Set([...Object.keys(srvCfg.tools || {}), ...registeredTools]);
    for (const tool of allTools) {
      const fullName = `mcp_${manifest.name}_${srv}_${tool}`;
      assert.ok(fullName.length <= 64, `${fullName} (${fullName.length} chars) exceeds agy 1.5.25 64-char MCP tool limit`);
      assert.match(fullName, /^[A-Za-z0-9_-]+$/, `${fullName} violates agy 1.5.25 MCP tool charset`);
    }
  }

  // Verify fake-agy plugin validate --json enforces the agy 1.5.25 64-char MCP tool name limit.
  const badDir = mkdtempSync(join(tmpdir(), 'agb-mcp-len-'));
  try {
    writeFileSync(join(badDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-booster', version: '1.0.0' }));
    writeFileSync(
      join(badDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          agb: {
            command: 'node',
            args: ['s.mjs'],
            tools: { [`agb_${'x'.repeat(50)}`]: { eager: true } },
          },
        },
      }),
    );
    const res = spawnSync(join(ROOT, 'test', 'fixtures', 'fake-agy'), ['plugin', 'validate', '--json', badDir], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.valid, false);
    assert.ok(parsed.findings.some((f) => /exceeds 64-character/.test(f.message)));
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test('layout: commands/ holds exactly the 7 agb slash commands', () => {
  const files = readdirSync(join(ROOT, 'commands')).sort();
  assert.deepEqual(files, EXPECTED_COMMANDS);
  for (const file of files) {
    const fm = parseFrontmatter(readFileSync(join(ROOT, 'commands', file), 'utf8'));
    assert.ok(fm, `${file} must start with YAML frontmatter`);
    assert.equal(fm.fields.name, file.replace(/\.md$/, ''), `${file} frontmatter name`);
    assert.ok(fm.fields.description, `${file} must declare a description`);
  }
});

test('layout: agents/ holds the 3 converted subagents with name/description/tools frontmatter (spec §4.5)', () => {
  const files = readdirSync(join(ROOT, 'agents')).sort();
  assert.deepEqual(files, EXPECTED_AGENTS);
  for (const file of files) {
    const fm = parseFrontmatter(readFileSync(join(ROOT, 'agents', file), 'utf8'));
    assert.ok(fm, `${file} must start with YAML frontmatter`);
    assert.equal(fm.fields.name, file.replace(/\.md$/, ''));
    assert.ok(fm.fields.description, `${file} must declare a description`);
    assert.ok(fm.fields.tools, `${file} must declare tools`);
    const tools = fm.fields.tools.split(',').map((t) => t.trim());
    assert.ok(tools.length > 0 && tools.every(Boolean), `${file} tools must be a comma list`);
    if (fm.fields.model !== undefined) {
      assert.ok(
        VALID_AGENT_MODEL_TIERS.has(fm.fields.model),
        `${file} frontmatter model '${fm.fields.model}' must be a valid Antigravity subagent tier (inherit|pro|flash|flash_lite), never a concrete model slug`,
      );
    }
    assert.ok(fm.body.trim().length > 0, `${file} must carry the system prompt as its body`);
  }
});

test('layout: MCP server source lives at mcp/server.mjs', () => {
  assert.ok(existsSync(join(ROOT, 'mcp', 'server.mjs')));
});

test('layout: the legacy .agents/ tree is gone (Appendix A D9, amended); .agents/ may hold only the generated skills mirror; top-level sidecars/ is the dashboard source', () => {
  // Codex and agy discover repo skills at .agents/skills/, so that one generated
  // mirror (scripts/sync-skills.mjs) is allowed. Nothing else: no second editable
  // copy of sidecars, agents or skills sources.
  const agentsDir = join(ROOT, '.agents');
  // A harness may add its own state next to it, so ban the legacy trees by name rather than pinning the listing.
  for (const legacy of ['sidecars', 'agents', 'commands', 'hooks']) {
    assert.equal(existsSync(join(agentsDir, legacy)), false, `.agents/${legacy} is a legacy D9 tree`);
  }
  assert.ok(statSync(join(ROOT, 'sidecars')).isDirectory());
});

function agyAvailable() {
  const r = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0;
}

test('layout: agy plugin validate processes skills, agents, commands, mcpServers and hooks', (t) => {
  if (!agyAvailable()) {
    t.skip('agy not on PATH; CI stays offline (spec D8)');
    return;
  }
  const r = spawnSync('agy', ['plugin', 'validate', ROOT], { encoding: 'utf8', timeout: 60_000 });
  const out = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  assert.equal(r.status, 0, out);
  for (const category of ['skills', 'agents', ' mcpServers', 'hooks']) {
    const trimmed = category.trim();
    assert.match(
      out,
      new RegExp(`${trimmed}\\s*(?::\\s*\\d+\\s+processed|\\s+\\d+)`),
      `${trimmed} not processed:\n${out}`,
    );
  }
  if (out.includes('commands')) {
    assert.match(out, /commands\s*(?::\s*\d+\s+processed|\s+\d+|: never loaded)/, `commands not processed:\n${out}`);
  }
  assert.match(out, /Validation passed/i, `Validation did not pass:\n${out}`);
});

test('layout: plugin.json has Marketplace discovery metadata, assets/logo.svg, rules/AGENTS.md, and 7 agb-* skills', () => {
  const manifest = readJson('plugin.json');
  assert.equal(manifest.displayName, 'Booster');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.logo, 'assets/logo.svg');
  assert.equal(manifest.homepage, 'https://www.agybooster.com');
  assert.equal(manifest.repository, 'https://github.com/voodootikigod/antigravity-booster');
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length === 3, 'suggestedPrompts must have 3 starter prompts');
  for (const p of manifest.suggestedPrompts) {
    assert.ok(typeof p === 'string' && p.length >= 20, `invalid suggestedPrompt: ${p}`);
  }
  const logoSvg = readFileSync(join(ROOT, 'assets', 'logo.svg'), 'utf8');
  assert.match(logoSvg, /viewBox="0 0 256 256"/);
  assert.match(logoSvg, /width="256"/);
  assert.match(logoSvg, /height="256"/);

  const rulesMd = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesMd, /antigravity-booster_agb/);
  assert.doesNotMatch(rulesMd, /mcp__agb__/);
  assert.match(rulesMd, /\/agb-run/);

  const expectedPluginSkills = [
    'adversarial-review',
    'agb',
    'agb-bootstrap',
    'agb-doctor',
    'agb-handoff',
    'agb-migrate',
    'agb-plan',
    'agb-preflight',
    'agb-review',
    'agb-run',
    'agb-shape',
    'agb-sidecar',
    'agb-status',
    'agb-sync-models',
    'agb-watch',
    'code-review',
    'implement-and-review',
    'plan-review',
  ];
  assert.deepEqual(
    readdirSync(join(ROOT, 'skills')).sort(),
    expectedPluginSkills,
    'root skills/ must hold strictly the 18 user-facing plugin skills (no internal maintainer skills)',
  );
  for (const skill of expectedPluginSkills) {
    const skillPath = join(ROOT, 'skills', skill, 'SKILL.md');
    assert.ok(existsSync(skillPath), `missing native skill ${skillPath}`);
    const content = readFileSync(skillPath, 'utf8');
    assert.match(content, new RegExp(`^---\\nname: ${skill}\\ndescription: .+\\n---`, 'm'));
  }
});

test('layout: stageMarketplacePlugin produces clean bundle + marketplace.json and passes agy plugin validate --strict with 0 warnings/notes', () => {
  const staged = stageMarketplacePlugin();
  try {
    assert.equal(existsSync(join(staged.pluginDir, 'AGENTS.md')), false, 'root AGENTS.md excluded from staged bundle');
    assert.equal(existsSync(join(staged.pluginDir, 'commands')), false, 'legacy commands/ excluded from staged bundle');
    assert.equal(existsSync(join(staged.pluginDir, 'rules', 'AGENTS.md')), true, 'rules/AGENTS.md present');
    assert.equal(existsSync(join(staged.pluginDir, 'assets', 'logo.svg')), true, 'assets/logo.svg present');
    assert.equal(existsSync(join(staged.pluginDir, 'skills', 'modernize')), false, 'maintainer-only skills excluded');
    assert.equal(existsSync(join(staged.pluginDir, 'skills', 'agb-run', 'SKILL.md')), true, 'user-facing skills included');
    assert.equal(staged.catalog.name, 'agybooster');
    assert.equal(staged.catalog.plugins.length, 2);

    const strictRes = validateStagedPluginStrict(staged.pluginDir);
    if (!strictRes.skipped) {
      assert.equal(strictRes.ok, true, JSON.stringify(strictRes));
      assert.equal(strictRes.errors, 0);
      assert.equal(strictRes.warnings, 0);
      assert.equal(strictRes.notes, 0);
    }
  } finally {
    rmSync(staged.stageRoot, { recursive: true, force: true });
  }

  // Also verify staging into a nested explicit outDir and re-staging over an existing directory
  const baseTmp = mkdtempSync(join(tmpdir(), 'agb-mp-custom-'));
  try {
    const nestedOut = join(baseTmp, 'nested', 'stage');
    const s1 = stageMarketplacePlugin({ outDir: nestedOut });
    assert.equal(s1.stageRoot, nestedOut);
    writeFileSync(join(s1.pluginDir, 'stale.txt'), 'stale');
    const s2 = stageMarketplacePlugin({ outDir: nestedOut });
    assert.equal(existsSync(join(s2.pluginDir, 'stale.txt')), false, 'previous pluginDir contents cleared on re-stage');
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('layout: committed dist/hooks/pre-tool-use.bundle.mjs matches fresh non-mutating esbuild output from hooks/pre-tool-use.mjs', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agb-hook-bundle-check-'));
  try {
    const outFile = join(tmpDir, 'pre-tool-use.bundle.mjs');
    esbuild.buildSync({
      absWorkingDir: ROOT,
      entryPoints: [join(ROOT, 'hooks', 'pre-tool-use.mjs')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: outFile,
      banner: {
        js: "import { createRequire as __agbCreateRequire } from 'node:module'; const require = __agbCreateRequire(import.meta.url);",
      },
      define: {
        __AGB_BUNDLED__: 'true',
      },
      logLevel: 'silent',
    });
    const normalizeWorktreeNodeModules = (text) =>
      text
        .replace(/^(\s*\/\/ )(?:\.\.\/)+node_modules\//gm, '$1node_modules/')
        .replace(/^(\s*")(?:\.\.\/)+node_modules\//gm, '$1node_modules/');
    const freshText = normalizeWorktreeNodeModules(readFileSync(outFile, 'utf8'));
    const committedText = normalizeWorktreeNodeModules(
      readFileSync(join(ROOT, 'dist', 'hooks', 'pre-tool-use.bundle.mjs'), 'utf8')
    );
    assert.equal(freshText, committedText, 'dist/hooks/pre-tool-use.bundle.mjs is stale; run npm run build');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('layout: hooks/lifecycle.mjs and hooks/session-start.mjs use strictly Node built-in modules (zero external/relative imports)', async () => {
  const { findExternalSpecifiers } = await import('../scripts/check-bundle-externals.mjs');
  for (const relHook of ['hooks/lifecycle.mjs', 'hooks/session-start.mjs']) {
    const absHook = join(ROOT, relHook);
    const src = readFileSync(absHook, 'utf8');
    const externals = findExternalSpecifiers(src);
    assert.deepEqual(externals, [], `${relHook} must not import external npm packages: ${externals.join(', ')}`);
    assert.equal(
      /(?:from|import|require\s*\()\s*['"]\.\.?\//.test(src),
      false,
      `${relHook} must be self-contained without relative '../' or './' imports`
    );
  }
});

test('layout: staged Marketplace bundle has zero dot-prefixed or __pycache__ paths and fake-agy enforces agy 1.5.28 plugin validate & login --status', () => {
  const fakeAgy = join(ROOT, 'test', 'fixtures', 'fake-agy');
  const staged = stageMarketplacePlugin();
  const badDir = mkdtempSync(join(tmpdir(), 'agb-dot-validate-'));
  try {
    const res = validateStagedPluginStrict(staged.pluginDir, { agyBin: fakeAgy });
    assert.equal(res.ok, true, `staged bundle failed fake-agy validate: ${JSON.stringify(res.findings)}`);
    assert.equal(res.warnings, 0);

    // Dot-prefixed file and __pycache__ dir must trigger warnings (agy >= 1.5.28)
    writeFileSync(join(badDir, 'plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
    writeFileSync(join(badDir, '.hidden-hook.sh'), '#!/bin/sh\n');
    const badRes = spawnSync(fakeAgy, ['plugin', 'validate', '--strict', '--json', badDir], { encoding: 'utf8' });
    assert.equal(badRes.status, 1);
    const parsed = JSON.parse(badRes.stdout);
    assert.ok(parsed.findings.some((f) => f.severity === 'warning' && /dot-prefixed or __pycache__/.test(f.message)));

    // agy login --status exits 0 by default and 1 when logged out (agy >= 1.5.28)
    assert.equal(spawnSync(fakeAgy, ['login', '--status'], { encoding: 'utf8' }).status, 0);
    assert.equal(
      spawnSync(fakeAgy, ['login', '--status'], { encoding: 'utf8', env: { ...process.env, FAKE_AGY_AUTH: 'logged-out' } }).status,
      1,
    );
    assert.equal(spawnSync(fakeAgy, ['logout'], { encoding: 'utf8' }).status, 0);
  } finally {
    rmSync(staged.stageRoot, { recursive: true, force: true });
    rmSync(badDir, { recursive: true, force: true });
  }
});

