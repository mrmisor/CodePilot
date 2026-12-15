/**
 * Codex MCP elicitation policy + approval — Phase 8 (Phase 5 root-cause + #31).
 *
 * Under `approvalPolicy: on-request`, Codex sends an MCP tool-call APPROVAL
 * to the client as a `mcpServer/elicitation/request` (server→client). How we
 * answer depends on the ORIGIN of the server:
 *
 *   - CodePilot built-ins (`builtin-mcp-servers.ts`) use their declared
 *     `elicitationPolicy`. This is a product decision and cannot be
 *     overridden by user settings.
 *   - Third-party servers (anything the user configured in their own
 *     `~/.codex/config.toml`) resolve through the `mcp_server_allowlist`
 *     setting: `auto_accept` accepts, `user_approval` routes to the user's
 *     approval flow (reuse `registerPendingPermission` +
 *     `permission_request` SSE, the same path Codex's native approval-bridge
 *     uses); accept ONLY if the user approves.
 *   - Anything unconfigured declines. That is the default: an upgrade must
 *     never widen what a third-party server may do without the user saying so.
 *
 * Two invariants this module must keep:
 *   1. Resolution is BUILT-IN FIRST, so a DB failure can never change a
 *      built-in's policy (and never turns a safe-read into a decline).
 *   2. Reading settings never throws. A blocked/corrupt DB degrades to
 *      "nothing configured" → decline, not an RPC error that Codex would
 *      surface as a tool failure.
 *
 * `resolveMcpElicitationPolicy` is a pure decision function (unit-tested).
 */

import type { PermissionRequestEvent } from '@/types';
import { createPermissionRequest, getPermissionRequest, getSetting } from '@/lib/db';
import { issueApprovalToken } from '@/lib/permission-approval-token';
import { registerPendingPermission, buildPermissionResolvedEvent } from '@/lib/permission-registry';
import { getBuiltinMcpServer, type ElicitationPolicy } from './builtin-mcp-servers';

/** Shape of `McpServerElicitationRequestResponse` (codex 0.133 v2). */
export interface CodexElicitationResponse {
  action: 'accept' | 'decline';
  content: Record<string, never> | null;
  _meta: null;
}

export type CodexElicitationDecision = ElicitationPolicy | 'decline';

export const ACCEPT_ELICITATION: CodexElicitationResponse = { action: 'accept', content: {}, _meta: null };
export const DECLINE_ELICITATION: CodexElicitationResponse = { action: 'decline', content: null, _meta: null };

/** Settings key holding the third-party allowlist (JSON object). */
export const MCP_ALLOWLIST_SETTING_KEY = 'mcp_server_allowlist';

export type McpPolicyReader = (key: string) => string | undefined;

/** Parsed allowlist. An empty object means "nothing is trusted". */
export type McpPolicyConfig = Readonly<Record<string, ElicitationPolicy>>;

const POLICY_VALUES: readonly string[] = ['auto_accept', 'user_approval'];

/**
 * Parse the persisted allowlist. Malformed values, unknown policy names and
 * non-string entries are dropped — a configuration error must never widen
 * access.
 */
export function readMcpPolicyConfig(read: McpPolicyReader = getSetting): McpPolicyConfig {
  const allowlist: Record<string, ElicitationPolicy> = {};
  let raw: string | undefined;
  try {
    raw = read(MCP_ALLOWLIST_SETTING_KEY);
  } catch {
    // DB blocked/corrupt (CODEPILOT_DB_STARTUP_BLOCKED and friends).
    return allowlist;
  }
  if (!raw) return allowlist;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return allowlist;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return allowlist;

  for (const [name, policy] of Object.entries(parsed as Record<string, unknown>)) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    if (typeof policy !== 'string' || !POLICY_VALUES.includes(policy)) continue;
    allowlist[trimmed] = policy as ElicitationPolicy;
  }
  return allowlist;
}

/**
 * Pure decision function — no DB access, so tests can pin every branch.
 *
 * Precedence: built-in > allowlist > decline.
 * Built-ins win deliberately: editing `codepilot_tasks` to `auto_accept` must
 * not silently disable the approval gate that server was designed with.
 */
export function resolveMcpElicitationPolicy(
  serverName: string | null | undefined,
  config: McpPolicyConfig,
): CodexElicitationDecision {
  const name = serverName?.trim();
  if (!name) return 'decline';

  const builtin = getBuiltinMcpServer(name);
  if (builtin) return builtin.elicitationPolicy;

  return config[name] ?? 'decline';
}

/**
 * Classify how to answer an elicitation by its originating MCP server name.
 *
 * Built-ins resolve without touching the DB; only third-party names read the
 * allowlist. The lists are tiny and read on every call on purpose — a stale
 * cache here would mean a revoked server keeps acting.
 */
export function codexElicitationPolicy(serverName: string | null | undefined): CodexElicitationDecision {
  const name = serverName?.trim();
  if (!name) return 'decline';

  const builtin = getBuiltinMcpServer(name);
  if (builtin) return builtin.elicitationPolicy;

  return readMcpPolicyConfig()[name] ?? 'decline';
}

/**
 * Route a mutating built-in's tool-call approval to the USER, reusing the
 * exact `permission_request` SSE + `registerPendingPermission` path the
 * native Codex approval-bridge uses (so the existing PermissionPrompt UI
 * renders it). Accept iff the user approves. Never throws — a failure or a
 * duplicate RPC resolves to a safe decline rather than auto-running.
 */
export async function handleCodexMcpElicitationApproval(args: {
  sessionId: string;
  jsonRpcId: number | string;
  serverName: string;
  message?: string;
  /**
   * Codex elicitation `mode` + `requestedSchema`. Kept in the audit
   * toolInput so a too-generic `message` still yields a judgeable prompt
   * (the user sees what shape of input / which mode is being requested).
   */
  mode?: string;
  requestedSchema?: unknown;
  emitSse: (line: string) => void;
}): Promise<CodexElicitationResponse> {
  // Scope the id by sessionId. A JSON-RPC id is only unique within ONE
  // Codex connection, so the same numeric id recurs across sessions /
  // reconnects; an unscoped id could collide with a stale DB row and get
  // soft-declined as a bogus "duplicate". (Codex review — non-blocking.)
  const requestId = `codex-mcp-elicit:${args.sessionId}:${args.jsonRpcId}`;

  // Idempotency: a duplicate elicitation RPC must NOT double-prompt or
  // re-INSERT (UNIQUE id). Soft-decline the duplicate; the original prompt
  // drives the real decision for the original RPC.
  //
  // The lookup can fail when the DB bootstrap is blocked. That must NOT turn
  // into a JSON-RPC error (Codex would surface it as a tool failure rather
  // than a refusal), so an unreadable DB degrades to the idempotency miss and
  // the flow continues into the user-approval path below.
  try {
    if (getPermissionRequest(requestId)) {
      return DECLINE_ELICITATION;
    }
  } catch (err) {
    console.warn('[codex.mcp-elicitation] idempotency lookup unavailable:', err);
  }

  const toolName = `${args.serverName} (MCP tool)`;
  // A third-party server controls `message`. Keep it as context, but lead with
  // OUR attribution so the approval card never reads as CodePilot's own copy.
  const details = args.message?.trim();
  const description = details
    ? `The ${args.serverName} MCP server wants to run a tool. Server-provided message: ${details}`
    : `The ${args.serverName} MCP server wants to run a tool.`;
  const toolInput: Record<string, unknown> = {
    server: args.serverName,
    message: args.message ?? null,
  };
  // Enrich the audit trail / prompt for side-effect tools: carry the
  // elicitation mode + requested schema so the approval is judgeable even
  // when `message` is vague. (Codex review — non-blocking.)
  if (args.mode != null) toolInput.mode = args.mode;
  if (args.requestedSchema != null) toolInput.requestedSchema = args.requestedSchema;
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const sdkPermission: PermissionRequestEvent = {
    permissionRequestId: requestId,
    toolName,
    toolInput,
    toolUseId: '',
    description,
    // HMAC over (id, expiresAt) — /api/chat/permission rejects approvals
    // that don't echo it (Phase 4 ② hardening).
    approvalToken: issueApprovalToken(requestId, expiresAt),
  };

  try {
    createPermissionRequest({
      id: requestId,
      sessionId: args.sessionId,
      toolName,
      toolInput: JSON.stringify(toolInput),
      decisionReason: description,
      expiresAt,
    });
  } catch (err) {
    console.warn('[codex.mcp-elicitation] createPermissionRequest failed:', err);
  }

  args.emitSse(
    `data: ${JSON.stringify({ type: 'permission_request', data: JSON.stringify(sdkPermission) })}\n\n`,
  );

  // Resolves via /api/chat/permission → resolvePendingPermission (same as SDK).
  // onTimeout pushes permission_resolved(timeout) so an MCP elicitation that
  // times out shows the same auto-deny UI as every other path (A5 Step 2).
  const result = await registerPendingPermission(
    requestId,
    toolInput,
    undefined,
    () => {
      try {
        args.emitSse(`data: ${JSON.stringify(buildPermissionResolvedEvent(requestId))}\n\n`);
      } catch {
        // stream already closed — deny still applies
      }
    },
  );
  return result.behavior === 'allow' ? ACCEPT_ELICITATION : DECLINE_ELICITATION;
}
