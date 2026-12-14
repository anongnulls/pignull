/**
 * ANSI escape code to HTML converter.
 *
 * Converts terminal ANSI color/style codes to HTML with inline styles.
 * Supports:
 * - Standard foreground colors (30-37) and bright variants (90-97)
 * - Standard background colors (40-47) and bright variants (100-107)
 * - 256-color palette (38;5;N and 48;5;N)
 * - RGB true color (38;2;R;G;B and 48;2;R;G;B)
 * - Text styles: bold (1), dim (2), italic (3), underline (4)
 * - Reset (0)
 * - OSC 8 hyperlinks with http, https, or mailto URLs (other CSI, OSC, and APC sequences and stray ESC characters are dropped)
 */

import { colorToHex, indexedColor, rgbColor } from "@earendil-works/pi-tui";
import { remapAnsiToMonochrome } from "../../utils/ansi.ts";

type AnsiPalette = "dark" | "light" | "color";

function indexedHex(index: number): string | null {
	return index <= 255 ? colorToHex(indexedColor(index)) : null;
}

function cssColor(r: number, g: number, b: number, palette: AnsiPalette): string {
	return palette === "color" ? `rgb(${r},${g},${b})` : colorToHex(rgbColor(r, g, b));
}

/**
 * Escape HTML special characters.
 */
function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

interface TextStyle {
	fg: string | null;
	bg: string | null;
	bold: boolean;
	dim: boolean;
	italic: boolean;
	underline: boolean;
}

function createEmptyStyle(): TextStyle {
	return {
		fg: null,
		bg: null,
		bold: false,
		dim: false,
		italic: false,
		underline: false,
	};
}

function styleToInlineCSS(style: TextStyle, palette: AnsiPalette): string {
	const parts: string[] = [];
	// Dim text still needs contrast on elevated tool rows.
	const muted = palette === "dark" ? "#787878" : "#737373";
	if (palette !== "color" && (style.dim || style.fg === muted)) {
		parts.push(palette === "dark" ? "color:#b0b0b0" : "color:#525252");
	} else if (style.fg) {
		parts.push(`color:${style.fg}`);
	}
	if (style.bg) parts.push(`background-color:${style.bg}`);
	if (style.bold) parts.push("font-weight:bold");
	if (style.dim && palette === "color") parts.push("opacity:0.6");
	if (style.italic) parts.push("font-style:italic");
	if (style.underline) parts.push("text-decoration:underline");
	return parts.join(";");
}

function hasStyle(style: TextStyle): boolean {
	return style.fg !== null || style.bg !== null || style.bold || style.dim || style.italic || style.underline;
}

/**
 * Parse ANSI SGR (Select Graphic Rendition) codes and update style.
 */
function applySgrCode(params: number[], style: TextStyle, palette: AnsiPalette): void {
	let i = 0;
	while (i < params.length) {
		const code = params[i];

		if (code === 0) {
			// Reset all
			style.fg = null;
			style.bg = null;
			style.bold = false;
			style.dim = false;
			style.italic = false;
			style.underline = false;
		} else if (code === 1) {
			style.bold = true;
		} else if (code === 2) {
			style.dim = true;
		} else if (code === 3) {
			style.italic = true;
		} else if (code === 4) {
			style.underline = true;
		} else if (code === 22) {
			// Reset bold/dim
			style.bold = false;
			style.dim = false;
		} else if (code === 23) {
			style.italic = false;
		} else if (code === 24) {
			style.underline = false;
		} else if (code >= 30 && code <= 37) {
			// Standard foreground colors
			style.fg = indexedHex(code - 30);
		} else if (code === 38) {
			// Extended foreground color
			if (params[i + 1] === 5 && params.length > i + 2) {
				// 256-color: 38;5;N
				style.fg = indexedHex(params[i + 2]);
				i += 2;
			} else if (params[i + 1] === 2 && params.length > i + 4) {
				// RGB: 38;2;R;G;B
				const r = params[i + 2];
				const g = params[i + 3];
				const b = params[i + 4];
				style.fg = cssColor(r, g, b, palette);
				i += 4;
			}
		} else if (code === 39) {
			// Default foreground
			style.fg = null;
		} else if (code >= 40 && code <= 47) {
			// Standard background colors
			style.bg = indexedHex(code - 40);
		} else if (code === 48) {
			// Extended background color
			if (params[i + 1] === 5 && params.length > i + 2) {
				// 256-color: 48;5;N
				style.bg = indexedHex(params[i + 2]);
				i += 2;
			} else if (params[i + 1] === 2 && params.length > i + 4) {
				// RGB: 48;2;R;G;B
				const r = params[i + 2];
				const g = params[i + 3];
				const b = params[i + 4];
				style.bg = cssColor(r, g, b, palette);
				i += 4;
			}
		} else if (code === 49) {
			// Default background
			style.bg = null;
		} else if (code >= 90 && code <= 97) {
			// Bright foreground colors
			style.fg = indexedHex(code - 90 + 8);
		} else if (code >= 100 && code <= 107) {
			// Bright background colors
			style.bg = indexedHex(code - 100 + 8);
		}
		// Ignore unrecognized codes

		i++;
	}
}

// Match escape sequences: SGR (ESC[...m), other CSI sequences, OSC sequences, and APC sequences (terminated by BEL or ST)
const ANSI_REGEX =
	/\x1b\[([\d;]*)m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g;

// OSC 8 hyperlink payload: "8;params;url"
const OSC8_REGEX = /^8;[^;]*;(.*)$/s;

const SAFE_LINK_REGEX = /^(?:https?:|mailto:)/i;

/**
 * Remove all escape sequences matched by the converter, plus stray ESC characters.
 */
export function stripAnsiEscapes(text: string): string {
	return text.replace(ANSI_REGEX, "").replace(/\x1b/g, "");
}

/**
 * Convert ANSI-escaped text to HTML with inline styles.
 */
export function ansiToHtml(text: string, palette: AnsiPalette = "dark"): string {
	const style = createEmptyStyle();
	let result = "";
	let lastIndex = 0;
	let inSpan = false;
	let inLink = false;

	const closeSpan = () => {
		if (inSpan) {
			result += "</span>";
			inSpan = false;
		}
	};
	const openSpan = () => {
		if (hasStyle(style)) {
			result += `<span style="${styleToInlineCSS(style, palette)}">`;
			inSpan = true;
		}
	};

	// Reset regex state
	ANSI_REGEX.lastIndex = 0;

	let match = ANSI_REGEX.exec(text);
	while (match !== null) {
		// Add text before this escape sequence
		const beforeText = text.slice(lastIndex, match.index);
		if (beforeText) {
			result += escapeHtml(beforeText.replace(/\x1b/g, ""));
		}

		if (match[1] !== undefined) {
			// Remap only SGR sequences. The surrounding OSC 8 links need their own handling.
			const paramStr = palette === "color" ? match[1] : remapAnsiToMonochrome(match[0], palette).slice(2, -1);
			const params = paramStr ? paramStr.split(";").map((p) => parseInt(p, 10) || 0) : [0];

			closeSpan();
			applySgrCode(params, style, palette);
			openSpan();
		} else if (match[2] !== undefined) {
			const hyperlink = OSC8_REGEX.exec(match[2]);
			if (hyperlink) {
				// Keep spans nested inside the link: close and reopen the current style around link changes
				// Browsers strip C0 controls from URLs, so strip them before checking the scheme
				const url = hyperlink[1].trim().replace(/[\x00-\x1f\x7f]/g, "");
				closeSpan();
				if (inLink) {
					result += "</a>";
					inLink = false;
				}
				if (url && SAFE_LINK_REGEX.test(url)) {
					result += `<a href="${escapeHtml(url)}">`;
					inLink = true;
				}
				openSpan();
			}
			// Other OSC sequences are dropped
		}
		// Other CSI and APC sequences are dropped

		lastIndex = match.index + match[0].length;
		match = ANSI_REGEX.exec(text);
	}

	// Add remaining text
	const remainingText = text.slice(lastIndex);
	if (remainingText) {
		result += escapeHtml(remainingText.replace(/\x1b/g, ""));
	}

	// Close any open span and link
	closeSpan();
	if (inLink) {
		result += "</a>";
	}

	return result;
}

/**
 * Convert array of ANSI-escaped lines to HTML.
 * Each line is wrapped in a div element.
 */
export function ansiLinesToHtml(lines: readonly string[], palette: AnsiPalette = "dark"): string {
	return lines.map((line) => `<div class="ansi-line">${ansiToHtml(line, palette) || "&nbsp;"}</div>`).join("");
}
