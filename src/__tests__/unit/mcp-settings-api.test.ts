/**
 * Third-party MCP approval policy — settings API integration.
 *
 * Runs the REAL route handler against the REAL isolated DB (db-isolation.setup
 * gives each worker a temp CLAUDE_GUI_DATA_DIR). Two things are pinned here:
 *
 *  1. The validator is narrow. An earlier draft parsed EVERY settings value as
 *     JSON, which 422'd locale / theme_mode / default_panel / agent_runtime /
 *     anthropic_base_url — a product-wide regression on the shared route.
 *  2. What the UI writes is what the elicitation resolver reads. A green unit
 *     test on either side alone would not catch a key/shape drift between them.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { GET, PUT } from '../../app/api/settings/app/route';
import { getSetting, setSetting } from '../../lib/db';
import {
  codexElicitationPolicy,
  MCP_ALLOWLIST_SETTING_KEY,
} from '../../lib/codex/mcp-elicitation';

function put(settings: Record<string, unknown>) {
  return PUT(new NextRequest('http://localhost/api/settings/app', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings }),
  }));
}

const TOUCHED = [
  'locale',
  'theme_mode',
  'default_panel',
  'agent_runtime',
  'anthropic_base_url',
  MCP_ALLOWLIST_SETTING_KEY,
];
afterEach(() => {
  for (const key of TOUCHED) setSetting(key, '');
});

describe('PUT /api/settings/app — scalar settings are not JSON-validated', () => {
  it('persists the settings every other surface writes', async () => {
    const values: Record<string, string> = {
      locale: 'zh',
      theme_mode: 'dark',
      default_panel: 'file_tree',
      agent_runtime: 'codex_runtime',
      anthropic_base_url: 'https://example.test/v1',
    };
    const res = await put(values);
    assert.equal(res.status, 200, 'scalar settings must not be rejected');

    for (const [key, value] of Object.entries(values)) {
      assert.equal(getSetting(key), value, `${key} must be persisted verbatim`);
    }
  });

  it('GET returns the persisted scalars', async () => {
    await put({ locale: 'zh', theme_mode: 'light' });
    const res = await GET();
    const body = await res.json() as { settings: Record<string, string> };
    assert.equal(body.settings.locale, 'zh');
    assert.equal(body.settings.theme_mode, 'light');
  });
});

describe('PUT /api/settings/app — allowlist validation', () => {
  it('accepts a well-formed allowlist and stores it verbatim', async () => {
    const raw = JSON.stringify({ workpanel: 'user_approval', 'chrome-devtools': 'auto_accept' });
    const res = await put({ [MCP_ALLOWLIST_SETTING_KEY]: raw });
    assert.equal(res.status, 200);
    assert.equal(getSetting(MCP_ALLOWLIST_SETTING_KEY), raw);
  });

  it('rejects malformed JSON with 422 and leaves storage untouched', async () => {
    setSetting(MCP_ALLOWLIST_SETTING_KEY, JSON.stringify({ keep: 'user_approval' }));
    const res = await put({ [MCP_ALLOWLIST_SETTING_KEY]: '{oops' });
    assert.equal(res.status, 422);
    assert.equal(getSetting(MCP_ALLOWLIST_SETTING_KEY), JSON.stringify({ keep: 'user_approval' }));
  });

  it('rejects built-in servers with 422', async () => {
    const res = await put({
      [MCP_ALLOWLIST_SETTING_KEY]: JSON.stringify({ codepilot_tasks: 'auto_accept' }),
    });
    assert.equal(res.status, 422);
    const body = await res.json() as { error: string };
    assert.match(body.error, /built-in/);
  });

  it('rejects unknown policy values with 422', async () => {
    const res = await put({
      [MCP_ALLOWLIST_SETTING_KEY]: JSON.stringify({ workpanel: 'always_yes' }),
    });
    assert.equal(res.status, 422);
  });

  it('rejects arrays with 422', async () => {
    const res = await put({ [MCP_ALLOWLIST_SETTING_KEY]: '["workpanel"]' });
    assert.equal(res.status, 422);
  });

  it('an empty value clears the setting', async () => {
    setSetting(MCP_ALLOWLIST_SETTING_KEY, JSON.stringify({ workpanel: 'user_approval' }));
    const res = await put({ [MCP_ALLOWLIST_SETTING_KEY]: '' });
    assert.equal(res.status, 200);
    assert.equal(getSetting(MCP_ALLOWLIST_SETTING_KEY), '');
  });
});

describe('UI write → resolver read (the loop that actually matters)', () => {
  it('a stored user_approval row makes the classifier ask the user', async () => {
    await put({ [MCP_ALLOWLIST_SETTING_KEY]: JSON.stringify({ workpanel: 'user_approval' }) });
    assert.equal(codexElicitationPolicy('workpanel'), 'user_approval');
  });

  it('a stored auto_accept row makes the classifier accept', async () => {
    await put({ [MCP_ALLOWLIST_SETTING_KEY]: JSON.stringify({ workpanel: 'auto_accept' }) });
    assert.equal(codexElicitationPolicy('workpanel'), 'auto_accept');
  });

  it('removing the row returns to the deny default', async () => {
    await put({ [MCP_ALLOWLIST_SETTING_KEY]: JSON.stringify({ workpanel: 'user_approval' }) });
    assert.equal(codexElicitationPolicy('workpanel'), 'user_approval');
    await put({ [MCP_ALLOWLIST_SETTING_KEY]: '' });
    assert.equal(codexElicitationPolicy('workpanel'), 'decline');
  });

  it('the allowlist never overrides a built-in', async () => {
    // Written directly (the API refuses this) to prove the resolver is the
    // second line of defense, not the only one.
    setSetting(MCP_ALLOWLIST_SETTING_KEY, JSON.stringify({ codepilot_tasks: 'auto_accept' }));
    assert.equal(codexElicitationPolicy('codepilot_tasks'), 'user_approval');
  });
});
