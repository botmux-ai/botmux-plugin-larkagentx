import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
      assert.equal(reloaded, false, 'reload must wait for the active send');
      const waiting = engine.send(request);
      first.finish();
      assert.equal((await initial).messageId, '9001');
      assert.equal((await waiting).deduplicated, true);
      await reloading;
      assert.equal(first.closed, true);
      assert.equal(second.byMethod('send_message').length, 0, 'same namespace must not resend after reload');
      assert.equal((await engine.send(request)).deduplicated, true);
      assert.equal(second.byMethod('send_message').length, 0);

      const other = createDefaultConfig();
      other.larkAgentX.accountId = 'other';
      await engine.updateSettings({ config: other });
      const otherResultPromise = engine.send(request);
      await second.started;
      second.finish();
      assert.equal((await otherResultPromise).messageId, '9002');
      assert.equal(second.byMethod('send_message').length, 1, 'different account must not replay old account response');

      const beforeClear = engine.send({ ...request, clientRequestId: 'before-clear' });
      for (let turn = 0; turn < 20 && second.byMethod('send_message').length < 2; turn++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(second.byMethod('send_message').length, 2);
      let cleared = false;
      const clearing = engine.clearCache().then(() => { cleared = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cleared, false);
      await assert.rejects(engine.send({ ...request, clientRequestId: 'blocked-during-clear' }), /maintenance/);
      second.finish();
      await beforeClear;
      await clearing;
      assert.equal(cleared, true);
      assert.equal(second.byMethod('clear_cache').length, 1);
    } finally {
      first.finish(); second.finish();
      await engine.close();
      rmSync(pluginHome, { recursive: true, force: true });
    }
  });
});
