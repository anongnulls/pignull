import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { RgbColor, TerminalColors, TUI } from "@earendil-works/pi-tui";
import type { SettingsManager } from "../../../core/settings-manager.ts";
import { AppleTerminalChromeController } from "./apple-terminal-chrome.ts";
import {
	getTerminalTheme,
	initTheme,
	markTerminalColorsPending,
	parseAutoThemeSetting,
	resolveThemeSetting,
	SYSTEM_THEME_NAME,
	setTerminalColorScheme,
	setTerminalColors,
	setTheme,
	setThemeInstance,
	TERMINAL_THEME_NAME,
	type TerminalTheme,
	type Theme,
	theme,
} from "./theme.ts";

type ThemeResult = { success: boolean; error?: string };

/**
 * How long to wait for the initial palette and background. Terminals answer
 * the trailing DA1 request right after the color replies, so this only matters for terminals that
 * answer neither. Replies arriving later still apply.
 */
const TERMINAL_QUERY_TIMEOUT_MS = 100;

/**
 * Query the terminal's colors and pass them to `apply` when the query completes or times out, and again
 * if the terminal answers after the timeout. A failed query applies no colors. Settles after the first apply.
 */
export function requestTerminalColors(ui: TUI, apply: (colors: TerminalColors) => void): Promise<void> {
	let query: Promise<TerminalColors>;
	try {
		query = ui.queryTerminalColors({ timeoutMs: TERMINAL_QUERY_TIMEOUT_MS, onLateReply: apply });
	} catch {
		// Treat a failed query like a terminal that does not report colors.
		query = Promise.resolve({});
	}
	return query.then(apply, () => apply({}));
}

function sameRgb(a: RgbColor | undefined, b: RgbColor | undefined): boolean {
	return a === b || (a !== undefined && b !== undefined && a.r === b.r && a.g === b.g && a.b === b.b);
}

function sameTerminalColors(a: TerminalColors, b: TerminalColors): boolean {
	if (!sameRgb(a.foreground, b.foreground) || !sameRgb(a.background, b.background)) return false;
	if (a.palette === b.palette) return true;
	if (!a.palette || !b.palette || a.palette.length !== b.palette.length) return false;
	return a.palette.every((color, index) => sameRgb(color, b.palette?.[index]));
}

function followsAppearance(name: string): boolean {
	return name === SYSTEM_THEME_NAME || name === TERMINAL_THEME_NAME;
}

// Observe the system preference without sending Apple events to any application.
const MAC_APPEARANCE_SCRIPT = String.raw`
ObjC.import("Foundation")
function report() {
 const style = $.NSUserDefaults.standardUserDefaults.stringForKey("AppleInterfaceStyle")
 const mode = !style.isNil() && ObjC.unwrap(style).toLowerCase() === "dark" ? "dark" : "light"
 $.NSFileHandle.fileHandleWithStandardOutput.writeData($(mode + "\n").dataUsingEncoding($.NSUTF8StringEncoding))
}
const center = $.NSDistributedNotificationCenter.defaultCenter
const observation = center.addObserverForNameObjectQueueUsingBlock(
 "AppleInterfaceThemeChangedNotification", $(), $.NSOperationQueue.mainQueue, report
)
report()
$.NSRunLoop.currentRunLoop.run
`;

const PORTAL_ARGS = [
	"--session",
	"--dest",
	"org.freedesktop.portal.Desktop",
	"--object-path",
	"/org/freedesktop/portal/desktop",
];

// A desktop on the far end of an SSH session says nothing about the terminal displaying it.
function canWatchLocalAppearance(): boolean {
	const { SSH_CONNECTION, SSH_TTY, SSH_CLIENT, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR } = process.env;
	if (SSH_CONNECTION || SSH_TTY || SSH_CLIENT) return false;
	if (process.platform === "darwin") return true;
	if (process.platform !== "linux") return false;
	return DBUS_SESSION_BUS_ADDRESS ? /^unix:[^;]+$/.test(DBUS_SESSION_BUS_ADDRESS) : Boolean(XDG_RUNTIME_DIR);
}

function watchLocalAppearance(apply: (scheme: TerminalTheme | undefined) => void): () => void {
	const mac = process.platform === "darwin";
	const child = mac
		? spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_APPEARANCE_SCRIPT], {
				stdio: ["ignore", "pipe", "ignore"],
			})
		: spawn("gdbus", ["monitor", ...PORTAL_ARGS], { stdio: ["ignore", "pipe", "ignore"] });
	const lines = createInterface({ input: child.stdout });
	let stopped = false;
	let receivedChange = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		process.off("exit", stop);
		lines.close();
		child.kill();
	};
	process.once("exit", stop);
	child.once("error", stop);
	child.once("close", stop);
	child.unref();
	if ("unref" in child.stdout && typeof child.stdout.unref === "function") child.stdout.unref();

	function applyPortalValue(line: string) {
		const value = line.match(/\buint32\s+([012])\b/)?.[1];
		// The portal's zero value means "no preference", so fall back to the terminal background.
		if (value) apply(value === "1" ? "dark" : value === "2" ? "light" : undefined);
	}
	lines.on("line", (line) => {
		if (stopped) return;
		if (mac) {
			if (line === "light" || line === "dark") apply(line);
		} else if (
			line.includes("org.freedesktop.portal.Settings.SettingChanged") &&
			line.includes("'org.freedesktop.appearance', 'color-scheme'")
		) {
			receivedChange = true;
			applyPortalValue(line);
		}
	});
	if (!mac) {
		execFile(
			"gdbus",
			[
				"call",
				...PORTAL_ARGS,
				"--method",
				"org.freedesktop.portal.Settings.Read",
				"org.freedesktop.appearance",
				"color-scheme",
			],
			{ encoding: "utf8", timeout: 1000 },
			(error, stdout) => {
				if (!error && !receivedChange && !stopped) applyPortalValue(stdout);
			},
		);
	}
	return stop;
}

/**
 * Applies the theme setting and keeps it in sync with the terminal. The theme applies immediately, and the
 * terminal's colors update it when they arrive. Callers
 * that bake theme colors into content can wait for the colors with `waitForTerminalColors()`.
 */
export class InteractiveThemeController {
	private readonly ui: TUI;
	private readonly getSettingsManager: () => SettingsManager;
	private readonly showError: (message: string) => void;
	private readonly onChanged: () => void;
	private currentThemeSetting: string | undefined;
	// Last reported colors; a query that times out keeps them instead of erasing them.
	private terminalColors: TerminalColors | undefined;
	private activeThemeName: string | undefined;
	private autoSyncEnabled = false;
	private terminalColorsSettled = false;
	private readonly appleTerminalChrome = new AppleTerminalChromeController();
	private terminalColorSchemeUnsubscribe: (() => void) | undefined;
	private stopAppearanceWatcher: (() => void) | undefined;
	private previewSetting: string | undefined;
	private queryGeneration = 0;
	// Settles when the latest color query completed or timed out, and its colors applied.
	private terminalColorQuery: Promise<void> = Promise.resolve();

	constructor(
		ui: TUI,
		options: {
			getSettingsManager: () => SettingsManager;
			showError: (message: string) => void;
			onChanged: () => void;
			initialThemeSetting?: string;
		},
	) {
		this.ui = ui;
		this.getSettingsManager = options.getSettingsManager;
		this.showError = options.showError;
		this.onChanged = options.onChanged;
		this.currentThemeSetting = options.initialThemeSetting;
		this.activeThemeName = this.resolveThemeName();
		// Delay palette indices until the terminal has had a chance to report actual colors.
		markTerminalColorsPending();
		initTheme(this.activeThemeName, true);
		this.appleTerminalChrome.captureOriginal();
		this.syncCanvasStyle(false);
		this.bindTerminalColorSchemeListener();
	}

	rebindTui(): void {
		this.terminalColorSchemeUnsubscribe?.();
		this.bindTerminalColorSchemeListener();
		this.ui.setTerminalColorSchemeNotifications(this.autoSyncEnabled);
		this.syncCanvasStyle(this.terminalColorsSettled);
	}

	/**
	 * Apply the theme setting now and query the terminal's colors, which update the theme when they arrive.
	 * Theme pairs and both dynamic themes follow terminal appearance changes.
	 */
	applyFromSettings(): void {
		this.previewSetting = undefined;
		const themeSetting = this.getThemeSetting();
		const themeName = this.resolveThemeName();
		this.setAutoSync(parseAutoThemeSetting(themeSetting) !== undefined || followsAppearance(themeName));
		this.applyThemeName(themeName, themeSetting !== undefined);
		this.queryTerminalColors();
	}

	/**
	 * Wait until the latest color query completed or timed out. Content that bakes theme colors into
	 * strings, such as the startup header, should be built after this. Terminals answer the DA1 request
	 * right after the color replies, so this only takes the full timeout when a terminal answers nothing.
	 */
	waitForTerminalColors(): Promise<void> {
		return this.terminalColorQuery;
	}

	getThemeSelection(): string | undefined {
		return this.currentThemeSetting ?? this.getSettingsManager().getThemeSetting() ?? this.activeThemeName;
	}

	setThemeName(themeName: string, showError = false): ThemeResult {
		this.previewSetting = undefined;
		const startSync = followsAppearance(themeName) && !this.autoSyncEnabled;
		this.setAutoSync(followsAppearance(themeName));
		const result = this.applyThemeName(themeName, showError);
		if (result.success) {
			this.currentThemeSetting = themeName;
			if (startSync) this.queryTerminalColors();
		}
		return result;
	}

	setThemeSetting(themeSetting: string): void {
		this.currentThemeSetting = themeSetting;
		this.applyFromSettings();
	}

	setThemeInstance(themeInstance: Theme): ThemeResult {
		this.previewSetting = undefined;
		this.setAutoSync(false);
		setThemeInstance(themeInstance);
		this.activeThemeName = "<in-memory>";
		this.notifyChanged();
		return { success: true };
	}

	preview(themeSettingOrName: string): void {
		const themeName = resolveThemeSetting(themeSettingOrName, getTerminalTheme()) ?? this.activeThemeName;
		if (!themeName) return;
		if (setTheme(themeName, true).success) {
			this.previewSetting =
				themeSettingOrName === (this.getThemeSetting() ?? SYSTEM_THEME_NAME) ? undefined : themeSettingOrName;
			this.syncCanvasStyle(this.terminalColorsSettled);
			this.ui.invalidate();
			this.ui.requestRender();
		}
	}

	disableAutoSync(): void {
		this.queryGeneration++;
		this.setAutoSync(false);
	}

	dispose(): void {
		this.disableAutoSync();
		this.appleTerminalChrome.dispose();
		this.terminalColorSchemeUnsubscribe?.();
		this.terminalColorSchemeUnsubscribe = undefined;
	}

	getTerminalTheme(): TerminalTheme {
		return getTerminalTheme();
	}

	private getThemeSetting(): string | undefined {
		return this.currentThemeSetting ?? this.getSettingsManager().getThemeSetting();
	}

	/** The theme for the current setting and terminal appearance. Without a setting, pi uses the system theme. */
	private resolveThemeName(): string {
		return resolveThemeSetting(this.getThemeSetting(), getTerminalTheme()) ?? SYSTEM_THEME_NAME;
	}

	private applyThemeName(themeName: string, showError = false): ThemeResult {
		const result = setTheme(themeName, true);
		this.activeThemeName = result.success ? themeName : SYSTEM_THEME_NAME;
		this.notifyChanged();
		if (!result.success && showError) {
			this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to the system theme.`);
		}
		return result;
	}

	/** Query the terminal's colors without waiting for them; `waitForTerminalColors()` waits for this query. */
	private queryTerminalColors(): void {
		const generation = ++this.queryGeneration;
		// Read the host defaults before painting another fullscreen canvas.
		if (this.terminalColorsSettled) this.ui.suspendTerminalCanvasOverrides?.();
		this.terminalColorQuery = requestTerminalColors(this.ui, (colors) => {
			if (generation === this.queryGeneration) this.applyTerminalColors(colors);
		});
		// Avoid drawing the fallback canvas while the initial appearance request is in flight.
		if (this.autoSyncEnabled && !this.terminalColorsSettled) {
			this.ui.deferFirstRenderUntil?.(this.terminalColorQuery);
		}
		if (this.terminalColorsSettled) this.syncCanvasStyle(true);
	}

	/**
	 * Record reported colors: themes use the default colors for tokens set to "", the terminal theme
	 * uses the full palette, and light/dark detection can use the background. Re-renders only when they changed.
	 */
	private applyTerminalColors(reported: TerminalColors): void {
		const wasSettled = this.terminalColorsSettled;
		this.terminalColorsSettled = true;
		const previous = this.terminalColors;
		const next: TerminalColors = {
			foreground: reported.foreground ?? previous?.foreground,
			background: reported.background ?? previous?.background,
			palette: reported.palette ?? previous?.palette,
		};
		// Re-rendering rebuilds every component, so skip it when nothing changed (including timeouts).
		if (previous && sameTerminalColors(previous, next)) {
			if (!wasSettled) this.syncCanvasStyle(true);
			return;
		}
		this.terminalColors = next;
		setTerminalColors(next);
		this.reapplyForTerminal();
		this.syncCanvasStyle(true);
		this.ui.invalidate();
		this.ui.requestRender();
	}

	/** Refresh dynamic themes and switch automatic pairs, preserving any preview or extension override. */
	private reapplyForTerminal(): void {
		if (this.previewSetting) {
			this.preview(this.previewSetting);
			return;
		}
		if (this.activeThemeName === "<in-memory>") return;
		const themeName = this.resolveThemeName();
		if (followsAppearance(themeName) || themeName !== this.activeThemeName) {
			this.applyThemeName(themeName);
		}
	}

	private setAutoSync(enabled: boolean): void {
		if (this.autoSyncEnabled === enabled) return;
		this.autoSyncEnabled = enabled;
		this.stopAppearanceWatcher?.();
		this.stopAppearanceWatcher = undefined;
		if (enabled && canWatchLocalAppearance()) {
			// Allow Mode 2031 to answer before starting a local desktop observer.
			const timer = setTimeout(() => {
				this.stopAppearanceWatcher = watchLocalAppearance((scheme) => this.applyAppearance(scheme));
			}, TERMINAL_QUERY_TIMEOUT_MS);
			timer.unref();
			this.stopAppearanceWatcher = () => clearTimeout(timer);
		}
		this.ui.setTerminalColorSchemeNotifications(enabled);
	}

	private bindTerminalColorSchemeListener(): void {
		this.terminalColorSchemeUnsubscribe = this.ui.onTerminalColorSchemeChange((terminalTheme) => {
			if (!this.autoSyncEnabled) return;
			this.stopAppearanceWatcher?.();
			this.stopAppearanceWatcher = undefined;
			this.applyAppearance(terminalTheme);
			// Startup already has a palette request in flight. Subsequent reports can change the
			// entire palette, even when the scheme stays the same.
			if (this.terminalColorsSettled) this.queryTerminalColors();
		});
	}

	private applyAppearance(scheme: TerminalTheme | undefined): void {
		const previous = getTerminalTheme();
		setTerminalColorScheme(scheme);
		if (previous === getTerminalTheme()) return;
		this.reapplyForTerminal();
		this.syncCanvasStyle(true);
		this.ui.invalidate();
		this.ui.requestRender();
	}

	/**
	 * Push the active monochrome theme's canvas ground (#000000 / #ffffff), default ink,
	 * solid block cursor, and (in fullscreen mode once initial color detection settles)
	 * OSC 10/11/12 overrides to the renderer. Custom colored themes cleanly restore host
	 * terminal colors and disable Apple Terminal chrome overrides.
	 */
	private syncCanvasStyle(includeOscOverrides: boolean): void {
		const canvas = theme.getCanvasColors();
		if (!canvas) {
			this.ui.suspendTerminalCanvasOverrides?.();
			this.ui.setCanvasStyle?.(undefined);
			this.appleTerminalChrome.dispose();
			return;
		}
		const allowOscOverrides = includeOscOverrides && this.ui.mode === "fullscreen";
		if (this.ui.setCanvasStyle) {
			this.ui.setCanvasStyle({
				monochrome: canvas.monochrome,
				bgAnsi: canvas.bgAnsi,
				fgAnsi: canvas.fgAnsi,
				...(allowOscOverrides
					? {
							bgHex: canvas.bg,
							fgHex: canvas.fg,
							cursorHex: canvas.cursor,
						}
					: {}),
				steadyBlockCursor: true,
			});
		}
		if (allowOscOverrides) {
			this.appleTerminalChrome.apply(canvas);
		} else {
			this.appleTerminalChrome.dispose();
		}
	}

	private notifyChanged(): void {
		this.syncCanvasStyle(this.terminalColorsSettled);
		this.ui.invalidate();
		this.onChanged();
	}
}
