import { createHash, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

export const MAX_BRIDGE_BODY_BYTES = 256 * 1024; // 256 KiB for text-only bridge routes
export const MAX_BRIDGE_MEMBERS_BODY_BYTES = 16 * 1024; // 16 KiB for read-only member autocomplete
export const MAX_BRIDGE_SEND_BODY_BYTES = 38 * 1024 * 1024; // 25 MiB decoded + base64/JSON overhead
export const MAX_CONTROL_BODY_BYTES = 64 * 1024; // 64 KiB

export class RequestBodyError extends Error {
  readonly status: 400 | 408 | 413;

  constructor(status: 400 | 408 | 413, message: string) {
    super(message);
    this.name = 'RequestBodyError';
    this.status = status;
  }
}

export function singleHeader(
  headers: http.IncomingHttpHeaders,
  name: string,
): string | null {
  const val = headers[name.toLowerCase()];
  if (typeof val !== 'string') return null;
  return val.trim();
}

export function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::ffff:127.0.0.1' || addr === '::1';
}

export function isAllowedLoopbackHost(
  hostHeader: string | undefined,
  boundPort: number,
): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${boundPort}` ||
    normalized === `localhost:${boundPort}` ||
    normalized === `[::1]:${boundPort}`
  );
}

/**
 * Constant-time string comparison using crypto.timingSafeEqual.
 * Compares fixed-length SHA-256 digests first so mismatched secret lengths
 * never leak via early return, then performs direct timingSafeEqual on equal-length buffers.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  const hashMatch = timingSafeEqual(hashA, hashB);
  if (a.length !== b.length) return false;
  return hashMatch && timingSafeEqual(a, b);
}

/**
 * Extracts a strict Bearer token from an HTTP Authorization header.
 * Rejects duplicate header arrays, control characters, whitespace inside token, or non-Bearer schemes.
 */
export function extractBearerToken(headers: http.IncomingHttpHeaders): string | null {
  const raw = headers.authorization;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match) return null;
  const token = match[1] ?? '';
  if (!token || /[\r\n\x00-\x1f\x7f]/.test(token)) return null;
  return token;
}

export type AuthVerdict =
  | { ok: true }
  | { ok: false; status: 401 | 403; code: string; message: string };

/**
 * Strict fail-closed authentication for `/botmux/im-user-bridge/*` endpoints:
 * - Enforces loopback peer address, loopback Host header, and no Origin header
 * - Requires `BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN` to be configured (fail-closed 403 otherwise)
 * - Requires `Authorization: Bearer <token>` matching via `crypto.timingSafeEqual` (401/403 otherwise)
 * - When `expectedPluginId` is supplied, requires `X-Botmux-Plugin-Id` matching via `crypto.timingSafeEqual` (401 otherwise)
 */
export function authorizeImUserBridgeRequest(opts: {
  req: http.IncomingMessage;
  boundPort: number;
  expectedToken: string | undefined;
  expectedPluginId?: string;
}): AuthVerdict {
  if (!isLoopbackRemoteAddress(opts.req.socket?.remoteAddress)) {
    return { ok: false, status: 403, code: 'forbidden_remote', message: 'Loopback access only' };
  }
  if (opts.req.headers.origin) {
    return { ok: false, status: 403, code: 'forbidden_origin', message: 'Browser Origin header is forbidden' };
  }
  if (!isAllowedLoopbackHost(opts.req.headers.host, opts.boundPort)) {
    return { ok: false, status: 403, code: 'invalid_host', message: 'Invalid loopback Host header' };
  }

  const expected = opts.expectedToken?.trim();
  if (!expected) {
    return {
      ok: false,
      status: 403,
      code: 'bridge_token_not_configured',
      message: 'BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN is not configured; refusing request fail-closed.',
    };
  }

  const provided = extractBearerToken(opts.req.headers);
  if (!provided) {
    return {
      ok: false,
      status: 401,
      code: 'missing_bearer_token',
      message: 'Missing or malformed Authorization: Bearer token.',
    };
  }

  if (!timingSafeTokenEqual(provided, expected)) {
    return {
      ok: false,
      status: 401,
      code: 'invalid_bearer_token',
      message: 'Invalid Authorization: Bearer token.',
    };
  }

  const expectedPluginId = opts.expectedPluginId?.trim();
  if (expectedPluginId) {
    const providedPluginId = singleHeader(opts.req.headers, 'x-botmux-plugin-id');
    if (!providedPluginId || !timingSafeTokenEqual(providedPluginId, expectedPluginId)) {
      return {
        ok: false,
        status: 401,
        code: 'invalid_plugin_id',
        message: 'Missing or mismatched X-Botmux-Plugin-Id header.',
      };
    }
  }

  return { ok: true };
}

/**
 * Strict fail-closed authentication for local plugin control API routes (`/api/*`),
 * accepting either the plugin's private 0600 `X-Botmux-LarkAgentX-Token` or
 * a host-injected loopback service/card-action Bearer token (NEVER the im-user-bridge token).
 */
export function authorizeLocalControlRequest(opts: {
  req: http.IncomingMessage;
  boundPort: number;
  controlToken: string;
  hostBearerTokens: readonly string[];
}): AuthVerdict {
  if (!isLoopbackRemoteAddress(opts.req.socket?.remoteAddress)) {
    return { ok: false, status: 403, code: 'forbidden_remote', message: 'Loopback access only' };
  }
  if (opts.req.headers.origin) {
    return { ok: false, status: 403, code: 'forbidden_origin', message: 'Browser Origin header is forbidden' };
  }
  if (!isAllowedLoopbackHost(opts.req.headers.host, opts.boundPort)) {
    return { ok: false, status: 403, code: 'invalid_host', message: 'Invalid loopback Host header' };
  }

  const method = (opts.req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    const marker = singleHeader(opts.req.headers, 'x-botmux-plugin-control');
    const bearer = extractBearerToken(opts.req.headers);
    if (marker !== '1' && !bearer) {
      return {
        ok: false,
        status: 403,
        code: 'missing_control_header',
        message: 'Missing X-Botmux-Plugin-Control header',
      };
    }
  }

  const pluginHeader = singleHeader(opts.req.headers, 'x-botmux-larkagentx-token');
  if (pluginHeader && timingSafeTokenEqual(pluginHeader, opts.controlToken)) {
    return { ok: true };
  }

  const bearer = extractBearerToken(opts.req.headers);
  if (bearer) {
    if (timingSafeTokenEqual(bearer, opts.controlToken)) {
      return { ok: true };
    }
    for (const candidate of opts.hostBearerTokens) {
      if (candidate && timingSafeTokenEqual(bearer, candidate)) {
        return { ok: true };
      }
    }
  }

  return { ok: false, status: 401, code: 'unauthorized', message: 'Unauthorized local control request' };
}

export function readRawBodyBounded(
  req: http.IncomingMessage,
  opts: { maxBytes: number; timeoutMs: number },
): Promise<Buffer> {
  const contentLenRaw = req.headers['content-length'];
  if (contentLenRaw !== undefined) {
    const raw = Array.isArray(contentLenRaw) ? contentLenRaw[0] : contentLenRaw;
    if (raw !== undefined) {
      if (!/^\d+$/.test(raw.trim())) {
        return Promise.reject(new RequestBodyError(400, 'Invalid Content-Length header'));
      }
      const declared = Number.parseInt(raw.trim(), 10);
      if (declared > opts.maxBytes) {
        req.resume();
        return Promise.reject(
          new RequestBodyError(413, `Payload exceeds maximum ${opts.maxBytes} bytes`),
        );
      }
    }
  }

  return new Promise<Buffer>((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new RequestBodyError(408, 'Request body read timed out'));
    }, opts.timeoutMs);

    const finish = (err: Error | null, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolvePromise(buf!);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > opts.maxBytes) {
        req.pause();
        req.destroy();
        finish(new RequestBodyError(413, `Payload exceeds maximum ${opts.maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });

    req.on('error', err => finish(err));
    req.on('aborted', () => finish(new RequestBodyError(400, 'Request aborted')));
    req.on('end', () => {
      finish(null, chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total));
    });
  });
}
