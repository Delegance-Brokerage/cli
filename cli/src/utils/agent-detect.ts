/**
 * Which coding agent launched the CLI, from the environment it runs in, so
 * prod can count agent-driven usage (X-Delegance-Agent). A best guess from
 * documented markers; DELEGANCE_AGENT always wins. Null when nothing matches:
 * a person at a terminal sends no agent.
 */

const AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function normalizeAgentName(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  return AGENT_RE.test(v) ? v : null;
}

const MARKERS: Array<[string, (env: NodeJS.ProcessEnv) => boolean]> = [
  ['claude-code', (e) => e.CLAUDECODE === '1' || !!e.CLAUDE_CODE_ENTRYPOINT],
  ['codex', (e) => !!e.CODEX_SANDBOX || !!e.CODEX_SANDBOX_NETWORK_DISABLED || !!e.CODEX_MANAGED_BY_NPM],
  ['cursor', (e) => !!e.CURSOR_AGENT || !!e.CURSOR_TRACE_ID],
  ['gemini-cli', (e) => !!e.GEMINI_CLI],
  ['aider', (e) => !!e.AIDER_MODEL || !!e.AIDER_CHAT_HISTORY_FILE],
  ['goose', (e) => !!e.GOOSE_PROVIDER || !!e.GOOSE_SESSION_ID],
  ['opencode', (e) => !!e.OPENCODE],
  ['replit-agent', (e) => !!e.REPLIT_AGENT],
];

export function detectAgent(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = normalizeAgentName(env.DELEGANCE_AGENT);
  if (explicit) return explicit;
  for (const [name, test] of MARKERS) if (test(env)) return name;
  return null;
}

/** Set by the stdio MCP server from the client's `initialize` clientInfo.name. */
let mcpClient: string | null = null;

export function setMcpClientAgent(name: string | null | undefined): void {
  mcpClient = normalizeAgentName(name);
}

/** The agent to report: an MCP client's own name first, then the environment. */
export function currentAgent(env: NodeJS.ProcessEnv = process.env): string | null {
  return normalizeAgentName(env.DELEGANCE_AGENT) ?? mcpClient ?? detectAgent(env);
}
