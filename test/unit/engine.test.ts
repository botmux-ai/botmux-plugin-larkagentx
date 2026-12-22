import { describe, it, expect } from 'bun:test';
import { expectRejects, expectThrows } from '../helpers/expect-error.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImUserBridgeEngine } from '../../src/bridge/engine.ts';
import { PersistentIdCache } from '../../src/state/cache.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { FakeWorker } from '../helpers/fake-worker.ts';

function setup() {
  const pluginHome = mkdtempSync(join(tmpdir(), 'larkagentx-engine-'));
  const worker = new FakeWorker();
  const engine = new ImUserBridgeEngine({
    settings: { config: createDefaultConfig() },
    idCache: new PersistentIdCache(pluginHome), pluginHome, worker,
  });
  return { engine, worker, pluginHome };
}

describe('LarkAgentX bridge engine', () => {
  it('advertises only implemented v0.3 features', async () => {
    const { engine, pluginHome } = setup();
    try {
      const status = await engine.getStatus();
      expect(status.ready).toBe(true);
      expect(status.features).toStrictEqual({
        image: true, file: true, quote: true, react: true, mentions: true,
        richText: true, postTitle: false, inlineImages: false, emojis: false,
        endpoints: { members: '/botmux/im-user-bridge/members' },
      });
    } finally { await engine.close(); rmSync(pluginHome, { recursive: true, force: true }); }
  });

  it('resolves oc_ once and anchors an om_ thread root before sending', async () => {
    const { engine, worker, pluginHome } = setup();
    try {
      const request = {
        platform: 'lark', chatId: 'oc_group', scope: 'thread' as const,
        rootMessageId: 'om_root',
        rootMessageAnchor: { createTimeMs: 1764500000000, senderName: 'Alice', textSnippet: 'distinctive thread root' },
        text: 'hello **thread**', editorType: 'markdown' as const,
        clientRequestId: 'req-thread-1',
      };
      const first = await engine.send(request);
      expect(first.messageId).toBe('9001');
      expect(first.openMessageId).toBe('om_sent');
      expect(worker.byMethod('resolve_chat').length).toBe(1);
      const sent = worker.byMethod('send_message')[0]!;
      expect(sent.params.rootMessageId).toBe('101');
      expect(sent.params.chatId).toBe('123');
      expect(sent.params.clientRequestId).toBe('req-thread-1');
      const replay = await engine.send(request);
      expect(replay.deduplicated).toBe(true);
      expect(worker.byMethod('send_message').length).toBe(1);
      await expectRejects(engine.send({ ...request, text: 'different' }), /different request/);
    } finally { await engine.close(); rmSync(pluginHome, { recursive: true, force: true }); }
  });

  it('fails closed without falling back to chat or dropping a quote', async () => {
    const { engine, worker, pluginHome } = setup();
    try {
      await expectRejects(engine.send({
        chatId: 'oc_group', scope: 'thread', rootMessageId: 'om_missing',
        rootMessageAnchor: { textSnippet: 'not present', createTimeMs: 1764500000000 }, text: 'must not send',
      }), error => (error as { code?: string }).code === 'thread_root_not_found');
      await expectRejects(engine.send({
        chatId: 'oc_group', scope: 'chat', replyToMessageId: 'om_missing',
        replyToAnchor: { textSnippet: 'not present', createTimeMs: 1764500000000 }, text: 'must not send',
      }), error => (error as { code?: string }).code === 'reply_to_message_not_found');
      expect(worker.byMethod('send_message').length).toBe(0);
    } finally { await engine.close(); rmSync(pluginHome, { recursive: true, force: true }); }
  });

  it('supports mentions, attachments, member completion and add/remove reactions', async () => {
    const { engine, worker, pluginHome } = setup();
    try {
      const members = await engine.getMembers({ chatId: 'oc_group', chatType: 'group' });
      expect(members.members.map(member => member.kind)).toStrictEqual(['user', 'bot']);
      expect(members.supportsMentionAll).toBe(false);
      await engine.send({
        chatId: 'oc_group', scope: 'chat', text: 'hello @Alice',
        mentions: [{ id: '42', name: 'Alice' }],
        attachments: [{ kind: 'image', name: 'x.png', mimeType: 'image/png', dataBase64: Buffer.from('x').toString('base64') }],
        clientRequestId: 'req-attachment',
      });
      const send = worker.byMethod('send_message')[0]!;
      expect(send.params.mentions).toStrictEqual([{ userId: '42', name: 'Alice' }]);
      expect((send.params.attachments as unknown[]).length).toBe(1);
      await engine.react({ chatId: 'oc_group', messageId: 'om_root', messageAnchor: {
        createTimeMs: 1764500000000, senderName: 'Alice', textSnippet: 'distinctive thread root',
      }, emojiType: 'THUMBSUP' });
      await engine.react({ chatId: 'oc_group', messageId: '101', emojiType: 'THUMBSUP', action: 'remove' });
      expect(worker.byMethod('react').map(call => call.params.action)).toStrictEqual(['add', 'remove']);
    } finally { await engine.close(); rmSync(pluginHome, { recursive: true, force: true }); }
  });

  it('rejects advertised-unsupported content before any side effect', async () => {
    const { engine, worker, pluginHome } = setup();
    try {
      await expectRejects(engine.send({ chatId: '123', scope: 'chat', text: 'x', title: 'title' }), /post titles/);
      await expectRejects(engine.send({ chatId: '123', scope: 'chat', text: 'x', editorType: 'post' }), /native post titles/);
      await expectRejects(engine.send({ chatId: '123', scope: 'chat', text: 'x', emojis: [{ key: 'a', label: 'b' }] }), /custom emojis/);
      await expectRejects(engine.send({ chatId: '123', scope: 'chat', text: '@所有人 x', mentions: [{ id: 'all', name: '所有人', isAll: true }] }), /@all/);
      expect(worker.byMethod('send_message').length).toBe(0);
    } finally { await engine.close(); rmSync(pluginHome, { recursive: true, force: true }); }
  });
});
