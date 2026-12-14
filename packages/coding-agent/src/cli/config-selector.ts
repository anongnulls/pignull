/**
 * TUI config selector for `pi config` command
 */

import type { SettingsManager } from "../core/settings-manager.ts";
import { ConfigSelectorComponent, type ScopedResolvedPaths } from "../modes/interactive/components/config-selector.ts";
import { createStartupTui } from "./startup-ui.ts";

export interface ConfigSelectorOptions {
	resolvedPaths: ScopedResolvedPaths;
	settingsManager: SettingsManager;
	cwd: string;
	agentDir: string;
	writeScope: "global" | "project";
	projectModeAvailable: boolean;
}

/** Show TUI config selector and return when closed */
export async function selectConfig(options: ConfigSelectorOptions): Promise<void> {
	const paths = options.projectModeAvailable ? options.resolvedPaths.project : options.resolvedPaths.global;
	const { ui, start, stop } = await createStartupTui(options.settingsManager, {
		agentDir: options.agentDir,
		themes: paths.themes,
	});

	return new Promise((resolve) => {
		let resolved = false;
		const selector = new ConfigSelectorComponent(
			options.resolvedPaths,
			options.settingsManager,
			options.cwd,
			options.agentDir,
			() => {
				if (!resolved) {
					resolved = true;
					void stop().then(resolve);
				}
			},
			() => {
				void stop().then(() => process.exit(0));
			},
			() => ui.requestRender(),
			ui.terminal.rows,
			options.writeScope,
			options.projectModeAvailable,
		);

		ui.addChild(selector);
		ui.setFocus(selector.getResourceList());
		start();
	});
}
