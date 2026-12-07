/** One customer action's published contract, generated from the hosted MCP server. */
export interface GeneratedAction {
  title: string;
  description: string;
  /** JSON Schema of the action's arguments. */
  inputSchema: Record<string, unknown>;
  /** True when the action reads only (the hosted tool's readOnlyHint). */
  readOnly: boolean;
}
