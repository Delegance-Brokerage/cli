/**
 * A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), no SDK
 * dependency: initialize, ping, tools/list, tools/call. Logs go to stderr;
 * stdout carries protocol messages only.
 *
 * Run: npx -y @delegance/cli mcp
 */

import * as readline from 'readline';
import { CLI_VERSION } from '../version';
import { setMcpClientAgent } from '../utils/agent-detect';
import { STDIO_TOOLS, type ToolDef } from './tools';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export const SERVER_INSTRUCTIONS =
  'Delegance quotes US business insurance (general liability, workers comp, BOP, property, cyber, professional liability, '
  + 'auto, umbrella). Quotes need no API key. Call delegance_agent_guide first, then quote_needs to learn what to gather. '
  + 'Ask your user before you read any private file. Bind needs a verified email; COIs and policy servicing need an API key. '
  + 'Stuck? Email partners@deleganceservices.com with what you called and what came back, or send POST /api/v1/feedback with an API key.';

export function toolList(tools: ToolDef[] = STDIO_TOOLS): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      readOnlyHint: t.name !== 'start_quote' && t.name !== 'submit_quote_answers' && t.name !== 'generate_coi',
      openWorldHint: t.tier !== 'none',
    },
    _meta: { 'delegance/accessTier': t.tier },
  }));
}

/** Handle one request; null for a notification. Exported for tests. */
export async function handleRpc(req: RpcRequest, tools: ToolDef[] = STDIO_TOOLS): Promise<Record<string, unknown> | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: req.id ?? null, result });
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: req.id ?? null, error: { code, message } });
  const isNotification = req.id === undefined || req.id === null;

  switch (req.method) {
    case 'initialize': {
      const p = req.params ?? {};
      const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : PROTOCOL_VERSIONS[0];
      const clientInfo = (p.clientInfo ?? {}) as { name?: string };
      setMcpClientAgent(clientInfo.name);
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'delegance', title: 'Delegance business insurance', version: CLI_VERSION },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: toolList(tools) });
    case 'tools/call': {
      const name = String(req.params?.name ?? '');
      const tool = tools.find((t) => t.name === name);
      if (!tool) return err(-32602, `Unknown tool: ${name}`);
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return reply(await tool.run(args));
      } catch (e) {
        return reply({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default:
      if (isNotification) return null;
      return err(-32601, `Method not found: ${req.method}`);
  }
}

/** Serve until stdin closes. */
export function serveStdio(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const write = (msg: unknown) => output.write(`${JSON.stringify(msg)}\n`);
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    // A malformed request is answered, never allowed to end the server.
    const req = parsed as RpcRequest;
    if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.method !== 'string') {
      write({ jsonrpc: '2.0', id: (req as { id?: unknown } | null)?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    handleRpc(req).then(
      (res) => { if (res) write(res); },
      (err) => write({ jsonrpc: '2.0', id: req.id ?? null, error: { code: -32603, message: err instanceof Error ? err.message : 'Internal error' } }),
    );
  });
  process.stderr.write(`delegance MCP server ${CLI_VERSION} on stdio (quotes need no API key)\n`);
  return new Promise((resolve) => rl.on('close', () => resolve()));
}
