/**
 * The README, the agent guide, the docs page and the stdio MCP tool list name
 * the same commands: every top-level command, every workflow and every
 * account action. A command added to one and not the others fails here.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

import { createProgram } from '../program';
import { renderAgentGuide } from '../agent-guide';
import { WORKFLOWS } from '../workflows/definitions';
import { ACTION_COMMANDS } from '../actions/catalog';
import { STDIO_TOOLS } from '../mcp/tools';
import { GENERATED_ACTIONS } from '../actions/schemas.generated';

const ROOT = join(__dirname, '..', '..', '..');
const README = readFileSync(join(ROOT, 'cli', 'README.md'), 'utf8');
const DOCS_PAGE = readFileSync(join(ROOT, 'app', '(docs)', 'docs', 'cli', 'page.mdx'), 'utf8');
const COMMANDS_PAGE = readFileSync(join(ROOT, 'app', '(docs)', 'docs', 'cli', 'commands', 'page.mdx'), 'utf8');
const SKILL = readFileSync(join(ROOT, 'cli', 'skills', 'delegance-insurance', 'SKILL.md'), 'utf8');
const GUIDE = renderAgentGuide();

/** Top-level commands every surface must name (internal or obvious ones aside). */
const NOT_LISTED = new Set(['mcp', 'agent-guide', 'terms', 'login', 'chat', 'bug', 'help']);

describe('docs parity', () => {
  const program = createProgram();
  const top = program.commands.map((c) => c.name()).filter((n) => !NOT_LISTED.has(n));

  it('the README and the docs page table name every top-level command', () => {
    const named = (doc: string, n: string) => new RegExp(`\`${n}[\` ]`).test(doc);
    const missing = top.filter((n) => !named(README, n) || !named(DOCS_PAGE, n));
    expect(missing).toEqual([]);
  });

  it('the agent guide and the generated commands page name every command', () => {
    const missing = top.filter((n) => !GUIDE.includes(n) || !COMMANDS_PAGE.includes(`delegance ${n}`));
    expect(missing).toEqual([]);
  });

  it('every surface names every workflow, and workflow_run accepts each', () => {
    const run = STDIO_TOOLS.find((t) => t.name === 'workflow_run')!;
    const accepted = ((run.inputSchema.properties as Record<string, { enum?: string[] }>).name.enum) ?? [];
    const missing = WORKFLOWS.map((w) => w.name).filter((n) => !README.includes(`\`${n}\``) || !DOCS_PAGE.includes(`\`${n}\``) || !GUIDE.includes(n) || !SKILL.includes(n) || !accepted.includes(n));
    expect(missing).toEqual([]);
  });

  it('every account action is a command in the guide and the commands page, and a stdio tool', () => {
    const tools = new Set(STDIO_TOOLS.map((t) => t.name));
    const missing = ACTION_COMMANDS.filter((c) => !GUIDE.includes(`delegance ${c.path}`) || !COMMANDS_PAGE.includes(`delegance ${c.path}`) || !tools.has(c.action)).map((c) => c.path);
    expect(missing).toEqual([]);
  });

  it('every documented endorsement request example uses the keys its type requires', () => {
    const details = (GENERATED_ACTIONS.request_endorsement.inputSchema.properties as Record<string, { properties: Record<string, unknown>; description: string }>).details;
    const required: Record<string, string> = {};
    for (const m of details.description.matchAll(/([a-z_]+(?: and [a-z_]+)?) needs? ([a-z_]+)/g)) for (const t of m[1].split(' and ')) required[t] = m[2];
    const bad: string[] = [];
    let seen = 0;
    for (const doc of [README, DOCS_PAGE, SKILL]) {
      for (const m of doc.matchAll(/endorsement request ([a-z_]+) --details '([^']+)'/g)) {
        seen += 1;
        const keys = Object.keys(JSON.parse(m[2]));
        if (keys.some((k) => !(k in details.properties)) || (required[m[1]] && !keys.includes(required[m[1]]))) bad.push(`${m[1]} ${m[2]}`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});
