import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('self-contained npm tarball', () => {
  it('packs only dist plus metadata and loads after isolated installation', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'larkagentx-pack-'));
    try {
      const packOutput = execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', sandbox], {
        cwd: root, encoding: 'utf8', env: { ...process.env, npm_config_ignore_scripts: 'true' },
      });
      const tarball = join(sandbox, packOutput.trim().split('\n').at(-1)!);
      const entries = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).trim().split('\n');
      assert.ok(entries.includes('package/dist/python/worker.py'));
      assert.ok(entries.includes('package/dist/python/proto5922.py'));
      assert.ok(entries.includes('package/dist/skills/larkagentx/SKILL.md'));
      assert.ok(!entries.some(entry => entry.includes('node_modules') || entry.includes('__pycache__')));
      assert.ok(!entries.some(entry => /(?:^|\/)src\//.test(entry)));

      const installHome = join(sandbox, 'install');
      mkdirSync(installHome);
      execFileSync('npm', ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', tarball], {
        cwd: installHome, encoding: 'utf8', env: { ...process.env, npm_config_ignore_scripts: 'true' },
      });
      const installedDist = join(installHome, 'node_modules', '@botmux-ai', 'plugin-larkagentx', 'dist');
      const mcp = await import(pathToFileURL(join(installedDist, 'mcp/server.js')).href);
      assert.equal(mcp.MCP_TOOLS.length, 11);
      const service = await import(pathToFileURL(join(installedDist, 'service/index.js')).href);
      assert.equal(service.default().port, 18960);
      const bridge = JSON.parse(readFileSync(join(installedDist, 'im-user-bridge/index.json'), 'utf8'));
      assert.equal(bridge.schemaVersion, 1);
    } finally { rmSync(sandbox, { recursive: true, force: true }); }
  });
});
