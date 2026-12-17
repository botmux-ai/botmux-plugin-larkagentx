import os from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type {
  PluginConfig,
  PluginConfigPatch,
  RedactedPluginConfig,
} from '../types.ts';
import { DEFAULT_LARKAGENTX_DIR, DEFAULT_SERVICE_PORT } from '../types.ts';

function validateText(raw: unknown, field: string, maxLength = 4096): string {
  if (typeof raw !== 'string') throw new Error(`${field} must be a string`);
  const value = raw.trim();
  if (value.length > maxLength || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${field} contains control characters or exceeds ${maxLength} characters`);
  }
  return value;
}

export function normalizeFilesystemPath(raw: unknown, field: string, allowEmpty = false): string {
  const value = validateText(raw, field);
  if (!value) {
    if (allowEmpty) return '';
    throw new Error(`${field} is required`);
  }
  const expanded = value === '~' ? os.homedir() : value.startsWith('~/') ? resolve(os.homedir(), value.slice(2)) : value;
  if (!isAbsolute(expanded)) throw new Error(`${field} must be an absolute path or start with ~/`);
  return resolve(expanded);
}

export function normalizePythonPath(raw: unknown): string {
  const value = validateText(raw ?? '', 'pythonPath');
  if (!value) return '';
  // A bare executable name is resolved through PATH by the worker supervisor.
  if (/^[A-Za-z0-9._+-]+$/.test(value) && !value.includes('/')) return value;
  return normalizeFilesystemPath(value, 'pythonPath');
}

export function normalizeAccountId(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  const value = validateText(raw, 'accountId', 32);
  if (value && !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('accountId may contain only letters, digits, underscore and hyphen');
  }
  return value;
}

export function createDefaultConfig(): PluginConfig {
  return {
    schemaVersion: 1,
    larkAgentX: {
      larkAgentXDir: DEFAULT_LARKAGENTX_DIR,
      pythonPath: '',
      larkxHome: '',
      accountId: '',
    },
    service: { port: DEFAULT_SERVICE_PORT },
  };
}

export function parseServicePort(raw: unknown, fallback = DEFAULT_SERVICE_PORT): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d+$/.test(raw.trim())
      ? Number.parseInt(raw.trim(), 10)
      : Number.NaN;
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error('Service port must be an integer between 1 and 65535');
  }
  return num;
}

export function normalizeAndValidateConfig(raw: unknown): PluginConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Plugin configuration must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const section = obj.larkAgentX && typeof obj.larkAgentX === 'object' && !Array.isArray(obj.larkAgentX)
    ? obj.larkAgentX as Record<string, unknown>
    : {};
  const service = obj.service && typeof obj.service === 'object' && !Array.isArray(obj.service)
    ? obj.service as Record<string, unknown>
    : {};
  const defaults = createDefaultConfig();
  return {
    schemaVersion: 1,
    larkAgentX: {
      larkAgentXDir: normalizeFilesystemPath(
        section.larkAgentXDir ?? defaults.larkAgentX.larkAgentXDir,
        'larkAgentXDir',
      ),
      pythonPath: normalizePythonPath(section.pythonPath ?? ''),
      larkxHome: normalizeFilesystemPath(section.larkxHome ?? '', 'larkxHome', true),
      accountId: normalizeAccountId(section.accountId ?? ''),
    },
    service: { port: parseServicePort(service.port, DEFAULT_SERVICE_PORT) },
  };
}

export function applyConfigPatch(current: PluginConfig, patch: PluginConfigPatch): { config: PluginConfig } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Settings patch must be a JSON object');
  }
  const section = patch.larkAgentX;
  return {
    config: normalizeAndValidateConfig({
      schemaVersion: 1,
      larkAgentX: {
        larkAgentXDir: section?.larkAgentXDir ?? current.larkAgentX.larkAgentXDir,
        pythonPath: section?.pythonPath ?? current.larkAgentX.pythonPath,
        larkxHome: section?.larkxHome ?? current.larkAgentX.larkxHome,
        accountId: section && Object.hasOwn(section, 'accountId')
          ? section.accountId
          : current.larkAgentX.accountId,
      },
      service: {
        port: patch.service && Object.hasOwn(patch.service, 'port')
          ? patch.service.port
          : current.service.port,
      },
    }),
  };
}

export function redactConfig(config: PluginConfig): RedactedPluginConfig {
  // These fields are non-secret by contract. Cookies, tokens and LarkAgentX
  // account storage are never read into or returned by the Node settings API.
  return JSON.parse(JSON.stringify(config)) as PluginConfig;
}
