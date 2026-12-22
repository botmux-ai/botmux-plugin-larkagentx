import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLarkAgentXService } from '../../src/service/runner.ts';
import { FakeWorker } from '../helpers/fake-worker.ts';

const TOKEN = 'integration-bridge-token';

describe('loopback im-user-bridge v1 + v0.3 HTTP service', () => {
  it('enforces auth/plugin id and serves status/send/react/members without real Lark traffic', async () => {
    const pluginHome = mkdtempSync(join(tmpdir(), 'larkagentx-http-'));
    const worker = new FakeWorker();
    const running = await startLarkAgentXService({ pluginHome, port: 0, imUserBridgeToken: TOKEN, worker });
    const base = `http://127.0.0.1:${running.port}`;
    const headers = { Authorization: `Bearer ${TOKEN}`, 'X-Botmux-Plugin-Id': 'larkagentx' };
    try {
      const unauthenticated = await fetch(`${base}/botmux/im-user-bridge/status`);
      expect(unauthenticated.status).toBe(401);
      const wrongPlugin = await fetch(`${base}/botmux/im-user-bridge/status`, { headers: { Authorization: `Bearer ${TOKEN}`, 'X-Botmux-Plugin-Id': 'other' } });
      expect(wrongPlugin.status).toBe(401);
      const status = await fetch(`${base}/botmux/im-user-bridge/status?platform=lark`, { headers });
      expect(status.status).toBe(200);
      const body = await status.json();
      expect(body.ready).toBe(true);
      expect(body.features.postTitle).toBe(false);
      expect(body.features.endpoints).toStrictEqual({ members: '/botmux/im-user-bridge/members' });

      const send = await fetch(`${base}/botmux/im-user-bridge/send`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: 'lark', chatId: 'oc_group', scope: 'thread', rootMessageId: 'om_root',
          rootMessageAnchor: { createTimeMs: 1764500000000, senderName: 'Alice', textSnippet: 'distinctive thread root' },
          text: 'from HTTP', clientRequestId: 'http-req-1',
        }),
      });
      const sentBody = await send.json();
      expect(send.status).toBe(200);
      expect(sentBody.messageId).toBe('9001');

      const react = await fetch(`${base}/botmux/im-user-bridge/react`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'lark', chatId: 'oc_group', messageId: '101', emojiType: 'THUMBSUP', action: 'remove' }),
      });
      expect(react.status).toBe(200);
      const members = await fetch(`${base}/botmux/im-user-bridge/members`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'lark', chatId: 'oc_group', chatType: 'group', limit: 50 }),
      });
      expect(members.status).toBe(200);
      expect((await members.json()).members.length).toBe(2);
      const unsupported = await fetch(`${base}/botmux/im-user-bridge/emojis`, { headers });
      expect(unsupported.status).toBe(404);

      const control = await fetch(`${base}/api/status`, { headers: { 'X-Botmux-LarkAgentX-Token': running.controlToken } });
      expect(control.status).toBe(200);
      expect((await control.json()).config.service.port).toBe(18960);
    } finally {
      await running.close();
      rmSync(pluginHome, { recursive: true, force: true });
    }
  });
});
