export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

type JsonObject = Record<string, unknown>;

function schema(properties: JsonObject, required: string[] = []): JsonObject {
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

const anchor = {
  type: 'object',
  description: 'Fail-closed timestamp/sender/text anchor for read-only om_ resolution.',
  properties: {
    createTimeMs: { type: ['number', 'string'] },
    timestampMs: { type: ['number', 'string'] },
    createdAt: { type: ['number', 'string'] },
    senderName: { type: 'string' },
    senderId: { type: 'string' },
    senderOpenId: { type: 'string' },
    textSnippet: { type: 'string' },
    text: { type: 'string' },
    openMessageId: { type: 'string' },
  },
  additionalProperties: false,
};
const chatId = { type: 'string', minLength: 1, description: 'Numeric larkx chat id or oc_ open chat id.' };
const messageId = { type: 'string', minLength: 1, description: 'Numeric larkx message id or om_ open message id.' };
const confirm = { const: true, description: 'Must be true after explicit user approval.' };

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'larkagentx_status',
    description: 'Check the configured local larkx account without starting its listener or marking messages read.',
    inputSchema: schema({ fresh: { type: 'boolean' } }),
  },
  {
    name: 'larkagentx_resolve_chat',
    description: 'Resolve oc_ to a numeric chat id using cmd 5922, bounded fallbacks and persistent caches.',
    inputSchema: schema({ chatId }, ['chatId']),
  },
  {
    name: 'larkagentx_list_messages',
    description: 'Read recent conversation messages without changing read positions.',
    inputSchema: schema({
      chatId,
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      beforePosition: { type: 'string' },
    }, ['chatId']),
  },
  {
    name: 'larkagentx_list_members',
    description: 'List chat members for @mention completion (cmd 44 plus chatter hydration).',
    inputSchema: schema({
      chatId,
      q: { type: 'string', maxLength: 128 },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
    }, ['chatId']),
  },
  {
    name: 'larkagentx_send_message',
    description: 'Send text/Markdown, mentions, a thread reply, quote, images or files as the configured personal account.',
    inputSchema: schema({
      chatId,
      scope: { type: 'string', enum: ['chat', 'thread'] },
      text: { type: 'string' },
      editorType: { type: 'string', enum: ['simple', 'rich', 'markdown'] },
      rootMessageId: messageId,
      rootMessageAnchor: anchor,
      replyToMessageId: messageId,
      replyToAnchor: anchor,
      mentions: {
        type: 'array', maxItems: 50,
        items: schema({ id: { type: 'string' }, name: { type: 'string' }, isAll: { type: 'boolean' } }, ['id', 'name']),
      },
      attachments: {
        type: 'array', maxItems: 5,
        items: schema({
          kind: { type: 'string', enum: ['image', 'file'] },
          name: { type: 'string' },
          mimeType: { type: 'string' },
          dataBase64: { type: 'string' },
          path: { type: 'string', description: 'User-approved absolute local path instead of dataBase64.' },
          size: { type: 'integer', minimum: 0 },
          width: { type: 'integer', minimum: 1 },
          height: { type: 'integer', minimum: 1 },
        }, ['kind', 'mimeType']),
      },
      mentionBot: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' }, botName: { type: 'string' }, botUserId: { type: 'string' },
          botOpenId: { type: 'string' }, isDirectMessage: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      clientRequestId: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
    }, ['chatId', 'scope', 'text']),
  },
  {
    name: 'larkagentx_add_reaction',
    description: 'Add a reaction with native cmd 25 after fail-closed message resolution.',
    inputSchema: schema({ messageId, chatId, messageAnchor: anchor, emoji: { type: 'string', minLength: 1, maxLength: 64 } }, ['messageId', 'emoji']),
  },
  {
    name: 'larkagentx_remove_reaction',
    description: 'Remove a reaction with native cmd 26. Requires confirm=true.',
    inputSchema: schema({ messageId, chatId, messageAnchor: anchor, emoji: { type: 'string', minLength: 1, maxLength: 64 }, confirm }, ['messageId', 'emoji', 'confirm']),
  },
  {
    name: 'larkagentx_recall_message',
    description: 'Recall a resolved message. Requires confirm=true.',
    inputSchema: schema({ messageId, chatId, messageAnchor: anchor, confirm }, ['messageId', 'confirm']),
  },
  {
    name: 'larkagentx_forward_message',
    description: 'Forward a resolved message to another chat. Requires confirm=true.',
    inputSchema: schema({ messageId, chatId, messageAnchor: anchor, targetChatId: chatId, confirm }, ['messageId', 'targetChatId', 'confirm']),
  },
  {
    name: 'larkagentx_search',
    description: 'Search users and groups through the read-only larkx universal-search API; never changes read state.',
    inputSchema: schema({
      query: { type: 'string' },
      chatId,
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
    }, ['query']),
  },
  {
    name: 'larkagentx_download_media',
    description: 'Download an image/file attachment and return metadata plus base64 content.',
    inputSchema: schema({
      messageId,
      chatId,
      messageAnchor: anchor,
      mediaType: { type: 'string', enum: ['image', 'file'] },
      mediaKey: { type: 'string', description: 'Optional key when a message contains several resources.' },
      outputPath: { type: 'string', description: 'Optional new absolute output path; created 0600 without overwriting.' },
    }, ['messageId', 'mediaType']),
  },
];
