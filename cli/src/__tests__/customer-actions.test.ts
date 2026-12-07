/**
 * The customer-action inventory (lib/agent-access/customer-actions.ts) against
 * what this CLI really registers: every row's CLI command is a runnable
 * command of createProgram(), and every row's stdio tool is a tool the stdio
 * MCP server serves. The tier tables alone are not proof, since a row and a
 * table entry can both name something that was never built.
 */
import { describe, it, expect, vi } from 'vitest';
import { createProgram, allCommands, commandPath, isRunnable } from '../program';
import { STDIO_TOOLS } from '../mcp/tools';
import { CUSTOMER_ACTIONS } from '../../../lib/agent-access/customer-actions';

vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

describe('customer-action inventory vs the built CLI', () => {
  const runnable = new Set(allCommands(createProgram()).filter(isRunnable).map(commandPath));
  const served = new Set(STDIO_TOOLS.map((t) => t.name));

  it('names only CLI commands the program registers', () => {
    const missing = CUSTOMER_ACTIONS.filter((r) => r.cli && !runnable.has(r.cli)).map((r) => `${r.action}: ${r.cli}`);
    expect(missing).toEqual([]);
  });

  it('names only stdio tools the stdio MCP server serves', () => {
    const missing = CUSTOMER_ACTIONS.filter((r) => r.stdio && !served.has(r.stdio)).map((r) => `${r.action}: ${r.stdio}`);
    expect(missing).toEqual([]);
  });

  it('covers some rows through each surface, so an empty registry cannot pass', () => {
    expect(CUSTOMER_ACTIONS.filter((r) => r.cli).length).toBeGreaterThan(10);
    expect(CUSTOMER_ACTIONS.filter((r) => r.stdio).length).toBeGreaterThan(10);
  });
});
