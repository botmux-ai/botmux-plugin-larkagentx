import { describe, it, expect } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = resolve(import.meta.dirname, '..', '..');

const PACKAGING_TIMEOUT_MS = 180_000;

function runCmd(
  bin: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs ?? 90_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolvePromise({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

function runCmdWithStdin(
  bin: string,
  args: string[],
  input: string,
  opts: { cwd: string; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, opts.timeoutMs ?? 45_000);
    child.stdout?.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', chunk => {
      stderr += String(chunk);
    });
    child.on('error', err => {
      clearTimeout(timer);
      resolvePromise({ exitCode: 1, stdout, stderr: stderr + String(err) });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
    child.stdin?.end(input);
  });
}

function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolvePromise, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(url);
        if (res.status === 200) {
          resolvePromise();
          return;
        }
      } catch {
        // not listening yet
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for health at ${url}`));
        return;
      }
      setTimeout(tick, 150);
    };
    void tick();
  });
}

describe('Tarball packaging, zero-node_modules self-containment, and Node + Bun runtime compatibility', () => {
  it(
    'packs via npm pack, installs with --ignore-scripts into a clean temp dir, and runs standalone dist/ under both Node and Bun',
    async () => {
      const tmp = await fsp.mkdtemp(join(tmpdir(), 'larkagentx-pack-test-'));
      try {
        const packRes = await runCmd('npm', ['pack', '--ignore-scripts', '--pack-destination', tmp, '--json'], {
          cwd: rootDir,
        });
        expect(packRes.exitCode, `npm pack failed: ${packRes.stderr}`).toBe(0);
        const packInfo = JSON.parse(packRes.stdout) as Array<{ filename: string }>;
        const tgzName = packInfo[0]?.filename;
        expect(tgzName, 'npm pack must emit a tarball filename').toBeTruthy();
        if (!tgzName) throw new Error('npm pack did not emit a tarball filename');
        const tgzPath = join(tmp, tgzName);

        // Verify tarball archive contains package/package.json and complete package/dist/ layout
        const tarList = await runCmd('tar', ['-tzf', tgzPath], { cwd: tmp });
        expect(tarList.exitCode, `tar -tzf failed: ${tarList.stderr}`).toBe(0);
        const tarEntries = tarList.stdout.split(/\r?\n/).filter(Boolean);
        for (const expectedEntry of [
          'package/package.json',
          'package/dist/package.json',
          'package/dist/dashboard/index.js',
          'package/dist/server/settings.js',
          'package/dist/service/index.js',
          'package/dist/service/runner.js',
          'package/dist/cli/index.js',
          'package/dist/cli/commands.json',
          'package/dist/prerequisites/index.js',
          'package/dist/prerequisites/index.mjs',
          'package/dist/im-user-bridge/index.json',
          'package/dist/mcp/index.json',
          'package/dist/mcp/server.js',
          'package/dist/python/worker.py',
          'package/dist/python/bridge.py',
          'package/dist/skills/larkagentx/SKILL.md',
        ]) {
          expect(tarEntries.includes(expectedEntry), `Packed tarball must contain ${expectedEntry}`).toBeTruthy();
        }
        // The npm package must ship only dist/ (+ metadata), never raw src/ or caches.
        expect(tarEntries.some(entry => entry.includes('node_modules'))).toBe(false);
        expect(tarEntries.some(entry => entry.includes('__pycache__'))).toBe(false);
        expect(tarEntries.some(entry => /(?:^|\/)src\//.test(entry))).toBe(false);

        // Verify Node crypto SRI sha512 matches the Botmux release integrity contract
        const tgzBytes = await fsp.readFile(tgzPath);
        const sri = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
        expect(sri).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);

        // Install tarball cleanly with --ignore-scripts and --omit=dev
        const installDir = join(tmp, 'install-target');
        await fsp.mkdir(installDir, { recursive: true });
        await fsp.writeFile(
          join(installDir, 'package.json'),
          JSON.stringify({ name: 'tarball-consumer', private: true, version: '1.0.0' }),
        );

        const instRes = await runCmd(
          'npm',
          ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', tgzPath],
          { cwd: installDir, timeoutMs: PACKAGING_TIMEOUT_MS },
        );
        expect(instRes.exitCode, `npm install tarball failed: ${instRes.stderr}`).toBe(0);

        // Copy ONLY dist/ to an isolated directory (simulates ~/.botmux/plugins/larkagentx/dist/)
        const installedPkgDir = join(installDir, 'node_modules', '@botmux-ai', 'plugin-larkagentx');
        const isolatedDist = join(tmp, 'isolated-dist');
        await fsp.cp(join(installedPkgDir, 'dist'), isolatedDist, { recursive: true });

        // Verify zero transitive runtime dependencies were installed
        const topPkgs = await fsp.readdir(join(installDir, 'node_modules'));
        expect(topPkgs.filter(p => !p.startsWith('.')), 'Installed tarball must pull ZERO runtime dependencies').toEqual(['@botmux-ai']);

        // In-process imports run under the bun:test runner; the explicit Node probe below
        // verifies the standalone bundle also executes under Node 22+.
        const svcMod = (await import(pathToFileURL(join(isolatedDist, 'service', 'index.js')).href)) as {
          default: () => { mode: string };
        };
        expect(svcMod.default().mode).toBe('auto');

        const cliMod = (await import(pathToFileURL(join(isolatedDist, 'cli', 'index.js')).href)) as {
          default: Record<string, { run: (ctx?: unknown, api?: unknown) => Promise<string> }>;
        };
        const statusOut = await cliMod.default['larkagentx:status']!.run(
          { args: ['--json'] },
          { config: { path: join(tmp, 'fake-home', 'config.json') } },
        );
        const statusJson = JSON.parse(String(statusOut)) as { ok: boolean; bridge: unknown };
        expect(statusJson.ok).toBe(true);
        expect(statusJson.bridge).toBeTruthy();

        // Explicit Node probe: service/settings/CLI/prerequisites/dashboard all load under Node.
        const nodeCheck = await runCmd('node', ['--version'], { cwd: tmp });
        expect(nodeCheck.exitCode, 'Node 22+ must be available for the runtime probe').toBe(0);
        const nodeProbe = await runCmd(
          'node',
          [
            '--input-type=module',
            '-e',
            [
              `const svc = (await import(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))})).default();`,
              `const settings = await import(${JSON.stringify(join(isolatedDist, 'server', 'settings.js'))});`,
              `const cli = (await import(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))})).default;`,
              `const prereq = await import(${JSON.stringify(join(isolatedDist, 'prerequisites', 'index.mjs'))});`,
              `const dash = await import(${JSON.stringify(join(isolatedDist, 'dashboard', 'index.js'))});`,
              `const st = JSON.parse(await cli['larkagentx:status'].run({ args: ['--json'] }, { config: { path: ${JSON.stringify(join(tmp, 'node-home', 'config.json'))} } }));`,
              `const pr = await prereq.checkPrerequisites({ pluginHome: ${JSON.stringify(join(tmp, 'node-home'))}, timeoutMs: 5000 });`,
              `if (svc.mode !== 'auto' || typeof settings.getSettings !== 'function' || !st.ok || typeof pr.ready !== 'boolean' || typeof dash.default !== 'function' || dash.management?.placement !== 'before-scope-controls') process.exit(2);`,
              `console.log('NODE_OK');`,
            ].join(' '),
          ],
          { cwd: tmp, timeoutMs: 60_000 },
        );
        expect(nodeProbe.exitCode, `Node runtime check failed: ${nodeProbe.stderr}`).toBe(0);
        expect(nodeProbe.stdout.includes('NODE_OK')).toBeTruthy();

        // Bun 1.5 is a required runtime for this test chain (CI pins it); never
        // silently skip the Bun compatibility probe.
        const bunCheck = await runCmd('bun', ['--version'], { cwd: tmp });
        expect(bunCheck.exitCode, 'Bun 1.5 must be available for the runtime probe').toBe(0);
        const bunProbe = await runCmd(
          'bun',
          [
            '-e',
            [
              `const svc = (await import(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))})).default();`,
              `const settings = await import(${JSON.stringify(join(isolatedDist, 'server', 'settings.js'))});`,
              `const cli = (await import(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))})).default;`,
              `const st = JSON.parse(await cli['larkagentx:status'].run({ args: ['--json'] }, { config: { path: ${JSON.stringify(join(tmp, 'bun-home', 'config.json'))} } }));`,
              `if (svc.mode !== 'auto' || typeof settings.getSettings !== 'function' || !st.ok) process.exit(2);`,
              `console.log('BUN_OK');`,
            ].join(' '),
          ],
          { cwd: tmp, timeoutMs: 60_000 },
        );
        expect(bunProbe.exitCode, `Bun runtime check failed: ${bunProbe.stderr}`).toBe(0);
        expect(bunProbe.stdout.includes('BUN_OK')).toBeTruthy();

        // MCP stdio server must complete initialize + tools/list under BOTH Node and Bun.
        const mcpInit = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pack-test', version: '1.0' } },
        });
        const mcpList = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        const mcpInput = `${mcpInit}\n${mcpList}\n`;
        for (const [runtime, bin] of [
          ['node', 'node'],
          ['bun', 'bun'],
        ] as const) {
          const versionCheck = await runCmd(bin, ['--version'], { cwd: tmp });
          expect(versionCheck.exitCode, `${runtime} must be available for the MCP handshake probe`).toBe(0);
          const mcpProbe = await runCmdWithStdin(bin, [join(isolatedDist, 'mcp', 'server.js')], mcpInput, {
            cwd: tmp,
          });
          expect(mcpProbe.exitCode, `${runtime} MCP handshake failed: ${mcpProbe.stderr}`).toBe(0);
          const lines = mcpProbe.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
          const init = lines.find((m: { id?: number }) => m.id === 1);
          const list = lines.find((m: { id?: number }) => m.id === 2);
          expect(init?.result?.serverInfo?.name).toBe('@botmux-ai/plugin-larkagentx');
          expect(Array.isArray(list?.result?.tools) && list.result.tools.length === 11).toBe(true);
        }

        // Node process startup + health smoke: boot service/runner.js as a real
        // process with a throwaway plugin home, wait for /health, then SIGTERM.
        const runnerHome = join(tmp, 'runner-home');
        await fsp.mkdir(runnerHome, { recursive: true });
        const runnerProc = spawn('node', [join(isolatedDist, 'service', 'runner.js')], {
          cwd: tmp,
          env: { ...process.env, BOTMUX_PLUGIN_HOME: runnerHome, PORT: '0' },
        });
        let runnerOut = '';
        let runnerErr = '';
        runnerProc.stdout?.on('data', chunk => {
          runnerOut += String(chunk);
        });
        runnerProc.stderr?.on('data', chunk => {
          runnerErr += String(chunk);
        });
        try {
          const portMatch = await new Promise<number>((resolvePromise, reject) => {
            const deadline = Date.now() + 30_000;
            const tick = () => {
              const match = runnerOut.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
              if (match) {
                resolvePromise(Number(match[1]));
                return;
              }
              if (runnerProc.exitCode !== null) {
                reject(new Error(`runner exited early: code=${runnerProc.exitCode} stderr=${runnerErr}`));
                return;
              }
              if (Date.now() > deadline) {
                reject(new Error(`runner did not print listening line. stdout=${runnerOut} stderr=${runnerErr}`));
                return;
              }
              setTimeout(tick, 100);
            };
            tick();
          });
          await waitForHealth(`http://127.0.0.1:${portMatch}/health`, 15_000);
          const healthRes = await fetch(`http://127.0.0.1:${portMatch}/health`);
          expect(healthRes.status).toBe(200);
          const health = (await healthRes.json()) as { ok: boolean; pluginId: string };
          expect(health.ok).toBe(true);
          expect(health.pluginId).toBe('larkagentx');
        } finally {
          const exitCode = await new Promise<number | null>(resolvePromise => {
            const timer = setTimeout(() => runnerProc.kill('SIGKILL'), 10_000);
            runnerProc.on('close', code => {
              clearTimeout(timer);
              resolvePromise(code);
            });
            runnerProc.kill('SIGTERM');
          });
          // SIGTERM triggers graceful shutdown with exit code 0.
          expect(exitCode, `runner should exit 0 on SIGTERM, got ${exitCode}; stderr=${runnerErr}`).toBe(0);
        }
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    },
    PACKAGING_TIMEOUT_MS,
  );

  it('defines Bun 1.5 CI and OIDC Trusted Publishing workflows without internal registry leaks', async () => {
    const ciYml = await fsp.readFile(join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ciYml.includes('oven-sh/setup-bun@v2')).toBe(true);
    expect(ciYml.includes('bun-version: 1.5.0')).toBe(true);
    expect(ciYml.includes('bun install --frozen-lockfile')).toBe(true);
    expect(ciYml.includes('bun run test')).toBe(true);
    expect(ciYml.includes('node-version: 22')).toBe(true);

    const publishYml = await fsp.readFile(join(rootDir, '.github', 'workflows', 'publish.yml'), 'utf8');
    expect(publishYml).toMatch(/tags:\s*\n\s*-\s*['"]v\*['"]/);
    expect(publishYml).toMatch(/^permissions:\s*\{\}/m);
    expect(publishYml.includes('bun-version: 1.5.0')).toBe(true);
    expect(publishYml.includes('bun install --frozen-lockfile')).toBe(true);
    expect(publishYml.includes('npm install -g npm@^11.5.1')).toBe(true);
    expect(publishYml.includes('npm publish --access public --provenance')).toBe(true);
    expect(publishYml).toMatch(/id-token:\s*write/);
    // The OIDC-privileged publish workflow must pin the third-party Bun action
    // to a full commit SHA rather than the mutable @v2 tag.
    expect(publishYml).toMatch(/oven-sh\/setup-bun@[0-9a-f]{40}/);
    expect(publishYml).not.toContain('oven-sh/setup-bun@v2');
    expect(publishYml).not.toContain('bnpm.byted.org');
    expect(publishYml).not.toContain('byted.org');

    // Lockfile and package metadata must never reference internal mirrors.
    const lockText = await fsp.readFile(join(rootDir, 'bun.lock'), 'utf8');
    expect(lockText.includes('bnpm.byted.org')).toBe(false);
    expect(lockText.includes('byted.org')).toBe(false);
    const pkg = JSON.parse(await fsp.readFile(join(rootDir, 'package.json'), 'utf8')) as {
      publishConfig?: { registry?: string };
    };
    expect(pkg.publishConfig?.registry).toBe('https://registry.npmjs.org/');
  });
});
