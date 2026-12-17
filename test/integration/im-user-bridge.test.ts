import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
      assert.equal(unauthenticated.status, 401);
      const wrongPlugin = await fetch(`${base}/botmux/im-user-bridge/status`, { headers: { Authorization: `Bearer ${TOKEN}`, 'X-Botmux-Plugin-Id': 'other' } });
      assert.equal(wrongPlugin.status, 401);
      const status = await fetch(`${base}/botmux/im-user-bridge/status?platform=lark`, { headers });
      assert.equal(status.status, 200);
      const body = await status.json();
      assert.equal(body.ready, true);
      assert.equal(body.features.postTitle, false);
      assert.deepEqual(body.features.endpoints, { members: '/botmux/im-user-bridge/members' });

      const send = await fetch(`${base}/botmux/im-user-bridge/send`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: 'lark', chatId: 'oc_group', scope: 'thread', rootMessageId: 'om_root',
          rootMessageAnchor: { createTimeMs: 1764500000000, senderName: 'Alice', textSnippet: 'distinctive thread root' },
          text: 'from HTTP', clientRequestId: 'http-req-1',
        }),
      });
      const sentBody = await send.json();
      assert.equal(send.status, 200, JSON.stringify(sentBody));
      assert.equal(sentBody.messageId, '9001');

      const react = await fetch(`${base}/botmux/im-user-bridge/react`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'lark', chatId: 'oc_group', messageId: '101', emojiType: 'THUMBSUP', action: 'remove' }),
      });
      assert.equal(react.status, 200);
      const members = await fetch(`${base}/botmux/im-user-bridge/members`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'lark', chatId: 'oc_group', chatType: 'group', limit: 50 }),
      });
      assert.equal(members.status, 200);
      assert.equal((await members.json()).members.length, 2);
      const unsupported = await fetch(`${base}/botmux/im-user-bridge/emojis`, { headers });
      assert.equal(unsupported.status, 404);

      const control = await fetch(`${base}/api/status`, { headers: { 'X-Botmux-LarkAgentX-Token': running.controlToken } });
      assert.equal(control.status, 200);
      assert.equal((await control.json()).config.service.port, 18960);
    } finally {
      await running.close();
      rmSync(pluginHome, { recursive: true, force: true });
    }
  });
});
