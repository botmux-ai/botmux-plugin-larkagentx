import { describe, it, expect } from 'bun:test';
import { expectRejects, expectThrows } from '../helpers/expect-error.ts';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyConfigPatch,
  createDefaultConfig,
  normalizeAndValidateConfig,
  normalizeAccountId,
  parseServicePort,
  redactConfig,
} from '../../src/config/schema.ts';
import { loadPluginSettings, savePluginSettings } from '../../src/config/store.ts';
import { PersistentIdCache, makeCacheNamespaceKey } from '../../src/state/cache.ts';
import { SecretRegistry, scrubSecrets } from '../../src/security/redact.ts';

describe('configuration, persistent cache and redaction', () => {
  it('uses the required plugin defaults and validates bounded paths/accounts/ports', () => {
    const config = createDefaultConfig();
    expect(config.service.port).toBe(18960);
    expect(config.larkAgentX.larkAgentXDir).toBe('/root/iserver/LarkAgentX');
    expect(config.larkAgentX.pythonPath).toBe('');
    expect(config.larkAgentX.accountId).toBe('');
    expect(normalizeAccountId('a_B-9')).toBe('a_B-9');
    expectThrows(() => normalizeAccountId('../other'), /accountId/);
    expect(parseServicePort('18961')).toBe(18961);
    expectThrows(() => parseServicePort('0'), /65535/);
    expectThrows(() => normalizeAndValidateConfig({ larkAgentX: { larkAgentXDir: 'relative/path' } }), /absolute/);
    const next = applyConfigPatch(config, {
      larkAgentX: { pythonPath: '/opt/python', larkxHome: '~/.larkx-test', accountId: 'work' },
      service: { port: '18962' },
    }).config;
    expect(next.larkAgentX.pythonPath).toBe('/opt/python');
    expect(next.larkAgentX.accountId).toBe('work');
    expect(next.service.port).toBe(18962);
    expect(redactConfig(next).larkAgentX.accountId).toBe('work');
  });

  it('persists only non-secret config with 0600 and keeps account cache namespaces separate', async () => {
    const home = mkdtempSync(join(tmpdir(), 'larkagentx-config-'));
    try {
      const config = applyConfigPatch(createDefaultConfig(), { larkAgentX: { accountId: 'work' } }).config;
      await savePluginSettings(home, config);
      expect(statSync(join(home, 'config.json')).mode & 0o777).toBe(0o600);
      const text = readFileSync(join(home, 'config.json'), 'utf8');
      expect(!text.includes('cookie') && !text.includes('token')).toBeTruthy();
      expect((await loadPluginSettings(home)).config.larkAgentX.accountId).toBe('work');
      expect(makeCacheNamespaceKey('/x', 'work')).not.toBe(makeCacheNamespaceKey('/x', 'default'));
      expect(makeCacheNamespaceKey('/tmp/LarkEnv/A')).not.toBe(makeCacheNamespaceKey('/tmp/larkenv/a'));
      const cache = new PersistentIdCache(home);
      const ns = makeCacheNamespaceKey('/x', 'work');
      await cache.setChatMapping(ns, 'oc_a', { feedId: '123' });
      await cache.setMessageMapping(ns, 'om_a', { messageId: '456', feedId: '123' });
      expect((await cache.getChatMapping(ns, 'oc_a'))?.feedId).toBe('123');
      expect((await cache.getMessageMapping(ns, 'om_a'))?.messageId).toBe('456');
      expect(await cache.getStats(ns)).toStrictEqual({ chats: 1, messages: 1 });
      await cache.clear();
      expect(await cache.getStats(ns)).toStrictEqual({ chats: 0, messages: 0 });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('redacts cookie/session/token material in success and error objects', () => {
    const registry = new SecretRegistry();
    registry.register('very-secret-cookie-value');
    const value = registry.redactUnknown({
      cookie: 'session=raw', accessToken: 'raw-token', nested: 'very-secret-cookie-value', safe: 'ok',
    });
    expect(value).toStrictEqual({ cookie: '[REDACTED]', accessToken: '[REDACTED]', nested: '[REDACTED]', safe: 'ok' });
    const scrubbed = scrubSecrets('Cookie: session=abc; csrftoken=def; refresh=ghi\nAuthorization: Bearer abcdefghi');
    expect(!scrubbed.includes('session=abc')).toBeTruthy();
    expect(!scrubbed.includes('csrftoken=def')).toBeTruthy();
    expect(!scrubbed.includes('refresh=ghi')).toBeTruthy();
    expect(!scrubbed.includes('abcdefghi')).toBeTruthy();
  });
});
