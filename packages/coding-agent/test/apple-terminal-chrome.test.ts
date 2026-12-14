import { describe, expect, it } from "vitest";
import {
	AppleTerminalChromeController,
	buildAppleTerminalApplyScript,
	buildAppleTerminalRestoreProfileScript,
	hexToRgb16,
	parseCapturedProfileName,
} from "../src/modes/interactive/theme/apple-terminal-chrome.ts";

describe("apple-terminal-chrome helpers", () => {
	it("converts 8-bit hex colors to exact 16-bit AppleScript RGB", () => {
		expect(hexToRgb16("#000000")).toEqual({ r: 0, g: 0, b: 0 });
		expect(hexToRgb16("#ffffff")).toEqual({ r: 65535, g: 65535, b: 65535 });
		expect(hexToRgb16("#ebebeb")).toEqual({ r: 60395, g: 60395, b: 60395 });
		expect(hexToRgb16("#141414")).toEqual({ r: 5140, g: 5140, b: 5140 });
	});

	it("parses captured Apple Terminal profile names safely", () => {
		expect(parseCapturedProfileName("Basic\n")).toBe("Basic");
		expect(parseCapturedProfileName("Clear Dark\n")).toBe("Clear Dark");
		expect(parseCapturedProfileName("")).toBeUndefined();
		expect(parseCapturedProfileName("Bad\nName")).toBeUndefined();
	});

	it("builds safe TTY-scoped apply and profile-restore AppleScripts", () => {
		const applyScript = buildAppleTerminalApplyScript(
			"/dev/ttys003",
			{
				background: { r: 0, g: 0, b: 0 },
				normalText: { r: 60395, g: 60395, b: 60395 },
				boldText: { r: 65535, g: 65535, b: 65535 },
				cursor: { r: 65535, g: 65535, b: 65535 },
			},
			true,
		);
		expect(applyScript).toContain('if (tty of t) is "/dev/ttys003" then');
		expect(applyScript).toContain("set captured to name of current settings of t");
		expect(applyScript).toContain("set background color of t to {0, 0, 0}");
		expect(applyScript).toContain("try");

		const restoreScript = buildAppleTerminalRestoreProfileScript("/dev/ttys003", 'My "Custom" Profile');
		expect(restoreScript).toContain('set current settings of t to settings set "My \\"Custom\\" Profile"');
	});

	it("rejects non-ttys paths and stays inactive when disabled", () => {
		const invalid = new AppleTerminalChromeController({ enabled: true, ttyPath: '/dev/ttys0"; do shell script "bad' });
		expect(invalid.isActive()).toBe(false);
		const disabled = new AppleTerminalChromeController({ enabled: false, ttyPath: "/dev/ttys001" });
		expect(disabled.isActive()).toBe(false);
	});
});
