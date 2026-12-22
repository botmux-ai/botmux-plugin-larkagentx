import { describe, it, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPrerequisites, handleInstalled } from '../../src/prerequisites/index.ts';
import { getSettings, saveSettings } from '../../src/server/settings.ts';
import { createDefaultConfig, applyConfigPatch } from '../../src/config/schema.ts';
import { savePluginSettings } from '../../src/config/store.ts';
import commands from '../../src/cli/index.ts';

describe('prerequisites, Dashboard settings and CLI', () => {
  it('validates importability offline and manages non-secret config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'larkagentx-settings-'));
    const pluginHome = join(root, 'home');
    mkdirSync(pluginHome, { recursive: true });
    const fakeDir = join(root, 'fake-larkx');
    mkdirSync(join(fakeDir, 'larkx'), { recursive: true });
    writeFileSync(join(fakeDir, 'larkx', '__init__.py'), "__version__='2.1.0'\n");
    try {
      const config = applyConfigPatch(createDefaultConfig(), { larkAgentX: { larkAgentXDir: fakeDir } }).config;
      await savePluginSettings(pluginHome, config);
      await handleInstalled({ pluginHome });
      const prereq = await checkPrerequisites({ pluginHome, timeoutMs: 5_000 });
      expect(prereq.ready).toBe(true);
      expect(prereq.larkAgentXDir).toBe(fakeDir);

      let memory: Record<string, unknown> = config as unknown as Record<string, unknown>;
      const api = { config: {
        path: join(pluginHome, 'config.json'),
        get: <T>() => memory as T,
        set: () => {},
        replace: (value: Record<string, unknown>) => { memory = value; },
      } };
      const settings = await getSettings(api);
      expect(settings.ok).toBe(true);
      expect(settings.service.online).toBe(false);
      expect(settings.config.larkAgentX.larkAgentXDir).toBe(fakeDir);
      const saved = await saveSettings(api, {
        action: 'saveConfig', patch: { larkAgentX: { accountId: 'work' }, service: { port: 18961 } },
      });
      expect(saved.ok).toBe(true);
      expect((memory.larkAgentX as { accountId: string }).accountId).toBe('work');
      expect((memory.service as { port: number }).port).toBe(18961);
      expect(!JSON.stringify(saved).includes('cookie')).toBeTruthy();

      const configured = await commands['larkagentx:configure'].run({
        args: ['--larkagentx-dir', fakeDir, '--account', 'team', '--port', '18962', '--json'],
      }, api);
      expect(typeof configured).toBe('string');
      expect(JSON.parse(configured as string).config.larkAgentX.accountId).toBe('team');
      const cleared = await commands['larkagentx:clear-cache'].run({ args: ['--json'] }, api);
      expect(JSON.parse(cleared as string).ok).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
