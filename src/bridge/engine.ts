import { randomUUID } from 'node:crypto';
import type {
  BridgeUserInfo,
  ImUserBridgeEditorType,
  ImUserBridgeMembersRequest,
  ImUserBridgeMembersResponse,
  ImUserBridgeMention,
  ImUserBridgeReactRequest,
  ImUserBridgeReactResponse,
  ImUserBridgeSendRequest,
  ImUserBridgeSendResponse,
  ImUserBridgeStatusResponse,
  LarkAgentXConversationInfo,
  LarkAgentXMemberItem,
  LarkAgentXMessageItem,
  LarkAgentXMention,
  LarkAgentXSendResult,
  LoadedPluginSettings,
  MentionBotConfig,
  MessageAnchor,
} from '../types.ts';
import { IM_USER_BRIDGE_CAPABILITIES, IM_USER_BRIDGE_FEATURES } from '../types.ts';
import { LarkAgentXWorkerClient, LarkAgentXWorkerError } from '../larkagentx/client.ts';
import { findBestAnchorMatch, isPageOlderThanAnchor } from '../larkagentx/anchor.ts';
import { PersistentIdCache, makeCacheNamespaceKey } from '../state/cache.ts';
import { SecretRegistry, defaultSecretRegistry, formatSafeError } from '../security/redact.ts';
import { BridgeProtocolError } from './errors.ts';
import { validateImUserBridgeAttachments, mergeMessageCandidates } from './attachments.ts';

export { BridgeProtocolError } from './errors.ts';

const NUMERIC_ID_RE = /^\d+$/;
const MAX_ANCHOR_SCAN_PAGES = 5;
const MEMBER_CACHE_TTL_MS = 5 * 60_000;
const MAX_MEMBER_CACHE_CHATS = 200;
const STATUS_READY_CACHE_TTL_MS = 5_000;
const STATUS_ERROR_CACHE_TTL_MS = 2_000;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const MAX_IDEMPOTENCY_ENTRIES = 2_000;
const EDITOR_TYPES = new Set<ImUserBridgeEditorType>(['simple', 'rich', 'markdown', 'post']);

export interface WorkerLike {
  call<T>(method: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<T>;
  close(): Promise<void>;
}

interface CachedStatusEntry { value: ImUserBridgeStatusResponse; expiresAt: number }
interface CachedMembersEntry { members: LarkAgentXMemberItem[]; expiresAt: number }
interface IdempotencyRecord { response: ImUserBridgeSendResponse; fingerprint: string; expiresAt: number }
interface InFlightRecord { promise: Promise<ImUserBridgeSendResponse>; fingerprint: string }

export interface BridgeEngineOptions {
  settings: LoadedPluginSettings;
  idCache: PersistentIdCache;
  pluginHome: string;
  registry?: SecretRegistry;
  statusTimeoutMs?: number;
  statusCacheTtlMs?: number;
  now?: () => number;
  worker?: WorkerLike;
  workerFactory?: (settings: LoadedPluginSettings) => WorkerLike;
}

function isDirectChatType(chatType: string | undefined): boolean {
  const norm = chatType?.trim().toLowerCase();
  return norm === 'p2p' || norm === 'dm' || norm === 'direct' || norm === 'single';
}

function normalizeName(name: string | undefined): string {
  return (name ?? '').normalize('NFKC').trim().toLowerCase();
}

function isBotMember(member: LarkAgentXMemberItem): boolean {
  if (member.isBot === true) return true;
  const type = (member.userType ?? '').toLowerCase();
  return type === 'bot' || type === 'agent' || type === 'app';
}

export function pickTargetBotMember(
  members: readonly LarkAgentXMemberItem[],
  mentionBot: MentionBotConfig,
): LarkAgentXMemberItem | null {
  const targetOpenId = mentionBot.botOpenId?.trim();
  if (targetOpenId) {
    const found = members.find(member => member.openId === targetOpenId);
    if (found) return found;
  }
  const targetName = normalizeName(mentionBot.botName);
  const bots = members.filter(isBotMember);
  if (targetName) {
    const exact = bots.find(member => normalizeName(member.name) === targetName);
    if (exact) return exact;
    const partial = bots.filter(member => {
      const name = normalizeName(member.name);
      return name.includes(targetName) || targetName.includes(name);
    });
    if (partial.length === 1) return partial[0]!;
    return members.find(member => normalizeName(member.name) === targetName) ?? null;
  }
  return bots.length === 1 ? bots[0]! : null;
}

export function applyBotMentionPrefix(
  text: string,
  bot: { userId: string; name: string },
): { text: string; mentions: LarkAgentXMention[] } {
  const name = bot.name.trim() || 'Bot';
  const prefix = `@${name}`;
  const trimmed = text.trimStart();
  const already = trimmed === prefix || trimmed.startsWith(`${prefix} `) || trimmed.startsWith(`${prefix}\n`) || trimmed.startsWith(`${prefix}\t`);
  return {
    text: already ? text : `${prefix} ${text}`,
    mentions: [{ userId: bot.userId, name }],
  };
}

export function validateAndFilterMentions(
  raw: ImUserBridgeMention[] | undefined,
  text: string,
): LarkAgentXMention[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new BridgeProtocolError(400, 'invalid_mentions', 'mentions must be an array.');
  if (raw.length > 50) throw new BridgeProtocolError(400, 'too_many_mentions', 'At most 50 mentions are allowed.');
  const result: LarkAgentXMention[] = [];
  for (const value of raw as unknown[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BridgeProtocolError(400, 'invalid_mention', 'Each mention must be an object.');
    }
    const mention = value as ImUserBridgeMention;
    if (typeof mention.id !== 'string' || !mention.id.trim() || typeof mention.name !== 'string' || !mention.name.trim()
      || (mention.isAll !== undefined && typeof mention.isAll !== 'boolean')) {
      throw new BridgeProtocolError(400, 'invalid_mention', 'Each mention requires non-empty id/name and optional boolean isAll.');
    }
    if (mention.isAll) throw new BridgeProtocolError(400, 'unsupported_mention_all', 'LarkAgentX @all is not supported by the installed composer.');
    const name = mention.name.trim();
    if (text.includes(`@${name}`)) result.push({ userId: mention.id.trim(), name });
  }
  return result;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

export class ImUserBridgeEngine {
  private settings: LoadedPluginSettings;
  private worker: WorkerLike | null;
  private readonly workerFactory: (settings: LoadedPluginSettings) => WorkerLike;
  private readonly idCache: PersistentIdCache;
  private readonly registry: SecretRegistry;
  private readonly statusTimeoutMs: number;
  private readonly statusReadyTtlMs: number;
  private readonly now: () => number;
  private statusCache: CachedStatusEntry | null = null;
  private lastKnownUser: BridgeUserInfo | null = null;
  private readonly membersCache = new Map<string, CachedMembersEntry>();
  private readonly completedRequests = new Map<string, IdempotencyRecord>();
  private readonly inFlightRequests = new Map<string, InFlightRecord>();
  private readonly activeSends = new Set<Promise<unknown>>();
  private maintenanceQueue: Promise<void> = Promise.resolve();
  private sendBlocks = 0;
  private settingsVersion = 0;
  private closed = false;

  constructor(opts: BridgeEngineOptions) {
    this.settings = opts.settings;
    this.idCache = opts.idCache;
    this.registry = opts.registry ?? defaultSecretRegistry;
    this.statusTimeoutMs = opts.statusTimeoutMs ?? 2_500;
    this.statusReadyTtlMs = opts.statusCacheTtlMs ?? STATUS_READY_CACHE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.workerFactory = opts.workerFactory ?? (settings => new LarkAgentXWorkerClient({
      config: settings.config,
      pluginHome: opts.pluginHome,
      registry: this.registry,
    }));
    this.worker = opts.worker ?? null;
  }

  private getWorker(): WorkerLike {
    if (!this.worker) this.worker = this.workerFactory(this.settings);
    return this.worker;
  }

  private async withMaintenance<T>(fn: () => Promise<T>): Promise<T> {
    this.sendBlocks++;
    const run = this.maintenanceQueue.then(async () => {
      await Promise.allSettled([...this.activeSends]);
      return fn();
    });
    this.maintenanceQueue = run.then(() => undefined, () => undefined);
    try { return await run; } finally { this.sendBlocks--; }
  }

  async updateSettings(next: LoadedPluginSettings): Promise<void> {
    await this.withMaintenance(async () => {
      const previous = this.worker;
      this.worker = null;
      this.settings = next;
      this.settingsVersion++;
      this.statusCache = null;
      this.lastKnownUser = null;
      this.membersCache.clear();
      // Idempotency entries remain keyed by account namespace. Active sends have
      // drained, so no old request can delete or overwrite a new generation's state.
      if (previous) await previous.close().catch(() => {});
    });
  }

  getSettings(): LoadedPluginSettings { return this.settings; }

  private getNamespaceKey(): string {
    const cfg = this.settings.config.larkAgentX;
    return makeCacheNamespaceKey(
      `${cfg.larkAgentXDir}|${cfg.larkxHome}`,
      cfg.accountId || 'default',
    );
  }

  private getRequestKey(clientRequestId: string): string {
    return `${this.getNamespaceKey()}\x1f${clientRequestId}`;
  }

  private assertSettingsVersion(version: number): void {
    if (version !== this.settingsVersion) {
      throw new BridgeProtocolError(503, 'settings_reloading', 'Settings changed while resolving the request; no cached mapping was written.');
    }
  }

  async getStatus(opts?: { bypassCache?: boolean }): Promise<ImUserBridgeStatusResponse> {
    const nowMs = this.now();
    const version = this.settingsVersion;
    if (!opts?.bypassCache && this.statusCache && this.statusCache.expiresAt > nowMs) return this.statusCache.value;
    try {
      const result = await this.getWorker().call<{
        authenticated: boolean;
        user: BridgeUserInfo | null;
        version?: string;
        detail?: string;
      }>('status', {}, { timeoutMs: this.statusTimeoutMs });
      const ready = result.authenticated === true && Boolean(result.user);
      if (ready && version === this.settingsVersion) this.lastKnownUser = result.user;
      const status: ImUserBridgeStatusResponse = {
        ok: true,
        platform: 'lark',
        ready,
        authenticated: ready,
        reason: ready ? null : 'auth_expired',
        user: ready ? result.user : null,
        capabilities: [...IM_USER_BRIDGE_CAPABILITIES],
        features: { ...IM_USER_BRIDGE_FEATURES, endpoints: { ...IM_USER_BRIDGE_FEATURES.endpoints } },
        detail: this.registry.redactString(result.detail ?? (ready
          ? `Connected to LarkAgentX${result.version ? ` / larkx ${result.version}` : ''}.`
          : 'LarkAgentX account is not authenticated or has expired.')),
      };
      if (version === this.settingsVersion) {
        this.statusCache = { value: status, expiresAt: nowMs + (ready ? this.statusReadyTtlMs : STATUS_ERROR_CACHE_TTL_MS) };
      }
      return status;
    } catch (error) {
      const reason = error instanceof LarkAgentXWorkerError && error.code === 'auth_expired' ? 'auth_expired' : 'unreachable';
      const status: ImUserBridgeStatusResponse = {
        ok: true,
        platform: 'lark',
        ready: false,
        authenticated: false,
        reason,
        user: null,
        capabilities: [...IM_USER_BRIDGE_CAPABILITIES],
        features: { ...IM_USER_BRIDGE_FEATURES, endpoints: { ...IM_USER_BRIDGE_FEATURES.endpoints } },
        detail: formatSafeError(error, this.registry),
      };
      if (version === this.settingsVersion) {
        this.statusCache = { value: status, expiresAt: nowMs + STATUS_ERROR_CACHE_TTL_MS };
      }
      return status;
    }
  }

  async resolveConversation(chatId: string): Promise<LarkAgentXConversationInfo> {
    const trimmed = chatId.trim();
    if (!trimmed) throw new BridgeProtocolError(400, 'invalid_chat_id', 'chatId is required');
    if (NUMERIC_ID_RE.test(trimmed)) return { feedId: trimmed };
    if (!/^oc_[A-Za-z0-9_-]+$/.test(trimmed)) {
      throw new BridgeProtocolError(400, 'invalid_chat_id', 'chatId must be a numeric larkx chat id or oc_ open chat id.');
    }
    const version = this.settingsVersion;
    const nsKey = this.getNamespaceKey();
    const cached = await this.idCache.getChatMapping(nsKey, trimmed);
    if (cached) {
      return {
        feedId: cached.feedId,
        openChatId: trimmed,
        ...(cached.chatType ? { chatType: cached.chatType } : {}),
        ...(cached.isP2p !== undefined ? { isP2p: cached.isP2p } : {}),
      };
    }
    const info = await this.mapUpstreamErrors(() => this.getWorker().call<LarkAgentXConversationInfo>('resolve_chat', { chatId: trimmed }));
    if (!NUMERIC_ID_RE.test(info.feedId)) throw new BridgeProtocolError(502, 'invalid_worker_response', 'LarkAgentX returned a non-numeric chat id.');
    this.assertSettingsVersion(version);
    await this.idCache.setChatMapping(nsKey, trimmed, info);
    return info;
  }

  async resolveMessageId(opts: { messageId?: string; feedId?: string; anchor?: MessageAnchor }): Promise<string | null> {
    const rawId = opts.messageId?.trim() || opts.anchor?.openMessageId?.trim() || '';
    if (rawId && NUMERIC_ID_RE.test(rawId)) return rawId;
    if (rawId && !/^om_[A-Za-z0-9_-]+$/.test(rawId)) {
      throw new BridgeProtocolError(400, 'invalid_message_id', 'messageId must be numeric or an om_ open message id.');
    }
    const version = this.settingsVersion;
    const nsKey = this.getNamespaceKey();
    if (rawId) {
      const cached = await this.idCache.getMessageMapping(nsKey, rawId);
      if (cached && (!opts.feedId || !cached.feedId || cached.feedId === opts.feedId)) return cached.messageId;
    }
    if (!opts.feedId || (!opts.anchor && !rawId)) return null;
    let beforePosition: string | undefined;
    const seenPages = new Set<string>();
    for (let page = 0; page < MAX_ANCHOR_SCAN_PAGES; page++) {
      const listed = await this.mapUpstreamErrors(() => this.getWorker().call<{
        messages: LarkAgentXMessageItem[];
        hasMore?: boolean;
        beforePosition?: string;
      }>('list_messages', {
        chatId: opts.feedId,
        limit: 100,
        ...(beforePosition ? { beforePosition } : {}),
      }));
      const messages = mergeMessageCandidates(listed.messages ?? []).filter(message => !message.feedId || message.feedId === opts.feedId);
      this.assertSettingsVersion(version);
      if (messages.length === 0) break;
      const signature = `${messages[0]?.messageId}:${messages.at(-1)?.messageId}:${messages.length}`;
      if (seenPages.has(signature)) break;
      seenPages.add(signature);
      const matched = findBestAnchorMatch(messages, { openMessageId: rawId || undefined, anchor: opts.anchor });
      if (matched) {
        if (rawId) await this.idCache.setMessageMapping(nsKey, rawId, { messageId: matched.messageId, feedId: opts.feedId });
        return matched.messageId;
      }
      if (!listed.hasMore || isPageOlderThanAnchor(messages, opts.anchor)) break;
      const oldest = messages.reduce((min, message) => (message.position ?? Number.MAX_SAFE_INTEGER) < (min.position ?? Number.MAX_SAFE_INTEGER) ? message : min, messages[0]!);
      beforePosition = listed.beforePosition ?? (oldest.position !== undefined ? String(oldest.position) : undefined);
      if (!beforePosition) break;
    }
    return null;
  }

  async getMembers(req: ImUserBridgeMembersRequest): Promise<ImUserBridgeMembersResponse> {
    if (req.platform !== undefined && req.platform !== 'lark') throw new BridgeProtocolError(400, 'unsupported_platform', 'Only platform "lark" is supported.');
    if (typeof req.chatId !== 'string' || !req.chatId.trim()) throw new BridgeProtocolError(400, 'invalid_chat_id', 'chatId is required');
    if (req.q !== undefined && typeof req.q !== 'string') throw new BridgeProtocolError(400, 'invalid_request', 'q must be a string');
    if (req.limit !== undefined && (typeof req.limit !== 'number' || !Number.isFinite(req.limit))) throw new BridgeProtocolError(400, 'invalid_request', 'limit must be finite');
    const limit = Math.min(100, Math.max(1, Math.trunc(req.limit ?? 50)));
    const chat = await this.resolveConversation(req.chatId);
    const result = await this.mapUpstreamErrors(() => this.getWorker().call<{ members: LarkAgentXMemberItem[] }>('list_members', {
      chatId: chat.feedId,
      limit,
      ...(req.q?.trim() ? { q: req.q.trim() } : {}),
    }));
    return {
      ok: true,
      platform: 'lark',
      members: result.members.map(member => ({
        id: member.userId,
        name: member.name,
        ...(member.enName ? { enName: member.enName } : {}),
        ...(member.pinyin ? { pinyin: member.pinyin } : {}),
        kind: isBotMember(member) ? 'bot' : 'user',
      })),
      supportsMentionAll: false,
    };
  }

  private async getConversationMembersCached(feedId: string, bypassCache = false): Promise<LarkAgentXMemberItem[]> {
    const key = `${this.getNamespaceKey()}:${feedId}`;
    const version = this.settingsVersion;
    const cached = this.membersCache.get(key);
    if (!bypassCache && cached && cached.expiresAt > this.now()) return cached.members;
    const result = await this.mapUpstreamErrors(() => this.getWorker().call<{ members: LarkAgentXMemberItem[] }>('list_members', { chatId: feedId, limit: 100 }));
    if (this.membersCache.size >= MAX_MEMBER_CACHE_CHATS) {
      const oldest = this.membersCache.keys().next().value;
      if (oldest) this.membersCache.delete(oldest);
    }
    this.assertSettingsVersion(version);
    this.membersCache.set(key, { members: result.members, expiresAt: this.now() + MEMBER_CACHE_TTL_MS });
    return result.members;
  }

  private async buildMentionsAndText(opts: {
    chatInfo: LarkAgentXConversationInfo;
    chatType?: string;
    mentionBot?: MentionBotConfig;
    text: string;
  }): Promise<{ text: string; mentions: LarkAgentXMention[] }> {
    const config = opts.mentionBot;
    if (!config?.enabled || config.isDirectMessage === true || isDirectChatType(opts.chatType)
      || isDirectChatType(opts.chatInfo.chatType) || opts.chatInfo.isP2p === true) {
      return { text: opts.text, mentions: [] };
    }
    if (config.botUserId && NUMERIC_ID_RE.test(config.botUserId.trim())) {
      return applyBotMentionPrefix(opts.text, { userId: config.botUserId.trim(), name: config.botName?.trim() || 'Bot' });
    }
    let members = await this.getConversationMembersCached(opts.chatInfo.feedId);
    let matched = pickTargetBotMember(members, config);
    if (!matched) {
      members = await this.getConversationMembersCached(opts.chatInfo.feedId, true);
      matched = pickTargetBotMember(members, config);
    }
    return matched ? applyBotMentionPrefix(opts.text, { userId: matched.userId, name: matched.name }) : { text: opts.text, mentions: [] };
  }

  private pruneIdempotency(): void {
    for (const [key, entry] of this.completedRequests) if (entry.expiresAt <= this.now()) this.completedRequests.delete(key);
    while (this.completedRequests.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.completedRequests.keys().next().value;
      if (!oldest) break;
      this.completedRequests.delete(oldest);
    }
  }

  async send(req: ImUserBridgeSendRequest): Promise<ImUserBridgeSendResponse> {
    if (req.platform !== undefined && req.platform !== 'lark') throw new BridgeProtocolError(400, 'unsupported_platform', 'Only platform "lark" is supported.');
    if (typeof req.chatId !== 'string' || !req.chatId.trim() || typeof req.text !== 'string') throw new BridgeProtocolError(400, 'invalid_request', 'chatId and text are required');
    if (req.scope !== 'chat' && req.scope !== 'thread') throw new BridgeProtocolError(400, 'invalid_request', 'scope must be "chat" or "thread"');
    if (req.editorType !== undefined && !EDITOR_TYPES.has(req.editorType)) throw new BridgeProtocolError(400, 'invalid_editor_type', 'Unsupported editorType.');
    if (req.editorType === 'post') throw new BridgeProtocolError(400, 'unsupported_post_title', 'Use editorType="markdown"; native post titles are not supported.');
    if (req.title?.trim()) throw new BridgeProtocolError(400, 'unsupported_post_title', 'LarkAgentX post titles are not supported by this plugin.');
    if (req.emojis?.length) throw new BridgeProtocolError(400, 'unsupported_emojis', 'LarkAgentX custom emojis are not supported; use /react.');
    const attachments = validateImUserBridgeAttachments(req.attachments, this.registry);
    if (attachments.some(attachment => attachment.inlineId)) throw new BridgeProtocolError(400, 'unsupported_inline_images', 'Inline images are not supported.');
    if (!attachments.length && !req.text.trim()) throw new BridgeProtocolError(400, 'invalid_request', 'text must be non-empty when attachments are empty');
    if (req.scope === 'thread' && !req.rootMessageId?.trim() && !req.rootMessageAnchor) throw new BridgeProtocolError(400, 'invalid_request', 'rootMessageId or rootMessageAnchor is required for thread scope');
    const explicitMentions = validateAndFilterMentions(req.mentions, req.text);
    const clientRequestId = typeof req.clientRequestId === 'string' && req.clientRequestId.trim()
      ? req.clientRequestId.trim().slice(0, 128)
      : undefined;
    const fingerprint = JSON.stringify(canonicalize({ ...req, clientRequestId: undefined }));
    const requestKey = clientRequestId ? this.getRequestKey(clientRequestId) : undefined;
    if (clientRequestId && requestKey) {
      this.pruneIdempotency();
      const completed = this.completedRequests.get(requestKey);
      if (completed) {
        if (completed.fingerprint !== fingerprint) throw new BridgeProtocolError(409, 'idempotency_conflict', 'clientRequestId was already used with a different request.');
        return { ...completed.response, deduplicated: true };
      }
      const inFlight = this.inFlightRequests.get(requestKey);
      if (inFlight) {
        if (inFlight.fingerprint !== fingerprint) throw new BridgeProtocolError(409, 'idempotency_conflict', 'clientRequestId is in flight with a different request.');
        return { ...(await inFlight.promise), deduplicated: true };
      }
    }
    if (this.closed || this.sendBlocks > 0) {
      throw new BridgeProtocolError(503, 'settings_reloading', 'A settings/cache maintenance operation is draining sends; retry after it completes.');
    }

    const execute = async (): Promise<ImUserBridgeSendResponse> => {
      const chat = await this.resolveConversation(req.chatId);
      let rootMessageId: string | undefined;
      if (req.scope === 'thread') {
        const resolved = await this.resolveMessageId({ messageId: req.rootMessageId, feedId: chat.feedId, anchor: req.rootMessageAnchor });
        if (!resolved) throw new BridgeProtocolError(404, 'thread_root_not_found', 'Could not resolve thread root; refusing to post to the top-level chat.');
        rootMessageId = resolved;
      }
      let replyToMessageId: string | undefined;
      if (req.replyToMessageId?.trim() || req.replyToAnchor) {
        replyToMessageId = await this.resolveMessageId({ messageId: req.replyToMessageId, feedId: chat.feedId, anchor: req.replyToAnchor }) ?? undefined;
        if (!replyToMessageId) throw new BridgeProtocolError(404, 'reply_to_message_not_found', 'Could not resolve quote target; refusing to send without its quote.');
      }
      const content = explicitMentions !== undefined
        ? { text: req.text, mentions: explicitMentions }
        : await this.buildMentionsAndText({ chatInfo: chat, chatType: req.chatType, mentionBot: req.mentionBot, text: req.text });
      const result = await this.mapUpstreamErrors(() => this.getWorker().call<LarkAgentXSendResult & { extraMessageIds?: string[] }>('send_message', {
        chatId: chat.feedId,
        scope: req.scope,
        ...(rootMessageId ? { rootMessageId } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        text: content.text,
        editorType: req.editorType ?? 'rich',
        mentions: content.mentions,
        attachments: attachments.map(({ bytes: _bytes, ...attachment }) => attachment),
        clientRequestId: clientRequestId ?? randomUUID(),
      }, { timeoutMs: attachments.length ? 35_000 : 12_000 }));
      const senderName = result.senderName ?? this.lastKnownUser?.name;
      const response: ImUserBridgeSendResponse = {
        ok: true,
        platform: 'lark',
        messageId: result.messageId,
        ...(result.openMessageId ? { openMessageId: result.openMessageId } : {}),
        ...(senderName ? { senderName } : {}),
        sentAt: result.sentAt,
        ...(result.extraMessageIds?.length ? { extraMessageIds: result.extraMessageIds } : {}),
      };
      if (result.openMessageId && NUMERIC_ID_RE.test(result.messageId)) {
        await this.idCache.setMessageMapping(this.getNamespaceKey(), result.openMessageId, { messageId: result.messageId, feedId: chat.feedId });
      }
      if (clientRequestId && requestKey) this.completedRequests.set(requestKey, { response, fingerprint, expiresAt: this.now() + IDEMPOTENCY_TTL_MS });
      return response;
    };

    const promise = execute();
    this.activeSends.add(promise);
    if (clientRequestId && requestKey) this.inFlightRequests.set(requestKey, { promise, fingerprint });
    try { return await promise; } finally {
      this.activeSends.delete(promise);
      if (requestKey && this.inFlightRequests.get(requestKey)?.promise === promise) this.inFlightRequests.delete(requestKey);
    }
  }

  async react(req: ImUserBridgeReactRequest): Promise<ImUserBridgeReactResponse> {
    if (req.platform !== undefined && req.platform !== 'lark') throw new BridgeProtocolError(400, 'unsupported_platform', 'Only platform "lark" is supported.');
    if (req.action !== undefined && req.action !== 'add' && req.action !== 'remove') throw new BridgeProtocolError(400, 'invalid_request', 'action must be add or remove');
    const values = [req.emoji, req.emojiType, req.reactionType];
    if (values.some(value => value !== undefined && typeof value !== 'string')) throw new BridgeProtocolError(400, 'invalid_request', 'emoji fields must be strings');
    const present = values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim())).map(value => value.trim());
    const emoji = present[0] ?? '';
    if (!emoji || present.some(value => value !== emoji)) throw new BridgeProtocolError(400, 'invalid_request', 'Provide one non-conflicting emoji value.');
    if (emoji.length > 64 || /[\x00-\x1f\x7f]/.test(emoji)) throw new BridgeProtocolError(400, 'invalid_request', 'emoji must be at most 64 safe characters');
    if (!req.messageId?.trim() && !req.messageAnchor) throw new BridgeProtocolError(400, 'invalid_request', 'messageId is required');
    if (this.closed || this.sendBlocks > 0) {
      throw new BridgeProtocolError(503, 'settings_reloading', 'A settings/cache maintenance operation is draining mutations; retry after it completes.');
    }
    const execute = async (): Promise<ImUserBridgeReactResponse> => {
      let feedId: string | undefined;
      if (req.chatId?.trim()) feedId = (await this.resolveConversation(req.chatId)).feedId;
      const messageId = await this.resolveMessageId({ messageId: req.messageId, feedId, anchor: req.messageAnchor });
      if (!messageId) throw new BridgeProtocolError(404, 'message_not_found', 'Could not resolve reaction target; no reaction was sent.');
      await this.mapUpstreamErrors(() => this.getWorker().call('react', { messageId, emoji, action: req.action ?? 'add' }));
      return { ok: true, platform: 'lark', messageId, emoji };
    };
    const promise = execute();
    this.activeSends.add(promise);
    try { return await promise; } finally { this.activeSends.delete(promise); }
  }

  async clearCache(): Promise<void> {
    await this.withMaintenance(async () => {
      const worker = this.getWorker();
      this.worker = null;
      try {
        await worker.call('clear_cache');
        await this.idCache.clear();
        this.completedRequests.clear();
        this.inFlightRequests.clear();
      } finally { await worker.close(); }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.withMaintenance(async () => {
      const worker = this.worker;
      this.worker = null;
      if (worker) await worker.close();
    });
  }

  private async mapUpstreamErrors<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (error) {
      if (error instanceof BridgeProtocolError) throw error;
      if (error instanceof LarkAgentXWorkerError) {
        if (error.code === 'auth_expired') this.statusCache = null;
        throw new BridgeProtocolError(error.status, error.code || 'upstream_error', formatSafeError(error, this.registry));
      }
      throw new BridgeProtocolError(500, 'internal_error', formatSafeError(error, this.registry));
    }
  }
}
