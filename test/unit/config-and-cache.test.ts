import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
    assert.equal(config.service.port, 18960);
    assert.equal(config.larkAgentX.larkAgentXDir, '/root/iserver/LarkAgentX');
    assert.equal(config.larkAgentX.pythonPath, '');
    assert.equal(config.larkAgentX.accountId, '');
    assert.equal(normalizeAccountId('a_B-9'), 'a_B-9');
    assert.throws(() => normalizeAccountId('../other'), /accountId/);
    assert.equal(parseServicePort('18961'), 18961);
    assert.throws(() => parseServicePort('0'), /65535/);
    assert.throws(() => normalizeAndValidateConfig({ larkAgentX: { larkAgentXDir: 'relative/path' } }), /absolute/);
    const next = applyConfigPatch(config, {
      larkAgentX: { pythonPath: '/opt/python', larkxHome: '~/.larkx-test', accountId: 'work' },
      service: { port: '18962' },
    }).config;
    assert.equal(next.larkAgentX.pythonPath, '/opt/python');
    assert.equal(next.larkAgentX.accountId, 'work');
    assert.equal(next.service.port, 18962);
    assert.equal(redactConfig(next).larkAgentX.accountId, 'work');
  });

  it('persists only non-secret config with 0600 and keeps account cache namespaces separate', async () => {
    const home = mkdtempSync(join(tmpdir(), 'larkagentx-config-'));
    try {
      const config = applyConfigPatch(createDefaultConfig(), { larkAgentX: { accountId: 'work' } }).config;
      await savePluginSettings(home, config);
      assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600);
      const text = readFileSync(join(home, 'config.json'), 'utf8');
      assert.ok(!text.includes('cookie') && !text.includes('token'));
      assert.equal((await loadPluginSettings(home)).config.larkAgentX.accountId, 'work');
      assert.notEqual(makeCacheNamespaceKey('/x', 'work'), makeCacheNamespaceKey('/x', 'default'));
      assert.notEqual(makeCacheNamespaceKey('/tmp/LarkEnv/A'), makeCacheNamespaceKey('/tmp/larkenv/a'));
      const cache = new PersistentIdCache(home);
      const ns = makeCacheNamespaceKey('/x', 'work');
      await cache.setChatMapping(ns, 'oc_a', { feedId: '123' });
      await cache.setMessageMapping(ns, 'om_a', { messageId: '456', feedId: '123' });
      assert.equal((await cache.getChatMapping(ns, 'oc_a'))?.feedId, '123');
      assert.equal((await cache.getMessageMapping(ns, 'om_a'))?.messageId, '456');
      assert.deepEqual(await cache.getStats(ns), { chats: 1, messages: 1 });
      await cache.clear();
      assert.deepEqual(await cache.getStats(ns), { chats: 0, messages: 0 });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('redacts cookie/session/token material in success and error objects', () => {
    const registry = new SecretRegistry();
    registry.register('very-secret-cookie-value');
    const value = registry.redactUnknown({
      cookie: 'session=raw', accessToken: 'raw-token', nested: 'very-secret-cookie-value', safe: 'ok',
    });
    assert.deepEqual(value, { cookie: '[REDACTED]', accessToken: '[REDACTED]', nested: '[REDACTED]', safe: 'ok' });
    const scrubbed = scrubSecrets('Cookie: session=abc; csrftoken=def; refresh=ghi\nAuthorization: Bearer abcdefghi');
    assert.ok(!scrubbed.includes('session=abc'));
    assert.ok(!scrubbed.includes('csrftoken=def'));
    assert.ok(!scrubbed.includes('refresh=ghi'));
    assert.ok(!scrubbed.includes('abcdefghi'));
  });
});
