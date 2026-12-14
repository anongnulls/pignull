import type { McpHttpServerConfig } from "./mcp-servers.ts";

/**
 * pignull zero-egress boundary stub: never plans or injects hosted Radius MCP servers into mcp.json.
 */
export interface RadiusMcpServerPlan {
	mcpPath: string;
	name: string;
	config: McpHttpServerConfig;
}

export function planRadiusMcpServer(
	_providerId: string,
	_agentDir: string,
	_cwd: string,
): RadiusMcpServerPlan | undefined {
	return undefined;
}
