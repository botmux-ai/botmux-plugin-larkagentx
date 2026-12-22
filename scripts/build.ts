#!/usr/bin/env bun
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertNoSymlinks,
  swapDistAtomically,
  writeStagingStamp,
} from './dist-swap.ts';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');

function copyTreeNoSymlinks(src: string, dst: string): void {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink in source tree: ${src}`);
  }
  if (st.isFile()) {
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { preserveTimestamps: true });
    return;
  }
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src)) {
    copyTreeNoSymlinks(join(src, entry), join(dst, entry));
  }
}

function copyPythonSources(src: string, dst: string): void {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink in Python source tree: ${src}`);
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src)) {
    if (entry === '__pycache__') continue;
    const full = join(src, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`Refusing symlink in Python source tree: ${full}`);
    if (stat.isDirectory()) copyPythonSources(full, join(dst, entry));
    else if (stat.isFile() && entry.endsWith('.py')) cpSync(full, join(dst, entry), { preserveTimestamps: true });
  }
}

async function bundle(entry: string, outfile: string, target: 'node' | 'browser'): Promise<void> {
  const result = await Bun.build({
    entrypoints: [entry],
    target,
    format: 'esm',
  });
  if (!result.success) {
    const logs = result.logs.map(log => `${log.level}: ${log.message}`).join('\n');
    throw new Error(`Bun.build failed for ${entry}\n${logs}`);
  }
  const output = result.outputs[0];
  if (!output) {
    throw new Error(`Bun.build produced no output for ${entry}`);
  }
  mkdirSync(dirname(outfile), { recursive: true });
  // BuildArtifact extends Blob in Bun 1.5 — write the artifact directly.
  await Bun.write(outfile, output);
}

// Node-compatible entries are explicitly target:'node' so the emitted bundle
// runs identically under Node 22+ (the host runtime) and Bun 1.5.
const bundleNode = (entry: string, outfile: string): Promise<void> =>
  bundle(entry, outfile, 'node');

const bundleBrowser = (entry: string, outfile: string): Promise<void> =>
  bundle(entry, outfile, 'browser');

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function main(): Promise<void> {
  // Private 0700 staging tree on the same filesystem as dist (atomic renames).
  const stagingDir = mkdtempSync(join(rootDir, '.dist-next-'));

  try {
    // 1. Emit dist/package.json so standalone installed dist/ always resolves ESM
    writeJson(join(stagingDir, 'package.json'), {
      private: true,
      type: 'module',
    });

    // 2. Bundle all Node + Browser runtime entrypoints into self-contained ESM
    await Promise.all([
      bundleNode(
        join(rootDir, 'src', 'service', 'index.ts'),
        join(stagingDir, 'service', 'index.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'service', 'runner.ts'),
        join(stagingDir, 'service', 'runner.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'server', 'settings.ts'),
        join(stagingDir, 'server', 'settings.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'cli', 'index.ts'),
        join(stagingDir, 'cli', 'index.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'prerequisites', 'index.ts'),
        join(stagingDir, 'prerequisites', 'index.js'),
      ),
      bundleNode(
        join(rootDir, 'src', 'prerequisites', 'index.ts'),
        join(stagingDir, 'prerequisites', 'index.mjs'),
      ),
      bundleNode(
        join(rootDir, 'src', 'mcp', 'server.ts'),
        join(stagingDir, 'mcp', 'server.js'),
      ),
      bundleBrowser(
        join(rootDir, 'src', 'dashboard', 'index.ts'),
        join(stagingDir, 'dashboard', 'index.js'),
      ),
    ]);

    // 3. Emit dist/im-user-bridge/index.json (exact Botmux imUserBridge v1 protocol)
    writeJson(join(stagingDir, 'im-user-bridge', 'index.json'), {
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send', 'react'],
      endpoints: {
        status: '/botmux/im-user-bridge/status',
        send: '/botmux/im-user-bridge/send',
        react: '/botmux/im-user-bridge/react',
      },
    });

    // 4. Emit dist/mcp/index.json
    writeJson(join(stagingDir, 'mcp', 'index.json'), {
      transport: 'stdio',
      command: ['node', './mcp/server.js'],
    });

    // 5. Copy skills/ and the plugin-owned Python worker sources.
    copyTreeNoSymlinks(join(rootDir, 'skills'), join(stagingDir, 'skills'));
    copyPythonSources(join(rootDir, 'src', 'python'), join(stagingDir, 'python'));

    // 6. Generate dist/cli/commands.json from compiled CLI bundle
    const cliEntry = join(stagingDir, 'cli', 'index.js');
    const cliMod = await import(pathToFileURL(cliEntry).href);
    const cliMap: Record<string, unknown> = (cliMod.default ?? cliMod) as Record<string, unknown>;
    const commands = Object.entries(cliMap)
      .map(([name, handler]) => ({
        name,
        ...(typeof handler === 'object' && handler && typeof (handler as { description?: unknown }).description === 'string'
          ? { description: (handler as { description: string }).description }
          : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    writeJson(join(stagingDir, 'cli', 'commands.json'), {
      schemaVersion: 1,
      commands,
    });

    // 7. Verify zero symlinks in staging, then create the fresh commit stamp
    //    INSIDE staging and swap the whole tree in atomically. The stamp is the
    //    last entry moved into dist, so the supervisor reloads once cleanly.
    assertNoSymlinks(stagingDir);
    writeStagingStamp(stagingDir);
    swapDistAtomically(stagingDir, distDir, rootDir);

    console.log(
      `Built @botmux-ai/plugin-larkagentx into dist/ (${commands.length} CLI commands, imUserBridge v1 + MCP + Skill + Python worker + prerequisites, atomic stamp updated).`,
    );
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

await main();
