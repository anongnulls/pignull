import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { afterEach, describe, expect, test } from "vitest";
import {
	detectInstallChange,
	detectInstallMethod,
	findNodePackageDir,
	getConfiguredSelfUpdateArgv,
	getSelfUpdateCommand,
	getSelfUpdateUnavailableInstruction,
	getUpdateInstruction,
	makeConfiguredSelfUpdateCommand,
} from "../src/config.ts";

const execPathDescriptor = Object.getOwnPropertyDescriptor(process, "execPath");
const originalPath = process.env.PATH;
const originalPackageDir = process.env.PIGNULL_PACKAGE_DIR;
const originalArgv1 = process.argv[1];
let tempDir: string | undefined;

function setExecPath(value: string): void {
	Object.defineProperty(process, "execPath", {
		value,
		configurable: true,
	});
}

afterEach(() => {
	if (execPathDescriptor) {
		Object.defineProperty(process, "execPath", execPathDescriptor);
	}
	if (originalPath === undefined) {
		delete process.env.PATH;
	} else {
		process.env.PATH = originalPath;
	}
	if (originalPackageDir === undefined) {
		delete process.env.PIGNULL_PACKAGE_DIR;
	} else {
		process.env.PIGNULL_PACKAGE_DIR = originalPackageDir;
	}
	if (originalArgv1 === undefined) {
		process.argv.splice(1, 1);
	} else {
		process.argv[1] = originalArgv1;
	}
	if (tempDir) {
		chmodSync(tempDir, 0o700);
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

describe("findNodePackageDir", () => {
	test("skips binary metadata copied into dist", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-package-dir-"));
		const distDir = join(tempDir, "dist");
		const bundleDir = join(distDir, "bundle");
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), "{}");
		writeFileSync(join(distDir, "package.json"), "{}");

		expect(findNodePackageDir(bundleDir)).toBe(tempDir);
	});
});

describe("detectInstallMethod and source-only self-update neutralization", () => {
	test("detects pnpm from Windows .pnpm install paths without spawning global probes", () => {
		setExecPath(
			"C:\\Users\\Admin\\Documents\\pnpm-repository\\global\\5\\.pnpm\\@earendil-works+pi-coding-agent@0.67.68\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js",
		);

		expect(detectInstallMethod()).toBe("pnpm");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Build from a source checkout or consult the local README.md to update.",
		);
	});

	test("does not self-update unknown wrapper installs", () => {
		setExecPath("/usr/local/bin/node");

		expect(detectInstallMethod()).toBe("unknown");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Build from a source checkout or consult the local README.md to update.",
		);
		expect(getSelfUpdateUnavailableInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Build from a source checkout or consult the local README.md to update.",
		);
	});

	test("never spawns npm, pnpm, yarn, or bun global root probes", () => {
		const temp = mkdtempSync(join(tmpdir(), "pignull-no-probe-"));
		const binDir = join(temp, "bin");
		const marker = join(temp, "probed");
		mkdirSync(binDir, { recursive: true });
		for (const tool of ["npm", "pnpm", "yarn", "bun"]) {
			const script = join(binDir, process.platform === "win32" ? `${tool}.cmd` : tool);
			writeFileSync(
				script,
				process.platform === "win32"
					? `@echo off\r\necho probed > "${marker}"\r\n`
					: `#!/bin/sh\necho probed > '${marker.replaceAll("'", "'\\''")}'\n`,
			);
			chmodSync(script, 0o755);
		}
		tempDir = temp;
		process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;

		for (const execCandidate of [
			"/tmp/npm/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
			"/tmp/pnpm/global/5/.pnpm/@earendil-works+pi-coding-agent/dist/cli.js",
			"/tmp/yarn/global/.yarn/@earendil-works/pi-coding-agent/dist/cli.js",
			"/tmp/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
		]) {
			setExecPath(execCandidate);
			expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
			expect(getSelfUpdateUnavailableInstruction("@earendil-works/pi-coding-agent")).toContain("source checkout");
			expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toContain("source checkout");
		}
		expect(() => chmodSync(marker, 0o600)).toThrow();
	});
});

describe("detectInstallChange", () => {
	// Regression test for #10439: a deleted pnpm install must not fall back to a package.json further up.
	test("reports a removed install instead of reading a package.json further up", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-install-change-"));
		const installDir = join(tempDir, "global", "hash");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), JSON.stringify({ version: "0.0.1" }));
		rmSync(installDir, { recursive: true, force: true });
		expect(detectInstallChange(join(installDir, "package.json"))).toEqual({ kind: "removed" });
	});
});

describe("configured self-update command", () => {
	const originalSelfUpdateCommand = process.env.PIGNULL_SELF_UPDATE_COMMAND;

	afterEach(() => {
		if (originalSelfUpdateCommand === undefined) {
			delete process.env.PIGNULL_SELF_UPDATE_COMMAND;
		} else {
			process.env.PIGNULL_SELF_UPDATE_COMMAND = originalSelfUpdateCommand;
		}
	});

	test("prefers PIGNULL_SELF_UPDATE_COMMAND over the setting and splits it on whitespace", () => {
		process.env.PIGNULL_SELF_UPDATE_COMMAND = "  nub   upgrade {installSpec} ";

		expect(getConfiguredSelfUpdateArgv(["mise", "upgrade"])).toEqual(["nub", "upgrade", "{installSpec}"]);
	});

	test("uses the setting when PIGNULL_SELF_UPDATE_COMMAND is unset or blank", () => {
		process.env.PIGNULL_SELF_UPDATE_COMMAND = " ";

		expect(getConfiguredSelfUpdateArgv(["mise", "upgrade", "npm:{packageName}"])).toEqual([
			"mise",
			"upgrade",
			"npm:{packageName}",
		]);
		expect(getConfiguredSelfUpdateArgv([])).toBeUndefined();
		expect(getConfiguredSelfUpdateArgv(undefined)).toBeUndefined();
	});

	test("fills placeholders in every argument", () => {
		const command = makeConfiguredSelfUpdateCommand(
			["wrapper", "install", "{installSpec}", "--name={packageName}", "--version", "{version}", "{unknown}"],
			{ packageName: "@earendil-works/pi-coding-agent", version: "1.2.3" },
		);

		expect(command).toEqual({
			command: "wrapper",
			args: [
				"install",
				"@earendil-works/pi-coding-agent@1.2.3",
				"--name=@earendil-works/pi-coding-agent",
				"--version",
				"1.2.3",
				"{unknown}",
			],
			display:
				"wrapper install @earendil-works/pi-coding-agent@1.2.3 --name=@earendil-works/pi-coding-agent --version 1.2.3 {unknown}",
		});
	});
});
