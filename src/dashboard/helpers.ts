import type { ImUserBridgeStatusResponse, RedactedPluginConfig } from '../types.ts';
import { DEFAULT_LARKAGENTX_DIR, DEFAULT_SERVICE_PORT } from '../types.ts';

export interface FormValidationResult { ok: boolean; error?: string }

export function validatePathInput(raw: string, field: string, required = false): FormValidationResult {
  const value = raw.trim();
  if (!value) return required ? { ok: false, error: `请填写 ${field}` } : { ok: true };
  if (/[\x00-\x1f\x7f]/.test(value) || (!value.startsWith('/') && value !== '~' && !value.startsWith('~/'))) {
    return { ok: false, error: `${field} 必须是绝对路径或以 ~/ 开头` };
  }
  return { ok: true };
}

export function validateAccountIdInput(raw: string): FormValidationResult {
  const value = raw.trim();
  return !value || /^[A-Za-z0-9_-]{1,32}$/.test(value)
    ? { ok: true }
    : { ok: false, error: 'accountId 仅允许字母、数字、_、-，最长 32；留空使用 default' };
}

export function validateServicePortInput(raw: string): FormValidationResult {
  const value = raw.trim();
  if (!value) return { ok: true };
  const port = Number(value);
  return /^\d+$/.test(value) && Number.isInteger(port) && port >= 1 && port <= 65535
    ? { ok: true }
    : { ok: false, error: '服务端口必须为 1–65535 之间的整数' };
}

export interface BridgeStatusSummary {
  tone: 'ok' | 'warn' | 'err' | 'neutral';
  title: string;
  subtitle: string;
  capabilitiesText: string;
}

export function describeBridgeStatus(
  status: ImUserBridgeStatusResponse | null | undefined,
  cfg: RedactedPluginConfig | undefined,
): BridgeStatusSummary {
  const directory = cfg?.larkAgentX.larkAgentXDir || DEFAULT_LARKAGENTX_DIR;
  const account = cfg?.larkAgentX.accountId || 'default';
  const capabilitiesText = status?.capabilities?.join(' / ') || 'status / send / react';
  if (!status) return {
    tone: 'neutral', title: '尚未检测 LarkAgentX 连接状态',
    subtitle: `${directory} · 账号 ${account}。测试只初始化 HTTP 客户端，不启动 Listener。`, capabilitiesText,
  };
  if (status.ready && status.authenticated) return {
    tone: 'ok', title: `已连接：${status.user?.name || 'Lark 用户'}`,
    subtitle: `账号 ${account} · 用户 ID ${status.user?.id || 'unknown'} · 未启动 Listener / AgentDispatcher`, capabilitiesText,
  };
  return {
    tone: status.reason === 'not_configured' ? 'warn' : 'err',
    title: status.reason === 'auth_expired' ? '登录态失效或账号资料不完整' : '无法使用当前 Python/larkx 环境',
    subtitle: status.detail || '请检查路径、账号和现有登录态；插件不会修改 credentials。', capabilitiesText,
  };
}

export function buildSaveConfigPatch(input: {
  larkAgentXDir: string;
  pythonPath: string;
  larkxHome: string;
  accountId: string;
  servicePortInput?: string;
}): Record<string, unknown> {
  return {
    larkAgentX: {
      larkAgentXDir: input.larkAgentXDir.trim() || DEFAULT_LARKAGENTX_DIR,
      pythonPath: input.pythonPath.trim(),
      larkxHome: input.larkxHome.trim(),
      accountId: input.accountId.trim(),
    },
    ...(input.servicePortInput !== undefined ? {
      service: { port: input.servicePortInput.trim() ? Number(input.servicePortInput.trim()) : DEFAULT_SERVICE_PORT },
    } : {}),
  };
}
