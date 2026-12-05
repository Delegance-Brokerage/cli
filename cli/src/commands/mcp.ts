/**
 * `delegance mcp`: run the Delegance MCP server on stdio, for Claude Code,
 * Cursor, Codex and any MCP client. Quote tools need no API key.
 *
 *   claude mcp add delegance -- npx -y @delegance/cli mcp
 */

import { Command } from 'commander';
import { serveStdio } from '../mcp/server';

export function createMcpCommand(): Command {
  return new Command('mcp')
    .description('Run the Delegance MCP server on stdio (quotes need no API key)')
    .action(async () => {
      await serveStdio();
    });
}
