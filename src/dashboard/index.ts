import type { ImUserBridgeStatusResponse, RedactedPluginConfig } from '../types.ts';
import { DEFAULT_LARKAGENTX_DIR, DEFAULT_SERVICE_PORT, PREREQUISITE_NOT_READY_NOTICE } from '../types.ts';
import {
  buildSaveConfigPatch,
  describeBridgeStatus,
  validateAccountIdInput,
  validatePathInput,
  validateServicePortInput,
} from './helpers.ts';

interface HostReact {
  createElement: (...args: unknown[]) => unknown;
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => void;
}

export interface PluginDashboardApi {
  react: HostReact;
  getSettings(): Promise<unknown>;
  saveSettings(value: unknown): Promise<unknown>;
  getServiceStatus?: () => Promise<unknown>;
  startService?: () => Promise<unknown>;
  stopService?: () => Promise<unknown>;
  restartService?: () => Promise<unknown>;
}

interface SettingsEnvelope {
  ok?: boolean;
  error?: string;
  config?: RedactedPluginConfig;
  service?: { online: boolean; port: number; configuredPort: number; portRestartRequired?: boolean; uptimeSec?: number };
  bridge?: ImUserBridgeStatusResponse | null;
  cacheStats?: { chats: number; messages: number };
}

const styles = {
  page: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '860px', margin: '0 auto', padding: '16px', boxSizing: 'border-box' as const },
  card: { border: '1px solid rgba(128,128,128,.25)', borderRadius: '10px', padding: '14px', display: 'grid', gap: '11px' },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '10px' },
  label: { display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 600 },
  input: { width: '100%', boxSizing: 'border-box' as const, padding: '8px', borderRadius: '6px', border: '1px solid rgba(128,128,128,.35)', background: 'transparent', color: 'inherit' },
  row: { display: 'flex', gap: '8px', flexWrap: 'wrap' as const, alignItems: 'center' },
  button: { padding: '7px 12px', borderRadius: '6px', border: '1px solid rgba(128,128,128,.35)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
  primary: { padding: '7px 12px', borderRadius: '6px', border: '1px solid #2563eb', background: '#2563eb', color: '#fff', cursor: 'pointer' },
  hint: { fontSize: '12px', opacity: '.72', lineHeight: 1.5 },
};

function SettingsForm(props: {
  pluginId: string;
  api: PluginDashboardApi;
  compact?: boolean;
  onReadinessChange?: (ready: boolean) => void;
}) {
  const { api, compact, onReadinessChange } = props;
  const React = api.react;
  const h = React.createElement;
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [config, setConfig] = React.useState<RedactedPluginConfig | undefined>(undefined);
  const [bridge, setBridge] = React.useState<ImUserBridgeStatusResponse | null>(null);
  const [service, setService] = React.useState<SettingsEnvelope['service'] | undefined>(undefined);
  const [cache, setCache] = React.useState({ chats: 0, messages: 0 });
  const [directory, setDirectory] = React.useState(DEFAULT_LARKAGENTX_DIR);
  const [pythonPath, setPythonPath] = React.useState('');
  const [larkxHome, setLarkxHome] = React.useState('');
  const [accountId, setAccountId] = React.useState('');
  const [port, setPort] = React.useState(String(DEFAULT_SERVICE_PORT));
  const [message, setMessage] = React.useState('');

  const hydrate = (env: SettingsEnvelope) => {
    if (env.config) {
      setConfig(env.config);
      setDirectory(env.config.larkAgentX.larkAgentXDir);
      setPythonPath(env.config.larkAgentX.pythonPath);
      setLarkxHome(env.config.larkAgentX.larkxHome);
      setAccountId(env.config.larkAgentX.accountId);
      setPort(String(env.config.service.port));
    }
    setBridge(env.bridge ?? null);
    setService(env.service);
    setCache(env.cacheStats ?? { chats: 0, messages: 0 });
    onReadinessChange?.(Boolean(env.bridge?.ready && env.bridge.authenticated));
    if (env.error) setMessage(env.error);
  };

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    void api.getSettings().then(value => { if (active) hydrate(value as SettingsEnvelope); })
      .catch(error => { if (active) setMessage(`读取设置失败：${String(error)}`); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api]);

  const patch = () => buildSaveConfigPatch({ larkAgentXDir: directory, pythonPath, larkxHome, accountId, servicePortInput: port });
  const validate = () => {
    for (const result of [
      validatePathInput(directory, 'larkAgentXDir', true),
      validatePathInput(pythonPath, 'pythonPath'),
      validatePathInput(larkxHome, 'larkxHome'),
      validateAccountIdInput(accountId),
      validateServicePortInput(port),
    ]) if (!result.ok) return result.error;
    return null;
  };

  const saveAndTest = async () => {
    const invalid = validate();
    if (invalid) { setMessage(invalid); return; }
    setBusy(true); setMessage('');
    try {
      const saved = await api.saveSettings({ action: 'saveConfig', patch: patch() }) as { ok?: boolean; error?: string; config?: RedactedPluginConfig };
      if (!saved.ok) { setMessage(saved.error || '保存失败'); return; }
      const tested = await api.saveSettings({ action: 'testConnection' }) as { ok?: boolean; error?: string; bridge?: ImUserBridgeStatusResponse };
      setBridge(tested.bridge ?? null);
      onReadinessChange?.(Boolean(tested.bridge?.ready && tested.bridge.authenticated));
      setMessage(tested.ok ? `连接成功：${tested.bridge?.user?.name || '账号在线'}` : tested.error || tested.bridge?.detail || '连接未就绪');
    } catch (error) { setMessage(`操作失败：${String(error)}`); } finally { setBusy(false); }
  };

  const clearCache = async () => {
    setBusy(true);
    try {
      const result = await api.saveSettings({ action: 'clearCache' }) as { ok?: boolean; error?: string };
      if (result.ok) { setCache({ chats: 0, messages: 0 }); setMessage('插件自有缓存已清理；LarkAgentX 数据库未触碰。'); } else setMessage(result.error || '清理失败');
    } catch (error) { setMessage(String(error)); } finally { setBusy(false); }
  };

  const serviceAction = async (action: 'startService' | 'stopService' | 'restartService') => {
    const fn = api[action];
    if (!fn) return;
    setBusy(true);
    try { await fn(); setMessage('Service 操作已提交。'); } catch (error) { setMessage(String(error)); } finally { setBusy(false); }
  };

  const summary = describeBridgeStatus(bridge, config);
  const field = (label: string, value: string, setter: (next: string) => void, hintText: string) => h('label', { style: styles.label },
    label,
    h('input', { style: styles.input, value, disabled: busy, onChange: (event: unknown) => setter((event as { target: { value: string } }).target.value) }),
    h('span', { style: styles.hint }, hintText),
  );

  return h('div', { style: styles.page, 'data-plugin': 'larkagentx' },
    h('div', { style: styles.card },
      h('strong', null, compact ? 'LarkAgentX 启用前检查' : 'LarkAgentX 本地个人客户端桥接'),
      h('div', { style: styles.hint }, PREREQUISITE_NOT_READY_NOTICE),
      h('div', { style: { color: summary.tone === 'ok' ? '#16a34a' : summary.tone === 'err' ? '#ef4444' : 'inherit' } }, summary.title),
      h('div', { style: styles.hint }, summary.subtitle),
      service ? h('div', { style: styles.hint }, `Service ${service.online ? '在线' : '离线'} · 端口 ${service.port} · 缓存 ${cache.chats} chats / ${cache.messages} messages${service.portRestartRequired ? ' · 修改端口后需重启' : ''}`) : null,
    ),
    h('div', { style: styles.card },
      field('larkAgentXDir', directory, setDirectory, '只读导入该目录中的 larkx 包；默认使用本机 LarkAgentX。'),
      h('div', { style: styles.grid },
        field('pythonPath（留空自动探测）', pythonPath, setPythonPath, '优先 <dir>/.venv/bin/python，其次 PATH 中的 python3。'),
        field('LARKX_HOME（留空默认 ~/.larkx）', larkxHome, setLarkxHome, '只读取现有账号凭证；不会在日志或设置响应中显示 Cookie。'),
        field('accountId', accountId, setAccountId, '留空为 default；多账号使用 ~/.larkx/accounts/<id>/。'),
        field('service.port', port, setPort, '固定 loopback 端口，默认 18960；修改后需重启 Service。'),
      ),
      h('div', { style: styles.row },
        h('button', { style: styles.primary, disabled: busy || loading, onClick: () => void saveAndTest() }, busy ? '处理中…' : '保存并测试连接'),
        h('button', { style: styles.button, disabled: busy, onClick: () => void clearCache() }, '清理插件缓存'),
      ),
      message ? h('div', { style: styles.hint, role: 'status' }, message) : null,
    ),
    !compact ? h('div', { style: styles.card },
      h('strong', null, 'Service 生命周期'),
      h('div', { style: styles.row },
        h('button', { style: styles.button, disabled: busy || !api.startService, onClick: () => void serviceAction('startService') }, '启动'),
        h('button', { style: styles.button, disabled: busy || !api.stopService, onClick: () => void serviceAction('stopService') }, '停止'),
        h('button', { style: styles.button, disabled: busy || !api.restartService, onClick: () => void serviceAction('restartService') }, '重启'),
      ),
      h('div', { style: styles.hint }, '这里仅管理插件自己的 loopback service，不操作 Botmux daemon/fleet，也不启动 LarkAgentX Listener。'),
    ) : null,
  );
}

export default function LarkAgentXPluginDashboard(props: { pluginId: string; api: PluginDashboardApi }) {
  return props.api.react.createElement(SettingsForm, { ...props, compact: false });
}

function LarkAgentXPrerequisiteGate(props: {
  pluginId: string;
  api: PluginDashboardApi;
  onReadinessChange(ready: boolean): void;
}) {
  return props.api.react.createElement(SettingsForm, { ...props, compact: true });
}

export const management = {
  version: 1,
  placement: 'before-scope-controls',
  Component: LarkAgentXPrerequisiteGate,
} as const;
