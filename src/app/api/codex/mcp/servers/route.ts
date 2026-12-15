import { NextResponse } from 'next/server';
import { listCodexConfigMcpServers } from '@/lib/codex/config-mcp-servers';
import { isCodexBuiltinMcpServerName } from '@/lib/codex/mcp-server-names';

/**
 * Third-party MCP servers declared in Codex's `config.toml`.
 *
 * The generic `/api/plugins/mcp` list only knows Claude-side settings, so
 * servers added via `codex mcp add` (e.g. `workpanel`) would otherwise have
 * no surface in Settings. Names only — no URLs, headers or tokens.
 */
export async function GET() {
  try {
    const servers = listCodexConfigMcpServers()
      .filter((name) => !isCodexBuiltinMcpServerName(name))
      .map((name) => ({ name }));
    return NextResponse.json({ servers });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to read Codex MCP servers';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
