/*
 * Portions of this file are derived from:
 * - ansi-regex (https://github.com/chalk/ansi-regex)
 * - strip-ansi (https://github.com/chalk/strip-ansi)
 *
 * MIT License
 *
 * Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com)
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// Valid string terminator sequences are BEL, ESC\, and 0x9c
const ST = "(?:\\u0007|\\u001B\\u005C|\\u009C)";

// OSC sequences: ESC ] ... ST
const OSC_START = "\\u001B\\]";

// CSI and related: ESC/C1, optional intermediates, optional params (supports ; and :), then final byte.
// A private prefix (<, =, >) is accepted only right after a real CSI introducer (ESC [ or 0x9B), so
// ESC[<35;59;1M (SGR mouse report) is stripped whole. After a bare ESC these bytes stay final bytes:
// ESC = and ESC > (keypad modes) must not swallow the digits of the text that follows.
const CSI_START = "(?:(?:\\u001B\\[|\\u009B)[<=>]|[\\u001B\\u009B][[\\]()#;?]*)(?:\\d{1,4}(?:[;:]\\d{0,4})*)?";
const CSI_FINAL = "[\\dA-PR-TZcf-nq-uy=><~]";

// Complete sequences. OSC is non-greedy until the first ST.
const ansiRegex = new RegExp(`(?:${OSC_START}[\\s\\S]*?${ST})|${CSI_START}${CSI_FINAL}`, "g");

// Unfinished sequence at the end of the text: OSC without its ST (a trailing ESC may start ESC\),
// or CSI without its final byte.
const unfinishedAnsiAtEndRegex = new RegExp(
	`(?:${OSC_START}(?:[^\\u0007\\u009C\\u001B]|\\u001B(?!\\\\))*|${CSI_START})$`,
);

// Longest unfinished sequence held back while streaming. Longer ones are processed as-is.
const MAX_PENDING_ANSI_LENGTH = 256;

/**
 * Split streamed text into a part that is safe to pass to stripAnsi now and a trailing
 * unfinished escape sequence that should be prepended to the next chunk.
 */
export function splitIncompleteAnsiSuffix(value: string): { complete: string; pending: string } {
	if (!value.includes("\u001B") && !value.includes("\u009B")) {
		return { complete: value, pending: "" };
	}
	const windowStart = Math.max(0, value.length - MAX_PENDING_ANSI_LENGTH);
	const match = unfinishedAnsiAtEndRegex.exec(value.slice(windowStart));
	if (!match) {
		return { complete: value, pending: "" };
	}
	const splitAt = windowStart + match.index;
	return { complete: value.slice(0, splitAt), pending: value.slice(splitAt) };
}

export function stripAnsi(value: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`Expected a \`string\`, got \`${typeof value}\``);
	}

	// Fast path: ANSI codes require ESC (7-bit) or CSI (8-bit) introducer
	if (!value.includes("\u001B") && !value.includes("\u009B")) {
		return value;
	}

	// Even though the regex is global, we don't need to reset the `.lastIndex`
	// because unlike `.exec()` and `.test()`, `.replace()` does it automatically
	// and doing it manually has a performance penalty.
	return value.replace(ansiRegex, "");
}

const SGR_ONLY_RE = /^(?:\u001B\[|\u009B)([0-9:;]*)m$/;

const DARK_FG_TIERS = {
	strong: [255, 255, 255] as const,
	primary: [235, 235, 235] as const,
	secondary: [176, 176, 176] as const,
	muted: [120, 120, 120] as const,
};

const LIGHT_FG_TIERS = {
	strong: [0, 0, 0] as const,
	primary: [20, 20, 20] as const,
	secondary: [82, 82, 82] as const,
	muted: [115, 115, 115] as const,
};

// Approximate standard 16 ANSI colors for perceptual luminance mapping
const ANSI16_RGB: ReadonlyArray<readonly [number, number, number]> = [
	[0, 0, 0], // 0 black
	[205, 49, 49], // 1 red
	[13, 188, 121], // 2 green
	[229, 229, 16], // 3 yellow
	[36, 114, 200], // 4 blue
	[188, 63, 188], // 5 magenta
	[17, 168, 205], // 6 cyan
	[229, 229, 229], // 7 white
	[102, 102, 102], // 8 bright black
	[241, 76, 76], // 9 bright red
	[35, 209, 139], // 10 bright green
	[245, 245, 67], // 11 bright yellow
	[59, 142, 234], // 12 bright blue
	[214, 112, 214], // 13 bright magenta
	[41, 184, 219], // 14 bright cyan
	[255, 255, 255], // 15 bright white
];

function color256ToRgb(index: number): readonly [number, number, number] {
	if (index >= 0 && index < 16) return ANSI16_RGB[index]!;
	if (index >= 16 && index < 232) {
		const cube = index - 16;
		const r = Math.floor(cube / 36);
		const g = Math.floor((cube % 36) / 6);
		const b = cube % 6;
		const c = (n: number) => (n === 0 ? 0 : 55 + n * 40);
		return [c(r), c(g), c(b)];
	}
	const gray = Math.max(0, Math.min(255, 8 + (index - 232) * 10));
	return [gray, gray, gray];
}

function luminance(r: number, g: number, b: number): number {
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function quantizeFg(r: number, g: number, b: number, appearance: "dark" | "light"): readonly [number, number, number] {
	const y = luminance(r, g, b);
	const tiers = appearance === "light" ? LIGHT_FG_TIERS : DARK_FG_TIERS;
	if (appearance === "light") {
		if (y < 70) return tiers.strong;
		if (y < 130) return tiers.primary;
		if (y < 190) return tiers.secondary;
		return tiers.muted;
	}
	if (y >= 200) return tiers.strong;
	if (y >= 130) return tiers.primary;
	if (y >= 70) return tiers.secondary;
	return tiers.muted;
}

function quantizeAnsi16Fg(index: number, appearance: "dark" | "light"): readonly [number, number, number] {
	const tiers = appearance === "light" ? LIGHT_FG_TIERS : DARK_FG_TIERS;
	if (index === 0 || index === 8) return index === 0 && appearance === "light" ? tiers.strong : tiers.muted;
	if (index === 7 || index === 15) return index === 15 ? tiers.strong : tiers.primary;
	if (index >= 9 && index <= 14) {
		return index === 9 || index === 10 || index === 13 ? tiers.strong : tiers.primary;
	}
	return index === 1 || index === 2 || index === 5 ? tiers.primary : tiers.secondary;
}

function parseSgrRgb(
	tokens: string[],
	index: number,
): { rgb: readonly [number, number, number]; advance: number } | undefined {
	const token = tokens[index]!;
	if (token.includes(":")) {
		const parts = token.split(":");
		const mode = Number.parseInt(parts[1] ?? "", 10);
		if (mode === 5 && parts[2] !== undefined) {
			const idx = Number.parseInt(parts[2], 10);
			if (Number.isFinite(idx)) return { rgb: color256ToRgb(idx), advance: 0 };
		} else if (mode === 2) {
			// Colon format can be 38:2:r:g:b or 38:2::r:g:b
			const offset = parts[2] === "" ? 3 : 2;
			const r = Number.parseInt(parts[offset] ?? "", 10);
			const g = Number.parseInt(parts[offset + 1] ?? "", 10);
			const b = Number.parseInt(parts[offset + 2] ?? "", 10);
			if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
				return { rgb: [r, g, b], advance: 0 };
			}
		}
		return undefined;
	}
	const mode = tokens[index + 1];
	if (mode === "5" && tokens[index + 2] !== undefined) {
		const idx = Number.parseInt(tokens[index + 2]!, 10);
		if (Number.isFinite(idx)) return { rgb: color256ToRgb(idx), advance: 2 };
	} else if (mode === "2" && tokens[index + 4] !== undefined) {
		const r = Number.parseInt(tokens[index + 2]!, 10);
		const g = Number.parseInt(tokens[index + 3]!, 10);
		const b = Number.parseInt(tokens[index + 4]!, 10);
		if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
			return { rgb: [r, g, b], advance: 4 };
		}
	}
	return undefined;
}

function remapSgrParams(params: string, appearance: "dark" | "light"): string {
	if (params === "") return "\x1b[0m";
	const tokens = params.split(";");
	const out: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token === "") {
			out.push("0");
			continue;
		}
		const head = token.includes(":") ? Number.parseInt(token.split(":", 1)[0]!, 10) : Number.parseInt(token, 10);
		if (!Number.isFinite(head)) continue;

		if (head >= 30 && head <= 37) {
			const [r, g, b] = quantizeAnsi16Fg(head - 30, appearance);
			out.push("38", "2", String(r), String(g), String(b));
		} else if (head >= 90 && head <= 97) {
			const [r, g, b] = quantizeAnsi16Fg(head - 90 + 8, appearance);
			out.push("38", "2", String(r), String(g), String(b));
		} else if (head === 38) {
			const parsed = parseSgrRgb(tokens, i);
			if (parsed) {
				const [r, g, b] = quantizeFg(parsed.rgb[0], parsed.rgb[1], parsed.rgb[2], appearance);
				out.push("38", "2", String(r), String(g), String(b));
				i += parsed.advance;
			}
		} else if ((head >= 40 && head <= 49) || (head >= 100 && head <= 107)) {
			// A separately quantized fill can erase the text. All foreground tiers contrast with the ground.
			if (head === 48) i += parseSgrRgb(tokens, i)?.advance ?? 0;
			const ground = appearance === "dark" ? "0" : "255";
			out.push("48", "2", ground, ground, ground);
		} else if (head === 58) {
			// Strip underline chromatic colors
			if (!token.includes(":")) {
				const mode = tokens[i + 1];
				if (mode === "5") i += 2;
				else if (mode === "2") i += 4;
			}
		} else if (
			head === 0 ||
			head === 1 ||
			head === 2 ||
			head === 3 ||
			head === 4 ||
			head === 7 ||
			head === 9 ||
			head === 21 ||
			head === 22 ||
			head === 23 ||
			head === 24 ||
			head === 27 ||
			head === 29 ||
			head === 39 ||
			head === 53 ||
			head === 55
		) {
			out.push(String(head));
		}
	}
	return out.length > 0 ? `\x1b[${out.join(";")}m` : "";
}

// Keep tabs and line breaks. Discard the remaining C0/C1 controls, DEL and interlinear annotations.
const BINARY_CONTROLS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g;
const CHILD_CONTROLS = new RegExp(`(?:${ansiRegex.source})|${BINARY_CONTROLS.source}`, "g");

export function sanitizeBinaryOutput(value: string): string {
	return value.replace(BINARY_CONTROLS, "");
}

/**
 * Strip unsafe non-SGR terminal escape sequences (OSC, cursor moves, clears, private CSI)
 * while preserving SGR text styling sequences (`\x1b[...m`).
 */
export function sanitizeChildAnsiSgr(value: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`Expected a \`string\`, got \`${typeof value}\``);
	}
	// Match whole terminal sequences before removing individual control characters such as ESC.
	return value.replace(CHILD_CONTROLS, (match) => {
		const sgr = SGR_ONLY_RE.exec(match);
		return sgr ? `\x1b[${sgr[1]}m` : "";
	});
}

/**
 * Remap child-tool ANSI SGR sequences onto achromatic grayscale RGB steps
 * (R == G == B) while preserving bold/dim/italic/underline/inverse attributes and
 * stripping non-SGR terminal control sequences.
 */
export function remapAnsiToMonochrome(value: string, appearance: "dark" | "light" = "dark"): string {
	if (typeof value !== "string") {
		throw new TypeError(`Expected a \`string\`, got \`${typeof value}\``);
	}
	return value.replace(CHILD_CONTROLS, (match) => {
		const sgr = SGR_ONLY_RE.exec(match);
		if (!sgr) return "";
		return remapSgrParams(sgr[1] ?? "", appearance);
	});
}
