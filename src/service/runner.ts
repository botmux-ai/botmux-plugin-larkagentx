import http from 'node:http';
import { createHash } from 'node:crypto';
import { watch as fsWatch, realpathSync, type FSWatcher } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ImUserBridgeMembersRequest,
  ImUserBridgeReactRequest,
  ImUserBridgeSendRequest,
  LoadedPluginSettings,
} from '../types.ts';
import {
  DEFAULT_SERVICE_PORT,
  IM_USER_BRIDGE_ENDPOINTS,
  IM_USER_BRIDGE_EXTENSION_ENDPOINTS,
  IM_USER_BRIDGE_TOKEN_ENV,
  PLUGIN_ID,
} from '../types.ts';
import {
  ensureControlToken,
  getConfigPath,
  loadPluginSettings,
  resolvePluginHome,
} from '../config/store.ts';
import { redactConfig } from '../config/schema.ts';
import { PersistentIdCache, RuntimeStateStore, makeCacheNamespaceKey } from '../state/cache.ts';
import { BridgeProtocolError, ImUserBridgeEngine, type WorkerLike } from '../bridge/engine.ts';
import {
  MAX_BRIDGE_BODY_BYTES,
  MAX_BRIDGE_MEMBERS_BODY_BYTES,
  MAX_BRIDGE_SEND_BODY_BYTES,
  MAX_CONTROL_BODY_BYTES,
  RequestBodyError,
  authorizeImUserBridgeRequest,
  authorizeLocalControlRequest,
  isAllowedLoopbackHost,
  isLoopbackRemoteAddress,
  readRawBodyBounded,
} from '../security/auth.ts';
import { readSecureFileIfExists } from '../security/fs.ts';
import { SecretRegistry, defaultSecretRegistry, formatSafeError } from '../security/redact.ts';

export interface ReloadOutcome { ok: boolean; portRestartRequired?: boolean; error?: string }

export interface RunningLarkAgentXService {
  port: number;
  controlToken: string;
  registry: SecretRegistry;
  engine: ImUserBridgeEngine;
  idCache: PersistentIdCache;
  server: http.Server;
  reload(): Promise<ReloadOutcome>;
  close(): Promise<void>;
}

export interface StartServiceOptions {
  pluginHome?: string;
  port?: number;
  registry?: SecretRegistry;
  imUserBridgeToken?: string;
  statusTimeoutMs?: number;
  statusCacheTtlMs?: number;
  configPollIntervalMs?: number;
  worker?: WorkerLike;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

async function computeSettingsFingerprint(pluginHome: string): Promise<string> {
  try {
    const buf = await readSecureFileIfExists(getConfigPath(pluginHome), {
      maxBytes: 256 * 1024,
      rejectHardlinks: false,
    });
    return createHash('sha256').update(buf ?? 'missing').digest('hex');
  } catch {
    return 'unreadable';
  }
}

function parseJsonBody(raw: Buffer): Record<string, unknown> {
  if (!raw.length) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch {
    throw new BridgeProtocolError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeProtocolError(400, 'invalid_json', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export async function startLarkAgentXService(opts: StartServiceOptions = {}): Promise<RunningLarkAgentXService> {
  const pluginHome = resolvePluginHome({ pluginHome: opts.pluginHome });
  const registry = opts.registry ?? new SecretRegistry();
  const stateStore = new RuntimeStateStore(pluginHome);
  const idCache = new PersistentIdCache(pluginHome);
  const controlToken = await ensureControlToken(pluginHome);
  registry.register(controlToken);
  let settings: LoadedPluginSettings = await loadPluginSettings(pluginHome);

  const rawEnvPort = process.env.PORT ?? process.env.BOTMUX_LARKAGENTX_PORT;
  const parsedEnvPort = rawEnvPort?.trim() ? Number(rawEnvPort) : Number.NaN;
  const desiredPort = opts.port !== undefined
    ? opts.port
    : Number.isInteger(parsedEnvPort) && parsedEnvPort >= 0 && parsedEnvPort <= 65535
      ? parsedEnvPort
      : settings.config.service.port || DEFAULT_SERVICE_PORT;
  const imUserBridgeToken = (opts.imUserBridgeToken !== undefined
    ? opts.imUserBridgeToken
    : process.env[IM_USER_BRIDGE_TOKEN_ENV])?.trim() || undefined;
  if (imUserBridgeToken) registry.register(imUserBridgeToken);
  const hostBearerTokens = [
    process.env.BOTMUX_PLUGIN_SERVICE_TOKEN,
    process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN,
    process.env.BOTMUX_SERVICE_AUTH,
  ].filter((token): token is string => Boolean(token?.trim()));
  for (const token of hostBearerTokens) registry.register(token);

  const engine = new ImUserBridgeEngine({
    settings,
    idCache,
    pluginHome,
    registry,
    statusTimeoutMs: opts.statusTimeoutMs,
    statusCacheTtlMs: opts.statusCacheTtlMs,
    worker: opts.worker,
  });
  const startedAtMs = Date.now();
  let boundPort = desiredPort;
  let inFlightRequests = 0;
  let lastFingerprint = await computeSettingsFingerprint(pluginHome);
  let reloadPromise: Promise<ReloadOutcome> | null = null;

  const reload = async (): Promise<ReloadOutcome> => {
    if (reloadPromise) return reloadPromise;
    reloadPromise = (async () => {
      try {
        const nextFingerprint = await computeSettingsFingerprint(pluginHome);
        const nextSettings = await loadPluginSettings(pluginHome);
        await engine.updateSettings(nextSettings);
        settings = nextSettings;
        lastFingerprint = nextFingerprint;
        return { ok: true, portRestartRequired: settings.config.service.port !== boundPort };
      } catch (error) {
        return { ok: false, error: formatSafeError(error, registry) };
      } finally { reloadPromise = null; }
    })();
    return reloadPromise;
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let parsedUrl: URL;
    try { parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`); } catch {
      sendJson(res, 400, { ok: false, code: 'invalid_url', message: 'Invalid request URL' });
      return;
    }
    const pathname = parsedUrl.pathname;

    if (method === 'GET' && (pathname === '/' || pathname === '/health')) {
      if (!isLoopbackRemoteAddress(req.socket.remoteAddress) || req.headers.origin || !isAllowedLoopbackHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Loopback health access only' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        pluginId: PLUGIN_ID,
        configured: Boolean(settings.config.larkAgentX.larkAgentXDir),
        port: boundPort,
        configuredPort: settings.config.service.port,
        portRestartRequired: settings.config.service.port !== boundPort,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      });
      return;
    }

    if (pathname.startsWith('/botmux/im-user-bridge/')) {
      const auth = authorizeImUserBridgeRequest({ req, boundPort, expectedToken: imUserBridgeToken, expectedPluginId: PLUGIN_ID });
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, code: auth.code, message: auth.message });
        return;
      }
      if (pathname === IM_USER_BRIDGE_ENDPOINTS.status) {
        if (method !== 'GET') { sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use GET' }); return; }
        const platform = parsedUrl.searchParams.get('platform')?.trim();
        if (platform && platform !== 'lark') {
          sendJson(res, 400, { ok: false, code: 'unsupported_platform', message: 'Only platform "lark" is supported.' });
          return;
        }
        const bypassCache = parsedUrl.searchParams.get('fresh') === '1' || parsedUrl.searchParams.get('bypassCache') === '1';
        sendJson(res, 200, await engine.getStatus({ bypassCache }));
        return;
      }
      if (pathname === IM_USER_BRIDGE_ENDPOINTS.send) {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST' }); return; }
        const raw = await readRawBodyBounded(req, { maxBytes: MAX_BRIDGE_SEND_BODY_BYTES, timeoutMs: 40_000 });
        sendJson(res, 200, await engine.send(parseJsonBody(raw) as unknown as ImUserBridgeSendRequest));
        return;
      }
      if (pathname === IM_USER_BRIDGE_ENDPOINTS.react) {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST' }); return; }
        const raw = await readRawBodyBounded(req, { maxBytes: MAX_BRIDGE_BODY_BYTES, timeoutMs: 10_000 });
        sendJson(res, 200, await engine.react(parseJsonBody(raw) as unknown as ImUserBridgeReactRequest));
        return;
      }
      if (pathname === IM_USER_BRIDGE_EXTENSION_ENDPOINTS.members) {
        if (method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Use POST' }); return; }
        const raw = await readRawBodyBounded(req, { maxBytes: MAX_BRIDGE_MEMBERS_BODY_BYTES, timeoutMs: 10_000 });
        sendJson(res, 200, await engine.getMembers(parseJsonBody(raw) as unknown as ImUserBridgeMembersRequest));
        return;
      }
      sendJson(res, 404, { ok: false, code: 'not_found', message: 'Unknown bridge endpoint' });
      return;
    }

    if (pathname.startsWith('/api/')) {
      const auth = authorizeLocalControlRequest({ req, boundPort, controlToken, hostBearerTokens });
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.code, message: auth.message });
        return;
      }
      if (method === 'GET' && pathname === '/api/status') {
        const cfg = settings.config.larkAgentX;
        const namespace = makeCacheNamespaceKey(`${cfg.larkAgentXDir}|${cfg.larkxHome}`, cfg.accountId || 'default');
        const [bridge, cacheStats] = await Promise.all([
          engine.getStatus({ bypassCache: parsedUrl.searchParams.get('fresh') === '1' }),
          idCache.getStats(namespace),
        ]);
        sendJson(res, 200, {
          ok: true,
          pluginId: PLUGIN_ID,
          port: boundPort,
          configuredPort: settings.config.service.port,
          portRestartRequired: settings.config.service.port !== boundPort,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
          config: redactConfig(settings.config),
          bridge,
          cacheStats,
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/test-connection') {
        await readRawBodyBounded(req, { maxBytes: MAX_CONTROL_BODY_BYTES, timeoutMs: 5_000 });
        const bridge = await engine.getStatus({ bypassCache: true });
        sendJson(res, 200, { ok: bridge.ready, bridge });
        return;
      }
      if (method === 'POST' && pathname === '/api/reload') {
        await readRawBodyBounded(req, { maxBytes: MAX_CONTROL_BODY_BYTES, timeoutMs: 5_000 });
        const result = await reload();
        sendJson(res, result.ok ? 200 : 500, result);
        return;
      }
      if (method === 'POST' && pathname === '/api/clear-cache') {
        await readRawBodyBounded(req, { maxBytes: MAX_CONTROL_BODY_BYTES, timeoutMs: 5_000 });
        await engine.clearCache();
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    sendJson(res, 404, { ok: false, code: 'not_found', message: 'Not found' });
  };

  const server = http.createServer(async (req, res) => {
    if (inFlightRequests >= 32) {
      sendJson(res, 503, { ok: false, code: 'server_busy', message: 'Too many concurrent requests' });
      return;
    }
    inFlightRequests++;
    try { await handleRequest(req, res); } catch (error) {
      if (error instanceof BridgeProtocolError) sendJson(res, error.status, error.toResponse());
      else if (error instanceof RequestBodyError) sendJson(res, error.status, {
        ok: false,
        code: error.status === 413 ? 'payload_too_large' : error.status === 408 ? 'request_timeout' : 'bad_request',
        message: error.message,
      });
      else sendJson(res, 500, { ok: false, code: 'internal_error', message: formatSafeError(error, registry) });
    } finally { inFlightRequests--; }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 50_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxConnections = 64;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(desiredPort, '127.0.0.1', () => {
      server.off('error', rejectPromise);
      const address = server.address();
      if (address && typeof address === 'object') boundPort = address.port;
      resolvePromise();
    });
  });
  await stateStore.update(state => {
    state.service.boundPort = boundPort;
    state.service.pid = process.pid;
    state.service.startedAt = new Date(startedAtMs).toISOString();
    state.service.lastHeartbeatAt = new Date().toISOString();
  });

  const checkReload = async () => {
    try {
      if (await computeSettingsFingerprint(pluginHome) !== lastFingerprint) await reload();
    } catch { /* polling must never crash the service */ }
  };
  const watchers: FSWatcher[] = [];
  try {
    const watcher = fsWatch(pluginHome, (_event, filename) => {
      if (!filename || filename === 'config.json') void checkReload();
    });
    watcher.unref?.();
    watchers.push(watcher);
  } catch { /* polling fallback */ }
  const pollInterval = setInterval(() => { void checkReload(); }, opts.configPollIntervalMs ?? 5_000);
  pollInterval.unref?.();

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(pollInterval);
    for (const watcher of watchers) { try { watcher.close(); } catch { /* noop */ } }
    await new Promise<void>(resolvePromise => {
      server.close(() => resolvePromise());
      server.closeIdleConnections?.();
    });
    await engine.close();
    await stateStore.update(state => {
      if (state.service.pid === process.pid) {
        delete state.service.boundPort;
        delete state.service.pid;
      }
    }).catch(() => {});
  };
  return { port: boundPort, controlToken, registry, engine, idCache, server, reload, close };
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolvePath(process.argv[1])); } catch {
    return resolvePath(fileURLToPath(import.meta.url)) === resolvePath(process.argv[1]);
  }
}

if (isExecutedDirectly()) {
  let handle: RunningLarkAgentXService | null = null;
  let shuttingDown = false;
  const sharedRegistry = defaultSecretRegistry;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { if (handle) await handle.close(); } catch (error) {
      process.stderr.write(`[plugin-larkagentx] Error during ${signal} shutdown: ${formatSafeError(error, handle?.registry ?? sharedRegistry)}\n`);
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  startLarkAgentXService({ registry: sharedRegistry }).then(running => {
    handle = running;
    process.stdout.write(`[plugin-larkagentx] listening on http://127.0.0.1:${running.port}\n`);
  }).catch(error => {
    process.stderr.write(`[plugin-larkagentx] fatal startup error: ${formatSafeError(error, sharedRegistry)}\n`);
    process.exit(1);
  });
}
