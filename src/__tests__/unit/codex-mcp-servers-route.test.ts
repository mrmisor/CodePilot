/**
 * GET /api/codex/mcp/servers — third-party server discovery.
 *
 * The approvals UI can only offer a policy for servers it can list. CodePilot's
 * generic MCP list reads Claude-side config; `codex mcp add workpanel` writes
 * only `config.toml`. This route is what closes that gap, so it is pinned
 * against a real isolated Codex home (never the user's real one).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GET } from '../../app/api/codex/mcp/servers/route';

const priorDataDir = process.env.CLAUDE_GUI_DATA_DIR;
let root: string;

function writeConfig(homeDir: string, body: string) {
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'config.toml'), body, 'utf-8');
}

async function get() {
  const res = await GET();
  const body = await res.json() as { servers?: { name: string }[]; error?: string };
  return { status: res.status, names: (body.servers ?? []).map((s) => s.name), body };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-servers-route-'));
  process.env.CLAUDE_GUI_DATA_DIR = root;
});

after(() => {
  if (priorDataDir === undefined) delete process.env.CLAUDE_GUI_DATA_DIR;
  else process.env.CLAUDE_GUI_DATA_DIR = priorDataDir;
});

describe('GET /api/codex/mcp/servers', () => {
  it('returns third-party servers declared in config.toml', async () => {
    writeConfig(path.join(root, 'codex-home'), [
      '[mcp_servers.workpanel]',
      'url = "http://localhost:5173/mcp/planning"',
      '',
      '[mcp_servers.workpanel.http_headers]',
      'Authorization = "Bearer secret"',
      '',
      '[mcp_servers."chrome-devtools"]',
      'command = "npx"',
    ].join('\n'));

    const { status, names } = await get();
    assert.equal(status, 200);
    assert.deepEqual(names.sort(), ['chrome-devtools', 'workpanel']);
  });

  it('hides built-in CodePilot servers (their policy is not user-editable)', async () => {
    writeConfig(path.join(root, 'codex-home'), [
      '[mcp_servers.codepilot_tasks]',
      'url = "http://127.0.0.1/api/codex/mcp/codepilot_tasks"',
      '[mcp_servers.workpanel]',
      'url = "http://localhost:5173/mcp/planning"',
    ].join('\n'));

    const { names } = await get();
    assert.deepEqual(names, ['workpanel']);
  });

  it('never exposes URLs, headers or tokens', async () => {
    writeConfig(path.join(root, 'codex-home'), [
      '[mcp_servers.workpanel]',
      'url = "http://localhost:5173/mcp/planning"',
      '[mcp_servers.workpanel.http_headers]',
      'Authorization = "Bearer super-secret-token"',
    ].join('\n'));

    const res = await GET();
    const text = await res.text();
    assert.doesNotMatch(text, /super-secret-token/);
    assert.doesNotMatch(text, /localhost:5173/);
  });

  it('returns an empty list (not an error) when no config exists', async () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-empty-'));
    const priorCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CLAUDE_GUI_DATA_DIR = emptyRoot;
      process.env.CODEX_HOME = path.join(emptyRoot, 'user-home');
      const { status, names } = await get();
      assert.equal(status, 200);
      assert.deepEqual(names, []);
    } finally {
      process.env.CLAUDE_GUI_DATA_DIR = root;
      if (priorCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = priorCodexHome;
    }
  });

  it('an existing-but-empty isolated config does NOT fall back to the user home', async () => {
    // Regression: falling through on "zero names" listed servers from the
    // user's real ~/.codex/config.toml even though app-server loads only the
    // isolated (empty) mirror, so the UI offered a policy for dead rows.
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-empty-iso-'));
    const priorCodexHome = process.env.CODEX_HOME;
    try {
      writeConfig(path.join(emptyRoot, 'codex-home'), '# no servers yet\n');
      process.env.CLAUDE_GUI_DATA_DIR = emptyRoot;
      process.env.CODEX_HOME = path.join(emptyRoot, 'user-home');
      writeConfig(path.join(emptyRoot, 'user-home'), '[mcp_servers.stale]\nurl = "http://x"\n');

      const { names } = await get();
      assert.deepEqual(names, [], 'the loaded config wins even when it declares nothing');
    } finally {
      process.env.CLAUDE_GUI_DATA_DIR = root;
      if (priorCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = priorCodexHome;
    }
  });
});
