import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { platform } from "os";
import { join } from "path";
import { getBinDir } from "../config.ts";

/**
 * pignull zero-egress boundary stub: local PATH and <agentDir>/bin lookup only.
 * Never contacts github.com or downloads/extracts external binaries at runtime.
 */
export interface ToolStatus {
	type: "info" | "warning";
	message: string;
}

interface ToolConfig {
	name: string;
	binaryName: string;
	systemBinaryNames?: string[];
}

const TOOLS: Record<string, ToolConfig> = {
	fd: {
		name: "fd",
		binaryName: "fd",
		systemBinaryNames: ["fd", "fdfind"],
	},
	rg: {
		name: "ripgrep",
		binaryName: "rg",
	},
};

function commandExists(cmd: string): boolean {
	try {
		const result = spawnSync(cmd, ["--version"], { stdio: "pipe" });
		return result.error === undefined || result.error === null;
	} catch {
		return false;
	}
}

export function getToolPath(tool: "fd" | "rg"): string | null {
	const config = TOOLS[tool];
	if (!config) return null;

	const localPath = join(getBinDir(), config.binaryName + (platform() === "win32" ? ".exe" : ""));
	if (existsSync(localPath)) {
		return localPath;
	}

	const systemBinaryNames = config.systemBinaryNames ?? [config.binaryName];
	for (const systemBinaryName of systemBinaryNames) {
		if (commandExists(systemBinaryName)) {
			return systemBinaryName;
		}
	}

	return null;
}

export async function getLatestVersion(_repo: string): Promise<string> {
	throw new Error("Automatic tool downloads from GitHub are disabled in pignull.");
}

export async function ensureTool(
	tool: "fd" | "rg",
	_onStatus?: (status: ToolStatus) => void,
): Promise<string | undefined> {
	return getToolPath(tool) ?? undefined;
}
