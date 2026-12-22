import { describe, it, expect } from 'bun:test';
import { expectRejects, expectThrows } from '../helpers/expect-error.ts';
import type http from 'node:http';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  authorizeImUserBridgeRequest,
  extractBearerToken,
  timingSafeTokenEqual,
} from '../../src/security/auth.ts';
import { SecretRegistry } from '../../src/security/redact.ts';
import { SecurityFsError, readSecureFile, writeSecureFileAtomic } from '../../src/security/fs.ts';

function fakeReq(opts: {
  remoteAddress?: string;
  host?: string;
  authorization?: string | string[];
  origin?: string;
  pluginId?: string | string[];
}): http.IncomingMessage {
  return {
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' },
    headers: {
      ...(opts.host !== undefined ? { host: opts.host } : { host: '127.0.0.1:18960' }),
      ...(opts.authorization !== undefined ? { authorization: opts.authorization } : {}),
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.pluginId !== undefined ? { 'x-botmux-plugin-id': opts.pluginId } : {}),
    },
  } as unknown as http.IncomingMessage;
}

describe('timingSafeEqual auth, loopback enforcement, redaction, and 0600 filesystem security', () => {
  it('compares tokens using constant-time timingSafeTokenEqual', () => {
    expect(timingSafeTokenEqual('secret-abc-123', 'secret-abc-123')).toBe(true);
    expect(timingSafeTokenEqual('secret-abc-124', 'secret-abc-123')).toBe(false);
    expect(timingSafeTokenEqual('short', 'secret-abc-123')).toBe(false);
    expect(timingSafeTokenEqual('', 'secret-abc-123')).toBe(false);
    expect(timingSafeTokenEqual('secret-abc-123', '')).toBe(false);
  });

  it('extracts strict Bearer tokens and rejects malformed headers', () => {
    expect(extractBearerToken({ authorization: 'Bearer tok_123' })).toBe('tok_123');
    expect(extractBearerToken({ authorization: 'bearer tok_123' })).toBe('tok_123');
    expect(extractBearerToken({ authorization: 'Basic dXNlcjpwYXNz' })).toBe(null);
    expect(extractBearerToken({ authorization: 'Bearer tok with space' })).toBe(null);
    expect(extractBearerToken({ authorization: ['Bearer a', 'Bearer b'] } as unknown as http.IncomingHttpHeaders)).toBe(null);
  });

  it('fails closed on missing env token, missing header, wrong token, non-loopback, Origin, and bad Host', () => {
    const token = 'bridge-shared-secret-value-0123456789';

    // Unconfigured server token => 403 fail-closed
    const noServerToken = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: undefined,
    });
    expect(noServerToken.ok).toBe(false);
    if (noServerToken.ok) throw new Error("expected noServerToken to be a denied verdict");
    expect(noServerToken.status).toBe(403);

    // Missing Authorization header => 401
    const missingHeader = authorizeImUserBridgeRequest({
      req: fakeReq({}),
      boundPort: 18960,
      expectedToken: token,
    });
    expect(missingHeader.ok).toBe(false);
    if (missingHeader.ok) throw new Error("expected missingHeader to be a denied verdict");
    expect(missingHeader.status).toBe(401);

    // Wrong token => 401
    const wrongToken = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: 'Bearer wrong-token-value' }),
      boundPort: 18960,
      expectedToken: token,
    });
    expect(wrongToken.ok).toBe(false);
    if (wrongToken.ok) throw new Error("expected wrongToken to be a denied verdict");
    expect(wrongToken.status).toBe(401);

    // Non-loopback peer => 403
    const nonLoopback = authorizeImUserBridgeRequest({
      req: fakeReq({ remoteAddress: '10.0.0.5', authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
    });
    expect(nonLoopback.ok).toBe(false);
    if (nonLoopback.ok) throw new Error("expected nonLoopback to be a denied verdict");
    expect(nonLoopback.status).toBe(403);

    // Browser Origin header => 403
    const withOrigin = authorizeImUserBridgeRequest({
      req: fakeReq({ origin: 'https://evil.example', authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
    });
    expect(withOrigin.ok).toBe(false);
    if (withOrigin.ok) throw new Error("expected withOrigin to be a denied verdict");
    expect(withOrigin.status).toBe(403);

    // Invalid Host header => 403
    const badHost = authorizeImUserBridgeRequest({
      req: fakeReq({ host: 'evil.example:18960', authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
    });
    expect(badHost.ok).toBe(false);
    if (badHost.ok) throw new Error("expected badHost to be a denied verdict");
    expect(badHost.status).toBe(403);

    // Missing or mismatched X-Botmux-Plugin-Id when expectedPluginId is enforced => 401
    const missingPluginId = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
      expectedPluginId: 'larkagentx',
    });
    expect(missingPluginId.ok).toBe(false);
    if (missingPluginId.ok) throw new Error("expected missingPluginId to be a denied verdict");
    expect(missingPluginId.status).toBe(401);
    expect(missingPluginId.code).toBe('invalid_plugin_id');

    const wrongPluginId = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}`, pluginId: 'other-plugin' }),
      boundPort: 18960,
      expectedToken: token,
      expectedPluginId: 'larkagentx',
    });
    expect(wrongPluginId.ok).toBe(false);
    if (wrongPluginId.ok) throw new Error("expected wrongPluginId to be a denied verdict");
    expect(wrongPluginId.status).toBe(401);
    expect(wrongPluginId.code).toBe('invalid_plugin_id');

    // Valid loopback + exact Bearer token + matching pluginId => ok
    const valid = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}`, pluginId: 'larkagentx' }),
      boundPort: 18960,
      expectedToken: token,
      expectedPluginId: 'larkagentx',
    });
    expect(valid.ok).toBe(true);
  });

  it('scrubs registered secrets', () => {
    const longTok = 'ol_super_secret_token_xyz99';
    const reg = new SecretRegistry();
    reg.register(longTok);
    const scrubbed = reg.redactString(`Authorization: Bearer ${longTok} failed for ${longTok}`);
    expect(!scrubbed.includes(longTok)).toBeTruthy();
    expect(scrubbed.includes('[REDACTED]')).toBeTruthy();
  });

  it('writes files atomically with 0600 permissions inside 0700 dirs and refuses symlinks', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-fs-test-'));
    try {
      const privateDir = join(tmp, 'private');
      const secretFile = join(privateDir, 'agent.token');
      await writeSecureFileAtomic(secretFile, 'top-secret-token\n');

      const dirStat = await fsp.stat(privateDir);
      const fileStat = await fsp.stat(secretFile);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);

      const content = await readSecureFile(secretFile, { maxBytes: 4096, requireMode0600: true });
      expect(content.toString('utf8')).toBe('top-secret-token\n');

      const linkPath = join(tmp, 'evil-link.token');
      await fsp.symlink(secretFile, linkPath);
      await expectRejects(() => readSecureFile(linkPath, { maxBytes: 4096 }), (err: unknown) => err instanceof SecurityFsError && err.code === 'SYMLINK_REJECTED');
      await expectRejects(() => writeSecureFileAtomic(linkPath, 'overwrite'), (err: unknown) => err instanceof SecurityFsError && err.code === 'SYMLINK_REJECTED');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
