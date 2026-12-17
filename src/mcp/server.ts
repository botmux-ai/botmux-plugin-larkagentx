import { createInterface } from 'node:readline';
import { closeSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import packageJson from '../../package.json' with { type: 'json' };
import type {
  ImUserBridgeAttachment,
  ImUserBridgeReactRequest,
  ImUserBridgeSendRequest,
  MessageAnchor,
} from '../types.ts';
import {
  IM_USER_BRIDGE_MAX_ATTACHMENTS,
  IM_USER_BRIDGE_MAX_FILE_BYTES,
  IM_USER_BRIDGE_MAX_IMAGE_BYTES,
  PACKAGE_NAME,
} from '../types.ts';
import { loadPluginSettings, resolvePluginHome } from '../config/store.ts';
import { PersistentIdCache } from '../state/cache.ts';
import { ImUserBridgeEngine, type WorkerLike } from '../bridge/engine.ts';
import { LarkAgentXWorkerClient } from '../larkagentx/client.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';
import { readSecureFile } from '../security/fs.ts';
import { MCP_TOOLS, type McpToolDefinition } from './catalog.ts';

export { MCP_TOOLS } from './catalog.ts';
export type { McpToolDefinition } from './catalog.ts';

const MAX_MCP_OUTPUT_BYTES = 64 * 1024;
const MAX_MCP_ERROR_BYTES = 8 * 1024;
const MAX_INLINE_DOWNLOAD_BYTES = 512 * 1024;
const TOOL_NAMES = new Set(MCP_TOOLS.map(tool => tool.name));

function formatMcpOutput(value: unknown, registry: SecretRegistry): string {
  const serialized = JSON.stringify(registry.redactUnknown(value) ?? null, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_MCP_OUTPUT_BYTES) return serialized;
  const originalBytes = Buffer.byteLength(serialized, 'utf8');
  let low = 0;
  let high = Math.min(serialized.length, MAX_MCP_OUTPUT_BYTES);
  let best = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = JSON.stringify({ truncated: true, originalBytes, preview: `${serialized.slice(0, middle)}\n...[truncated]` }, null, 2);
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_MCP_OUTPUT_BYTES) { best = candidate; low = middle + 1; } else high = middle - 1;
  }
  return best || JSON.stringify({ truncated: true, originalBytes, preview: '' });
}

function mcpSuccess(value: unknown, registry: SecretRegistry): McpToolCallResult {
  return { content: [{ type: 'text', text: formatMcpOutput(value, registry) }] };
}

function safeMcpError(error: unknown, registry: SecretRegistry): string {
  const message = formatSafeError(error, registry);
  if (Buffer.byteLength(message, 'utf8') <= MAX_MCP_ERROR_BYTES) return message;
  let end = Math.min(message.length, MAX_MCP_ERROR_BYTES);
  while (end > 0 && Buffer.byteLength(`${message.slice(0, end)}...[truncated]`, 'utf8') > MAX_MCP_ERROR_BYTES) end = Math.floor(end / 2);
  return `${message.slice(0, end)}...[truncated]`;
}

async function loadMcpAttachments(raw: unknown): Promise<ImUserBridgeAttachment[] | undefined> {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > IM_USER_BRIDGE_MAX_ATTACHMENTS) throw new Error(`attachments must contain at most ${IM_USER_BRIDGE_MAX_ATTACHMENTS} items.`);
  const loaded: ImUserBridgeAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Each attachment must be an object.');
    const candidate = item as Record<string, unknown>;
    const kind = candidate.kind;
    if (kind !== 'image' && kind !== 'file') throw new Error('Attachment kind must be image or file.');
    if (typeof candidate.mimeType !== 'string') throw new Error('Attachment mimeType is required.');
    const hasPath = candidate.path !== undefined;
    const hasBase64 = candidate.dataBase64 !== undefined;
    if (hasPath === hasBase64) throw new Error('Provide exactly one of attachment path or dataBase64.');
    let dataBase64: string;
    let name: string;
    let size = candidate.size;
    if (hasPath) {
      if (typeof candidate.path !== 'string' || !isAbsolute(candidate.path) || candidate.path.length > 4_096 || candidate.path.includes('\0')) {
        throw new Error('Attachment path must be a bounded absolute local path.');
      }
      const filePath = resolvePath(candidate.path);
      const bytes = await readSecureFile(filePath, {
        maxBytes: kind === 'image' ? IM_USER_BRIDGE_MAX_IMAGE_BYTES : IM_USER_BRIDGE_MAX_FILE_BYTES,
        rejectHardlinks: true,
      });
      dataBase64 = bytes.toString('base64');
      name = typeof candidate.name === 'string' ? candidate.name : basename(filePath);
      size = bytes.length;
    } else {
      if (typeof candidate.dataBase64 !== 'string' || typeof candidate.name !== 'string') throw new Error('Base64 attachments require dataBase64 and name.');
      dataBase64 = candidate.dataBase64;
      name = candidate.name;
    }
    loaded.push({
      kind, name, mimeType: candidate.mimeType, dataBase64,
      ...(typeof size === 'number' ? { size } : {}),
      ...(typeof candidate.width === 'number' ? { width: candidate.width } : {}),
      ...(typeof candidate.height === 'number' ? { height: candidate.height } : {}),
    });
  }
  return loaded;
}

function asAnchor(value: unknown): MessageAnchor | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as MessageAnchor : undefined;
}

function requireConfirm(args: Record<string, unknown>): void {
  if (args.confirm !== true) throw new Error('This write operation requires confirm=true after explicit user approval.');
}

function saveDownload(path: string, bytes: Buffer): string {
  if (!isAbsolute(path) || path.length > 4_096 || path.includes('\0')) throw new Error('outputPath must be a bounded absolute path.');
  const output = resolvePath(path);
  const fd = openSync(output, 'wx', 0o600);
  try { writeFileSync(fd, bytes); } catch (error) {
    try { unlinkSync(output); } catch { /* best-effort cleanup of our new file */ }
    throw error;
  } finally { closeSync(fd); }
  return output;
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export async function executeMcpTool(
  name: string,
  rawArgs: unknown,
  opts?: { pluginHome?: string; worker?: WorkerLike },
): Promise<McpToolCallResult> {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
  const pluginHome = resolvePluginHome({ pluginHome: opts?.pluginHome });
  const registry = new SecretRegistry();
  if (!TOOL_NAMES.has(name)) return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  let engine: ImUserBridgeEngine | null = null;
  try {
    const settings = await loadPluginSettings(pluginHome);
    const worker = opts?.worker ?? new LarkAgentXWorkerClient({ config: settings.config, pluginHome, registry });
    engine = new ImUserBridgeEngine({ settings, idCache: new PersistentIdCache(pluginHome), pluginHome, registry, worker });

    if (name === 'larkagentx_status') return mcpSuccess(await engine.getStatus({ bypassCache: args.fresh === true }), registry);
    if (name === 'larkagentx_resolve_chat') return mcpSuccess(await engine.resolveConversation(String(args.chatId ?? '')), registry);
    if (name === 'larkagentx_list_messages') {
      const chat = await engine.resolveConversation(String(args.chatId ?? ''));
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 20;
      return mcpSuccess(await worker.call('list_messages', {
        chatId: chat.feedId, limit,
        ...(typeof args.beforePosition === 'string' ? { beforePosition: args.beforePosition } : {}),
      }), registry);
    }
    if (name === 'larkagentx_list_members') {
      return mcpSuccess(await engine.getMembers({
        platform: 'lark', chatId: String(args.chatId ?? ''),
        ...(typeof args.q === 'string' ? { q: args.q } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      }), registry);
    }
    if (name === 'larkagentx_send_message') {
      const result = await engine.send({
        platform: 'lark',
        chatId: String(args.chatId ?? ''),
        scope: args.scope === 'thread' ? 'thread' : 'chat',
        text: String(args.text ?? ''),
        ...(typeof args.editorType === 'string' ? { editorType: args.editorType as ImUserBridgeSendRequest['editorType'] } : {}),
        ...(typeof args.rootMessageId === 'string' ? { rootMessageId: args.rootMessageId } : {}),
        ...(asAnchor(args.rootMessageAnchor) ? { rootMessageAnchor: asAnchor(args.rootMessageAnchor) } : {}),
        ...(typeof args.replyToMessageId === 'string' ? { replyToMessageId: args.replyToMessageId } : {}),
        ...(asAnchor(args.replyToAnchor) ? { replyToAnchor: asAnchor(args.replyToAnchor) } : {}),
        ...(Array.isArray(args.mentions) ? { mentions: args.mentions as ImUserBridgeSendRequest['mentions'] } : {}),
        ...(args.attachments !== undefined ? { attachments: await loadMcpAttachments(args.attachments) } : {}),
        ...(args.mentionBot && typeof args.mentionBot === 'object' ? { mentionBot: args.mentionBot as ImUserBridgeSendRequest['mentionBot'] } : {}),
        ...(typeof args.clientRequestId === 'string' ? { clientRequestId: args.clientRequestId } : {}),
      });
      return mcpSuccess(result, registry);
    }
    if (name === 'larkagentx_add_reaction' || name === 'larkagentx_remove_reaction') {
      if (name.endsWith('remove_reaction')) requireConfirm(args);
      const result = await engine.react({
        platform: 'lark',
        action: name.endsWith('remove_reaction') ? 'remove' : 'add',
        messageId: String(args.messageId ?? ''), emoji: String(args.emoji ?? ''),
        ...(typeof args.chatId === 'string' ? { chatId: args.chatId } : {}),
        ...(asAnchor(args.messageAnchor) ? { messageAnchor: asAnchor(args.messageAnchor) } : {}),
      } as ImUserBridgeReactRequest);
      return mcpSuccess(result, registry);
    }

    if (name === 'larkagentx_search') {
      const searchChatId = typeof args.chatId === 'string' && args.chatId
        ? (await engine.resolveConversation(args.chatId)).feedId
        : undefined;
      return mcpSuccess(await worker.call('search', {
        query: String(args.query ?? ''),
        ...(searchChatId ? { chatId: searchChatId } : {}),
        limit: typeof args.limit === 'number' ? Math.max(1, Math.min(100, Math.trunc(args.limit))) : 20,
      }), registry);
    }

    const feedId = typeof args.chatId === 'string' && args.chatId
      ? (await engine.resolveConversation(args.chatId)).feedId
      : undefined;
    const numericMessageId = await engine.resolveMessageId({
      messageId: String(args.messageId ?? ''), feedId, anchor: asAnchor(args.messageAnchor),
    });
    if (!numericMessageId) throw new Error('Message could not be resolved unambiguously; no operation was performed.');
    if (name === 'larkagentx_recall_message') {
      requireConfirm(args);
      return mcpSuccess(await worker.call('recall_message', { messageId: numericMessageId }), registry);
    }
    if (name === 'larkagentx_forward_message') {
      requireConfirm(args);
      const target = await engine.resolveConversation(String(args.targetChatId ?? ''));
      return mcpSuccess(await worker.call('forward_message', { messageId: numericMessageId, targetChatId: target.feedId }), registry);
    }
    if (name === 'larkagentx_download_media') {
      const downloaded = await worker.call<{
        dataBase64: string; mimeType?: string; name?: string; size?: number;
      }>('download_media', {
        messageId: numericMessageId,
        mediaType: String(args.mediaType ?? ''),
        ...(typeof args.mediaKey === 'string' ? { mediaKey: args.mediaKey } : {}),
      });
      if (typeof downloaded.dataBase64 !== 'string') throw new Error('Worker returned no media content.');
      const bytes = Buffer.from(downloaded.dataBase64, 'base64');
      if (!bytes.length || bytes.toString('base64') !== downloaded.dataBase64 || bytes.length > IM_USER_BRIDGE_MAX_FILE_BYTES) throw new Error('Worker returned invalid or oversized media content.');
      if (typeof args.outputPath === 'string') {
        const path = saveDownload(args.outputPath, bytes);
        return mcpSuccess({ ok: true, path, size: bytes.length, name: downloaded.name, mimeType: downloaded.mimeType }, registry);
      }
      if (bytes.length > MAX_INLINE_DOWNLOAD_BYTES) throw new Error('Media exceeds 512 KiB; provide outputPath to save it without truncation.');
      return mcpSuccess({ ...downloaded, size: bytes.length }, registry);
    }
    throw new Error('Unreachable MCP tool dispatch.');
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: safeMcpError(error, registry) }] };
  } finally { if (engine) await engine.close().catch(() => {}); }
}

export async function handleJsonRpcMessage(
  msg: Record<string, unknown>,
  opts?: { pluginHome?: string; worker?: WorkerLike },
): Promise<Record<string, unknown> | null> {
  const id = Object.hasOwn(msg, 'id') ? msg.id : undefined;
  const method = typeof msg.method === 'string' ? msg.method : '';
  if (id === undefined) return null;
  if (method === 'initialize') {
    const params = msg.params && typeof msg.params === 'object' ? msg.params as Record<string, unknown> : {};
    return { jsonrpc: '2.0', id, result: {
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name: PACKAGE_NAME, version: packageJson.version },
    } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  if (method === 'tools/call') {
    const params = msg.params && typeof msg.params === 'object' ? msg.params as Record<string, unknown> : {};
    return { jsonrpc: '2.0', id, result: await executeMcpTool(typeof params.name === 'string' ? params.name : '', params.arguments, opts) };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export function runStdioMcpServer(opts?: { pluginHome?: string }): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    void handleJsonRpcMessage(parsed as Record<string, unknown>, opts).then(response => {
      if (response !== null) process.stdout.write(`${JSON.stringify(response)}\n`);
    }).catch(error => {
      const id = (parsed as Record<string, unknown>).id;
      if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: formatSafeError(error) } })}\n`);
    });
  });
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolvePath(process.argv[1])); } catch {
    return resolvePath(fileURLToPath(import.meta.url)) === resolvePath(process.argv[1]);
  }
}
if (isExecutedDirectly()) runStdioMcpServer();
