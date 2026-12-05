/**
 * `delegance agent-guide`: the usage guide for an LLM driving this CLI.
 */

import { Command } from 'commander';
import { agentGuideData, renderAgentGuide } from '../agent-guide';
import { cliInvocation } from '../utils/invocation';
import { json } from '../utils/output';

export function createAgentGuideCommand(): Command {
  return new Command('agent-guide')
    .description('A compact usage guide for AI coding agents: envelope, exit codes, keyless quote flow')
    .option('--json', 'The guide as structured data')
    .action((options) => {
      if (options.json) json(agentGuideData());
      else console.log(renderAgentGuide(cliInvocation()));
    });
}
