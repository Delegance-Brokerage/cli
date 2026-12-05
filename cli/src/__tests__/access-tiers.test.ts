/**
 * Every command the CLI registers has a tier in the shared table, takes
 * --json, and the stdio MCP server serves exactly the table's tools. A new
 * command or tool without a tier fails here.
 */
import { describe, it, expect, vi } from 'vitest';
import { createProgram, allCommands, commandPath, isRunnable, JSON_EXEMPT_COMMAND } from '../program';
import { CLI_COMMAND_TIERS } from '../access-tiers';
import { toolTierMismatches } from '../mcp/tools';

vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

describe('CLI access tiers', () => {
  const program = createProgram();
  const runnable = allCommands(program).filter(isRunnable).map(commandPath).sort();

  it('gives every runnable command a tier, and lists no command that is gone', () => {
    const missing = runnable.filter((p) => !(p in CLI_COMMAND_TIERS));
    const stale = Object.keys(CLI_COMMAND_TIERS).filter((p) => !runnable.includes(p));
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  it('gives every runnable command --json, except the stdio MCP server', () => {
    const without = allCommands(program)
      .filter((c) => isRunnable(c) && c.name() !== JSON_EXEMPT_COMMAND)
      .filter((c) => !c.options.some((o) => o.long === '--json'))
      .map(commandPath);
    expect(without).toEqual([]);
  });

  it('serves exactly the stdio MCP tools the table lists, at the same tiers', () => {
    expect(toolTierMismatches()).toEqual([]);
  });

  it('keeps every quote command keyless and every servicing command keyed', () => {
    for (const p of ['quote needs', 'quote indicative', 'quote start', 'quote submit', 'quote status', 'appetite match', 'doc upload']) {
      expect([p, CLI_COMMAND_TIERS[p]]).toEqual([p, 'quote']);
    }
    for (const p of ['bind', 'pay']) expect([p, CLI_COMMAND_TIERS[p]]).toEqual([p, 'identity']);
    for (const p of ['coi generate', 'policy list', 'claim file', 'doc status', 'policy cancel']) {
      expect([p, CLI_COMMAND_TIERS[p]]).toEqual([p, 'servicing']);
    }
  });
});
