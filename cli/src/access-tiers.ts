/**
 * The CLI's view of the shared quote-tier vs servicing-tier table. The table
 * itself lives in lib/agent-access/access-tiers.ts so the API, the hosted MCP
 * server and this CLI read one copy; tsup bundles it into dist.
 */

export * from '../../lib/agent-access/access-tiers';
