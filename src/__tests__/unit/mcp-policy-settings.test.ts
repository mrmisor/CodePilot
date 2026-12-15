/**
 * Third-party MCP approval policy — settings write path.
 *
 * Regression this file exists for: an earlier draft validated EVERY settings
 * PUT as JSON, which made `locale: 'zh'`, `theme_mode: 'dark'`,
 * `default_panel: 'file_tree'` and `agent_runtime` return 422 — a silent
 * product-wide regression on the shared settings route.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CODEX_BUILTIN_MCP_SERVER_NAMES,
  isCodexBuiltinMcpServerName,
} from '../../lib/codex/mcp-server-names';
import { CODEX_BUILTIN_MCP_SERVERS } from '../../lib/codex/builtin-mcp-servers';
import {
  codexConfigCandidates,
  parseMcpServerNamesFromToml,
} from '../../lib/codex/config-mcp-servers';
import {
  parseAllowlist,
  readPolicyForServer,
  validateMcpPolicySetting,
  withPolicyForServer,
} from '../../lib/mcp-approval-policy';

const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('validateMcpPolicySetting — non-MCP settings stay untouched', () => {
  it('scalar settings are accepted verbatim', () => {
    for (const [key, value] of [
      ['locale', 'zh'],
      ['theme_mode', 'dark'],
      ['theme_family', 'default'],
      ['default_panel', 'file_tree'],
      ['agent_runtime', 'codex_runtime'],
      ['cli_enabled', 'true'],
      ['anthropic_base_url', 'https://example.test/v1'],
      ['anthropic_auth_token', 'sk-live-abcdefgh'],
    ] as const) {
      assert.equal(validateMcpPolicySetting(key, value), null, `${key} must not be rejected`);
    }
  });

  it('empty value clears the setting', () => {
    assert.equal(validateMcpPolicySetting('mcp_server_allowlist', ''), null);
  });
});

describe('validateMcpPolicySetting — allowlist shape', () => {
  it('accepts a well-formed allowlist', () => {
    const raw = JSON.stringify({ workpanel: 'user_approval', 'chrome-devtools': 'auto_accept' });
    assert.equal(validateMcpPolicySetting('mcp_server_allowlist', raw), null);
  });

  it('rejects non-JSON and non-object payloads', () => {
    assert.match(validateMcpPolicySetting('mcp_server_allowlist', '{oops')!, /valid JSON/);
    assert.match(validateMcpPolicySetting('mcp_server_allowlist', '["a"]')!, /JSON object/);
    assert.match(validateMcpPolicySetting('mcp_server_allowlist', '"a"')!, /JSON object/);
  });

  it('rejects unknown policy values', () => {
    const raw = JSON.stringify({ workpanel: 'always_yes' });
    assert.match(validateMcpPolicySetting('mcp_server_allowlist', raw)!, /auto_accept or user_approval/);
  });

  it('rejects names that cannot be MCP server identifiers', () => {
    for (const name of ['', 'has space', 'a'.repeat(101)]) {
      const raw = JSON.stringify({ [name]: 'auto_accept' });
      assert.ok(validateMcpPolicySetting('mcp_server_allowlist', raw), `name=${name} must be rejected`);
    }
  });

  it('rejects built-in server names (their policy is not a user preference)', () => {
    for (const name of CODEX_BUILTIN_MCP_SERVER_NAMES) {
      const raw = JSON.stringify({ [name]: 'auto_accept' });
      const error = validateMcpPolicySetting('mcp_server_allowlist', raw);
      assert.match(error!, /built-in/);
    }
  });
});

describe('built-in name mirror stays in sync with the registry', () => {
  it('mcp-server-names.ts lists exactly the registry keys', () => {
    assert.deepEqual(
      [...CODEX_BUILTIN_MCP_SERVER_NAMES].sort(),
      Object.keys(CODEX_BUILTIN_MCP_SERVERS).sort(),
    );
  });

  it('lookup helper matches the mirror', () => {
    for (const name of CODEX_BUILTIN_MCP_SERVER_NAMES) {
      assert.equal(isCodexBuiltinMcpServerName(name), true);
    }
    assert.equal(isCodexBuiltinMcpServerName('workpanel'), false);
  });
});

describe('settings route keeps the MCP keys in its allowlist', () => {
  it('ALLOWED_KEYS includes mcp_server_allowlist', () => {
    const source = readFileSync(path.join(REPO_ROOT, 'src/app/api/settings/app/route.ts'), 'utf-8');
    assert.ok(source.includes("'mcp_server_allowlist'"));
  });
});

describe('McpApprovalPolicyControl — read/merge helpers', () => {
  it('absent or malformed storage reads as deny', () => {
    assert.equal(readPolicyForServer(undefined, 'workpanel'), 'decline');
    assert.equal(readPolicyForServer('{oops', 'workpanel'), 'decline');
    assert.equal(readPolicyForServer('[]', 'workpanel'), 'decline');
    assert.equal(readPolicyForServer('{"workpanel":"nope"}', 'workpanel'), 'decline');
  });

  it('reads the policy for one server only', () => {
    const raw = JSON.stringify({ workpanel: 'user_approval', other: 'auto_accept' });
    assert.equal(readPolicyForServer(raw, 'workpanel'), 'user_approval');
    assert.equal(readPolicyForServer(raw, 'other'), 'auto_accept');
    assert.equal(readPolicyForServer(raw, 'missing'), 'decline');
  });

  it('writing one server preserves the rest, and deny removes the entry', () => {
    const raw = JSON.stringify({ workpanel: 'user_approval', other: 'auto_accept' });
    const allowed = withPolicyForServer(raw, 'new-one', 'auto_accept');
    assert.deepEqual(JSON.parse(allowed), {
      workpanel: 'user_approval',
      other: 'auto_accept',
      'new-one': 'auto_accept',
    });
    const denied = withPolicyForServer(allowed, 'workpanel', 'decline');
    assert.deepEqual(JSON.parse(denied), {
      other: 'auto_accept',
      'new-one': 'auto_accept',
    });
  });

  it('drops entries the API would have rejected instead of echoing them back', () => {
    const raw = JSON.stringify({
      good: 'user_approval',
      badPolicy: 'always_yes',
      'bad name': 'auto_accept',
      ['.'.repeat(120)]: 'auto_accept',
    });
    assert.deepEqual(parseAllowlist(raw), { good: 'user_approval' });
    assert.deepEqual(
      JSON.parse(withPolicyForServer(raw, 'good', 'decline')),
      {},
    );
  });

  it('malformed storage is replaced, not propagated', () => {
    assert.deepEqual(
      JSON.parse(withPolicyForServer('{oops', 'workpanel', 'user_approval')),
      { workpanel: 'user_approval' },
    );
  });
});

describe('parseMcpServerNamesFromToml — Codex config discovery', () => {
  it('reads plain, quoted and single-quoted table headers', () => {
    const toml = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.workpanel]',
      'url = "http://localhost:5173/mcp/planning"',
      '',
      '[mcp_servers."chrome-devtools"]',
      'command = "npx"',
      '',
      "[mcp_servers.'single-quoted']",
      'url = "http://example.test/mcp"',
    ].join('\n');
    assert.deepEqual(parseMcpServerNamesFromToml(toml), [
      'workpanel',
      'chrome-devtools',
      'single-quoted',
    ]);
  });

  it('ignores nested tables, comments and unrelated sections', () => {
    const toml = [
      '# [mcp_servers.commented]',
      '[mcp_servers.workpanel.http_headers]',
      'Authorization = "Bearer xxx"',
      '[model_providers.magpie]',
      'name = "magpie"',
      '[mcp_servers.list_only_header]',
    ].join('\n');
    assert.deepEqual(parseMcpServerNamesFromToml(toml), ['list_only_header']);
  });

  it('dedupes and tolerates spacing', () => {
    const toml = '[ mcp_servers . spaced ]\n[ mcp_servers.spaced ]\n';
    assert.deepEqual(parseMcpServerNamesFromToml(toml), ['spaced']);
  });

  it('returns nothing for empty or unrelated config', () => {
    assert.deepEqual(parseMcpServerNamesFromToml(''), []);
    assert.deepEqual(parseMcpServerNamesFromToml('model = "x"\n'), []);
  });

  it('checks the isolated CodePilot home before the user home', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      CLAUDE_GUI_DATA_DIR: '/tmp/cp-data',
      CODEX_HOME: '/tmp/user-codex',
    };
    assert.deepEqual(codexConfigCandidates(env, '/home/ignored'), [
      '/tmp/cp-data/codex-home/config.toml',
      '/tmp/user-codex/config.toml',
    ]);
  });
});

describe('MCP manager surfaces config.toml servers', () => {
  it('renders the Codex-config section above the installed list', () => {
    const source = readFileSync(
      path.join(REPO_ROOT, 'src/components/plugins/McpManager.tsx'),
      'utf-8',
    );
    assert.ok(
      source.includes('CodexConfigMcpSection'),
      'McpManager must render config.toml servers, otherwise the approval control is unreachable for them',
    );
  });

  it('the detail dialog hides the control for built-ins', () => {
    const source = readFileSync(
      path.join(REPO_ROOT, 'src/components/plugins/McpServerDetailDialog.tsx'),
      'utf-8',
    );
    assert.ok(source.includes('isCodexBuiltinMcpServerName'));
    assert.match(source, /!isBuiltinServer\(name\)/);
  });
});
