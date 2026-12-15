/**
 * Codex built-in MCP server names — dependency-free mirror.
 *
 * `builtin-mcp-servers.ts` is the canonical registry, but importing it pulls
 * the MCP factories (and through them the Claude Agent SDK + child_process)
 * into every consumer. Settings API validation only needs the NAMES, so this
 * module keeps that import graph tiny. `mcp-server-names.test.ts` fails if the
 * two lists drift.
 */
export const CODEX_BUILTIN_MCP_SERVER_NAMES: readonly string[] = [
  'codepilot_memory',
  'codepilot_memory_write',
  'codepilot_widget',
  'codepilot_tasks',
  'codepilot_dashboard_read',
  'codepilot_dashboard_write',
  'codepilot_cli_tools_read',
  'codepilot_cli_tools_write',
];

const BUILTIN_NAME_SET = new Set(CODEX_BUILTIN_MCP_SERVER_NAMES);

export function isCodexBuiltinMcpServerName(serverName: string): boolean {
  return BUILTIN_NAME_SET.has(serverName);
}
