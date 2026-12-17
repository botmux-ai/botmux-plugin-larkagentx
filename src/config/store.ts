import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { LoadedPluginSettings, PluginConfig } from '../types.ts';
import { PLUGIN_ID } from '../types.ts';
import {
  acquireSecureLock,
  ensureSecureDir,
  readSecureFileIfExists,
  writeSecureFileAtomic,
} from '../security/fs.ts';
import { createDefaultConfig, normalizeAndValidateConfig } from './schema.ts';

const MAX_CONFIG_BYTES = 256 * 1024;

export function resolvePluginHome(opts?: { pluginHome?: string; configPath?: string }): string {
  if (opts?.pluginHome?.trim()) return resolve(opts.pluginHome.trim());
  if (opts?.configPath?.trim()) return dirname(resolve(opts.configPath.trim()));
  const envHome = process.env.BOTMUX_PLUGIN_HOME?.trim();
  if (envHome) return resolve(envHome);
  return join(os.homedir(), '.botmux', 'plugins', PLUGIN_ID);
}

export function getConfigPath(pluginHome: string): string {
  return join(resolve(pluginHome), 'config.json');
}

export function getPrivateDir(pluginHome: string): string {
  return join(resolve(pluginHome), 'private');
}

export function getControlTokenPath(pluginHome: string): string {
  return join(getPrivateDir(pluginHome), 'control.token');
}

export async function loadPluginConfig(pluginHome: string): Promise<PluginConfig> {
  const raw = await readSecureFileIfExists(getConfigPath(pluginHome), {
    maxBytes: MAX_CONFIG_BYTES,
    requireMode0600: true,
    rejectHardlinks: false,
  });
  if (!raw) return createDefaultConfig();
  return normalizeAndValidateConfig(JSON.parse(raw.toString('utf8')) as unknown);
}

export async function loadPluginSettings(pluginHome: string): Promise<LoadedPluginSettings> {
  return { config: await loadPluginConfig(pluginHome) };
}

export async function savePluginConfig(pluginHome: string, config: PluginConfig): Promise<PluginConfig> {
  const validated = normalizeAndValidateConfig(config);
  const cfgPath = getConfigPath(pluginHome);
  const lockPath = join(resolve(pluginHome), '.config.lock');
  await ensureSecureDir(pluginHome);
  const lock = await acquireSecureLock(lockPath);
  try {
    await writeSecureFileAtomic(cfgPath, `${JSON.stringify(validated, null, 2)}\n`);
    return validated;
  } finally {
    await lock.release();
  }
}

export async function savePluginSettings(
  pluginHome: string,
  config: PluginConfig,
): Promise<LoadedPluginSettings> {
  return { config: await savePluginConfig(pluginHome, config) };
}

export async function ensureControlToken(pluginHome: string): Promise<string> {
  await ensureSecureDir(pluginHome);
  const tokenPath = getControlTokenPath(pluginHome);
  const existing = await readSecureFileIfExists(tokenPath, {
    maxBytes: 1024,
    requireMode0600: true,
  });
  if (existing) {
    const trimmed = existing.toString('utf8').trim();
    if (trimmed.length >= 32) return trimmed;
  }
  await ensureSecureDir(dirname(tokenPath));
  const token = randomBytes(32).toString('base64url');
  await writeSecureFileAtomic(tokenPath, `${token}\n`);
  return token;
}

export async function readControlTokenIfExists(pluginHome: string): Promise<string | null> {
  const existing = await readSecureFileIfExists(getControlTokenPath(pluginHome), {
    maxBytes: 1024,
    requireMode0600: true,
  });
  if (!existing) return null;
  const trimmed = existing.toString('utf8').trim();
  return trimmed.length >= 32 ? trimmed : null;
}
