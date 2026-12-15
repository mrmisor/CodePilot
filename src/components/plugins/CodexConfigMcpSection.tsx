"use client";

/**
 * MCP servers declared in Codex's `config.toml` (e.g. added via
 * `codex mcp add`). CodePilot's generic MCP list only reads Claude-side
 * settings, so without this section the per-server approval policy has no
 * row for the servers it was built for.
 *
 * Read-only on purpose: lifetime (transport, headers, OAuth) stays owned by
 * Codex. The only writable thing here is the elicitation policy, which lives
 * in CodePilot's own settings.
 */

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";
import { McpApprovalPolicyControl } from "./McpApprovalPolicyControl";

interface CodexConfigServer {
  name: string;
}

export function CodexConfigMcpSection({ search = "" }: { search?: string }) {
  const { t } = useTranslation();
  const [servers, setServers] = useState<CodexConfigServer[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/codex/mcp/servers", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        const list = Array.isArray(data?.servers) ? data.servers : [];
        setServers(list.filter((s: CodexConfigServer) => typeof s?.name === "string"));
      } catch {
        // Config unreadable — the section simply stays hidden.
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const query = search.trim().toLowerCase();
  const visible = useMemo(
    () => (query ? servers.filter((s) => s.name.toLowerCase().includes(query)) : servers),
    [servers, query],
  );

  // Stay silent until we know there is something to show: an empty header on
  // every install (most users have no Codex MCP servers) reads as breakage.
  if (!loaded || visible.length === 0) return null;

  return (
    <section className="mb-8">
      <header className="mb-3">
        <h4 className="text-sm font-medium">
          {t("mcp.codexConfig.sectionTitle" as TranslationKey)}
          <span className="text-xs text-muted-foreground ml-2">({visible.length})</span>
        </h4>
        <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
          {t("mcp.codexConfig.sectionDescription" as TranslationKey)}
        </p>
      </header>
      <div className="space-y-2">
        {visible.map((server) => (
          <div key={server.name} className="rounded-lg bg-card border border-border/50 p-4">
            <p className="text-xs font-mono mb-2 break-all">{server.name}</p>
            <McpApprovalPolicyControl name={server.name} />
          </div>
        ))}
      </div>
    </section>
  );
}
