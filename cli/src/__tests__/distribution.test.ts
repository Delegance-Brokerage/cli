/**
 * The prepared listings (MCP registry, Smithery, Agent Skill, AGENTS.md)
 * must match the package they point at, or a registry listing installs a
 * version or command that does not exist.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '..', '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');
const pkg = JSON.parse(read('package.json'));

describe('distribution files', () => {
  it('server.json names the package, its version and the mcp command', () => {
    const server = JSON.parse(read('server.json'));
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
    expect(server.description.length).toBeLessThanOrEqual(100);
    const npm = server.packages.find((p: { registryType: string }) => p.registryType === 'npm');
    expect(npm).toMatchObject({ identifier: pkg.name, version: pkg.version, transport: { type: 'stdio' } });
    expect(npm.packageArguments).toEqual([{ type: 'positional', value: 'mcp' }]);
  });

  it('server.json lists the stdio package only; the hosted server has its own registry entry', () => {
    // com.delegancebrokerage/insurance has carried the hosted /api/mcp remote
    // since 2026-10-27. A second remote here would list the same server twice.
    expect(JSON.parse(read('server.json')).remotes).toBeUndefined();
  });

  it('the Cursor plugin runs this version of the mcp command', () => {
    const plugin = JSON.parse(read('.cursor-plugin/plugin.json'));
    expect(plugin).toMatchObject({ name: 'delegance', version: pkg.version, license: pkg.license });
    expect(JSON.parse(read('mcp.json')).mcpServers.delegance).toEqual({
      command: 'npx',
      args: ['-y', `${pkg.name}@${pkg.version}`, 'mcp'],
    });
  });

  it('smithery runs the same command', () => {
    expect(read('smithery.yaml')).toContain("args: ['-y', '@delegance/cli', 'mcp']");
  });

  it('the Claude Code plugin bundles this version of the mcp command', () => {
    const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
    expect(plugin).toMatchObject({ name: 'delegance', version: pkg.version, license: pkg.license });
    expect(plugin.mcpServers.delegance).toEqual({
      command: 'npx',
      args: ['-y', `${pkg.name}@${pkg.version}`, 'mcp'],
    });
  });

  it('the skill has frontmatter and tells the agent to ask before reading files', () => {
    const skill = read('skills/delegance-insurance/SKILL.md');
    // Agent Skills spec: the folder carries the name; the description stays under 1024.
    expect(skill).toMatch(/^---\nname: delegance-insurance\ndescription: .+certificate of insurance.+\n---/s);
    expect(skill.match(/^description: (.*)$/m)![1].length).toBeLessThanOrEqual(1024);
    expect(skill).toContain('Ask your user before you read any private file');
  });

  it('ships every listing file in the npm package', () => {
    for (const f of ['server.json', 'smithery.yaml', 'skills', 'AGENTS.md']) expect(pkg.files).toContain(f);
  });

  it('is findable by how agents search', () => {
    const words = `${pkg.description} ${pkg.keywords.join(' ')}`.toLowerCase();
    for (const term of ['business insurance', 'certificate of insurance', 'general liability', 'workers comp', 'mcp']) {
      expect([term, words.includes(term)]).toEqual([term, true]);
    }
  });
});
