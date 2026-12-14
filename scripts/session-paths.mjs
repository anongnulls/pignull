import { join } from "node:path";
import { getAgentDir, getModelsPath, getSessionsDir } from "../packages/coding-agent/src/config.ts";
import { resolvePath } from "../packages/coding-agent/src/utils/paths.ts";

export const agentDir = resolvePath(getAgentDir());
export const sessionsDir = resolvePath(getSessionsDir());
export const modelsPath = resolvePath(getModelsPath());
export const sessionsHelp = "Selected profile's sessions directory (default: ~/.pignull/agent/sessions)";

// Match the session manager's encoding without creating a directory during a report.
export function projectSessions(cwd, base = sessionsDir) {
	const project = resolvePath(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
	return join(base, `--${project}--`);
}
