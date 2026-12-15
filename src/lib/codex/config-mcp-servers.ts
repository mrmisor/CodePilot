/**
 * Read-only discovery of the MCP servers declared in Codex's `config.toml`.
 *
 * Why this exists: `/api/plugins/mcp` lists servers from Claude's settings
 * files (`~/.claude.json`, `~/.claude/settings.json`, project `.mcp.json`).
 * Servers the user added with `codex mcp add` (e.g. `workpanel`) live only in
 * `config.toml`, so without this list the per-server approval control has no
 * row to attach to and the feature is unreachable for the exact servers it
 * was built for.
 *
 * Scope: we only need the NAMES. A full TOML parser would add a dependency
 * for no benefit — table headers (`[mcp_servers.<name>]`) are unambiguous at
 * line start. Values are never read, logged, or written here.
 */

import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { resolveCodePilotCodexHome, resolveSourceCodexHome } from './home-isolation';

/** `[mcp_servers.name]`, `[mcp_servers."quoted name"]`, with optional spacing. */
const SERVER_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*\]\s*$/;

/** Parse server names out of a TOML document. Pure — unit-tested. */
export function parseMcpServerNamesFromToml(source: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const line of source.split(/\r?\n/)) {
    // Strip a trailing comment only when it cannot be inside a quoted name.
    const header = line.replace(/^\s*#.*$/, '');
    const match = SERVER_HEADER.exec(header);
    if (!match) continue;
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    const name = match[1] ? raw.replace(/\\(["\\])/g, '$1') : raw;
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    names.push(trimmed);
  }
  return names;
}

/**
 * Where Codex actually reads its config from. The isolated CodePilot home is
 * a mirror of the user's `config.toml`, so reading it reflects exactly what
 * app-server sees. Fall back to the source home when isolation is absent.
 */
export function codexConfigCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const paths = [
    path.join(resolveCodePilotCodexHome(env, home), 'config.toml'),
    path.join(resolveSourceCodexHome(env, home), 'config.toml'),
  ];
  return [...new Set(paths)];
}

/**
 * Server names declared in the Codex config app-server actually reads.
 *
 * The FIRST existing candidate wins — including an existing-but-empty file.
 * Falling through on "zero names" would be a lie: when the isolated home is
 * in play, Codex loads exactly that file, so a server the user added to their
 * own `~/.codex/config.toml` afterwards is NOT live until the mirror refreshes.
 * Showing it here would offer a policy for a call that can never happen.
 *
 * The source-home fallback only applies before isolation has ever run (fresh
 * install), where it is a prediction of what the next spawn will mirror.
 * Never throws.
 */
export function listCodexConfigMcpServers(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  for (const candidate of codexConfigCandidates(env, home)) {
    try {
      if (!fs.existsSync(candidate)) continue;
      return parseMcpServerNamesFromToml(fs.readFileSync(candidate, 'utf-8'));
    } catch {
      // Unreadable config → try the next candidate, then report nothing.
    }
  }
  return [];
}
