import { describe, it, expect } from 'bun:test';
import dashboard, { management } from '../../src/dashboard/index.ts';
import {
  buildSaveConfigPatch,
  describeBridgeStatus,
  validateAccountIdInput,
  validatePathInput,
  validateServicePortInput,
} from '../../src/dashboard/helpers.ts';
import { IM_USER_BRIDGE_CAPABILITIES, IM_USER_BRIDGE_FEATURES } from '../../src/types.ts';

describe('Dashboard settings form', () => {
  it('builds non-secret patches and validates paths/account/port', () => {
    expect(validatePathInput('/root/iserver/LarkAgentX', 'dir', true).ok).toBe(true);
    expect(validatePathInput('relative', 'dir', true).ok).toBe(false);
    expect(validateAccountIdInput('team_1').ok).toBe(true);
    expect(validateAccountIdInput('../team').ok).toBe(false);
    expect(validateServicePortInput('18960').ok).toBe(true);
    expect(validateServicePortInput('0').ok).toBe(false);
    expect(buildSaveConfigPatch({
      larkAgentXDir: '/x', pythonPath: '', larkxHome: '', accountId: '', servicePortInput: '18961',
    })).toStrictEqual({
      larkAgentX: { larkAgentXDir: '/x', pythonPath: '', larkxHome: '', accountId: '' },
      service: { port: 18961 },
    });
  });

  it('reports account state and exposes the integrated prerequisite gate', () => {
    const config = {
      schemaVersion: 1 as const,
      larkAgentX: { larkAgentXDir: '/x', pythonPath: '', larkxHome: '', accountId: 'work' },
      service: { port: 18960 },
    };
    const summary = describeBridgeStatus({
      ok: true, platform: 'lark', ready: true, authenticated: true, reason: null,
      user: { id: '42', name: 'Alice' }, capabilities: [...IM_USER_BRIDGE_CAPABILITIES],
      features: { ...IM_USER_BRIDGE_FEATURES }, detail: '',
    }, config);
    expect(summary.tone).toBe('ok');
    expect(summary.title).toMatch(/Alice/);
    expect(typeof dashboard).toBe('function');
    expect(management.version).toBe(1);
    expect(management.placement).toBe('before-scope-controls');
    expect(typeof management.Component).toBe('function');
  });
});
