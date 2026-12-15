/**
 * Third-party MCP approval policy — pure helpers + settings validation.
 *
 * Storage shape: the `mcp_server_allowlist` setting holds a JSON object of
 * `{ [serverName]: 'auto_accept' | 'user_approval' }`. A server without a row
 * is DENIED — absence never means "ask" or "allow".
 *
 * Nothing here touches the DB or the filesystem, so the settings route, the
 * settings UI and unit tests can share it without pulling in MCP factories.
 */

import { isCodexBuiltinMcpServerName } from '@/lib/codex/mcp-server-names';

export const MCP_ALLOWLIST_SETTING_KEY = 'mcp_server_allowlist';

export type McpApprovalPolicy = 'decline' | 'user_approval' | 'auto_accept';

/** Persisted policy values — `decline` is stored as "no row". */
export const MCP_POLICY_VALUES = ['auto_accept', 'user_approval'] as const;

/** Server names that can be addressed as `mcp__<name>__<tool>`. */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;

function isStoredPolicy(value: unknown): value is (typeof MCP_POLICY_VALUES)[number] {
  return typeof value === 'string' && (MCP_POLICY_VALUES as readonly string[]).includes(value);
}

/**
 * Parse the stored allowlist, dropping anything that could not have been
 * written through the settings API (bad names, unknown policies, non-strings).
 * A malformed blob reads as "nothing configured".
 */
export function parseAllowlist(raw: string | undefined): Record<string, 'auto_accept' | 'user_approval'> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

  const allowlist: Record<string, 'auto_accept' | 'user_approval'> = {};
  for (const [name, policy] of Object.entries(parsed as Record<string, unknown>)) {
    const trimmed = name.trim();
    if (!MCP_SERVER_NAME_PATTERN.test(trimmed)) continue;
    if (!isStoredPolicy(policy)) continue;
    allowlist[trimmed] = policy;
  }
  return allowlist;
}

/** Current policy for one server. Unknown/malformed values read as deny. */
export function readPolicyForServer(raw: string | undefined, name: string): McpApprovalPolicy {
  return parseAllowlist(raw)[name] ?? 'decline';
}

/**
 * Return the serialized allowlist with one server's policy set. `decline`
 * removes the entry so the stored value matches the effective behavior.
 */
export function withPolicyForServer(
  raw: string | undefined,
  name: string,
  policy: McpApprovalPolicy,
): string {
  const next = parseAllowlist(raw);
  if (policy === 'decline') delete next[name];
  else next[name] = policy;
  return JSON.stringify(next);
}

/**
 * Validate one settings value before it is persisted.
 *
 * Returns an error message, or null when the value is acceptable (including
 * every key this validator does not own — `locale: 'zh'`, `theme_mode: 'dark'`
 * and friends must never be parsed as JSON here). Built-in server names are
 * rejected: their elicitation policy is a product decision.
 */
export function validateMcpPolicySetting(key: string, raw: string): string | null {
  // Empty value = clear the setting. Non-MCP keys are not ours to validate.
  if (key !== MCP_ALLOWLIST_SETTING_KEY || !raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return `${MCP_ALLOWLIST_SETTING_KEY} must be valid JSON`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return `${MCP_ALLOWLIST_SETTING_KEY} must be a JSON object`;
  }

  for (const [name, policy] of Object.entries(parsed as Record<string, unknown>)) {
    if (!MCP_SERVER_NAME_PATTERN.test(name)) {
      return `Invalid MCP server name: ${name}`;
    }
    if (!isStoredPolicy(policy)) {
      return `${name} must be auto_accept or user_approval`;
    }
    if (isCodexBuiltinMcpServerName(name)) {
      return `${name} is a built-in server; its policy cannot be overridden`;
    }
  }
  return null;
}
