#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

function assertNoSymlinks(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    assert.ok(!stat.isSymbolicLink(), `Symlink forbidden: ${full}`);
    if (stat.isDirectory()) assertNoSymlinks(full);
  }
}

function validateManifest() {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@botmux-ai/plugin-larkagentx');
  assert.match(pkg.version, SEMVER_RE);
  assert.deepEqual(pkg.files, ['dist/']);
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
  assert.equal(pkg.scripts.preinstall, undefined);
  assert.equal(pkg.scripts.postinstall, undefined);
  assert.equal(pkg.botmux.schemaVersion, 1);
  assert.equal(pkg.botmux.id, 'larkagentx');
  assert.equal(pkg.botmux.displayName, 'LarkAgentX');
  assert.equal(pkg.botmux.service.mode, 'auto');
  assert.equal(pkg.botmux.prerequisites, true);
  const lock = readFileSync(join(rootDir, 'package-lock.json'), 'utf8');
  for (const match of lock.matchAll(/"resolved":\s*"([^"]+)"/g)) {
    assert.ok(match[1].startsWith('https://registry.npmjs.org/'), `Unexpected lock registry: ${match[1]}`);
  }
}

function validateDist() {
  for (const path of [
    'package.json', 'service/index.js', 'service/runner.js', 'server/settings.js',
    'dashboard/index.js', 'cli/index.js', 'cli/commands.json', 'prerequisites/index.js',
    'prerequisites/index.mjs', 'im-user-bridge/index.json', 'mcp/index.json', 'mcp/server.js',
    'python/worker.py', 'python/bridge.py', 'python/larkx_backend.py', 'python/cache.py',
    'python/proto5922.py', 'skills/larkagentx/SKILL.md', 'botmux-build/stamp',
  ]) assert.ok(statSync(join(distDir, path)).isFile(), `Missing dist/${path}`);
  assertNoSymlinks(distDir);
  const dashboard = readFileSync(join(distDir, 'dashboard/index.js'), 'utf8');
  assert.ok(!/\bfrom\s+["']react["']/.test(dashboard));
  assert.ok(!/\bfrom\s+["']node:/.test(dashboard));
  assert.deepEqual(JSON.parse(readFileSync(join(distDir, 'im-user-bridge/index.json'), 'utf8')), {
    schemaVersion: 1, platforms: ['lark'], capabilities: ['status', 'send', 'react'],
    endpoints: {
      status: '/botmux/im-user-bridge/status', send: '/botmux/im-user-bridge/send', react: '/botmux/im-user-bridge/react',
    },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(distDir, 'mcp/index.json'), 'utf8')), {
    transport: 'stdio', command: ['node', './mcp/server.js'],
  });
  const commands = JSON.parse(readFileSync(join(distDir, 'cli/commands.json'), 'utf8'));
  assert.deepEqual(commands.commands.map(command => command.name), [
    'larkagentx:clear-cache', 'larkagentx:configure', 'larkagentx:status', 'larkagentx:test',
  ]);
}

async function validateStandalone() {
  const sandbox = mkdtempSync(join(tmpdir(), 'larkagentx-dist-validation-'));
  const copiedDist = join(sandbox, 'dist');
  const pluginHome = join(sandbox, 'home');
  const fakeLarkx = join(sandbox, 'fake-larkx');
  try {
    cpSync(distDir, copiedDist, { recursive: true });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(pluginHome), { recursive: true });
    mkdirSync(join(fakeLarkx, 'larkx'), { recursive: true });
    writeFileSync(join(fakeLarkx, 'larkx', '__init__.py'), "__version__='2.1.0-validation'\n");
    const config = {
      schemaVersion: 1,
      larkAgentX: { larkAgentXDir: fakeLarkx, pythonPath: '', larkxHome: '', accountId: '' },
      service: { port: 18960 },
    };
    writeFileSync(join(pluginHome, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

    const service = await import(pathToFileURL(join(copiedDist, 'service/index.js')).href);
    const definition = service.default();
    assert.equal(definition.mode, 'auto');
    assert.equal(definition.port, 18960);
    assert.equal(definition.pm2.script, './service/runner.js');
    const custom = service.default({ config: { get: key => key === 'service.port' ? 19560 : undefined } });
    assert.equal(custom.port, 19560);

    const runner = await import(pathToFileURL(join(copiedDist, 'service/runner.js')).href);
    const worker = {
      async call(method) {
        if (method === 'status') return { authenticated: true, user: { id: '42', name: 'Validation User' } };
        if (method === 'clear_cache') return { ok: true };
        throw new Error(`Unexpected validation worker call: ${method}`);
      },
      async close() {},
    };
    const running = await runner.startLarkAgentXService({
      pluginHome, port: 0, imUserBridgeToken: 'standalone-host-token', worker,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/botmux/im-user-bridge/status`, {
        headers: { Authorization: 'Bearer standalone-host-token', 'X-Botmux-Plugin-Id': 'larkagentx' },
      });
      assert.equal(response.status, 200);
      const status = await response.json();
      assert.equal(status.ready, true);
      assert.deepEqual(status.features, {
        image: true, file: true, quote: true, react: true, mentions: true,
        richText: true, postTitle: false, inlineImages: false, emojis: false,
        endpoints: { members: '/botmux/im-user-bridge/members' },
      });
      assert.equal((await fetch(`http://127.0.0.1:${running.port}/botmux/im-user-bridge/status`)).status, 401);
    } finally { await running.close(); }

    const prereq = await import(pathToFileURL(join(copiedDist, 'prerequisites/index.mjs')).href);
    const checked = await prereq.checkPrerequisites({ pluginHome, timeoutMs: 5_000 });
    assert.equal(checked.ready, true, checked.message);
    assert.match(checked.message, /2.1.0-validation/);

    const settings = await import(pathToFileURL(join(copiedDist, 'server/settings.js')).href);
    let memory = config;
    const api = { config: {
      path: join(pluginHome, 'config.json'), get: () => memory, set: () => {}, replace: value => { memory = value; },
    } };
    const initial = await settings.getSettings(api);
    assert.equal(initial.ok, true);
    assert.equal(initial.config.larkAgentX.larkAgentXDir, fakeLarkx);
    assert.ok(!JSON.stringify(initial).toLowerCase().includes('cookie'));

    const cli = await import(pathToFileURL(join(copiedDist, 'cli/index.js')).href);
    assert.equal(Object.keys(cli.default).length, 4);
    const dashboard = await import(pathToFileURL(join(copiedDist, 'dashboard/index.js')).href);
    assert.equal(typeof dashboard.default, 'function');
    assert.equal(dashboard.management.placement, 'before-scope-controls');
    const mcp = await import(pathToFileURL(join(copiedDist, 'mcp/server.js')).href);
    assert.equal(mcp.MCP_TOOLS.length, 11);
  } finally { rmSync(sandbox, { recursive: true, force: true }); }
}

validateManifest();
validateDist();
await validateStandalone();
console.log('All @botmux-ai/plugin-larkagentx build and standalone dist validations passed.');
