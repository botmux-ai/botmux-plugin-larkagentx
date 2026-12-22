#!/usr/bin/env bun
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function assertNoSymlinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    assert.ok(!stat.isSymbolicLink(), `Symlink forbidden: ${full}`);
    if (stat.isDirectory()) assertNoSymlinks(full);
  }
}

function validateManifest(): void {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    files?: string[];
    dependencies?: Record<string, unknown>;
    scripts?: Record<string, string>;
    botmux?: Record<string, unknown>;
  };
  assert.equal(pkg.name, '@botmux-ai/plugin-larkagentx');
  assert.match(pkg.version, SEMVER_RE);
  assert.deepEqual(pkg.files, ['dist/']);
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
  assert.equal(pkg.scripts?.preinstall, undefined);
  assert.equal(pkg.scripts?.postinstall, undefined);
  assert.equal((pkg.botmux as { schemaVersion?: number }).schemaVersion, 1);
  assert.equal((pkg.botmux as { id?: string }).id, 'larkagentx');
  assert.equal((pkg.botmux as { displayName?: string }).displayName, 'LarkAgentX');
  assert.equal((pkg.botmux as { service?: { mode?: string } }).service?.mode, 'auto');
  assert.equal((pkg.botmux as { prerequisites?: boolean }).prerequisites, true);

  // bun.lock must exist and only reference the public npm registry (or omit
  // resolved URLs entirely); no internal mirrors may leak into the public repo.
  const lockPath = join(rootDir, 'bun.lock');
  assert.ok(existsSync(lockPath), 'bun.lock must be committed');
  const lockText = readFileSync(lockPath, 'utf8');
  for (const url of lockText.matchAll(/"(https?:\/\/[^"]+)"/g)) {
    assert.ok(
      url[1]!.startsWith('https://registry.npmjs.org/'),
      `bun.lock must only reference https://registry.npmjs.org/, got: ${url[1]}`,
    );
  }
  assert.ok(!/bnpm\.byted\.org|byted\.org/.test(lockText), 'bun.lock must not contain internal domains');
}

function validateDist(): void {
  for (const rel of [
    'package.json',
    'service/index.js',
    'service/runner.js',
    'server/settings.js',
    'dashboard/index.js',
    'cli/index.js',
    'cli/commands.json',
    'prerequisites/index.js',
    'prerequisites/index.mjs',
    'im-user-bridge/index.json',
    'mcp/index.json',
    'mcp/server.js',
    'python/worker.py',
    'python/bridge.py',
    'python/larkx_backend.py',
    'python/cache.py',
    'python/proto5922.py',
    'skills/larkagentx/SKILL.md',
    'botmux-build/stamp',
  ]) {
    assert.ok(statSync(join(distDir, rel)).isFile(), `Missing dist/${rel}`);
  }
  assertNoSymlinks(distDir);

  const distPkg = JSON.parse(readFileSync(join(distDir, 'package.json'), 'utf8')) as { type?: string };
  assert.equal(distPkg.type, 'module');

  // The browser dashboard bundle must stay browser-only (no node: builtins or
  // react import) and must not reference Bun-only APIs.
  const dashboard = readFileSync(join(distDir, 'dashboard/index.js'), 'utf8');
  assert.ok(!/\bfrom\s+["']react["']/.test(dashboard), 'dashboard must not import react');
  assert.ok(!/\bfrom\s+["']node:/.test(dashboard), 'dashboard browser bundle must not import node:*');
  assert.ok(!/bun:/.test(dashboard), 'dashboard browser bundle must not reference bun:*');

  // Node entries must not depend on bun-only globals/imports so they also run on Node 22.
  for (const rel of [
    'service/index.js',
    'service/runner.js',
    'server/settings.js',
    'cli/index.js',
    'mcp/server.js',
    'prerequisites/index.js',
  ]) {
    const code = readFileSync(join(distDir, rel), 'utf8');
    assert.ok(!/bun:sqlite/.test(code), `Forbidden bun:sqlite in dist/${rel}`);
  }

  assert.deepEqual(
    JSON.parse(readFileSync(join(distDir, 'im-user-bridge/index.json'), 'utf8')),
    {
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send', 'react'],
      endpoints: {
        status: '/botmux/im-user-bridge/status',
        send: '/botmux/im-user-bridge/send',
        react: '/botmux/im-user-bridge/react',
      },
    },
  );
  assert.deepEqual(JSON.parse(readFileSync(join(distDir, 'mcp/index.json'), 'utf8')), {
    transport: 'stdio',
    command: ['node', './mcp/server.js'],
  });
  const commands = JSON.parse(readFileSync(join(distDir, 'cli/commands.json'), 'utf8')) as {
    commands: Array<{ name: string }>;
  };
  assert.deepEqual(
    commands.commands.map(command => command.name),
    ['larkagentx:clear-cache', 'larkagentx:configure', 'larkagentx:status', 'larkagentx:test'],
  );
}

async function validateStandalone(): Promise<void> {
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

    const service = (await import(pathToFileURL(join(copiedDist, 'service/index.js')).href)) as {
      default: (config?: unknown) => { mode: string; port: number; pm2: { script: string } };
    };
    const definition = service.default();
    assert.equal(definition.mode, 'auto');
    assert.equal(definition.port, 18960);
    assert.equal(definition.pm2.script, './service/runner.js');
    const custom = service.default({ config: { get: (key: string) => (key === 'service.port' ? 19560 : undefined) } });
    assert.equal(custom.port, 19560);

    const runner = (await import(pathToFileURL(join(copiedDist, 'service/runner.js')).href)) as {
      startLarkAgentXService: (opts: unknown) => Promise<{
        port: number;
        close: () => Promise<void>;
      }>;
    };
    const worker = {
      async call(method: string) {
        if (method === 'status') return { authenticated: true, user: { id: '42', name: 'Validation User' } };
        if (method === 'clear_cache') return { ok: true };
        throw new Error(`Unexpected validation worker call: ${method}`);
      },
      async close() {},
    };
    const running = await runner.startLarkAgentXService({
      pluginHome,
      port: 0,
      imUserBridgeToken: 'standalone-host-token',
      worker,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}/botmux/im-user-bridge/status`, {
        headers: { Authorization: 'Bearer standalone-host-token', 'X-Botmux-Plugin-Id': 'larkagentx' },
      });
      assert.equal(response.status, 200);
      const status = (await response.json()) as { ready: boolean; features: Record<string, unknown> };
      assert.equal(status.ready, true);
      assert.deepEqual(status.features, {
        image: true,
        file: true,
        quote: true,
        react: true,
        mentions: true,
        richText: true,
        postTitle: false,
        inlineImages: false,
        emojis: false,
        endpoints: { members: '/botmux/im-user-bridge/members' },
      });
      assert.equal(
        (await fetch(`http://127.0.0.1:${running.port}/botmux/im-user-bridge/status`)).status,
        401,
      );

      // Loopback health endpoint must answer without the bridge token.
      const health = await fetch(`http://127.0.0.1:${running.port}/health`);
      assert.equal(health.status, 200);
      const healthBody = (await health.json()) as { ok: boolean; pluginId: string };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.pluginId, 'larkagentx');
    } finally {
      await running.close();
    }

    const prereq = (await import(pathToFileURL(join(copiedDist, 'prerequisites/index.mjs')).href)) as {
      checkPrerequisites: (opts: unknown) => Promise<{ ready: boolean; message: string }>;
    };
    const checked = await prereq.checkPrerequisites({ pluginHome, timeoutMs: 5_000 });
    assert.equal(checked.ready, true, checked.message);
    assert.match(checked.message, /2\.1\.0-validation/);

    const settings = (await import(pathToFileURL(join(copiedDist, 'server/settings.js')).href)) as {
      getSettings: (api: unknown) => Promise<{
        ok: boolean;
        config: { larkAgentX: { larkAgentXDir: string } };
      }>;
    };
    let memory: unknown = config;
    const api = {
      config: {
        path: join(pluginHome, 'config.json'),
        get: () => memory,
        set: () => {},
        replace: (value: unknown) => {
          memory = value;
        },
      },
    };
    const initial = await settings.getSettings(api);
    assert.equal(initial.ok, true);
    assert.equal(initial.config.larkAgentX.larkAgentXDir, fakeLarkx);
    assert.ok(!JSON.stringify(initial).toLowerCase().includes('cookie'));

    const cli = (await import(pathToFileURL(join(copiedDist, 'cli/index.js')).href)) as Record<
      string,
      unknown
    > & { default?: Record<string, unknown> };
    assert.equal(Object.keys(cli.default ?? cli).length, 4);

    const mcp = (await import(pathToFileURL(join(copiedDist, 'mcp/server.js')).href)) as {
      MCP_TOOLS?: unknown[];
    };
    assert.equal(mcp.MCP_TOOLS?.length, 11);

    // NOTE: the browser-target dashboard bundle is deliberately NOT imported in
    // this Bun process (it is a browser bundle); its runtime shape is verified
    // under Node in test/integration/packaging.test.ts.
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

validateManifest();
validateDist();
await validateStandalone();
console.log('All @botmux-ai/plugin-larkagentx build and standalone dist validations passed.');
