import http from 'node:http';
import { readControlTokenIfExists } from '../config/store.ts';

export interface LocalControlResponse {
  status: number;
  json: Record<string, unknown> | null;
}

/** Bounded loopback-only control request; redirects and response >1 MiB fail. */
export async function callLocalControl(opts: {
  pluginHome: string;
  port: number;
  path: '/api/status' | '/api/reload' | '/api/test-connection' | '/api/clear-cache';
  method: 'GET' | 'POST';
  timeoutMs?: number;
}): Promise<LocalControlResponse> {
  const token = await readControlTokenIfExists(opts.pluginHome);
  if (!token) throw Object.assign(new Error('Plugin control token is unavailable.'), { code: 'ECONNREFUSED' });
  const body = opts.method === 'POST' ? '{}' : undefined;
  return new Promise((resolvePromise, rejectPromise) => {
    const request = http.request({
      host: '127.0.0.1', port: opts.port, path: opts.path, method: opts.method,
      headers: {
        Host: `127.0.0.1:${opts.port}`,
        'X-Botmux-LarkAgentX-Token': token,
        ...(opts.method === 'POST' ? {
          'X-Botmux-Plugin-Control': '1', 'Content-Type': 'application/json', 'Content-Length': '2',
        } : {}),
      },
      timeout: opts.timeoutMs ?? 3_000,
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          response.destroy(new Error('Local control response is too large.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', rejectPromise);
      response.on('end', () => {
        let json: Record<string, unknown> | null = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>; } catch { /* null */ }
        resolvePromise({ status: response.statusCode ?? 0, json });
      });
    });
    request.on('timeout', () => request.destroy(new Error('Local control request timed out.')));
    request.on('error', rejectPromise);
    if (body) request.write(body);
    request.end();
  });
}
