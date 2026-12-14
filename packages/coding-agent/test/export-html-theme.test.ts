import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { colorToRgb, parseColor } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveExportThemeName } from "../src/cli/startup-ui.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { getCustomThemesDir } from "../src/config.ts";
import { ansiToHtml } from "../src/core/export-html/ansi-to-html.ts";
import { exportFromFile } from "../src/core/export-html/index.ts";
import { CURRENT_SESSION_VERSION } from "../src/core/session-manager.ts";
import { wcagContrast } from "../src/modes/interactive/theme/system-theme.ts";
import { initTheme, setRegisteredThemes } from "../src/modes/interactive/theme/theme.ts";

describe("session export appearance", () => {
	let home: string;
	let session: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "session-export-"));
		vi.stubEnv("PIGNULL_HOME", home);
		session = join(home, "session.jsonl");
		writeFileSync(
			session,
			JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "example",
				timestamp: new Date(0).toISOString(),
				cwd: home,
			}) + "\n",
		);
	});

	afterEach(() => {
		setRegisteredThemes([]);
		initTheme("system");
		vi.unstubAllEnvs();
		rmSync(home, { force: true, recursive: true });
	});

	async function render(themeName?: string): Promise<string> {
		const output = await exportFromFile(session, { outputPath: join(home, "example.html"), themeName });
		return readFileSync(output, "utf8");
	}

	it("keeps export focus in the visible pane across drawer actions and breakpoint changes", async () => {
		const html = await render("system");
		const script = html.slice(html.lastIndexOf("// Sidebar toggle"), html.lastIndexOf("// Toggle states"));
		expect(script).toContain("setupSidebarResize()");
		let focused: Control | undefined;
		class Control extends EventTarget {
			inert = false;
			style = {};
			attributes = new Map<string, string>();
			classes = new Set<string>();
			classList = {
				contains: (name: string) => this.classes.has(name),
				toggle: (name: string, on: boolean) => (on ? this.classes.add(name) : this.classes.delete(name)),
			};
			setAttribute(name: string, value: string) {
				this.attributes.set(name, value);
			}
			focus() {
				focused = this;
			}
			contains(node: Control | undefined) {
				return node === search || node === close;
			}
			click() {
				this.focus();
				this.dispatchEvent(new Event("click"));
			}
		}
		const search = new Control();
		const close = new Control();
		const overlay = new Control();
		const sidebar = new Control();
		const hamburger = new Control();
		const content = new Control();
		const body = new Control();
		const elements = new Map(
			Object.entries({ sidebar, hamburger, content, "sidebar-close": close, "sidebar-overlay": overlay }),
		);
		const media = Object.assign(new EventTarget(), { matches: true });
		const resize = (mobile: boolean) => {
			media.matches = mobile;
			media.dispatchEvent(new Event("change"));
		};
		runInNewContext(script, {
			document: {
				body,
				getElementById: (id: string) => elements.get(id),
				get activeElement() {
					return focused;
				},
			},
			window: { matchMedia: () => media },
			searchInput: search,
		});
		expect(sidebar.inert).toBe(true);
		for (const dismiss of [close, overlay, "Escape"]) {
			hamburger.click();
			expect(sidebar.inert).toBe(false);
			expect(content.inert).toBe(true);
			expect(hamburger.attributes.get("aria-expanded")).toBe("true");
			expect(focused).toBe(search);
			if (typeof dismiss === "string") {
				sidebar.dispatchEvent(Object.assign(new Event("keydown"), { key: dismiss }));
			} else {
				dismiss.click();
			}
			expect(sidebar.inert).toBe(true);
			expect(content.inert).toBe(false);
			expect(hamburger.attributes.get("aria-expanded")).toBe("false");
			expect(focused).toBe(hamburger);
		}
		hamburger.click();
		close.focus();
		body.focus(); // The browser hides the close button before reporting the media change.
		resize(false);
		expect(content.inert).toBe(false);
		expect(sidebar.inert).toBe(false);
		expect(sidebar.classList.contains("open")).toBe(false);
		expect(focused).toBe(search);
		resize(true);
		expect(sidebar.inert).toBe(true);
		expect(focused).toBe(hamburger);
		resize(false);
		expect(focused).toBe(search);
	});

	it("restores the full export tree when Escape clears a desktop search", async () => {
		const html = await render("system");
		const script = html.slice(html.lastIndexOf("// Keyboard shortcuts"), html.lastIndexOf("// Initial render"));
		const document = new EventTarget();
		const searchInput = { value: "example" };
		const navigateTo = vi.fn();
		const context = {
			document,
			searchInput,
			searchQuery: searchInput.value,
			treeRendered: true,
			leafId: "leaf",
			navigateTo,
			isEditableTarget: () => true,
		};
		runInNewContext(script, context);
		document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
		expect(searchInput.value).toBe("");
		expect(context.searchQuery).toBe("");
		expect(context.treeRendered).toBe(false);
		expect(navigateTo).toHaveBeenCalledWith("leaf", "bottom");
	});

	it("inverts export focus and text selection on scroll areas and nested syntax", async () => {
		const css = (await render("system")).split("</style>")[0];
		const rules = css.split("}");
		const focus = rules.find((rule) => rule.includes("html[data-monochrome] #app :focus-visible,"));
		expect(focus).toContain("outline: 0");
		expect(focus).toContain("background-color: var(--accent)");
		expect(focus).toContain("color: var(--body-bg)");
		const selection = rules.find((rule) => rule.includes("html[data-monochrome] #app :focus-visible *::selection"));
		expect(selection).toContain("html[data-monochrome] #app :focus-visible::selection");
		expect(selection).toContain("background: var(--body-bg)");
		expect(selection).toContain("color: var(--accent)");
	});

	it("derives alternate theme backgrounds from the user color and restores the default", async () => {
		const custom = JSON.parse(readFileSync(new URL("../src/modes/interactive/theme/dark.json", import.meta.url), "utf8"));
		custom.name = "ocean-test";
		custom.colors.userMessageBg = "#204060";
		custom.colors.syntaxComment = "#91bed2";
		custom.export = { infoBg: "#125689" };
		mkdirSync(getCustomThemesDir(), { recursive: true });
		writeFileSync(join(getCustomThemesDir(), "ocean-test.json"), JSON.stringify(custom));
		initTheme(custom.name);
		const customHtml = await render();
		expect(customHtml.match(/--exportPageBg: [^;]+;/)?.[0]).toBe("--exportPageBg: rgb(22, 45, 67);");
		expect(customHtml).toContain("--exportInfoBg: #125689;");
		expect(customHtml).toContain("--syntaxComment: #91bed2;");
		expect(customHtml).toContain('<html lang="en">');

		initTheme("system");
		const system = await render();
		expect(system.match(/<html [^>]+>/)?.[0]).toMatch(/data-monochrome="(dark|light)"/);
		expect(system).not.toContain("#125689");
		expect(system).toContain("@media (prefers-color-scheme:");
		expect(system).toContain("--exportPageBg: #000000;");
		expect(system).toContain("--exportPageBg: #ffffff;");
		expect(customHtml).not.toContain("@media (prefers-color-scheme:");
	});

	it.each(["dark", "light"] as const)("uses the requested %s background independent of the active palette", async (mode) => {
		initTheme("dark");
		const html = await render("mono-" + mode);
		expect(html).not.toContain("@media (prefers-color-scheme:");
		expect(html).toContain('data-monochrome="' + mode + '"');
		expect(html).toContain("--exportPageBg: " + (mode === "dark" ? "#000000" : "#ffffff") + ";");
		expect(html).toContain("--exportCardBg: " + (mode === "dark" ? "#0d0d0d" : "#f5f5f5") + ";");
	});

	it.each(["system", "mono-dark", "mono-light"])("keeps %s syntax readable on code panels", async (name) => {
		const html = await render(name);
		const css = html.split("</style>")[0];
		const palettes = css.split(/[{}]/).filter((block) => block.includes("--exportCardBg:"));
		expect(palettes).toHaveLength(name === "system" ? 2 : 1);
		for (const palette of palettes) {
			const panel = palette.match(/--exportCardBg: (#[0-9a-f]{6});/i)![1];
			const background = colorToRgb(parseColor(panel));
			const syntax = [...palette.matchAll(/--(syntax\w+): (#[0-9a-f]{6});/gi)];
			expect(syntax.length).toBeGreaterThanOrEqual(9);
			for (const [, token, value] of syntax) {
				expect(wcagContrast(colorToRgb(parseColor(value)), background), token).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("resolves saved light/dark pairs and per-command local themes before export", async () => {
		const settings = SettingsManager.inMemory({ theme: "light/dark" });
		vi.stubEnv("COLORFGBG", "0;15");
		expect(await resolveExportThemeName(settings)).toBe("light");
		vi.stubEnv("COLORFGBG", "15;0");
		expect(await resolveExportThemeName(settings)).toBe("dark");
		const custom = JSON.parse(readFileSync(new URL("../src/modes/interactive/theme/dark.json", import.meta.url), "utf8"));
		custom.name = "coral";
		custom.export = { pageBg: "#332211" };
		writeFileSync(join(home, "palette.json"), JSON.stringify(custom));
		const selected = await resolveExportThemeName(settings, "coral", [home]);
		expect(selected).toBe("coral");
		expect(await render(selected)).toContain("--exportPageBg: #332211;");
		expect(settings.getThemeSetting()).toBe("light/dark");
		await expect(resolveExportThemeName(settings, "missing")).rejects.toThrow("Theme not found");
	});

	it("keeps the system palette independent of custom themes named like fixed variants", async () => {
		const settings = SettingsManager.inMemory({ theme: "system" });
		const custom = JSON.parse(readFileSync(new URL("../src/modes/interactive/theme/dark.json", import.meta.url), "utf8"));
		custom.export = { pageBg: "#332211" };
		for (const name of ["mono-light", "mono-dark"]) {
			writeFileSync(join(home, name + ".json"), JSON.stringify({ ...custom, name }));
		}
		const system = await render(await resolveExportThemeName(settings, undefined, [home]));
		expect(system).toContain("--exportPageBg: #000000;");
		expect(system).toContain("--exportPageBg: #ffffff;");
		expect(system).not.toContain("#332211");
		for (const name of ["mono-light", "mono-dark"]) {
			const html = await render(name);
			expect(html).toContain("--exportPageBg: #332211;");
			expect(html).not.toContain("@media (prefers-color-scheme:");
		}
	});

	it("keeps indexed and truecolor output only in the selected color mode", () => {
		const sample = "\x1b[31mred\x1b[38;5;21mblue\x1b[38;2;1;2;3mink\x1b[48;2;4;5;6mshade\x1b[0m";
		const original = ansiToHtml(sample, "color");
		expect(original).toContain("color:#800000");
		expect(original).toContain("color:#0000ff");
		expect(original).toContain("color:rgb(1,2,3)");
		expect(original).toContain("background-color:rgb(4,5,6)");
		for (const mode of ["dark", "light"] as const) {
			const output = ansiToHtml(sample, mode);
			expect(output).not.toContain("rgb(");
			expect(output).not.toContain("opacity");
			expect(output).toContain(mode === "light" ? "color:#141414" : "color:#ebebeb");
			for (const hex of output.match(/#[0-9a-f]{6}/g) ?? []) {
				expect(hex.slice(1, 3)).toBe(hex.slice(3, 5));
				expect(hex.slice(3, 5)).toBe(hex.slice(5, 7));
			}
		}
	});
});
