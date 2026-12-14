import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	type Component,
	ProcessTerminal,
	setCapabilityOverrides,
	setKeybindings,
	type TUI,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { APP_NAME, getAgentDir } from "../config.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { DefaultPackageManager, type ResolvedResource } from "../core/package-manager.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { ExtensionInputComponent } from "../modes/interactive/components/extension-input.ts";
import { ExtensionSelectorComponent } from "../modes/interactive/components/extension-selector.ts";
import { type BlockedStatus, dialogBlockedStatus } from "../modes/interactive/program-status-reporter.ts";
import {
	detectTerminalTheme,
	getThemeByName,
	loadThemeFromPath,
	resolveThemeSetting,
	setRegisteredThemes,
	stopThemeWatcher,
	type Theme,
} from "../modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../modes/interactive/theme/theme-controller.ts";
import { flushStdout } from "../utils/flush-stdout.ts";
import { resolvePath } from "../utils/paths.ts";

function loadThemes(resources: Pick<ResolvedResource, "path" | "enabled">[]): Theme[] {
	const themes: Theme[] = [];
	const seen = new Set<string>();
	for (const resource of resources) {
		if (!resource.enabled) continue;
		try {
			const loadedTheme = loadThemeFromPath(resource.path);
			if (loadedTheme.name) {
				if (seen.has(loadedTheme.name)) continue;
				seen.add(loadedTheme.name);
			}
			themes.push(loadedTheme);
		} catch {
			// Startup prompts should not fail because a theme is broken. The normal
			// resource loader reports theme diagnostics later in startup.
		}
	}
	return themes;
}

async function loadStartupThemes(settingsManager: SettingsManager, localPaths: string[] = []): Promise<Theme[]> {
	const globalSettingsManager = SettingsManager.inMemory(settingsManager.getGlobalSettings(), {
		projectTrusted: false,
	});
	const packageManager = new DefaultPackageManager({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		settingsManager: globalSettingsManager,
	});
	const resolvedPaths = await packageManager.resolve(async () => "skip");
	const additional = localPaths.flatMap((source) => {
		const path = resolvePath(source);
		if (!statSync(path).isDirectory()) return [path];
		return readdirSync(path).filter((name) => name.endsWith(".json")).map((name) => join(path, name));
	});
	return loadThemes([...resolvedPaths.themes, ...additional.map((path) => ({ path, enabled: true }))]);
}

/** Resolve local themes without launching the TUI, installing packages, or loading extensions. */
export async function resolveExportThemeName(
	settings: SettingsManager,
	override?: string,
	localPaths?: string[],
): Promise<string | undefined> {
	const setting = override ?? settings.getThemeSetting();
	if (!setting) return undefined;
	setRegisteredThemes(await loadStartupThemes(settings, localPaths));
	const name = resolveThemeSetting(setting, detectTerminalTheme({}, undefined, process.env));
	if (name && getThemeByName(name)) return name;
	if (override) throw new Error(`Theme not found: ${setting}`);
	return undefined;
}

interface StartupTui {
	ui: TUI;
	keybindings: KeybindingsManager;
	start(): void;
	stop(): Promise<void>;
}

/** Install the same theme and canvas as interactive mode before constructing any components. */
export async function createStartupTui(
	settingsManager: SettingsManager,
	resolved?: { agentDir: string; themes: ResolvedResource[] },
): Promise<StartupTui> {
	const agentDir = resolved?.agentDir ?? getAgentDir();
	setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
	setRegisteredThemes(resolved ? loadThemes(resolved.themes) : await loadStartupThemes(settingsManager));
	const keybindings = KeybindingsManager.create(agentDir);
	setKeybindings(keybindings);
	const ui = new TuiMainScreen(new ProcessTerminal(), settingsManager.getShowHardwareCursor(), agentDir);
	ui.setClearOnShrink(settingsManager.getClearOnShrink());
	const controller = new InteractiveThemeController(ui, {
		getSettingsManager: () => settingsManager,
		// Startup dialogs use the fallback without interrupting the prompt with theme diagnostics.
		showError: () => {},
		onChanged: () => ui.requestRender(),
	});
	// Startup dialogs own shutdown until control passes to interactive mode. Other
	// libraries may listen to the same signals without terminating the process.
	const signals = new Map<NodeJS.Signals, () => void>();
	function stop(): Promise<void> {
		for (const [signal, handler] of signals) process.off(signal, handler);
		signals.clear();
		controller.dispose();
		stopThemeWatcher();
		ui.stop();
		// Callers may exit immediately. Flush the terminal mode resets first (#12133).
		return flushStdout();
	}
	return {
		ui,
		keybindings,
		start() {
			for (const [signal, code] of [["SIGINT", 130], ["SIGHUP", 129], ["SIGTERM", 143]] as const) {
				const handler = () => void stop().finally(() => process.exit(code));
				signals.set(signal, handler);
				process.once(signal, handler);
			}
			ui.start();
			controller.applyFromSettings();
		},
		stop,
	};
}

/**
 * Show a startup dialog and report the application as blocked on it (OSC 7501). Interactive mode is not running yet, so its
 * status reporter cannot do this; stopping the startup TUI clears the report.
 */
function showStartupDialog(startup: StartupTui, component: Component, blocked: BlockedStatus): void {
	const { ui } = startup;
	ui.addChild(component);
	ui.setFocus(component);
	ui.terminal.setProgramStatus({ state: "blocked", app: APP_NAME, ...blocked });
	startup.start();
}

async function clearStartupTui(ui: TUI): Promise<void> {
	ui.clear();
	ui.requestRender();
	await new Promise((resolve) => setTimeout(resolve, 25));
}

/** No analytics enrollment on first launch, even when experimental features are enabled. */
export function shouldRunFirstTimeSetup(_settingsPath?: string): boolean {
	return false;
}

export async function showStartupSelector<T>(
	settingsManager: SettingsManager,
	title: string,
	options: Array<{ label: string; value: T }>,
	blockedKind: BlockedStatus["kind"] = "question",
): Promise<T | undefined> {
	const startup = await createStartupTui(settingsManager);
	return new Promise((resolve) => {
		let settled = false;
		const finish = async (result: T | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			selector.dispose();
			await clearStartupTui(startup.ui);
			await startup.stop();
			resolve(result);
		};

		const selector = new ExtensionSelectorComponent(
			title,
			options.map((option) => option.label),
			(option) => void finish(options.find((entry) => entry.label === option)?.value),
			() => void finish(undefined),
			{ tui: startup.ui },
		);
		showStartupDialog(startup, selector, dialogBlockedStatus(blockedKind, title));
	});
}

/** pignull zero-egress boundary stub: analytics opt-in dialog is permanently disabled. */
export async function showFirstTimeSetup(_settingsManager: SettingsManager): Promise<void> {
	return;
}

export async function showStartupInput(
	settingsManager: SettingsManager,
	title: string,
	placeholder?: string,
	blockedKind: BlockedStatus["kind"] = "question",
): Promise<string | undefined> {
	const startup = await createStartupTui(settingsManager);
	return new Promise((resolve) => {
		let settled = false;
		const finish = async (result: string | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			input.dispose();
			await clearStartupTui(startup.ui);
			await startup.stop();
			resolve(result);
		};

		const input = new ExtensionInputComponent(
			title,
			placeholder,
			(value) => void finish(value),
			() => void finish(undefined),
			{
				tui: startup.ui,
			},
		);
		showStartupDialog(startup, input, dialogBlockedStatus(blockedKind, title));
	});
}
