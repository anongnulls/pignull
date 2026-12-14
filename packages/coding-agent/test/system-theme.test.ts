import { colorToOklch, colorToRgb, parseColor, type RgbColor, rgbColor } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	generateSystemThemeColors,
	type SystemThemeInput,
	wcagContrast,
} from "../src/modes/interactive/theme/system-theme.ts";
import {
	getAvailableThemes,
	getSelectListTheme,
	getSettingsListTheme,
	theme,
	getThemeByName,
	getThemeExportColors,
	initTheme,
	setTerminalColors,
	type ThemeToken,
} from "../src/modes/interactive/theme/theme.ts";
import { THEME_TOKENS } from "../src/modes/interactive/theme/theme-tokens.ts";

const rgb = (hex: string): RgbColor => colorToRgb(parseColor(hex));
const lightness = ({ r, g, b }: RgbColor) => colorToOklch(rgbColor(r, g, b)).l;

const DRACULA: SystemThemeInput = {
	background: rgb("#282a36"),
	foreground: rgb("#f8f8f2"),
	palette: ["#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2"]
		.concat(["#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff"])
		.map(rgb),
};

/** Dark with a palette, light with an unreadable foreground, background only, and mid-gray. */
const TERMINALS: Record<string, SystemThemeInput> = {
	dracula: DRACULA,
	solarizedLight: { background: rgb("#fdf6e3"), foreground: rgb("#657b83") },
	backgroundOnly: { background: rgb("#1e1e1e") },
	midGray: { background: rgb("#808080"), foreground: rgb("#ffffff") },
};

const SUBTLE_PANELS: ThemeToken[] = ["customMessageBg", "toolPendingBg", "toolSuccessBg"];
const PANELS: ThemeToken[] = ["userMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg", "selectedBg"];

function resolved(input: SystemThemeInput, token: ThemeToken): RgbColor {
	const value = generateSystemThemeColors(input).colors[token];
	if (value === "") return PANELS.includes(token) ? input.background! : input.foreground!;
	return rgb(value as string);
}

beforeEach(() => {
	vi.stubEnv("COLORTERM", "truecolor");
});

afterEach(() => {
	vi.unstubAllEnvs();
	setTerminalColors({});
});

describe("generateSystemThemeColors", () => {
	it("keeps body text readable (WCAG 4.5:1) on the background and its panels", () => {
		for (const [name, input] of Object.entries(TERMINALS)) {
			const result = generateSystemThemeColors(input);
			const canvas = result.appearance === "dark" ? rgb("#000000") : rgb("#ffffff");
			const text = resolved(input, "text");
			for (const surface of [canvas, resolved(input, "toolSuccessBg")]) {
				expect(wcagContrast(text, surface), name).toBeGreaterThanOrEqual(4.5);
			}
			const invertedFg = result.appearance === "dark" ? rgb("#000000") : rgb("#ffffff");
			for (const invertedSurface of [resolved(input, "toolErrorBg"), resolved(input, "selectedBg")]) {
				expect(wcagContrast(invertedFg, invertedSurface), name).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("orders foreground roles by contrast and keeps subtle panels close to the monochrome canvas", () => {
		for (const [name, input] of Object.entries(TERMINALS)) {
			const result = generateSystemThemeColors(input);
			const canvas = result.appearance === "dark" ? rgb("#000000") : rgb("#ffffff");
			const background = lightness(canvas);
			const offset = (token: ThemeToken) => lightness(resolved(input, token)) - background;
			expect(Math.abs(offset("text")), name).toBeGreaterThan(Math.abs(offset("muted")));
			expect(Math.abs(offset("muted")), name).toBeGreaterThan(Math.abs(offset("dim")));
			const lighter = result.appearance === "dark";
			for (const panel of SUBTLE_PANELS) {
				expect(wcagContrast(resolved(input, panel), canvas), `${name} ${panel}`).toBeLessThan(2);
				expect(offset(panel) > 0, `${name} ${panel}`).toBe(lighter);
			}
		}
	});

	it("maps all tokens onto achromatic RGB values (R === G === B)", () => {
		for (const [name, input] of Object.entries(TERMINALS)) {
			const { colors } = generateSystemThemeColors(input);
			for (const [token, value] of Object.entries(colors)) {
				expect(typeof value, `${name}.${token}`).toBe("string");
				expect(value, `${name}.${token}`).toMatch(/^#[0-9a-f]{6}$/i);
				const { r, g, b } = rgb(value as string);
				expect(r, `${name}.${token}`).toBe(g);
				expect(g, `${name}.${token}`).toBe(b);
			}
		}
	});

	it("neutralizes even saturated pastel terminal palettes to pure monochrome", () => {
		const frappe: SystemThemeInput = {
			background: rgb("#303446"),
			foreground: rgb("#c6d0f5"),
			palette: ["#51576d", "#e78284", "#a6d189", "#e5c890", "#8caaee", "#f4b8e4", "#81c8be", "#b5bfe2"]
				.concat(["#626880", "#e67172", "#8ec772", "#d9ba73", "#7b9ef0", "#f2a4db", "#5abfb5", "#a5adce"])
				.map(rgb),
		};
		const chroma = ({ r, g, b }: RgbColor) => colorToOklch(rgbColor(r, g, b)).c;
		expect(chroma(resolved(frappe, "accent"))).toBeLessThan(0.005);
		for (const panel of ["userMessageBg", "customMessageBg"] as const) {
			expect(chroma(resolved(frappe, panel)), panel).toBeLessThan(0.005);
		}
	});

	it("renders grayscale at zero saturation", () => {
		const { colors } = generateSystemThemeColors({ ...DRACULA, saturation: 0 });
		expect(colorToOklch(parseColor(colors.error as string)).c).toBeLessThan(0.005);
	});

	it("falls back to explicit 24-bit Dark monochrome RGB when appearance is unknown and Light when hinted light", () => {
		const unknownFallback = generateSystemThemeColors({});
		expect(unknownFallback.appearance).toBeUndefined();
		expect([unknownFallback.colors.text, unknownFallback.colors.muted, unknownFallback.colors.dim]).toEqual([
			"#ebebeb",
			"#b0b0b0",
			"#787878",
		]);
		expect(unknownFallback.colors.userMessageBg).toBe("#000000");

		const light = generateSystemThemeColors({ appearanceHint: "light" });
		expect(light.appearance).toBe("light");
		expect([light.colors.error, light.colors.text, light.colors.userMessageBg]).toEqual(["#000000", "#141414", "#ffffff"]);
	});
});

describe("system theme", () => {
	it("is listed first, has no export colors, and renders explicit neutral RGB colors", () => {
		expect(getAvailableThemes()[0]).toBe("system");
		expect(getThemeExportColors("system")).toEqual({});

		setTerminalColors(DRACULA);
		const theme = getThemeByName("system")!;
		expect(theme.appearance).toBe("dark");
		expect(theme.getFgAnsi("text")).toBe("\x1b[38;2;235;235;235m");
		expect(theme.getFgAnsi("error")).toBe("\x1b[38;2;255;255;255m");
	});

	it("renders muted tokens with concrete 24-bit neutral gray RGB", () => {
		const theme = getThemeByName("system")!;
		expect(theme.fg("muted", "x")).toBe("\x1b[38;2;176;176;176mx\x1b[39m");
		expect(theme.style("x", { fg: "muted" })).toBe("\x1b[38;2;176;176;176mx\x1b[39m");
	});

	it("never bleeds chromatic Solarized OSC 11 colors into emitted 24-bit RGB sequences", async () => {
		const solarizedCases = [
			{ name: "solarized-dark-002b36", background: rgb("#002b36"), foreground: rgb("#839496"), expectedBg: "0;0;0" },
			{ name: "solarized-dark-003642", background: rgb("#003642"), foreground: rgb("#839496"), expectedBg: "0;0;0" },
			{ name: "solarized-light-fdf6e3", background: rgb("#fdf6e3"), foreground: rgb("#657b83"), expectedBg: "255;255;255" },
		] as const;

		const assertNeutralSgr = (output: string, label: string) => {
			for (const match of output.matchAll(/\x1b\[(?:38|48);2;(\d+);(\d+);(\d+)m/g)) {
				const r = Number(match[1]);
				const g = Number(match[2]);
				const b = Number(match[3]);
				expect(r, `${label} (${match[0]})`).toBe(g);
				expect(g, `${label} (${match[0]})`).toBe(b);
			}
		};

		for (const sample of solarizedCases) {
			setTerminalColors({ background: sample.background, foreground: sample.foreground });
			for (const themeName of ["system", "mono-dark", "mono-light"] as const) {
				const loaded = getThemeByName(themeName)!;
				const canvas = loaded.getCanvasColors()!;
				expect(canvas.bgAnsi).toMatch(/^(\x1b\[48;2;(\d+);\2;\2m)$/);
				expect(canvas.fgAnsi).toMatch(/^(\x1b\[38;2;(\d+);\2;\2m)$/);
				if (themeName === "system") {
					expect(canvas.bgAnsi).toBe(`\x1b[48;2;${sample.expectedBg}m`);
				}
				for (const [token, descriptor] of Object.entries(THEME_TOKENS)) {
					const color = loaded.colors[token as ThemeToken];
					const cRgb = colorToRgb(color);
					expect(cRgb.r, `${sample.name}.${themeName}.${token}`).toBe(cRgb.g);
					expect(cRgb.g, `${sample.name}.${themeName}.${token}`).toBe(cRgb.b);
					if (descriptor.slot === "background") {
						assertNeutralSgr(loaded.bg(token as keyof typeof THEME_TOKENS & never, "x"), `${sample.name}.${token}`);
					} else {
						assertNeutralSgr(loaded.fg(token as keyof typeof THEME_TOKENS & never, "x"), `${sample.name}.${token}`);
					}
				}
			}
		}
	});

	it("retains a palette-driven alternative and restores a live settings cursor", () => {
		setTerminalColors(DRACULA);
		initTheme("system");
		const list = getSettingsListTheme();
		const selection = getSelectListTheme();
		const cursor = list.cursor;
		const selected = selection.selectedText("label");
		expect(cursor).toContain("▌ ");
		for (const name of ["dark", "light", "terminal"]) {
			initTheme(name);
			expect(theme.getCanvasColors()).toBeUndefined();
			expect(list.cursor).toBe(theme.fg("accent", "→ "));
			expect(selection.selectedText("label")).toBe(theme.fg("accent", "label"));
			const { r, g, b } = colorToRgb(theme.colors.accent);
			expect(r === g && g === b).toBe(false);
			initTheme("system");
			expect(list.cursor).toBe(cursor);
			expect(selection.selectedText("label")).toBe(selected);
		}
	});
});
