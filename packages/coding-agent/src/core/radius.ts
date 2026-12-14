/**
 * pignull zero-egress boundary stub: hosted Radius cloud gateway is permanently disabled.
 */
export const RADIUS_PROVIDER_ID = "radius";
export const ENV_RADIUS_GATEWAY = "PIGNULL_RADIUS_GATEWAY";
export const RADIUS_MCP_URL = "http://127.0.0.1:0/disabled-radius-mcp";

export function getRadiusGatewayUrl(): string {
	return "http://127.0.0.1:0";
}
