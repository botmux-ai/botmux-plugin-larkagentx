import type { WorkerLike } from '../../src/bridge/engine.ts';

export interface RecordedCall { method: string; params: Record<string, unknown> }

export class FakeWorker implements WorkerLike {
  readonly calls: RecordedCall[] = [];
  closed = false;
  sendResult = { messageId: '9001', openMessageId: 'om_sent', sentAt: 1764500001000 };
  messages = [
    {
      messageId: '101', feedId: '123', openMessageId: 'om_root', createTimeMs: 1764500000000,
      senderName: 'Alice', senderId: '42', text: 'A sufficiently distinctive thread root message', position: 10,
    },
    {
      messageId: '102', feedId: '123', openMessageId: 'om_quote', createTimeMs: 1764500000500,
      senderName: 'Bob', senderId: '43', text: 'A distinctive quote target for the bridge', position: 11,
    },
  ];

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (/mark|read_position|ack/i.test(method)) throw new Error(`Forbidden read-state call: ${method}`);
    this.calls.push({ method, params });
    if (method === 'status') return { authenticated: true, user: { id: '42', name: 'Alice' }, version: '2.1.0' } as T;
    if (method === 'resolve_chat') {
      if (params.chatId !== 'oc_group') return { feedId: '404' } as T;
      return { feedId: '123', openChatId: 'oc_group', chatType: 'group', isP2p: false } as T;
    }
    if (method === 'list_messages') return { messages: this.messages, hasMore: false } as T;
    if (method === 'list_members') return { members: [
      { userId: '42', name: 'Alice', userType: 'user' },
      { userId: '900', name: 'ReviewBot', userType: 'bot', isBot: true },
    ] } as T;
    if (method === 'send_message') return { ...this.sendResult } as T;
    if (method === 'react' || method === 'recall_message') return { ok: true, messageId: params.messageId } as T;
    if (method === 'forward_message') return { ok: true, messageIds: ['777'] } as T;
    if (method === 'search') return { results: [], scope: 'users_and_groups' } as T;
    if (method === 'download_media') return { dataBase64: Buffer.from('image').toString('base64'), mimeType: 'image/png', name: 'x.png' } as T;
    if (method === 'clear_cache') return { ok: true } as T;
    if (method === 'prerequisites') return { pythonVersion: '3.11.2', larkxVersion: '2.1.0', pythonPath: '/fake/python' } as T;
    throw new Error(`Unexpected fake worker method: ${method}`);
  }

  async close(): Promise<void> { this.closed = true; }
  byMethod(method: string): RecordedCall[] { return this.calls.filter(call => call.method === method); }
}
