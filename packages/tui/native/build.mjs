import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

const { arch, platform } = process;
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--check")) {
	throw new Error("Usage: node native/build.mjs [--check]");
}

// Preserve the command-line clipboard fallback on targets without a native implementation.
if (["arm64", "x64"].includes(arch) && ["darwin", "linux", "win32"].includes(platform)) {
	if (args.length === 0) {
		const cwd = join(import.meta.dirname, platform);
		const [command, ...commandArgs] =
			platform === "win32"
				? [process.execPath, "build.mjs", "--host"]
				: ["bash", "build.sh", arch];
		execFileSync(command, commandArgs, { cwd, stdio: "inherit" });
	}

	// Validate loadability without reading from a user's display or clipboard.
	const suffix = platform === "linux" ? "-x11" : "";
	const file = `../dist/native/${platform}-${arch}/${platform}-platform${suffix}.node`;
	const helper = createRequire(import.meta.url)(file);
	const methods = ["getText", "getImage"];
	if (platform !== "linux") methods.push("setText", "isModifierPressed");
	if (platform === "win32") methods.push("enableVirtualTerminalInput");
	if (platform === "darwin") methods.push("getFilePaths");
	for (const name of methods) {
		if (typeof helper[name] !== "function") throw new Error(`${file} has no ${name} export`);
	}
}
