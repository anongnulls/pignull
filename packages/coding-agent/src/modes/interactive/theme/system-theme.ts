/**
 * The `system` theme: monochrome palette matching the terminal's light or dark appearance
 * with achromatic tokens (R == G == B), WCAG >= 4.5:1 contrast across surfaces, and
 * high-contrast inverted highlights.
 */

import { colorToOklch, type RgbColor, rgbColor } from "@earendil-works/pi-tui";
import type { ThemeAppearance, ThemeColor, ThemeToken } from "./theme.ts";

export const SYSTEM_THEME_NAME = "system";

const TEXT_MINIMUM_WCAG_CONTRAST = 4.5;

const DARK_MONOCHROME: Record<ThemeToken, string> = {
	accent: "#ffffff",
	border: "#787878",
	borderAccent: "#b0b0b0",
	borderMuted: "#787878",
	success: "#ebebeb",
	error: "#ffffff",
	warning: "#b0b0b0",
	muted: "#b0b0b0",
	dim: "#787878",
	text: "#ebebeb",
	thinkingText: "#b0b0b0",
	selectedBg: "#ffffff",
	scrollbarTrack: "#000000",
	scrollbarThumb: "#b0b0b0",
	searchMatchBg: "#ffffff",
	searchMatchText: "#000000",
	userMessageBg: "#000000",
	userMessageText: "#ffffff",
	customMessageBg: "#0d0d0d",
	customMessageText: "#ebebeb",
	customMessageLabel: "#ffffff",
	toolPendingBg: "#0d0d0d",
	toolSuccessBg: "#0d0d0d",
	toolErrorBg: "#ffffff",
	toolTitle: "#ffffff",
	toolOutput: "#b0b0b0",
	mdHeading: "#ffffff",
	mdLink: "#ebebeb",
	mdLinkUrl: "#787878",
	mdCode: "#ffffff",
	mdCodeBlock: "#ebebeb",
	mdCodeBlockBorder: "#787878",
	mdQuote: "#b0b0b0",
	mdQuoteBorder: "#787878",
	mdHr: "#787878",
	mdListBullet: "#b0b0b0",
	toolDiffAdded: "#ffffff",
	toolDiffRemoved: "#b0b0b0",
	toolDiffContext: "#b0b0b0",
	syntaxComment: "#787878",
	syntaxKeyword: "#b0b0b0",
	syntaxFunction: "#ffffff",
	syntaxVariable: "#ebebeb",
	syntaxString: "#ebebeb",
	syntaxNumber: "#ebebeb",
	syntaxType: "#ffffff",
	syntaxOperator: "#b0b0b0",
	syntaxPunctuation: "#b0b0b0",
	thinkingOff: "#787878",
	thinkingMinimal: "#787878",
	thinkingLow: "#787878",
	thinkingMedium: "#787878",
	thinkingHigh: "#787878",
	thinkingXhigh: "#787878",
	thinkingMax: "#787878",
	bashMode: "#b0b0b0",
};

const LIGHT_MONOCHROME: Record<ThemeToken, string> = {
	accent: "#000000",
	border: "#737373",
	borderAccent: "#525252",
	borderMuted: "#737373",
	success: "#141414",
	error: "#000000",
	warning: "#525252",
	muted: "#525252",
	dim: "#737373",
	text: "#141414",
	thinkingText: "#525252",
	selectedBg: "#000000",
	scrollbarTrack: "#ffffff",
	scrollbarThumb: "#525252",
	searchMatchBg: "#000000",
	searchMatchText: "#ffffff",
	userMessageBg: "#ffffff",
	userMessageText: "#000000",
	customMessageBg: "#f5f5f5",
	customMessageText: "#141414",
	customMessageLabel: "#000000",
	toolPendingBg: "#f5f5f5",
	toolSuccessBg: "#f5f5f5",
	toolErrorBg: "#000000",
	toolTitle: "#000000",
	toolOutput: "#525252",
	mdHeading: "#000000",
	mdLink: "#141414",
	mdLinkUrl: "#737373",
	mdCode: "#000000",
	mdCodeBlock: "#141414",
	mdCodeBlockBorder: "#737373",
	mdQuote: "#525252",
	mdQuoteBorder: "#737373",
	mdHr: "#737373",
	mdListBullet: "#525252",
	toolDiffAdded: "#000000",
	toolDiffRemoved: "#525252",
	toolDiffContext: "#525252",
	syntaxComment: "#737373",
	syntaxKeyword: "#525252",
	syntaxFunction: "#000000",
	syntaxVariable: "#141414",
	syntaxString: "#141414",
	syntaxNumber: "#141414",
	syntaxType: "#000000",
	syntaxOperator: "#525252",
	syntaxPunctuation: "#525252",
	thinkingOff: "#737373",
	thinkingMinimal: "#737373",
	thinkingLow: "#737373",
	thinkingMedium: "#737373",
	thinkingHigh: "#737373",
	thinkingXhigh: "#737373",
	thinkingMax: "#737373",
	bashMode: "#525252",
};

export interface SystemThemeInput {
	foreground?: RgbColor;
	background?: RgbColor;
	/** ANSI colors 0-15 for the terminal palette theme. */
	palette?: RgbColor[];
	/** Saturation multiplier for the terminal palette theme. */
	saturation?: number;
	/** Appearance from a live terminal or desktop notification. */
	appearanceHint?: ThemeAppearance;
}

export interface SystemThemeColors {
	/** Hex colors, terminal palette indices or "" for the terminal default. */
	colors: Record<ThemeToken, string | number>;
	/** Foreground tokens rendered faint (SGR 2) when terminal appearance is unknown. */
	dim: ThemeColor[];
	appearance: ThemeAppearance | undefined;
}

function oklabLightness(color: RgbColor): number {
	return colorToOklch(rgbColor(color.r, color.g, color.b)).l;
}

/** WCAG 2 relative luminance. */
export function relativeLuminance({ r, g, b }: RgbColor): number {
	const linear = (channel: number) => {
		const value = channel / 255;
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG 2 contrast ratio, 1-21. */
export function wcagContrast(first: RgbColor, second: RgbColor): number {
	const a = relativeLuminance(first);
	const b = relativeLuminance(second);
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/**
 * Whether a terminal is dark or light, from its reported colors.
 */
export function terminalAppearance(background: RgbColor, foreground?: RgbColor): ThemeAppearance {
	const white = { r: 255, g: 255, b: 255 };
	const black = { r: 0, g: 0, b: 0 };
	const whiteContrast = wcagContrast(white, background);
	const blackContrast = wcagContrast(black, background);
	if (foreground) {
		const foregroundL = oklabLightness(foreground);
		const backgroundL = oklabLightness(background);
		if (Math.abs(foregroundL - backgroundL) > 0.05) {
			const appearance = foregroundL > backgroundL ? "dark" : "light";
			const best = appearance === "dark" ? whiteContrast : blackContrast;
			if (best >= TEXT_MINIMUM_WCAG_CONTRAST) return appearance;
		}
	}
	return whiteContrast >= blackContrast ? "dark" : "light";
}

/**
 * Generate pure monochrome system theme colors (achromatic R == G == B) matching the
 * detected light or dark appearance. Never emits chromatic ANSI palette slots or hues.
 */
export function generateSystemThemeColors(input: SystemThemeInput): SystemThemeColors {
	const appearance = input.appearanceHint ??
		(input.background ? terminalAppearance(input.background, input.foreground) : undefined);
	return { colors: { ...(appearance === "light" ? LIGHT_MONOCHROME : DARK_MONOCHROME) }, dim: [], appearance };
}
