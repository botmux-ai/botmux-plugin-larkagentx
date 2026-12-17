import { realpathSync } from 'node:fs';
import { basename, dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrerequisiteCheckResult } from '../types.ts';
import { PLUGIN_ID, PREREQUISITE_NOT_READY_NOTICE } from '../types.ts';
import { loadPluginSettings, resolvePluginHome } from '../config/store.ts';
import { ensureSecureDir } from '../security/fs.ts';
import { LarkAgentXWorkerClient, LarkAgentXWorkerError } from '../larkagentx/client.ts';
import { SecretRegistry, formatSafeError } from '../security/redact.ts';

export function resolvePrerequisitesPluginHome(explicit?: string): string {
  if (explicit?.trim()) return resolvePath(explicit.trim());
  if (process.env.BOTMUX_PLUGIN_HOME?.trim()) return resolvePath(process.env.BOTMUX_PLUGIN_HOME.trim());
  const cwd = process.cwd();
  if (basename(cwd) === 'dist' && basename(dirname(cwd)) === PLUGIN_ID) return dirname(cwd);
  return resolvePluginHome();
}

function buildMessage(detail: string): string {
  const full = `${PREREQUISITE_NOT_READY_NOTICE}。${detail}`;
  return full.length < 290 ? full : `${full.slice(0, 286)}…`;
}

export async function checkPrerequisites(opts?: {
  pluginHome?: string;
  timeoutMs?: number;
}): Promise<PrerequisiteCheckResult> {
  const pluginHome = resolvePrerequisitesPluginHome(opts?.pluginHome);
  const registry = new SecretRegistry();
  let settings;
  try { settings = await loadPluginSettings(pluginHome); } catch (error) {
    return {
      ready: false,
      reason: 'invalid_config',
      message: buildMessage(`配置无效：${formatSafeError(error, registry)}`),
    };
  }
  const cfg = settings.config.larkAgentX;
  const client = new LarkAgentXWorkerClient({
    config: settings.config,
    pluginHome,
    registry,
    requestTimeoutMs: opts?.timeoutMs ?? 8_000,
  });
  try {
    const result = await client.call<{
      pythonVersion?: string;
      larkxVersion?: string;
      pythonPath?: string;
    }>('prerequisites', {}, { timeoutMs: opts?.timeoutMs ?? 8_000 });
    return {
      ready: true,
      pythonPath: result.pythonPath ?? cfg.pythonPath,
      larkAgentXDir: cfg.larkAgentXDir,
      message: `Python ${result.pythonVersion ?? 'unknown'} / larkx ${result.larkxVersion ?? 'unknown'} 可用；未启动 Listener 或 AgentDispatcher`,
    };
  } catch (error) {
    const reason = error instanceof LarkAgentXWorkerError && error.code === 'larkx_not_importable'
      ? 'larkx_not_importable'
      : 'python_not_found';
    return {
      ready: false,
      reason,
      pythonPath: cfg.pythonPath,
      larkAgentXDir: cfg.larkAgentXDir,
      message: buildMessage(`Python/larkx 前置检查失败：${formatSafeError(error, registry)}`),
    };
  } finally { await client.close(); }
}

export async function handleInstalled(opts?: { pluginHome?: string }): Promise<void> {
  await ensureSecureDir(resolvePrerequisitesPluginHome(opts?.pluginHome));
}

export default checkPrerequisites;

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolvePath(process.argv[1])); } catch {
    return resolvePath(fileURLToPath(import.meta.url)) === resolvePath(process.argv[1]);
  }
}

if (isExecutedDirectly()) {
  const action = process.argv[2] ?? 'check';
  if (action === 'installed') {
    handleInstalled().then(() => process.exit(0)).catch(() => process.exit(0));
  } else {
    checkPrerequisites().then(result => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exit(0);
    }).catch(error => {
      process.stdout.write(`${JSON.stringify({
        ready: false,
        reason: 'python_not_found',
        message: buildMessage(`前置检查异常：${formatSafeError(error)}`),
      } satisfies PrerequisiteCheckResult)}\n`);
      process.exit(0);
    });
  }
}
