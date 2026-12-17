import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
    assert.equal(validatePathInput('/root/iserver/LarkAgentX', 'dir', true).ok, true);
    assert.equal(validatePathInput('relative', 'dir', true).ok, false);
    assert.equal(validateAccountIdInput('team_1').ok, true);
    assert.equal(validateAccountIdInput('../team').ok, false);
    assert.equal(validateServicePortInput('18960').ok, true);
    assert.equal(validateServicePortInput('0').ok, false);
    assert.deepEqual(buildSaveConfigPatch({
      larkAgentXDir: '/x', pythonPath: '', larkxHome: '', accountId: '', servicePortInput: '18961',
    }), {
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
    assert.equal(summary.tone, 'ok');
    assert.match(summary.title, /Alice/);
    assert.equal(typeof dashboard, 'function');
    assert.equal(management.version, 1);
    assert.equal(management.placement, 'before-scope-controls');
    assert.equal(typeof management.Component, 'function');
  });
});
