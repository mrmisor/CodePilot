"use client";

/**
 * Per-server Codex elicitation policy control.
 *
 * Only third-party servers get this control: CodePilot built-ins carry a
 * product-level policy that users must not override (their names are
 * rejected by the settings API too). The value lives in the
 * `mcp_server_allowlist` setting as `{ [serverName]: policy }`; absence of a
 * key means "denied", which is the safe default.
 *
 * Why a select instead of a free-text list: the previous design asked users
 * to type `name=ask, name2=allow`, which silently mistyped servers into
 * "denied" and could not represent names containing `=` or `,`.
 */

import { useCallback, useEffect, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";
import {
  MCP_ALLOWLIST_SETTING_KEY,
  readPolicyForServer,
  withPolicyForServer,
  type McpApprovalPolicy,
} from "@/lib/mcp-approval-policy";

export function McpApprovalPolicyControl({ name }: { name: string }) {
  const { t } = useTranslation();
  const [policy, setPolicy] = useState<McpApprovalPolicy>("decline");
  const [raw, setRaw] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/settings/app", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        const nextRaw = data?.settings?.[MCP_ALLOWLIST_SETTING_KEY] as string | undefined;
        setRaw(nextRaw);
        setPolicy(readPolicyForServer(nextRaw, name));
      } catch {
        // Settings unavailable — leave the control at the safe default.
      }
    })();
    return () => { cancelled = true; };
  }, [name]);

  const handleChange = useCallback(async (value: string) => {
    const nextPolicy = value as McpApprovalPolicy;
    const previous = policy;
    const nextRaw = withPolicyForServer(raw, name, nextPolicy);
    setPolicy(nextPolicy);
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/settings/app", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: { [MCP_ALLOWLIST_SETTING_KEY]: nextRaw } }),
      });
      if (!res.ok) {
        // Never render the server's raw error text: it is an English
        // validation string and would leak into the zh UI.
        await res.json().catch(() => ({}));
        setPolicy(previous);
        setError(t("mcp.approvalPolicySaveFailed" as TranslationKey));
        return;
      }
      // Re-seed from what we just sent (already filtered), not the pre-edit
      // blob — otherwise a stale malformed entry would be re-sent next time.
      setRaw(nextRaw);
    } catch {
      setPolicy(previous);
      setError(t("mcp.approvalPolicySaveFailed" as TranslationKey));
    } finally {
      setSaving(false);
    }
  }, [name, policy, raw, t]);

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="text-xs font-medium">{t("mcp.approvalPolicy.title" as TranslationKey)}</p>
        <p className="text-[11px] text-muted-foreground leading-relaxed">
          {t("mcp.approvalPolicy.description" as TranslationKey)}
        </p>
        {error && <p className="text-[11px] text-destructive mt-1">{error}</p>}
      </div>
      <Select value={policy} onValueChange={handleChange} disabled={saving}>
        <SelectTrigger className="w-[168px] shrink-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="decline">{t("mcp.approvalPolicy.deny" as TranslationKey)}</SelectItem>
          <SelectItem value="user_approval">{t("mcp.approvalPolicy.ask" as TranslationKey)}</SelectItem>
          <SelectItem value="auto_accept">{t("mcp.approvalPolicy.allow" as TranslationKey)}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
