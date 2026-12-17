import { join, resolve } from 'node:path';
import type { RuntimeServiceState } from '../types.ts';
import {
  acquireSecureLock,
  ensureSecureDir,
  readSecureFileIfExists,
  writeSecureFileAtomic,
} from '../security/fs.ts';

export interface CachedChatMapping {
  feedId: string;
  chatType?: string;
  isP2p?: boolean;
  updatedAt: number;
}

export interface CachedMessageMapping {
  messageId: string;
  feedId?: string;
  updatedAt: number;
}

interface PersistedIdCacheFile {
  schemaVersion: 1;
  namespaces: Record<
    string,
    {
      openChatToFeed: Record<string, CachedChatMapping>;
      openMessageToId: Record<string, CachedMessageMapping>;
    }
  >;
}

const MAX_CACHE_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_STATE_FILE_BYTES = 256 * 1024; // 256 KiB
const DEFAULT_MAX_CHATS = 2_000;
const DEFAULT_MAX_MESSAGES = 10_000;
const MAX_NAMESPACES = 16;

function createEmptyCacheFile(): PersistedIdCacheFile {
  return { schemaVersion: 1, namespaces: {} };
}

export function createEmptyServiceState(): RuntimeServiceState {
  return { schemaVersion: 1, service: {} };
}

function pruneMapByUpdatedAt<T extends { updatedAt: number }>(
  record: Record<string, T>,
  maxEntries: number,
): Record<string, T> {
  const entries = Object.entries(record);
  if (entries.length <= maxEntries) return record;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const out: Record<string, T> = {};
  for (const [key, val] of entries.slice(0, maxEntries)) {
    out[key] = val;
  }
  return out;
}

export function makeCacheNamespaceKey(environmentKey: string, accountId?: string | number): string {
  const norm = environmentKey.trim().replace(/\/+$/, '');
  return accountId !== undefined && accountId !== '' ? `${norm}#acct=${accountId}` : norm;
}

/**
 * Durable, crash-safe, bounded LRU cache for `oc_... -> feedId` and `om_... -> messageId`
 * mappings. Persisted atomically with 0600 permissions inside `$BOTMUX_PLUGIN_HOME/id-cache.json`.
 */
export class PersistentIdCache {
  readonly filePath: string;
  private readonly lockPath: string;
  private readonly maxChats: number;
  private readonly maxMessages: number;
  private cache: PersistedIdCacheFile | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    pluginHome: string,
    opts?: { maxChats?: number; maxMessages?: number },
  ) {
    const absHome = resolve(pluginHome);
    this.filePath = join(absHome, 'id-cache.json');
    this.lockPath = join(absHome, '.id-cache.lock');
    this.maxChats = Math.max(10, opts?.maxChats ?? DEFAULT_MAX_CHATS);
    this.maxMessages = Math.max(10, opts?.maxMessages ?? DEFAULT_MAX_MESSAGES);
  }

  private async loadInternal(): Promise<PersistedIdCacheFile> {
    if (this.cache) return this.cache;
    const raw = await readSecureFileIfExists(this.filePath, {
      maxBytes: MAX_CACHE_FILE_BYTES,
      requireMode0600: true,
      rejectHardlinks: false,
    });
    if (!raw) {
      this.cache = createEmptyCacheFile();
      return this.cache;
    }
    try {
      const parsed = JSON.parse(raw.toString('utf8')) as Partial<PersistedIdCacheFile>;
      if (
        parsed &&
        parsed.schemaVersion === 1 &&
        parsed.namespaces &&
        typeof parsed.namespaces === 'object' &&
        !Array.isArray(parsed.namespaces)
      ) {
        this.cache = {
          schemaVersion: 1,
          namespaces: parsed.namespaces,
        };
        return this.cache;
      }
    } catch {
      // Corrupt cache file can be rebuilt cleanly through read-only LarkAgentX calls
    }
    this.cache = createEmptyCacheFile();
    return this.cache;
  }

  private getOrCreateNamespace(
    data: PersistedIdCacheFile,
    nsKey: string,
  ): {
    openChatToFeed: Record<string, CachedChatMapping>;
    openMessageToId: Record<string, CachedMessageMapping>;
  } {
    let ns = data.namespaces[nsKey];
    if (!ns) {
      ns = { openChatToFeed: {}, openMessageToId: {} };
      data.namespaces[nsKey] = ns;
      const keys = Object.keys(data.namespaces);
      if (keys.length > MAX_NAMESPACES) {
        for (const staleKey of keys.slice(0, keys.length - MAX_NAMESPACES)) {
          if (staleKey !== nsKey) {
            delete data.namespaces[staleKey];
          }
        }
      }
    }
    return ns;
  }

  private enqueuePersist(mutator: (data: PersistedIdCacheFile) => void): Promise<void> {
    const run = this.writeQueue.then(async () => {
      const lock = await acquireSecureLock(this.lockPath);
      try {
        // Reload latest from disk under lock so concurrent processes never lose entries
        this.cache = null;
        const data = await this.loadInternal();
        mutator(data);
        await writeSecureFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`);
        this.cache = data;
      } finally {
        await lock.release();
      }
    });
    this.writeQueue = run.catch(() => {});
    return run;
  }

  async getChatMapping(nsKey: string, openChatId: string): Promise<CachedChatMapping | null> {
    const data = await this.loadInternal();
    const entry = data.namespaces[nsKey]?.openChatToFeed?.[openChatId];
    if (!entry || !/^\d+$/.test(entry.feedId)) return null;
    return entry;
  }

  async setChatMapping(
    nsKey: string,
    openChatId: string,
    mapping: { feedId: string; chatType?: string; isP2p?: boolean },
  ): Promise<void> {
    if (!openChatId || !/^\d+$/.test(mapping.feedId)) return;
    await this.enqueuePersist(data => {
      const ns = this.getOrCreateNamespace(data, nsKey);
      ns.openChatToFeed[openChatId] = {
        feedId: mapping.feedId,
        ...(mapping.chatType ? { chatType: mapping.chatType } : {}),
        ...(mapping.isP2p !== undefined ? { isP2p: mapping.isP2p } : {}),
        updatedAt: Date.now(),
      };
      ns.openChatToFeed = pruneMapByUpdatedAt(ns.openChatToFeed, this.maxChats);
    });
  }

  async getMessageMapping(
    nsKey: string,
    openMessageId: string,
  ): Promise<CachedMessageMapping | null> {
    const data = await this.loadInternal();
    const entry = data.namespaces[nsKey]?.openMessageToId?.[openMessageId];
    if (!entry || !/^\d+$/.test(entry.messageId)) return null;
    return entry;
  }

  async setMessageMapping(
    nsKey: string,
    openMessageId: string,
    mapping: { messageId: string; feedId?: string },
  ): Promise<void> {
    if (!openMessageId || !/^\d+$/.test(mapping.messageId)) return;
    await this.enqueuePersist(data => {
      const ns = this.getOrCreateNamespace(data, nsKey);
      ns.openMessageToId[openMessageId] = {
        messageId: mapping.messageId,
        ...(mapping.feedId ? { feedId: mapping.feedId } : {}),
        updatedAt: Date.now(),
      };
      ns.openMessageToId = pruneMapByUpdatedAt(ns.openMessageToId, this.maxMessages);
    });
  }

  async getStats(nsKey?: string): Promise<{ chats: number; messages: number }> {
    const data = await this.loadInternal();
    if (nsKey) {
      const ns = data.namespaces[nsKey];
      return {
        chats: Object.keys(ns?.openChatToFeed ?? {}).length,
        messages: Object.keys(ns?.openMessageToId ?? {}).length,
      };
    }
    let chats = 0;
    let messages = 0;
    for (const ns of Object.values(data.namespaces)) {
      chats += Object.keys(ns.openChatToFeed ?? {}).length;
      messages += Object.keys(ns.openMessageToId ?? {}).length;
    }
    return { chats, messages };
  }

  async clear(): Promise<void> {
    await this.enqueuePersist(data => {
      data.namespaces = {};
    });
  }
}

export class RuntimeStateStore {
  readonly filePath: string;
  private readonly lockPath: string;
  private readonly pluginHome: string;

  constructor(pluginHome: string) {
    this.pluginHome = resolve(pluginHome);
    this.filePath = join(this.pluginHome, 'state.json');
    this.lockPath = join(this.pluginHome, '.state.lock');
  }

  async load(): Promise<RuntimeServiceState> {
    const raw = await readSecureFileIfExists(this.filePath, {
      maxBytes: MAX_STATE_FILE_BYTES,
      requireMode0600: true,
      rejectHardlinks: false,
    });
    if (!raw) return createEmptyServiceState();
    try {
      const parsed = JSON.parse(raw.toString('utf8')) as Partial<RuntimeServiceState>;
      if (parsed && parsed.schemaVersion === 1 && parsed.service && typeof parsed.service === 'object') {
        return {
          schemaVersion: 1,
          service: { ...parsed.service },
        };
      }
    } catch {
      // Ignore corrupt runtime metadata
    }
    return createEmptyServiceState();
  }

  async update(mutator: (state: RuntimeServiceState) => void): Promise<RuntimeServiceState> {
    await ensureSecureDir(this.pluginHome);
    const lock = await acquireSecureLock(this.lockPath);
    try {
      const state = await this.load();
      mutator(state);
      await writeSecureFileAtomic(this.filePath, `${JSON.stringify(state, null, 2)}\n`);
      return state;
    } finally {
      await lock.release();
    }
  }
}
