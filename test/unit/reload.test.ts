import { describe, it, expect } from 'bun:test';
import { expectRejects, expectThrows } from '../helpers/expect-error.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImUserBridgeEngine } from '../../src/bridge/engine.ts';
import { PersistentIdCache } from '../../src/state/cache.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { FakeWorker } from '../helpers/fake-worker.ts';

class DeferredWorker extends FakeWorker {
  private release: (() => void) | null = null;
  readonly started: Promise<void>;
  private markStarted: (() => void) | null = null;

  constructor(messageId: string) {
    super();
    this.sendResult = { ...this.sendResult, messageId };
    this.started = new Promise(resolve => { this.markStarted = resolve; });
  }

  override async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === 'send_message') {
      this.calls.push({ method, params });
      this.markStarted?.();
      await new Promise<void>(resolve => { this.release = resolve; });
      return { ...this.sendResult } as T;
    }
    return super.call<T>(method, params);
  }

  finish(): void { this.release?.(); }
}

describe('settings/cache maintenance drains active sends', () => {
  it('coalesces same-account reload, isolates account changes and clears only after drain', async () => {
    const pluginHome = mkdtempSync(join(tmpdir(), 'larkagentx-reload-'));
    const first = new DeferredWorker('9001');
    const second = new DeferredWorker('9002');
    const config = createDefaultConfig();
    const idCache = new PersistentIdCache(pluginHome);
    const engine = new ImUserBridgeEngine({
      settings: { config }, idCache, pluginHome, worker: first, workerFactory: () => second,
    });
    const request = { chatId: '123', scope: 'chat' as const, text: 'same', clientRequestId: 'reload-request' };
    try {
      const initial = engine.send(request);
      await first.started;
      let reloaded = false;
      const reloading = engine.updateSettings({ config }).then(() => { reloaded = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(reloaded).toBe(false);
      const waiting = engine.send(request);
      first.finish();
      expect((await initial).messageId).toBe('9001');
      expect((await waiting).deduplicated).toBe(true);
      await reloading;
      expect(first.closed).toBe(true);
      expect(second.byMethod('send_message').length).toBe(0);
      expect((await engine.send(request)).deduplicated).toBe(true);
      expect(second.byMethod('send_message').length).toBe(0);

      const other = createDefaultConfig();
      other.larkAgentX.accountId = 'other';
      await engine.updateSettings({ config: other });
      const otherResultPromise = engine.send(request);
      await second.started;
      second.finish();
      expect((await otherResultPromise).messageId).toBe('9002');
      expect(second.byMethod('send_message').length).toBe(1);

      const beforeClear = engine.send({ ...request, clientRequestId: 'before-clear' });
      for (let turn = 0; turn < 20 && second.byMethod('send_message').length < 2; turn++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(second.byMethod('send_message').length).toBe(2);
      let cleared = false;
      const clearing = engine.clearCache().then(() => { cleared = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(cleared).toBe(false);
      await expectRejects(engine.send({ ...request, clientRequestId: 'blocked-during-clear' }), /maintenance/);
      second.finish();
      await beforeClear;
      await clearing;
      expect(cleared).toBe(true);
      expect(second.byMethod('clear_cache').length).toBe(1);
    } finally {
      first.finish(); second.finish();
      await engine.close();
      rmSync(pluginHome, { recursive: true, force: true });
    }
  });
});
