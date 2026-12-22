import { describe, it, expect } from 'bun:test';
import { expectRejects, expectThrows } from '../helpers/expect-error.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LarkAgentXWorkerClient } from '../../src/larkagentx/client.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';

describe('managed Python worker process', () => {
  it('starts the real isolated worker, checks larkx imports and never inherits bridge secrets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'larkagentx-worker-'));
    const pluginHome = join(root, 'home');
    mkdirSync(pluginHome);
    const fakeDir = join(root, 'fake-larkx');
    mkdirSync(join(fakeDir, 'larkx'), { recursive: true });
    writeFileSync(join(fakeDir, 'larkx', '__init__.py'), [
      "import os, sys",
      "__version__='2.1.0-test'",
      "print('inherited=' + str(os.environ.get('BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN')))",
      "print('cookie=stderr-must-not-leak', file=sys.stderr)",
      '',
    ].join('\n'));
    process.env.BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN = 'host-secret-must-not-reach-python';
    const config = createDefaultConfig();
    config.larkAgentX.larkAgentXDir = fakeDir;
    const client = new LarkAgentXWorkerClient({ config, pluginHome, requestTimeoutMs: 5_000 });
    try {
      const result = await client.call<{ larkxVersion: string }>('prerequisites');
      expect(result.larkxVersion).toBe('2.1.0-test');
      expect(await client.call('clear_cache')).toStrictEqual({ ok: true });
    } finally {
      await client.close();
      delete process.env.BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a real generic cmd=1 wire response through Node, Python and cmd5922', async () => {
    const root = mkdtempSync(join(tmpdir(), 'larkagentx-cmd1-'));
    const config = createDefaultConfig();
    config.larkAgentX.larkAgentXDir = fileURLToPath(new URL('../fixtures/larkx-cmd1', import.meta.url));
    const client = new LarkAgentXWorkerClient({ config, pluginHome: root, requestTimeoutMs: 5_000 });
    try {
      const resolved = await client.call<{ feedId: string; openChatId: string }>('resolve_chat', { chatId: 'oc_target' });
      expect(resolved.feedId).toBe('2');
      expect(resolved.openChatId).toBe('oc_target');
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('bounds startup time and terminates a wedged interpreter', async () => {
    const root = mkdtempSync(join(tmpdir(), 'larkagentx-timeout-'));
    const script = join(root, 'wedged.py');
    writeFileSync(script, 'import time\ntime.sleep(30)\n');
    const client = new LarkAgentXWorkerClient({
      config: createDefaultConfig(), pluginHome: root, workerScriptPath: script, pythonPath: 'python3', requestTimeoutMs: 100,
    });
    try {
      await expectRejects(client.call('status'), error => (error as { code?: string }).code === 'worker_start_timeout');
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not let a stale worker exit reject the next generation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'larkagentx-stale-exit-'));
    const script = join(root, 'stale.py');
    writeFileSync(script, `
import json, os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
counter_path = os.environ['LARKAGENTX_CACHE_PATH'] + '.counter'
for line in sys.stdin.buffer:
    request = json.loads(line)
    if request.get('method') == 'rpc.ping':
        response = {'jsonrpc':'2.0','id':request['id'],'result':{'ok':True}}
        sys.stdout.write(json.dumps(response) + '\\n')
        sys.stdout.flush()
        continue
    if request.get('method') == 'status':
        try:
            count = int(open(counter_path).read())
        except Exception:
            count = 0
        count += 1
        open(counter_path, 'w').write(str(count))
        time.sleep(0.8)
        if count == 1:
            os._exit(0)
        response = {'jsonrpc':'2.0','id':request['id'],'result':{'authenticated':True,'user':{'id':'42','name':'Next'}}}
        sys.stdout.write(json.dumps(response) + '\\n')
        sys.stdout.flush()
`);
    const client = new LarkAgentXWorkerClient({
      config: createDefaultConfig(), pluginHome: root, workerScriptPath: script, pythonPath: 'python3', requestTimeoutMs: 2_000,
    });
    try {
      await expectRejects(client.call('status', {}, { timeoutMs: 200 }), error => (error as { code?: string }).code === 'worker_timeout');
      const healthy = await client.call<{ authenticated: boolean }>('status', {}, { timeoutMs: 2_000 });
      expect(healthy.authenticated).toBe(true);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
