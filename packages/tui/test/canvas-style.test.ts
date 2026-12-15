import assert from "node:assert";
import { describe, it } from "node:test";
import { AltScreenSearchComponent } from "../src/alt-screen-search.ts";
import { paintCanvasLine, Text, TuiAltScreen, TuiMainScreen } from "../src/index.ts";
import { SEGMENT_RESET } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

describe("paintCanvasLine", () => {
	const bg = "\x1b[48;2;0;0;0m";
	const fg = "\x1b[38;2;235;235;235m";

	it("repaints canvas bg/fg after SGR resets and pads full row width", () => {
		const input = `\x1b[38;2;255;255;255mhello\x1b[39m world${SEGMENT_RESET}`;
		const painted = paintCanvasLine(input, 16, bg, fg, true);
		assert.ok(painted.startsWith(`${bg}${fg}`));
		assert.ok(painted.includes(`\x1b[39m${fg} world`));
		assert.ok(painted.includes(`\x1b[0m${bg}${fg}\x1b]8;;\x07     `));
	});

	it("never mistakes RGB zero channels inside 48;2;0;0;0 or 38;2;0;0;0 for SGR 0 reset", () => {
		const input = `\x1b[48;2;255;255;255m\x1b[38;2;0;0;0mINV\x1b[39;49m${SEGMENT_RESET}`;
		const painted = paintCanvasLine(input, 6, bg, fg, true);
		// Must NOT inject canvas bg/fg inside the inverted span after 38;2;0;0;0m
		assert.ok(painted.includes("\x1b[48;2;255;255;255m\x1b[38;2;0;0;0mINV"));
		// Must re-apply canvas bg and fg immediately after \x1b[39;49m
		assert.ok(painted.includes(`\x1b[39;49m${bg}${fg}`));
	});

	it("paints empty rows across the full width", () => {
		const painted = paintCanvasLine(SEGMENT_RESET, 10, bg, fg, true);
		assert.strictEqual(painted, `${bg}${fg}${" ".repeat(10)}\x1b]8;;\x07`);
	});
});

describe("AltScreenSearchComponent monochrome framing", () => {
	it("omits 4-sided box-drawing borders under monochrome dark/light and preserves them for alternate themes", () => {
		const monoDark = new AltScreenSearchComponent(() => {}, undefined, () => "dark");
		const darkLines = monoDark.render(40);
		assert.strictEqual(darkLines.length, 3);
		for (const line of darkLines) {
			assert.ok(!/[┌┐└┘│─]/.test(line), `unexpected box-drawing char in monochrome dark search overlay: ${line}`);
			assert.ok(line.includes("\x1b[48;2;13;13;13m"), "expected #0D0D0D tonal surface fill in dark mode");
		}

		const monoLight = new AltScreenSearchComponent(() => {}, undefined, () => "light");
		const lightLines = monoLight.render(40);
		assert.strictEqual(lightLines.length, 3);
		for (const line of lightLines) {
			assert.ok(!/[┌┐└┘│─]/.test(line), `unexpected box-drawing char in monochrome light search overlay: ${line}`);
			assert.ok(line.includes("\x1b[48;2;245;245;245m"), "expected #F5F5F5 tonal surface fill in light mode");
		}

		const nonMono = new AltScreenSearchComponent(() => {}, undefined, () => undefined);
		const altLines = nonMono.render(40);
		assert.ok(altLines[0]!.startsWith("┌") && altLines[0]!.endsWith("┐"));
		assert.ok(altLines[1]!.startsWith("│") && altLines[1]!.endsWith("│"));
		assert.ok(altLines[2]!.startsWith("└") && altLines[2]!.endsWith("┘"));
	});
});

describe("TuiAltScreen canvas style and OSC 10/11/12 lifecycle", () => {
	it("paints viewport cells, emits OSC 10/11/12 + solid block cursor, suspends, and restores on stop", () => {
		const writes: string[] = [];
		const terminal = new VirtualTerminal(20, 4);
		const origWrite = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			origWrite(data);
		};

		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("pignull", 0, 0));
		tui.start();

		tui.setCanvasStyle({
			bgAnsi: "\x1b[48;2;0;0;0m",
			fgAnsi: "\x1b[38;2;235;235;235m",
			bgHex: "#000000",
			fgHex: "#ebebeb",
			cursorHex: "#ffffff",
			steadyBlockCursor: true,
		});
		tui.renderNow(true);

		const joined = writes.join("");
		assert.ok(joined.includes("\x1b]10;#ebebeb\x07"), "should emit OSC 10");
		assert.ok(joined.includes("\x1b]11;#000000\x07"), "should emit OSC 11");
		assert.ok(joined.includes("\x1b]12;#ffffff\x07"), "should emit OSC 12");
		assert.ok(joined.includes("\x1b[2 q"), "should emit DECSCUSR solid block cursor");
		assert.ok(joined.includes("\x1b[48;2;0;0;0m"), "should paint cell background");
		// getScreenLines() must stay free of canvas SGR injection for clean copy/selection
		assert.ok(tui.getScreenLines()[0]!.startsWith("pignull"));
		assert.ok(!tui.getScreenLines()[0]!.includes("\x1b[48;2;0;0;0m"));

		writes.length = 0;
		tui.suspendTerminalCanvasOverrides();
		const suspended = writes.join("");
		assert.ok(suspended.includes("\x1b]110\x07"));
		assert.ok(suspended.includes("\x1b]111\x07"));
		assert.ok(suspended.includes("\x1b]112\x07"));

		// Calling setCanvasStyle with the SAME style after suspend must re-emit OSC 10/11/12.
		writes.length = 0;
		tui.setCanvasStyle({
			bgAnsi: "\x1b[48;2;0;0;0m",
			fgAnsi: "\x1b[38;2;235;235;235m",
			bgHex: "#000000",
			fgHex: "#ebebeb",
			cursorHex: "#ffffff",
			steadyBlockCursor: true,
		});
		const reapplied = writes.join("");
		assert.ok(reapplied.includes("\x1b]10;#ebebeb\x07"), "should re-emit OSC 10 after suspend even if style matches");
		assert.ok(reapplied.includes("\x1b]11;#000000\x07"), "should re-emit OSC 11 after suspend even if style matches");
		assert.ok(reapplied.includes("\x1b]12;#ffffff\x07"), "should re-emit OSC 12 after suspend even if style matches");

		// Re-apply dark/light switch then stop and verify full restore
		tui.setCanvasStyle({
			bgAnsi: "\x1b[48;2;255;255;255m",
			fgAnsi: "\x1b[38;2;20;20;20m",
			bgHex: "#ffffff",
			fgHex: "#141414",
			cursorHex: "#000000",
			steadyBlockCursor: true,
		});
		writes.length = 0;
		tui.stop({ preserveScreen: true });
		const restored = writes.join("");
		assert.ok(restored.includes("\x1b]110\x07"), "should restore OSC 110 on stop");
		assert.ok(restored.includes("\x1b]111\x07"), "should restore OSC 111 on stop");
		assert.ok(restored.includes("\x1b]112\x07"), "should restore OSC 112 on stop");
		assert.ok(restored.includes("\x1b[0 q"), "should restore cursor style on stop");
	});

	it("emits iTerm2 OSC 6 titlebar/tab-bar tint and restores on stop", () => {
		const prevTermProgram = process.env.TERM_PROGRAM;
		process.env.TERM_PROGRAM = "iTerm.app";
		try {
			const writes: string[] = [];
			const terminal = new VirtualTerminal(20, 4);
			const origWrite = terminal.write.bind(terminal);
			terminal.write = (data: string) => {
				writes.push(data);
				origWrite(data);
			};

			const tui = new TuiAltScreen(terminal);
			tui.addChild(new Text("pignull", 0, 0));
			tui.start();
			tui.setCanvasStyle({
				bgAnsi: "\x1b[48;2;0;0;0m",
				fgAnsi: "\x1b[38;2;235;235;235m",
				bgHex: "#000000",
				fgHex: "#ebebeb",
				cursorHex: "#ffffff",
				steadyBlockCursor: true,
			});

			const joined = writes.join("");
			assert.ok(joined.includes("\x1b]6;1;bg;red;brightness;0\x07"));
			assert.ok(joined.includes("\x1b]6;1;bg;green;brightness;0\x07"));
			assert.ok(joined.includes("\x1b]6;1;bg;blue;brightness;0\x07"));

			writes.length = 0;
			tui.stop({ preserveScreen: true });
			assert.ok(writes.join("").includes("\x1b]6;1;bg;*;default\x07"));
		} finally {
			if (prevTermProgram === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = prevTermProgram;
		}
	});

	it("enables Mode 2031 + queries CSI ? 996 n on start and disables Mode 2031 on stop", () => {
		const writes: string[] = [];
		const terminal = new VirtualTerminal(20, 4);
		const origWrite = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			origWrite(data);
		};

		const tui = new TuiAltScreen(terminal);
		tui.setTerminalColorSchemeNotifications(true);
		tui.start();
		const started = writes.join("");
		assert.ok(started.includes("\x1b[?2031h"), "should enable Mode 2031 color scheme notifications");
		assert.ok(started.includes("\x1b[?996n"), "should query current color scheme via CSI ? 996 n");

		writes.length = 0;
		tui.stop({ preserveScreen: true });
		const stopped = writes.join("");
		assert.ok(stopped.includes("\x1b[?2031l"), "should disable Mode 2031 on stop");
	});
});

describe("TuiMainScreen inline mode scrollback protection", () => {
	it("paints cell-level RGB without emitting global OSC 10/11/12/6 overrides", () => {
		const prevTermProgram = process.env.TERM_PROGRAM;
		process.env.TERM_PROGRAM = "iTerm.app";
		try {
			const writes: string[] = [];
			const terminal = new VirtualTerminal(20, 4);
			const origWrite = terminal.write.bind(terminal);
			terminal.write = (data: string) => {
				writes.push(data);
				origWrite(data);
			};

			const tui = new TuiMainScreen(terminal);
			tui.addChild(new Text("inline", 0, 0));
			tui.start();
			tui.setCanvasStyle({
				bgAnsi: "\x1b[48;2;0;0;0m",
				fgAnsi: "\x1b[38;2;235;235;235m",
				bgHex: "#000000",
				fgHex: "#ebebeb",
				cursorHex: "#ffffff",
				steadyBlockCursor: true,
			});
			tui.renderNow(true);

			const rendered = writes.join("");
			assert.ok(rendered.includes("\x1b[48;2;0;0;0m"), "should still paint cell-level RGB background");
			assert.ok(!rendered.includes("\x1b]10;"), "inline mode must not emit global OSC 10");
			assert.ok(!rendered.includes("\x1b]11;"), "inline mode must not emit global OSC 11");
			assert.ok(!rendered.includes("\x1b]12;"), "inline mode must not emit global OSC 12");
			assert.ok(!rendered.includes("\x1b]6;"), "inline mode must not emit global iTerm2 OSC 6");

			tui.stop();
		} finally {
			if (prevTermProgram === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = prevTermProgram;
		}
	});
});

describe("monochrome canvas rendering", () => {
	it("filters component palettes without changing hyperlinks or embedded image payloads", () => {
		const link = "\x1b]8;;https://example.test/\x07";
		const image = "\x1b_Gf=100,a=T;AAAA\x1b\\";
		const styles = "\x1b]11;#ff0088\x07\x1b[31;43mA\x1b[38:2::1:2:3mB\x1b[48;5;64mC\x1b[58:5:42mD";
		const line = paintCanvasLine(styles + link + "link\x1b]8;;\x07", 8, "", "", true, "dark");
		assert.ok(line.includes(link));
		assert.ok(!line.includes("\x1b]11;"));
		assert.doesNotMatch(line, /\x1b\[(?:31|43|58|[34]8[:;]5)/);
		for (const match of line.matchAll(/\x1b\[[34]8;2;(\d+);(\d+);(\d+)m/g)) {
			assert.strictEqual(match[1], match[2]);
			assert.strictEqual(match[2], match[3]);
		}
		assert.strictEqual(paintCanvasLine(image, 20, "", "", true, "light"), image);
	});

	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		it(`${Screen.name} repaints unchanged rows and retains the last column when switching colors`, async () => {
			const terminal = new VirtualTerminal(10, 4);
			const ui = new Screen(terminal);
			ui.addChild({
				render: () => ["\x1b[38;2;0;255;119mAB\x1b[0mCDEFGHIJ", "\x1b[2;44mPanel\x1b[0m"],
				invalidate: () => {},
			});
			ui.start();
			try {
				for (const scheme of ["dark", "light", undefined, "dark"] as const) {
					ui.setCanvasStyle(scheme ? { monochrome: scheme } : undefined);
					ui.renderNow();
					await terminal.waitForRender();
					assert.equal(terminal.getViewport()[0], "ABCDEFGHIJ");
					assert.equal(terminal.getViewport()[1]?.trimEnd(), "Panel");
					if (!scheme) {
						assert.equal(terminal.getCellColors(0, 0).fg, 0x00ff77);
						continue;
					}
					const light = scheme === "light";
					const ground = light ? 0xffffff : 0x000000;
					const body = light ? 0x141414 : 0xebebeb;
					const secondary = light ? 0x525252 : 0xb0b0b0;
					const panel = light ? 0xf5f5f5 : 0x0d0d0d;
					for (let row = 0; row < (Screen === TuiAltScreen ? 4 : 2); row++) {
						for (let col = 0; col < 10; col++) {
							const onPanel = row === 1 && col < 5;
							assert.deepEqual(terminal.getCellColors(col, row), {
								fg: onPanel || (row === 0 && col < 2) ? secondary : body,
								bg: onPanel ? panel : ground,
							}, `${scheme} row ${row}, col ${col}`);
						}
					}
				}
			} finally {
				ui.stop();
			}
		});
	}
});
