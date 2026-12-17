export const PLUGIN_ID = 'larkagentx';
export const PACKAGE_NAME = '@botmux-ai/plugin-larkagentx';
export const DEFAULT_LARKAGENTX_DIR = '/root/iserver/LarkAgentX';
export const DEFAULT_SERVICE_PORT = 18960;

export const IM_USER_BRIDGE_SCHEMA_VERSION = 1;
export const IM_USER_BRIDGE_PLATFORMS = ['lark'] as const;
export const IM_USER_BRIDGE_CAPABILITIES = ['status', 'send', 'react'] as const;
export const IM_USER_BRIDGE_MAX_IMAGE_BYTES = 7 * 1024 * 1024;
export const IM_USER_BRIDGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const IM_USER_BRIDGE_MAX_ATTACHMENTS = 5;
export const IM_USER_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const IM_USER_BRIDGE_EXTENSION_ENDPOINTS = {
  members: '/botmux/im-user-bridge/members',
} as const;
export const IM_USER_BRIDGE_FEATURES = {
  image: true,
  file: true,
  quote: true,
  react: true,
  mentions: true,
  richText: true,
  postTitle: false,
  inlineImages: false,
  emojis: false,
  endpoints: IM_USER_BRIDGE_EXTENSION_ENDPOINTS,
} as const;
// The discovery manifest intentionally remains the exact v1 contract. v0.3 is
// advertised only by status.features, as required by Botmux Core.
export const IM_USER_BRIDGE_ENDPOINTS = {
  status: '/botmux/im-user-bridge/status',
  send: '/botmux/im-user-bridge/send',
  react: '/botmux/im-user-bridge/react',
} as const;

export const IM_USER_BRIDGE_TOKEN_ENV = 'BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN';
export const PREREQUISITE_NOT_READY_NOTICE =
  '本插件只连接现有 LarkAgentX/larkx 个人客户端环境，不附带账号、Cookie，也不会启动 Listener、AgentDispatcher 或标已读';

export type ImUserBridgePlatform = (typeof IM_USER_BRIDGE_PLATFORMS)[number];
export type ImUserBridgeCapability = (typeof IM_USER_BRIDGE_CAPABILITIES)[number];

export interface LarkAgentXServiceConfig {
  port: number;
}

/** Non-secret paths persisted in `$BOTMUX_PLUGIN_HOME/config.json` (mode 0600). */
export interface PluginConfig {
  schemaVersion: 1;
  larkAgentX: {
    larkAgentXDir: string;
    /** Empty means auto-detect `<larkAgentXDir>/.venv/bin/python`, then python3. */
    pythonPath: string;
    /** Empty means the larkx default `~/.larkx`. */
    larkxHome: string;
    /** Empty means the larkx default/active account. */
    accountId: string;
  };
  service: LarkAgentXServiceConfig;
}

export interface LoadedPluginSettings {
  config: PluginConfig;
}

export type RedactedPluginConfig = PluginConfig;

export interface PluginConfigPatch {
  larkAgentX?: {
    larkAgentXDir?: string;
    pythonPath?: string;
    larkxHome?: string;
    accountId?: string | null;
  };
  service?: {
    port?: number | string;
  };
}

export type BridgeUnreadyReason = 'not_configured' | 'unreachable' | 'auth_expired';

export interface BridgeUserInfo {
  id: string;
  name: string;
  avatarUrl?: string;
}

export interface ImUserBridgeStatusResponse {
  ok: true;
  platform: 'lark';
  ready: boolean;
  authenticated: boolean;
  reason: BridgeUnreadyReason | null;
  user: BridgeUserInfo | null;
  capabilities: ImUserBridgeCapability[];
  detail: string;
  features: {
    image: true;
    file: true;
    quote: true;
    react: true;
    mentions: true;
    richText: true;
    postTitle: false;
    inlineImages: false;
    emojis: false;
    endpoints: { members: string };
  };
}

export interface MessageAnchor {
  createTimeMs?: number | string;
  timestampMs?: number | string;
  createdAt?: string | number;
  senderName?: string;
  senderId?: string;
  senderOpenId?: string;
  textSnippet?: string;
  text?: string;
  openMessageId?: string;
}

export interface MentionBotConfig {
  enabled?: boolean;
  botName?: string;
  botOpenId?: string;
  botUserId?: string;
  appId?: string;
  botAppId?: string;
  isDirectMessage?: boolean;
}

export interface ImUserBridgeAttachment {
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  dataBase64: string;
  size?: number;
  width?: number;
  height?: number;
  inlineId?: string;
}

export type ImUserBridgeEditorType = 'simple' | 'rich' | 'markdown' | 'post';

export interface ImUserBridgeMention {
  id: string;
  name: string;
  isAll?: boolean;
}

export interface ImUserBridgeEmoji {
  key: string;
  label: string;
}

export interface ImUserBridgeSendRequest {
  platform?: string;
  sessionId?: string;
  chatId: string;
  chatType?: string;
  scope: 'chat' | 'thread';
  rootMessageId?: string;
  rootMessageAnchor?: MessageAnchor;
  replyToMessageId?: string;
  replyToAnchor?: MessageAnchor;
  text: string;
  editorType?: ImUserBridgeEditorType;
  title?: string;
  mentions?: ImUserBridgeMention[];
  emojis?: ImUserBridgeEmoji[];
  mentionBot?: MentionBotConfig;
  attachments?: ImUserBridgeAttachment[];
  clientRequestId?: string;
}

export interface ImUserBridgeSendResponse {
  ok: true;
  platform: 'lark';
  messageId: string;
  openMessageId?: string;
  senderName?: string;
  sentAt: number;
  extraMessageIds?: string[];
  deduplicated?: boolean;
}

export interface ImUserBridgeReactRequest {
  platform?: string;
  sessionId?: string;
  chatId?: string;
  messageId: string;
  messageAnchor?: MessageAnchor;
  emoji?: string;
  emojiType?: string;
  reactionType?: string;
  action?: 'add' | 'remove';
}

export interface ImUserBridgeReactResponse {
  ok: true;
  platform: 'lark';
  messageId: string;
  emoji: string;
}

export interface ImUserBridgeMembersRequest {
  platform?: string;
  sessionId?: string;
  chatId: string;
  chatType?: string;
  q?: string;
  limit?: number;
}

export interface ImUserBridgeMember {
  id: string;
  name: string;
  enName?: string;
  pinyin?: string;
  kind: 'bot' | 'user';
}

export interface ImUserBridgeMembersResponse {
  ok: true;
  platform: 'lark';
  members: ImUserBridgeMember[];
  supportsMentionAll: boolean;
}

export interface ImUserBridgeErrorResponse {
  ok: false;
  code: string;
  message: string;
}

export interface LarkAgentXMention {
  userId: string;
  name: string;
}

export interface LarkAgentXMessageItem {
  messageId: string;
  feedId?: string;
  openMessageId?: string;
  createTimeMs?: number;
  senderName?: string;
  senderId?: string;
  senderOpenId?: string;
  text?: string;
  position?: number;
}

export interface LarkAgentXMemberItem {
  userId: string;
  openId?: string;
  name: string;
  enName?: string;
  pinyin?: string;
  userType?: string;
  isBot?: boolean;
}

export interface LarkAgentXConversationInfo {
  feedId: string;
  openChatId?: string;
  chatType?: string;
  isP2p?: boolean;
  memberCount?: number;
  name?: string;
}

export interface LarkAgentXSendResult {
  messageId: string;
  openMessageId?: string;
  senderName?: string;
  sentAt: number;
}

export interface PrerequisiteCheckResult {
  ready: boolean;
  reason?: BridgeUnreadyReason | 'invalid_config' | 'python_not_found' | 'larkx_not_importable';
  message?: string;
  pythonPath?: string;
  larkAgentXDir?: string;
  user?: BridgeUserInfo | null;
}

export interface RuntimeServiceState {
  schemaVersion: 1;
  service: {
    boundPort?: number;
    pid?: number;
    startedAt?: string;
    lastHeartbeatAt?: string;
  };
}
