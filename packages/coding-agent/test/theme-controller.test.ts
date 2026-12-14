import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { type Terminal, type TerminalColors, Text, type TUI, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	initTheme,
	setTerminalColorScheme,
	setTerminalColors,
	type TerminalTheme,
	theme,
} from "../src/modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../src/modes/interactive/theme/theme-controller.ts";

const { spawn, execFile } = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn,
	execFile,
}));

const DARK: TerminalColors = { foreground: { r: 248, g: 248, b: 242 }, background: { r: 40, g: 42, b: 54 } };
const LIGHT: TerminalColors = { foreground: { r: 30, g: 30, b: 30 }, background: { r: 250, g: 250, b: 250 } };

type ColorQueryOptions = { timeoutMs: number; onLateReply?: (colors: TerminalColors) => void };

function createUi() {
	const queryTerminalColors = vi.fn(async (_options: ColorQueryOptions): Promise<TerminalColors> => ({}));
	const setTerminalColorSchemeNotifications = vi.fn();
	let terminalColorSchemeListener: ((terminalTheme: TerminalTheme) => void) | undefined;
	const unsubscribeTerminalColorScheme = vi.fn();
	const setCanvasStyle = vi.fn();
	const suspendTerminalCanvasOverrides = vi.fn();
	const ui = {
		mode: "fullscreen",
		invalidate: vi.fn(),
		requestRender: vi.fn(),
		setCanvasStyle,
		suspendTerminalCanvasOverrides,
		setTerminalColorSchemeNotifications,
		onTerminalColorSchemeChange: vi.fn((listener: (terminalTheme: TerminalTheme) => void) => {
			terminalColorSchemeListener = listener;
			return unsubscribeTerminalColorScheme;
		}),
		queryTerminalColors,
	} as unknown as TUI;
	return {
		ui,
		setCanvasStyle,
		suspendTerminalCanvasOverrides,
		queryTerminalColors,
		setTerminalColorSchemeNotifications,
		unsubscribeTerminalColorScheme,
		emitTerminalColorScheme: (terminalTheme: TerminalTheme) => terminalColorSchemeListener?.(terminalTheme),
	};
}

const controllers = new Set<InteractiveThemeController>();

function createController(ui: TUI, getSettingsManager: () => SettingsManager, initialThemeSetting?: string) {
	const controller = new InteractiveThemeController(ui, {
		getSettingsManager,
		showError: vi.fn(),
		onChanged: vi.fn(),
		initialThemeSetting,
	});
	controllers.add(controller);
	return controller;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	vi.stubEnv("COLORTERM", "truecolor");
	vi.stubEnv("TERM_PROGRAM", "test");
	vi.stubEnv("SSH_CONNECTION", "remote");
});

afterEach(() => {
	for (const controller of controllers) controller.dispose();
	controllers.clear();
	vi.useRealTimers();
	vi.restoreAllMocks();
	spawn.mockReset();
	execFile.mockReset();
	setTerminalColors({});
	setTerminalColorScheme(undefined);
	initTheme("dark");
	vi.unstubAllEnvs();
});

describe("InteractiveThemeController", () => {
	it("uses the initial theme without persisting it", async () => {
		const { ui, queryTerminalColors } = createUi();
		const manager = SettingsManager.inMemory({ theme: "dark" });
		const setTheme = vi.spyOn(manager, "setTheme");
		const flushSettings = vi.spyOn(manager, "flush");
		const controller = createController(ui, () => manager, "light");

		expect(theme.name).toBe("light");
		expect(controller.getThemeSelection()).toBe("light");
		controller.applyFromSettings();
		await flush();

		expect(queryTerminalColors).toHaveBeenCalledOnce();
		expect(setTheme).not.toHaveBeenCalled();
		expect(flushSettings).not.toHaveBeenCalled();
	});

	it("applies the theme immediately and lets startup wait for the colors", async () => {
		const { ui, queryTerminalColors } = createUi();
		let answer: (colors: TerminalColors) => void = () => {};
		queryTerminalColors.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		const controller = createController(ui, () => SettingsManager.inMemory());
		controller.applyFromSettings();

		// Explicit 24-bit monochrome dark fallback until the terminal answers.
		expect(theme.name).toBe("system");
		expect(theme.getFgAnsi("error")).toBe("\x1b[38;2;255;255;255m");

		answer(DARK);
		await controller.waitForTerminalColors();
		expect(theme.getFgAnsi("error")).toMatch(/^\x1b\[38;2;/);
	});

	it("falls back to explicit 24-bit monochrome RGB, then applies colors that arrive after the timeout", async () => {
		const { ui, queryTerminalColors } = createUi();
		let lateReply: (colors: TerminalColors) => void = () => {};
		queryTerminalColors.mockImplementation(async (options) => {
			lateReply = options.onLateReply!;
			return {};
		});
		const controller = createController(ui, () => SettingsManager.inMemory());
		controller.applyFromSettings();
		await flush();
		expect(theme.getFgAnsi("error")).toBe("\x1b[38;2;255;255;255m");

		lateReply(DARK);
		expect(theme.colors.error.kind).toBe("rgb");
	});

	it("re-queries colors and switches an automatic pair on an appearance change", async () => {
		const { ui, queryTerminalColors, setTerminalColorSchemeNotifications, emitTerminalColorScheme } = createUi();
		queryTerminalColors.mockResolvedValue(LIGHT);
		const controller = createController(ui, () => SettingsManager.inMemory(), "light/dark");
		controller.applyFromSettings();
		expect(setTerminalColorSchemeNotifications).toHaveBeenCalledWith(true);
		await flush();
		expect(theme.name).toBe("light");

		queryTerminalColors.mockResolvedValue(DARK);
		emitTerminalColorScheme("dark");
		await controller.waitForTerminalColors();
		expect(queryTerminalColors).toHaveBeenCalledTimes(2);
		expect(theme.name).toBe("dark");
	});

	it("uses the reported scheme for the system theme when the terminal reports no colors", async () => {
		vi.stubEnv("COLORFGBG", "");
		const { ui, emitTerminalColorScheme } = createUi();
		const controller = createController(ui, () => SettingsManager.inMemory());
		controller.applyFromSettings();
		await flush();
		expect(theme.appearance).toBe("dark");

		emitTerminalColorScheme("light");
		expect(theme.appearance).toBe("light");
		expect(controller.getTerminalTheme()).toBe("light");
	});

	it("re-renders only when the reported colors change", async () => {
		const { ui, queryTerminalColors } = createUi();
		const controller = createController(ui, () => SettingsManager.inMemory({ theme: "dark" }));
		const query = async (colors: TerminalColors) => {
			queryTerminalColors.mockResolvedValue(colors);
			controller.applyFromSettings();
			await flush();
		};

		await query(DARK);
		// A timeout keeps the known colors; erasing them would count as a change and re-render.
		await query({});
		await query(structuredClone(DARK));
		expect(ui.requestRender).toHaveBeenCalledOnce();
	});

	it("disables terminal appearance updates when disposed", async () => {
		const { ui, setTerminalColorSchemeNotifications, unsubscribeTerminalColorScheme } = createUi();
		const controller = createController(ui, () => SettingsManager.inMemory({ theme: "light/dark" }));
		controller.applyFromSettings();
		await flush();

		controller.dispose();

		expect(setTerminalColorSchemeNotifications).toHaveBeenLastCalledWith(false);
		expect(unsubscribeTerminalColorScheme).toHaveBeenCalledOnce();
	});

	it("lets an explicit selection replace the initial theme", async () => {
		const { ui } = createUi();
		const firstManager = SettingsManager.inMemory({ theme: "dark" });
		const secondManager = SettingsManager.inMemory({ theme: "light" });
		let manager = firstManager;
		const controller = createController(ui, () => manager, "light");
		controller.applyFromSettings();

		expect(controller.setThemeName("dark")).toEqual({ success: true });
		manager = secondManager;
		controller.applyFromSettings();
		await flush();

		expect(controller.getThemeSelection()).toBe("dark");
		expect(theme.name).toBe("dark");
	});

	it("reloads theme settings when no initial theme was supplied", async () => {
		const { ui } = createUi();
		const firstManager = SettingsManager.inMemory({ theme: "dark" });
		const secondManager = SettingsManager.inMemory({ theme: "light" });
		let manager = firstManager;
		const controller = createController(ui, () => manager);
		controller.applyFromSettings();

		firstManager.applyOverrides({ theme: "light" });
		controller.applyFromSettings();
		expect(theme.name).toBe("light");

		secondManager.applyOverrides({ theme: "dark" });
		manager = secondManager;
		controller.applyFromSettings();
		expect(theme.name).toBe("dark");
	});

	it("scopes OSC canvas overrides to fullscreen monochrome built-ins and suspends them in regular mode", async () => {
		const { ui, setCanvasStyle, suspendTerminalCanvasOverrides } = createUi();
		const manager = SettingsManager.inMemory({ theme: "mono-dark" });
		const controller = createController(ui, () => manager);
		controller.applyFromSettings();
		await flush();

		expect(setCanvasStyle).toHaveBeenLastCalledWith(
			expect.objectContaining({ monochrome: "dark", bgHex: "#000000", fgHex: "#ebebeb", steadyBlockCursor: true }),
		);

		// Switching to inline/regular scrollback mode must omit global OSC overrides while keeping cell RGB.
		(ui as unknown as { mode: string }).mode = "regular";
		controller.rebindTui();
		expect(setCanvasStyle).toHaveBeenLastCalledWith(
			expect.objectContaining({
				monochrome: "dark",
				bgAnsi: "\x1b[48;2;0;0;0m",
				fgAnsi: "\x1b[38;2;235;235;235m",
				steadyBlockCursor: true,
			}),
		);
		expect(setCanvasStyle).toHaveBeenLastCalledWith(
			expect.not.objectContaining({
				bgHex: expect.anything(),
				fgHex: expect.anything(),
				cursorHex: expect.anything(),
			}),
		);

		// Switching to a custom colored (non-monochrome) theme suspends OSC overrides and clears canvas takeover.
		const customColoredTheme = {
			...theme,
			name: "custom-colored",
			isMonochromeCanvas: false,
			getCanvasColors: () => undefined,
		};
		controller.setThemeInstance(customColoredTheme as never);
		expect(suspendTerminalCanvasOverrides).toHaveBeenCalled();
		expect(setCanvasStyle).toHaveBeenLastCalledWith(undefined);
	});

	function createTerminal() {
		const writes: string[] = [];
		let onInputHandler: ((data: string) => void) | undefined;
		const mockTerminal: Terminal = {
			start(onInput) {
				onInputHandler = onInput;
			},
			stop() {},
			drainInput: async () => {},
			write(data: string) {
				writes.push(data);
			},
			get columns() {
				return 80;
			},
			get rows() {
				return 24;
			},
			get kittyProtocolActive() {
				return false;
			},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus() {},
		};

		return { mockTerminal, writes, input: (data: string) => onInputHandler?.(data) };
	}

	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		it(`waits for the initial light report before painting ${Screen.name}`, async () => {
			vi.useFakeTimers();
			const { mockTerminal, writes, input } = createTerminal();
			const tui = new Screen(mockTerminal);
			const controller = createController(tui, () => SettingsManager.inMemory());
			tui.addChild(new Text("prompt", 0, 0));
			tui.start();
			try {
				controller.applyFromSettings();
				await vi.advanceTimersByTimeAsync(25);
				tui.renderNow();
				expect(writes.join("")).not.toContain("\x1b[48;2;");
				input("\x1b[?997;2n");
				input("\x1b]11;rgb:1e1e/1e1e/2e2e\x07");
				input("\x1b[?1;2c");
				await controller.waitForTerminalColors();
				await vi.advanceTimersByTimeAsync(25);
				const output = writes.join("");
				expect(output).toContain("prompt");
				expect(output).toContain("\x1b[48;2;255;255;255m");
				expect(output).not.toContain("\x1b[48;2;0;0;0m");
			} finally {
				controller.dispose();
				tui.stop();
			}
		});
	}

	it("re-applies OSC 10/11/12 and honors Mode 2031 light/dark switch when follow-up OSC 11 times out", async () => {
		const { mockTerminal, writes, input } = createTerminal();
		const tui = new TuiAltScreen(mockTerminal);
		const querySpy = vi.spyOn(tui, "queryTerminalColors");
		querySpy.mockResolvedValueOnce(DARK);

		const controller = createController(tui, () => SettingsManager.inMemory());
		tui.start();
		controller.applyFromSettings();
		await controller.waitForTerminalColors();
		expect(writes.join("")).toContain("\x1b]11;#000000\x07");

		// Mode 2031 reports dark again, and follow-up OSC 11 times out ({}).
		// TuiAltScreen must still re-emit OSC 11 #000000 after suspending it.
		writes.length = 0;
		querySpy.mockResolvedValueOnce({});
		input("\x1b[?997;1n");
		await controller.waitForTerminalColors();
		const afterSameSchemeTimeout = writes.join("");
		expect(afterSameSchemeTimeout).toContain("\x1b]111\x07");
		expect(afterSameSchemeTimeout.lastIndexOf("\x1b]11;#000000\x07")).toBeGreaterThan(
			afterSameSchemeTimeout.indexOf("\x1b]111\x07"),
		);

		// Mode 2031 flips to light, and follow-up OSC 11 times out ({}).
		// Stale DARK background must be cleared so theme switches to light and emits OSC 11 #ffffff.
		writes.length = 0;
		querySpy.mockResolvedValueOnce({});
		input("\x1b[?997;2n");
		await controller.waitForTerminalColors();
		const afterLightTimeout = writes.join("");
		expect(theme.appearance).toBe("light");
		expect(controller.getTerminalTheme()).toBe("light");
		expect(afterLightTimeout).toContain("\x1b]11;#ffffff\x07");

		controller.dispose();
		tui.stop();
	});
});

describe("appearance sources", () => {
	it.each(["system", "light/dark"])("honors a scheme report over a conflicting OSC background in %s", async (name) => {
		const { ui, queryTerminalColors, emitTerminalColorScheme, setCanvasStyle } = createUi();
		queryTerminalColors.mockResolvedValue(DARK);
		const controller = createController(ui, () => SettingsManager.inMemory(), name);
		controller.applyFromSettings();
		await controller.waitForTerminalColors();
		emitTerminalColorScheme("light");
		expect(controller.getTerminalTheme()).toBe("light");
		if (name === "system")
			expect(setCanvasStyle).toHaveBeenLastCalledWith(
				expect.objectContaining({ monochrome: "light", bgHex: "#ffffff" }),
			);
		await controller.waitForTerminalColors();
		expect(controller.getTerminalTheme()).toBe("light");
		expect(theme.appearance).toBe("light");
		expect(theme.name).toBe(name === "system" ? "system" : "light");
	});

	it("keeps a colored preview active when the terminal appearance changes", async () => {
		const { ui, emitTerminalColorScheme, setCanvasStyle } = createUi();
		const controller = createController(ui, () => SettingsManager.inMemory());
		controller.applyFromSettings();
		await controller.waitForTerminalColors();
		controller.preview("dark");
		emitTerminalColorScheme("light");
		await controller.waitForTerminalColors();
		expect(theme.name).toBe("dark");
		expect(setCanvasStyle).toHaveBeenLastCalledWith(undefined);
		controller.preview("system");
		expect(theme.appearance).toBe("light");
	});

	it("ignores superseded and post-disposal color replies", async () => {
		const { ui, queryTerminalColors, setCanvasStyle } = createUi();
		const controller = createController(ui, () => SettingsManager.inMemory());
		queryTerminalColors.mockResolvedValueOnce(DARK).mockResolvedValueOnce(LIGHT);
		controller.applyFromSettings();
		await controller.waitForTerminalColors();
		controller.applyFromSettings();
		await controller.waitForTerminalColors();
		expect(theme.appearance).toBe("light");
		queryTerminalColors.mock.calls[0][0].onLateReply?.(DARK);
		expect(theme.appearance).toBe("light");
		controller.dispose();
		const count = setCanvasStyle.mock.calls.length;
		queryTerminalColors.mock.calls[1][0].onLateReply?.(DARK);
		expect(setCanvasStyle).toHaveBeenCalledTimes(count);
	});

	it("uses OSC background over SSH without observing the remote desktop", async () => {
		vi.useFakeTimers();
		const { ui, queryTerminalColors } = createUi();
		queryTerminalColors.mockResolvedValue(LIGHT);
		const controller = createController(ui, () => SettingsManager.inMemory());
		controller.applyFromSettings();
		await vi.advanceTimersByTimeAsync(3000);
		expect(theme.appearance).toBe("light");
		expect(execFile).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
	});

	function localDesktop(platform: NodeJS.Platform) {
		vi.useFakeTimers();
		vi.stubEnv("SSH_CONNECTION", undefined);
		vi.stubEnv("SSH_TTY", undefined);
		vi.stubEnv("SSH_CLIENT", undefined);
		vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/example/bus");
		const original = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...original, value: platform });
		const stdout = new PassThrough();
		const child = Object.assign(new EventEmitter(), { stdout, kill: vi.fn(), unref: vi.fn() });
		spawn.mockReturnValue(child);
		return { stdout, child, restore: () => Object.defineProperty(process, "platform", original) };
	}
	it.each(["darwin", "linux"] as const)("uses %s signals until the terminal starts reporting", async (platform) => {
		const { child, stdout, restore } = localDesktop(platform);
		try {
			const { ui, queryTerminalColors, emitTerminalColorScheme } = createUi();
			queryTerminalColors.mockResolvedValue(DARK);
			const controller = createController(ui, () => SettingsManager.inMemory());
			controller.applyFromSettings();
			await vi.advanceTimersByTimeAsync(200);
			expect(spawn).toHaveBeenCalledOnce();
			const send = (mode: "light" | "dark") => {
				stdout.write(
					platform === "darwin"
						? mode + "\n"
						: `/org/freedesktop/portal/desktop: org.freedesktop.portal.Settings.SettingChanged ('org.freedesktop.appearance', 'color-scheme', <uint32 ${mode === "dark" ? 1 : 2}>)\n`,
				);
			};
			send("light");
			expect(theme.appearance).toBe("light");
			send("dark");
			expect(theme.appearance).toBe("dark");
			emitTerminalColorScheme("light");
			expect(child.kill).toHaveBeenCalledOnce();
			send("dark");
			expect(theme.appearance).toBe("light");
		} finally {
			restore();
		}
	});
});
