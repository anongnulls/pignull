/**
 * Test that BashExecutionComponent's collapsed output respects the render-time width,
 * not a stale captured width. Regression test for #2569.
 */
import { fileURLToPath } from "node:url";
import { setKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { DEFAULT_MAX_BYTES } from "../src/core/tools/truncate.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { initTheme, loadThemeFromPath, setThemeInstance } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

/** Minimal TUI stub that only exposes terminal.columns */
function createTuiStub(columns: number): { columns: number; stub: any } {
	const state = { columns };
	const stub = {
		terminal: {
			get columns() {
				return state.columns;
			},
			get rows() {
				return 24;
			},
		},
		// Loader calls ui.addInterval / ui.removeInterval
		addInterval: (_cb: () => void, _ms: number) => ({ dispose: () => {} }),
		removeInterval: () => {},
		requestRender: () => {},
	};
	return { columns: state.columns, stub };
}

describe("BashExecutionComponent styled output", () => {
	afterEach(() => initTheme());

	it("keeps split SGR in the display stream and plain text in the session across theme changes", async () => {
		initTheme();
		const component = new BashExecutionComponent("git diff", createTuiStub(100).stub);
		const styled = "\x1b[31m-α\x1b[m\n\x1b[32m+\x1b[m\x1b[32mβ\x1b[m\n";
		const plain = "-α\n+β\n";
		const chunks: string[] = [];
		const rawChunks: string[] = [];
		const result = await executeBashWithOperations(
			"git diff",
			process.cwd(),
			{
				exec: async (_command, _cwd, { onData }) => {
					const bytes = Buffer.from(`\x1b]0;title\x07\x1b[2K\x00${styled}`);
					for (const byte of bytes) onData(Buffer.from([byte]));
					return { exitCode: 0 };
				},
			},
			{
				onChunk: (chunk) => chunks.push(chunk),
				onRawChunk: (chunk) => {
					rawChunks.push(chunk);
					component.appendOutput(chunk);
				},
			},
		);
		component.setComplete(result.exitCode, result.cancelled);
		expect(chunks.join("")).toBe(plain);
		expect(result.output).toBe(plain);
		expect(rawChunks.join("")).toBe(styled);
		expect(component.getOutput()).toBe(plain);

		function render() {
			component.invalidate();
			const rows = component.render(100);
			expect(rows.map((line) => stripAnsi(line).trim())).toEqual(expect.arrayContaining(["-α", "+β"]));
			return rows.join("\n");
		}
		expect(render()).not.toContain("\x1b[31m");
		const path = fileURLToPath(new URL("../src/modes/interactive/theme/dark.json", import.meta.url));
		setThemeInstance(loadThemeFromPath(path, "truecolor"));
		expect(render()).toContain("\x1b[31m-α");
		initTheme();
		expect(render()).not.toContain("\x1b[31m");
	});

	it("counts text bytes for the display limit without cutting through an escape", () => {
		initTheme();
		const component = new BashExecutionComponent("build", createTuiStub(100).stub);
		const line = "first".padEnd(DEFAULT_MAX_BYTES - 1, "x");
		component.appendOutput(`\x1b[31m${line}\x1b[0m\n`);
		component.setComplete(0, false);
		component.setExpanded(true);
		const text = stripAnsi(component.render(100).join("\n")).replace(/\s/g, "");
		expect(text.includes(line)).toBe(true);
	});
});

describe("BashExecutionComponent width handling (#2569)", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("collapsed preview lines respect render-time width, not construction-time width", () => {
		const wideWidth = 200;
		const narrowWidth = 80;

		const { stub } = createTuiStub(wideWidth);
		const component = new BashExecutionComponent("pwd", stub);

		// Add output with long lines that will wrap differently at different widths
		const longLine = "x".repeat(150);
		component.appendOutput(`${longLine}\n${longLine}\n`);

		// Complete the command so it enters collapsed mode
		component.setComplete(0, false);

		// Render at the narrow width (simulating a resize or split pane)
		const lines = component.render(narrowWidth);

		// Every rendered line must fit within the narrow width
		for (let i = 0; i < lines.length; i++) {
			const w = visibleWidth(lines[i]);
			expect(w, `Line ${i} visibleWidth=${w} > ${narrowWidth}`).toBeLessThanOrEqual(narrowWidth);
		}
	});

	it("re-computes lines when width changes between renders", () => {
		const { stub } = createTuiStub(200);
		const component = new BashExecutionComponent("echo hello", stub);

		const longLine = "abcdefghij".repeat(20); // 200 chars
		component.appendOutput(`${longLine}\n`);
		component.setComplete(0, false);

		// First render at width 200
		const lines200 = component.render(200);
		for (const line of lines200) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(200);
		}

		// Second render at width 60 (split pane scenario)
		const lines60 = component.render(60);
		for (let i = 0; i < lines60.length; i++) {
			const w = visibleWidth(lines60[i]);
			expect(w, `Line ${i} visibleWidth=${w} > 60`).toBeLessThanOrEqual(60);
		}
	});
});

// Regression test for https://github.com/earendil-works/pi/issues/12517
describe("BashExecutionComponent cancel hint", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	afterEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	function runningHint(): string | undefined {
		const component = new BashExecutionComponent("sleep 30", createTuiStub(120).stub);
		return component.render(120).find((line) => line.includes("Running..."));
	}

	it("names the interrupt key, which is the key that cancels the command", () => {
		setKeybindings(new KeybindingsManager());

		expect(runningHint()).toContain("Running... (escape to cancel)");
	});

	it("follows a remapped interrupt key", () => {
		setKeybindings(new KeybindingsManager({ "app.interrupt": "ctrl+g" }));

		expect(runningHint()).toContain("Running... (ctrl+g to cancel)");
	});
});
