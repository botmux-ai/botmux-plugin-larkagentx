import { dirname } from 'node:path';
import type {
  ImUserBridgeStatusResponse,
  PluginConfig,
  PluginConfigPatch,
  RedactedPluginConfig,
} from '../types.ts';
import {
  applyConfigPatch,
  createDefaultConfig,
  normalizeAndValidateConfig,
  redactConfig,
} from '../config/schema.ts';
import { resolvePluginHome } from '../config/store.ts';
import {
  PersistentIdCache,
  RuntimeStateStore,
  createEmptyServiceState,
  makeCacheNamespaceKey,
} from '../state/cache.ts';
import { ImUserBridgeEngine } from '../bridge/engine.ts';
import { callLocalControl } from '../larkagentx/local-control.ts';
import { readSecureFileIfExists } from '../security/fs.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';

export interface PluginConfigApi {
  path: string;
  get<T = unknown>(key?: string): T | undefined;
  set(key: string, value: unknown): void;
  replace(value: Record<string, unknown>): void;
}
export interface SettingsApi { config: PluginConfigApi }

async function loadExistingConfigStrict(api: SettingsApi): Promise<PluginConfig> {
  const rawFromApi = api.config.get();
  if (rawFromApi !== undefined) {
    if (!rawFromApi || typeof rawFromApi !== 'object' || Array.isArray(rawFromApi)) throw new Error('Existing configuration must be an object');
    if (Object.keys(rawFromApi as Record<string, unknown>).length) return normalizeAndValidateConfig(rawFromApi);
  }
  const buffer = await readSecureFileIfExists(api.config.path, { maxBytes: 256 * 1024, rejectHardlinks: false });
  if (buffer) return normalizeAndValidateConfig(JSON.parse(buffer.toString('utf8')) as unknown);
  return createDefaultConfig();
}

function candidatePorts(bound: number | undefined, configured: number): number[] {
  const env = process.env.BOTMUX_LARKAGENTX_PORT?.trim();
  const values = [bound, configured, env ? Number(env) : undefined];
  return [...new Set(values.filter((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535))];
}

function namespace(config: PluginConfig): string {
  const cfg = config.larkAgentX;
  return makeCacheNamespaceKey(`${cfg.larkAgentXDir}|${cfg.larkxHome}`, cfg.accountId || 'default');
}

export async function getSettings(api: SettingsApi): Promise<{
  ok: boolean;
  error?: string;
  configCorrupt?: boolean;
  config: RedactedPluginConfig;
  service: { online: boolean; port: number; configuredPort: number; portRestartRequired: boolean; uptimeSec?: number };
  bridge: ImUserBridgeStatusResponse | null;
  cacheStats: { chats: number; messages: number };
}> {
  const pluginHome = api.config.path ? dirname(api.config.path) : resolvePluginHome();
  const registry = new SecretRegistry();
  let config: PluginConfig;
  let configError: string | undefined;
  try { config = await loadExistingConfigStrict(api); } catch (error) {
    config = createDefaultConfig();
    configError = formatSafeError(error, registry);
  }
  const idCache = new PersistentIdCache(pluginHome);
  const stateStore = new RuntimeStateStore(pluginHome);
  const [state, cacheStats] = await Promise.all([
    stateStore.load().catch(() => createEmptyServiceState()),
    idCache.getStats(namespace(config)).catch(() => ({ chats: 0, messages: 0 })),
  ]);
  let live: Record<string, unknown> | null = null;
  for (const port of candidatePorts(state.service.boundPort, config.service.port)) {
    try {
      const response = await callLocalControl({ pluginHome, port, path: '/api/status', method: 'GET', timeoutMs: 2_500 });
      if (response.status >= 200 && response.status < 300 && response.json) { live = response.json; break; }
    } catch { /* try the next known port */ }
  }
  let bridge = live?.bridge && typeof live.bridge === 'object' ? live.bridge as ImUserBridgeStatusResponse : null;
  if (!bridge && !configError) {
    const engine = new ImUserBridgeEngine({ settings: { config }, idCache, pluginHome, registry, statusTimeoutMs: 2_500 });
    try { bridge = await engine.getStatus({ bypassCache: true }); } finally { await engine.close(); }
  }
  const effectivePort = typeof live?.port === 'number' ? live.port : config.service.port;
  return {
    ok: !configError,
    ...(configError ? { error: configError, configCorrupt: true } : {}),
    config: redactConfig(config),
    service: {
      online: Boolean(live), port: effectivePort, configuredPort: config.service.port,
      portRestartRequired: Boolean(live?.portRestartRequired ?? (live && effectivePort !== config.service.port)),
      ...(typeof live?.uptimeSec === 'number' ? { uptimeSec: live.uptimeSec } : {}),
    },
    bridge,
    cacheStats: live?.cacheStats && typeof live.cacheStats === 'object'
      ? live.cacheStats as { chats: number; messages: number }
      : cacheStats,
  };
}

export async function saveSettings(api: SettingsApi, value: unknown): Promise<Record<string, unknown>> {
  const pluginHome = api.config.path ? dirname(api.config.path) : resolvePluginHome();
  const registry = new SecretRegistry();
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'Expected a settings object.' };
    const payload = value as Record<string, unknown>;
    const action = typeof payload.action === 'string' ? payload.action : 'saveConfig';
    const current = await loadExistingConfigStrict(api);
    const state = await new RuntimeStateStore(pluginHome).load().catch(() => createEmptyServiceState());
    const ports = candidatePorts(state.service.boundPort, current.service.port);
    const idCache = new PersistentIdCache(pluginHome);

    if (action === 'clearCache') {
      let clearedRemotely = false;
      for (const port of ports) {
        try {
          const response = await callLocalControl({ pluginHome, port, path: '/api/clear-cache', method: 'POST', timeoutMs: 3_000 });
          if (response.status >= 200 && response.status < 300) { clearedRemotely = true; break; }
        } catch { /* use in-process fallback */ }
      }
      if (!clearedRemotely) {
        const engine = new ImUserBridgeEngine({ settings: { config: current }, idCache, pluginHome, registry });
        try { await engine.clearCache(); } finally { await engine.close(); }
      }
      return { ok: true };
    }

    if (action === 'testConnection') {
      let effective = current;
      if (payload.patch !== undefined) {
        if (!payload.patch || typeof payload.patch !== 'object' || Array.isArray(payload.patch)) return { ok: false, error: 'patch must be an object.' };
        effective = applyConfigPatch(current, payload.patch as PluginConfigPatch).config;
      }
      if (payload.patch === undefined) {
        for (const port of ports) {
          try {
            const response = await callLocalControl({ pluginHome, port, path: '/api/test-connection', method: 'POST', timeoutMs: 5_000 });
            if (response.json) return response.json;
          } catch { /* direct fallback */ }
        }
      }
      const engine = new ImUserBridgeEngine({ settings: { config: effective }, idCache, pluginHome, registry, statusTimeoutMs: 2_500 });
      try {
        const bridge = await engine.getStatus({ bypassCache: true });
        return { ok: bridge.ready, bridge };
      } finally { await engine.close(); }
    }

    if (action !== 'saveConfig') return { ok: false, error: `Unsupported settings action: ${action}` };
    const rawPatch = payload.patch === undefined ? payload : payload.patch;
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return { ok: false, error: 'patch must be an object.' };
    const applied = applyConfigPatch(current, rawPatch as PluginConfigPatch).config;
    api.config.replace(applied as unknown as Record<string, unknown>);
    let reloaded = false;
    for (const port of ports) {
      try {
        const response = await callLocalControl({ pluginHome, port, path: '/api/reload', method: 'POST', timeoutMs: 2_000 });
        if (response.status >= 200 && response.status < 300) { reloaded = true; break; }
      } catch { /* service may be offline */ }
    }
    return {
      ok: true, reloaded,
      portRestartRequired: Boolean(state.service.boundPort && state.service.boundPort !== applied.service.port),
      config: redactConfig(applied),
    };
  } catch (error) {
    return { ok: false, error: formatSafeError(error, registry) };
  }
}
