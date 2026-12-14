import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { spawnProcessSync } from "../../../utils/child-process.ts";

export interface AppleTerminalRgb16 {
	r: number;
	g: number;
	b: number;
}

export interface AppleTerminalPalette {
	background: AppleTerminalRgb16;
	normalText: AppleTerminalRgb16;
	boldText: AppleTerminalRgb16;
	cursor: AppleTerminalRgb16;
}

const VALID_TTY_RE = /^\/dev\/ttys[0-9]+$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function hexToRgb16(hex: string): AppleTerminalRgb16 {
	if (!HEX_COLOR_RE.test(hex)) {
		throw new Error(`Invalid hex color: ${hex}`);
	}
	const r = Number.parseInt(hex.slice(1, 3), 16) * 257;
	const g = Number.parseInt(hex.slice(3, 5), 16) * 257;
	const b = Number.parseInt(hex.slice(5, 7), 16) * 257;
	return { r, g, b };
}

function formatRgb16(c: AppleTerminalRgb16): string {
	return `{${c.r}, ${c.g}, ${c.b}}`;
}

function escapeAppleScriptString(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildAppleTerminalApplyScript(
	ttyPath: string,
	palette: AppleTerminalPalette,
	captureProfileName: boolean,
): string {
	const captureLine = captureProfileName ? "          set captured to name of current settings of t" : "";
	return [
		'tell application "Terminal"',
		'  set captured to ""',
		"  repeat with w in windows",
		"    try",
		"      repeat with t in tabs of w",
		`        if (tty of t) is "${ttyPath}" then`,
		...(captureLine ? [captureLine] : []),
		`          set background color of t to ${formatRgb16(palette.background)}`,
		`          set normal text color of t to ${formatRgb16(palette.normalText)}`,
		`          set bold text color of t to ${formatRgb16(palette.boldText)}`,
		`          set cursor color of t to ${formatRgb16(palette.cursor)}`,
		"          return captured",
		"        end if",
		"      end repeat",
		"    end try",
		"  end repeat",
		"  return captured",
		"end tell",
	].join("\n");
}

export function buildAppleTerminalRestoreProfileScript(ttyPath: string, profileName: string): string {
	const escaped = escapeAppleScriptString(profileName);
	return [
		'tell application "Terminal"',
		"  repeat with w in windows",
		"    try",
		"      repeat with t in tabs of w",
		`        if (tty of t) is "${ttyPath}" then`,
		`          set current settings of t to settings set "${escaped}"`,
		"          return",
		"        end if",
		"      end repeat",
		"    end try",
		"  end repeat",
		"end tell",
	].join("\n");
}

export function parseCapturedProfileName(raw: string): string | undefined {
	const name = raw.trim();
	if (!name || /[\r\n\0]/.test(name)) return undefined;
	return name;
}

function resolveCurrentTtyPath(): string | undefined {
	// On macOS, /dev/fd/* are fdescfs device nodes (not symlinks), so query `tty` first.
	try {
		const res = spawnProcessSync("tty", [], {
			encoding: "utf-8",
			timeout: 150,
			stdio: ["inherit", "pipe", "ignore"],
		});
		const out = res.status === 0 ? res.stdout.trim() : "";
		if (VALID_TTY_RE.test(out)) return out;
	} catch {
		// Fall through to fd readlink.
	}
	for (const fdPath of ["/dev/fd/1", "/dev/fd/0", "/dev/fd/2"]) {
		try {
			const target = fs.readlinkSync(fdPath);
			if (VALID_TTY_RE.test(target)) return target;
		} catch {
			// Try next fd.
		}
	}
	return undefined;
}

/**
 * Syncs Apple Terminal.app's active tab background, text, bold, and cursor colors
 * strictly for the current TTY while pignull is running (eliminating Terminal.app's
 * non-black outer margin inset and dim gray cursor), and restores the tab's original
 * Terminal.app settings profile cleanly on exit (even if OSC 111 was ignored).
 */
export class AppleTerminalChromeController {
	private readonly ttyPath: string | undefined;
	private originalProfileName: string | undefined;
	private applied = false;
	private lastKey: string | undefined;
	private restored = false;
	private exitHookAttached = false;
	private readonly exitHandler = (): void => {
		this.restoreSync();
	};

	constructor(options?: { ttyPath?: string; enabled?: boolean }) {
		const enabled =
			options?.enabled ??
			(process.platform === "darwin" &&
				process.env.TERM_PROGRAM === "Apple_Terminal" &&
				process.env.PIGNULL_NO_TERMINAL_CHROME !== "1" &&
				Boolean(process.stdout.isTTY));
		if (!enabled) {
			this.ttyPath = undefined;
			return;
		}
		const resolved = options?.ttyPath ?? resolveCurrentTtyPath();
		this.ttyPath = resolved && VALID_TTY_RE.test(resolved) ? resolved : undefined;
		this.attachExitHook();
	}

	private attachExitHook(): void {
		if (!this.ttyPath || this.exitHookAttached) return;
		process.on("exit", this.exitHandler);
		this.exitHookAttached = true;
	}

	isActive(): boolean {
		return this.ttyPath !== undefined;
	}

	captureOriginal(): void {
		// Profile name (`current settings`) is immune to OSC 11 mutations and is captured on first apply().
	}

	apply(colors: { bg: string; fg: string; cursor: string }): void {
		if (!this.ttyPath) return;
		this.attachExitHook();
		const key = `${colors.bg}|${colors.fg}|${colors.cursor}`;
		if (this.applied && this.lastKey === key) return;
		this.lastKey = key;
		this.restored = false;

		let palette: AppleTerminalPalette;
		try {
			palette = {
				background: hexToRgb16(colors.bg),
				normalText: hexToRgb16(colors.fg),
				boldText: hexToRgb16(colors.cursor),
				cursor: hexToRgb16(colors.cursor),
			};
		} catch {
			return;
		}

		const shouldCapture = this.originalProfileName === undefined;
		const script = buildAppleTerminalApplyScript(this.ttyPath, palette, shouldCapture);
		this.applied = true;

		try {
			const child = spawn("osascript", ["-e", script], {
				stdio: ["ignore", "pipe", "ignore"],
			});
			let stdout = "";
			child.stdout?.setEncoding("utf-8");
			child.stdout?.on("data", (chunk: string) => {
				stdout += chunk;
			});
			const timer = setTimeout(() => {
				try {
					child.kill();
				} catch {
					// Ignore.
				}
			}, 750);
			timer.unref?.();
			child.on("close", (code) => {
				clearTimeout(timer);
				if (code === 0 && shouldCapture && this.originalProfileName === undefined) {
					const captured = parseCapturedProfileName(stdout);
					if (captured) {
						this.originalProfileName = captured;
						if (this.restored) {
							this.restoreSync();
						}
					}
				}
			});
			child.on("error", () => {
				clearTimeout(timer);
			});
		} catch {
			// Best-effort only: cell-level canvas painting still guarantees pure monochrome.
		}
	}

	restoreSync(): void {
		if (!this.ttyPath || !this.applied) return;
		this.restored = true;
		if (!this.originalProfileName) return;
		const script = buildAppleTerminalRestoreProfileScript(this.ttyPath, this.originalProfileName);
		this.applied = false;
		this.lastKey = undefined;
		try {
			spawnProcessSync("osascript", ["-e", script], {
				encoding: "utf-8",
				timeout: 500,
				stdio: ["ignore", "ignore", "ignore"],
			});
		} catch {
			// Never throw on exit.
		}
	}

	dispose(): void {
		if (this.exitHookAttached) {
			process.off("exit", this.exitHandler);
			this.exitHookAttached = false;
		}
		this.restoreSync();
	}
}
