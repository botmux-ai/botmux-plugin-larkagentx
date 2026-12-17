import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
    assert.equal(timingSafeTokenEqual('secret-abc-123', 'secret-abc-123'), true);
    assert.equal(timingSafeTokenEqual('secret-abc-124', 'secret-abc-123'), false);
    assert.equal(timingSafeTokenEqual('short', 'secret-abc-123'), false);
    assert.equal(timingSafeTokenEqual('', 'secret-abc-123'), false);
    assert.equal(timingSafeTokenEqual('secret-abc-123', ''), false);
  });

  it('extracts strict Bearer tokens and rejects malformed headers', () => {
    assert.equal(extractBearerToken({ authorization: 'Bearer tok_123' }), 'tok_123');
    assert.equal(extractBearerToken({ authorization: 'bearer tok_123' }), 'tok_123');
    assert.equal(extractBearerToken({ authorization: 'Basic dXNlcjpwYXNz' }), null);
    assert.equal(extractBearerToken({ authorization: 'Bearer tok with space' }), null);
    assert.equal(
      extractBearerToken({ authorization: ['Bearer a', 'Bearer b'] } as unknown as http.IncomingHttpHeaders),
      null,
    );
  });

  it('fails closed on missing env token, missing header, wrong token, non-loopback, Origin, and bad Host', () => {
    const token = 'bridge-shared-secret-value-0123456789';

    // Unconfigured server token => 403 fail-closed
    const noServerToken = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: undefined,
    });
    assert.equal(noServerToken.ok, false);
    assert.equal(noServerToken.status, 403);

    // Missing Authorization header => 401
    const missingHeader = authorizeImUserBridgeRequest({
      req: fakeReq({}),
      boundPort: 18960,
      expectedToken: token,
    });
    assert.equal(missingHeader.ok, false);
    assert.equal(missingHeader.status, 401);

    // Wrong token => 401
    const wrongToken = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: 'Bearer wrong-token-value' }),
      boundPort: 18960,
      expectedToken: token,
    });
    assert.equal(wrongToken.ok, false);
    assert.equal(wrongToken.status, 401);

    // Non-loopback peer => 403
    const nonLoopback = authorizeImUserBridgeRequest({
      req: fakeReq({ remoteAddress: '10.0.0.5', authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
    });
    assert.equal(nonLoopback.ok, false);
    assert.equal(nonLoopback.status, 403);

    // Browser Origin header => 403
    const withOrigin = authorizeImUserBridgeRequest({
      req: fakeReq({ origin: 'https://evil.example', authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
    });
    assert.equal(withOrigin.ok, false);
    assert.equal(withOrigin.status, 403);

    // Invalid Host header => 403
    const badHost = authorizeImUserBridgeRequest({
      req: fakeReq({ host: 'evil.example:18960', authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
    });
    assert.equal(badHost.ok, false);
    assert.equal(badHost.status, 403);

    // Missing or mismatched X-Botmux-Plugin-Id when expectedPluginId is enforced => 401
    const missingPluginId = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}` }),
      boundPort: 18960,
      expectedToken: token,
      expectedPluginId: 'larkagentx',
    });
    assert.equal(missingPluginId.ok, false);
    assert.equal(missingPluginId.status, 401);
    assert.equal(missingPluginId.code, 'invalid_plugin_id');

    const wrongPluginId = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}`, pluginId: 'other-plugin' }),
      boundPort: 18960,
      expectedToken: token,
      expectedPluginId: 'larkagentx',
    });
    assert.equal(wrongPluginId.ok, false);
    assert.equal(wrongPluginId.status, 401);
    assert.equal(wrongPluginId.code, 'invalid_plugin_id');

    // Valid loopback + exact Bearer token + matching pluginId => ok
    const valid = authorizeImUserBridgeRequest({
      req: fakeReq({ authorization: `Bearer ${token}`, pluginId: 'larkagentx' }),
      boundPort: 18960,
      expectedToken: token,
      expectedPluginId: 'larkagentx',
    });
    assert.equal(valid.ok, true);
  });

  it('scrubs registered secrets', () => {
    const longTok = 'ol_super_secret_token_xyz99';
    const reg = new SecretRegistry();
    reg.register(longTok);
    const scrubbed = reg.redactString(`Authorization: Bearer ${longTok} failed for ${longTok}`);
    assert.ok(!scrubbed.includes(longTok));
    assert.ok(scrubbed.includes('[REDACTED]'));
  });

  it('writes files atomically with 0600 permissions inside 0700 dirs and refuses symlinks', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-fs-test-'));
    try {
      const privateDir = join(tmp, 'private');
      const secretFile = join(privateDir, 'agent.token');
      await writeSecureFileAtomic(secretFile, 'top-secret-token\n');

      const dirStat = await fsp.stat(privateDir);
      const fileStat = await fsp.stat(secretFile);
      assert.equal(dirStat.mode & 0o777, 0o700);
      assert.equal(fileStat.mode & 0o777, 0o600);

      const content = await readSecureFile(secretFile, { maxBytes: 4096, requireMode0600: true });
      assert.equal(content.toString('utf8'), 'top-secret-token\n');

      const linkPath = join(tmp, 'evil-link.token');
      await fsp.symlink(secretFile, linkPath);
      await assert.rejects(
        () => readSecureFile(linkPath, { maxBytes: 4096 }),
        (err: unknown) => err instanceof SecurityFsError && err.code === 'SYMLINK_REJECTED',
      );
      await assert.rejects(
        () => writeSecureFileAtomic(linkPath, 'overwrite'),
        (err: unknown) => err instanceof SecurityFsError && err.code === 'SYMLINK_REJECTED',
      );
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
