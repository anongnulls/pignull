import { setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { McpManagerView } from "../src/extensions/mcp/ui.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const ESCAPE = "\x1b";
const tui = { requestRender: vi.fn() } as unknown as TUI;

function rendered(view: McpManagerView): string {
	return stripAnsi(view.render(80).join("\n"));
}

describe("MCP manager status screen", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	test.each(["mono-", ""])("updates an open %s status screen when the appearance changes", (prefix) => {
		initTheme(`${prefix}dark`);
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		view.status("Sign in to issues", "Connecting…", vi.fn());
		const dark = view.render(80).join("\n");
		expect(dark).toContain(theme.fg("muted", "Connecting…"));
		if (prefix) expect(dark).not.toContain("─");
		else expect(dark).toContain("─");
		try {
			initTheme(`${prefix}light`);
			view.invalidate();
			const light = view.render(80).join("\n");
			expect(light).toContain(theme.fg("muted", "Connecting…"));
			expect(light).not.toBe(dark);
			expect(stripAnsi(light)).toBe(stripAnsi(dark));
		} finally {
			initTheme("dark");
		}
	});

	test("does not interpret controls from server status messages", () => {
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		view.status("server", "Waiting");
		const expected = view.render(80);
		view.status("server\x1b]52;c;ZHVtbXk=\x07", "\x1b[31mWaiting\x1b[0m");
		expect(view.render(80)).toEqual(expected);
	});

	// #10565
	test("cancels the running operation with the cancel key", () => {
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		const onCancel = vi.fn();
		view.status("Sign in to issues", "Contacting the authorization server…", onCancel);
		expect(rendered(view)).toContain("cancel");
		view.handleInput(ESCAPE);
		expect(onCancel).toHaveBeenCalledOnce();
	});

	test("ignores the cancel key for operations that cannot be cancelled", () => {
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		view.status("Sign in to issues", "Connecting…");
		expect(rendered(view)).not.toContain("cancel");
		view.handleInput(ESCAPE);
	});
});

describe("MCP manager menu", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	// #7629
	test("captures fullscreen viewport keys only while a menu list is shown", async () => {
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		const items = Array.from({ length: 20 }, (_, index) => ({ value: `server-${index}`, label: `server-${index}` }));
		const result = view.menu(() => ({ title: "MCP servers", items, confirmLabel: "open", cancelLabel: "close" }));
		expect(view.capturesViewportInput).toBe(true);

		view.handleInput("\x1b[6~"); // PageDown
		view.handleInput("\r");
		await expect(result).resolves.toBe("server-12");

		view.status("Sign in to issues", "Connecting…");
		expect(view.capturesViewportInput).toBe(false);
	});
});
