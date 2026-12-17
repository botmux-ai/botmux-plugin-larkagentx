import { dirname } from 'node:path';
import type { PluginConfigPatch } from '../types.ts';
import { applyConfigPatch, redactConfig } from '../config/schema.ts';
import { loadPluginSettings, resolvePluginHome, savePluginSettings } from '../config/store.ts';
import { PersistentIdCache, RuntimeStateStore, makeCacheNamespaceKey } from '../state/cache.ts';
import { ImUserBridgeEngine } from '../bridge/engine.ts';
import { callLocalControl } from '../larkagentx/local-control.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';

export interface CliConfigApi { path?: string; get?<T = unknown>(key?: string): T | undefined }
export interface CliApi { runtime?: string; logger?: Console; config?: CliConfigApi }
export interface CliContext { args?: string[]; api?: CliApi }

function parseFlags(args: string[]): { flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {};
  const booleans = new Set(['json', 'clear-account', 'clear-python', 'clear-home']);
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (!token.startsWith('--')) continue;
    const equal = token.indexOf('=');
    if (equal >= 0) { flags[token.slice(2, equal)] = token.slice(equal + 1); continue; }
    const name = token.slice(2);
    const next = args[index + 1];
    if (!booleans.has(name) && next !== undefined && !next.startsWith('--')) { flags[name] = next; index++; } else flags[name] = true;
  }
  return { flags };
}

function home(ctx?: CliContext, api?: CliApi): string {
  const path = api?.config?.path ?? ctx?.api?.config?.path;
  return path ? dirname(path) : resolvePluginHome();
}

function namespace(settings: Awaited<ReturnType<typeof loadPluginSettings>>): string {
  const cfg = settings.config.larkAgentX;
  return makeCacheNamespaceKey(`${cfg.larkAgentXDir}|${cfg.larkxHome}`, cfg.accountId || 'default');
}

async function reload(pluginHome: string, port: number): Promise<boolean> {
  try {
    const response = await callLocalControl({ pluginHome, port, path: '/api/reload', method: 'POST', timeoutMs: 1_500 });
    return response.status >= 200 && response.status < 300;
  } catch { return false; }
}

function failure(command: string, error: unknown, asJson: boolean): number {
  const safe = formatSafeError(error);
  if (asJson) console.log(JSON.stringify({ ok: false, error: safe }, null, 2)); else console.error(`${command} failed: ${safe}`);
  return 1;
}

const commands = {
  'larkagentx:status': {
    description: 'Show LarkAgentX paths, account, service state, authenticated user and cache counts [--json].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const asJson = parseFlags(ctx?.args ?? []).flags.json === true;
      const registry = new SecretRegistry();
      try {
        const pluginHome = home(ctx, api);
        const settings = await loadPluginSettings(pluginHome);
        const idCache = new PersistentIdCache(pluginHome);
        const state = await new RuntimeStateStore(pluginHome).load();
        const engine = new ImUserBridgeEngine({ settings, idCache, pluginHome, registry, statusTimeoutMs: 2_500 });
        let bridge;
        try { bridge = await engine.getStatus({ bypassCache: true }); } finally { await engine.close(); }
        const cacheStats = await idCache.getStats(namespace(settings));
        const output = {
          ok: true, config: redactConfig(settings.config),
          service: { boundPort: state.service.boundPort ?? null, configuredPort: settings.config.service.port, pid: state.service.pid ?? null },
          bridge, cacheStats,
        };
        if (asJson) return JSON.stringify(output, null, 2);
        const cfg = settings.config.larkAgentX;
        return [
          '@botmux-ai/plugin-larkagentx status',
          `  LarkAgentX: ${cfg.larkAgentXDir}`,
          `  Python: ${cfg.pythonPath || '(auto)'}`,
          `  LARKX_HOME: ${cfg.larkxHome || '(default ~/.larkx)'}`,
          `  Account: ${cfg.accountId || 'default'}`,
          `  Ready: ${bridge.ready} (${bridge.reason ?? 'authenticated'})`,
          ...(bridge.user ? [`  User: ${bridge.user.name} (${bridge.user.id})`] : []),
          `  Cache: ${cacheStats.chats} chats / ${cacheStats.messages} messages`,
        ].join('\n');
      } catch (error) { return failure('larkagentx:status', error, asJson); }
    },
  },
  'larkagentx:test': {
    description: 'Validate the configured larkx session and display its online user [--json].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const asJson = parseFlags(ctx?.args ?? []).flags.json === true;
      try {
        const pluginHome = home(ctx, api);
        const settings = await loadPluginSettings(pluginHome);
        const engine = new ImUserBridgeEngine({ settings, idCache: new PersistentIdCache(pluginHome), pluginHome, statusTimeoutMs: 2_500 });
        let status;
        try { status = await engine.getStatus({ bypassCache: true }); } finally { await engine.close(); }
        if (asJson) { console.log(JSON.stringify(status, null, 2)); return status.ready ? 0 : 1; }
        if (!status.ready) { console.error(`LarkAgentX connection FAILED (${status.reason}): ${status.detail}`); return 1; }
        return `LarkAgentX connection OK: ${status.user?.name} (${status.user?.id})`;
      } catch (error) { return failure('larkagentx:test', error, asJson); }
    },
  },
  'larkagentx:configure': {
    description: 'Configure paths/account/port [--larkagentx-dir PATH] [--python-path PATH] [--larkx-home PATH] [--account ID] [--port PORT].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const { flags } = parseFlags(ctx?.args ?? []);
      const asJson = flags.json === true;
      try {
        const pluginHome = home(ctx, api);
        const current = await loadPluginSettings(pluginHome);
        const section: NonNullable<PluginConfigPatch['larkAgentX']> = {};
        if (typeof flags['larkagentx-dir'] === 'string') section.larkAgentXDir = flags['larkagentx-dir'];
        if (flags['clear-python'] === true) section.pythonPath = ''; else if (typeof flags['python-path'] === 'string') section.pythonPath = flags['python-path'];
        if (flags['clear-home'] === true) section.larkxHome = ''; else if (typeof flags['larkx-home'] === 'string') section.larkxHome = flags['larkx-home'];
        if (flags['clear-account'] === true) section.accountId = null; else if (typeof flags.account === 'string') section.accountId = flags.account;
        const patch: PluginConfigPatch = { larkAgentX: section };
        if (typeof flags.port === 'string') patch.service = { port: flags.port };
        const applied = applyConfigPatch(current.config, patch).config;
        await savePluginSettings(pluginHome, applied);
        const state = await new RuntimeStateStore(pluginHome).load();
        const reloaded = await reload(pluginHome, state.service.boundPort ?? applied.service.port);
        if (asJson) return JSON.stringify({ ok: true, reloaded, config: redactConfig(applied) }, null, 2);
        return [
          'Saved LarkAgentX configuration (0600):',
          `  LarkAgentX: ${applied.larkAgentX.larkAgentXDir}`,
          `  Python: ${applied.larkAgentX.pythonPath || '(auto)'}`,
          `  LARKX_HOME: ${applied.larkAgentX.larkxHome || '(default)'}`,
          `  Account: ${applied.larkAgentX.accountId || 'default'}`,
          `  Port: ${applied.service.port}`,
          `  Service reloaded: ${reloaded}`,
        ].join('\n');
      } catch (error) { return failure('larkagentx:configure', error, asJson); }
    },
  },
  'larkagentx:clear-cache': {
    description: 'Clear plugin-owned JSON and SQLite chat/message/idempotency caches [--json].',
    async run(ctx?: CliContext, api?: CliApi): Promise<string | number> {
      const asJson = parseFlags(ctx?.args ?? []).flags.json === true;
      try {
        const pluginHome = home(ctx, api);
        const settings = await loadPluginSettings(pluginHome);
        const idCache = new PersistentIdCache(pluginHome);
        const engine = new ImUserBridgeEngine({ settings, idCache, pluginHome });
        try { await engine.clearCache(); } finally { await engine.close(); }
        return asJson ? JSON.stringify({ ok: true }, null, 2) : 'Cleared LarkAgentX plugin caches.';
      } catch (error) { return failure('larkagentx:clear-cache', error, asJson); }
    },
  },
};

export default commands;
