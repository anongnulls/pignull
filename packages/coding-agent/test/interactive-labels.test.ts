import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { createProjectTrustContext } from "../src/cli/project-trust.ts";
import { APP_NAME, CONFIG_DIR_NAME } from "../src/config.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { resolveProjectTrusted } from "../src/core/project-trust.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";

it("describes the quit action without changing its command", async () => {
	const provider = new CombinedAutocompleteProvider([...BUILTIN_SLASH_COMMANDS], process.cwd());
	const line = "/quit";
	const suggestions = await provider.getSuggestions([line], 0, line.length, {
		signal: new AbortController().signal,
	});
	expect(suggestions?.items).toEqual([{ value: "quit", label: "quit", description: "Exit the application" }]);
});

it("identifies the project and its settings when requesting permission", async () => {
	const root = mkdtempSync(join(tmpdir(), "trust-prompt-"));
	try {
		const cwd = join(root, "project");
		mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(join(cwd, CONFIG_DIR_NAME, "settings.json"), "{}");
		const context = createProjectTrustContext({
			cwd,
			mode: "interactive",
			settingsManager: SettingsManager.inMemory(),
			hasUI: true,
		});
		const trustStore = new ProjectTrustStore(root);
		let prompt = "";
		context.ui.select = async (title) => {
			prompt = title;
			return undefined;
		};
		const trusted = await resolveProjectTrusted({
			cwd,
			trustStore,
			defaultProjectTrust: "ask",
			projectTrustContext: context,
		});
		expect(prompt).toContain(`Trust project folder?\n${cwd}\n`);
		expect(prompt).toContain(`load ${CONFIG_DIR_NAME} settings and resources`);
		expect(prompt).toContain("install missing project packages");
		expect(prompt).toContain("execute project extensions");
		expect(prompt.replace(cwd, "").replace(CONFIG_DIR_NAME, "")).not.toContain(APP_NAME);
		expect(trusted).toBe(false);
		expect(trustStore.get(cwd)).toBeNull();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("keeps the remote package name and opt-in instructions in an offline refusal", async () => {
	vi.stubEnv("PIGNULL_OFFLINE", "1");
	const manager = new DefaultPackageManager({
		cwd: process.cwd(),
		agentDir: process.cwd(),
		settingsManager: SettingsManager.inMemory(),
	});
	await expect(manager.installAndPersist("npm:example")).rejects.toThrow(
		'Package installation is offline by default. Refusing remote npm install for "npm:example". Set PIGNULL_ALLOW_PACKAGE_NETWORK=1 to opt in, or install from a local path.',
	);
});
