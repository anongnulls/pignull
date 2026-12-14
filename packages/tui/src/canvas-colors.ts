/** Final output colors for the two monochrome canvases. */
const palette = {
	dark: { ground: 0, panel: 13, muted: 120, secondary: 176, body: 235, strong: 255 },
	light: { ground: 255, panel: 245, muted: 115, secondary: 82, body: 20, strong: 0 },
};

type Scheme = keyof typeof palette;

function gray(channel: 38 | 48, value: number): string {
	return `\x1b[${channel};2;${value};${value};${value}m`;
}

export function canvasColors(scheme: Scheme): { bgAnsi: string; fgAnsi: string } {
	const { ground, body } = palette[scheme];
	return { bgAnsi: gray(48, ground), fgAnsi: gray(38, body) };
}

// Keep links, shell marks, and other metadata. Only the screen owner may change terminal colors.
const COLOR_OSC = /(?:\x1b\]|\x9d)(?:4|5|6|1\d|104|105|11\d)(?=;|\x07|\x1b\\|\x9c)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g;
const SGR = /(?:\x1b\[|\x9b)([0-9:;]*)m/g;

/**
 * Translate component styles at the write boundary. Source rows still contain the original styles
 * for copying, diffing and subsequent theme changes. Explicit pairs also keep inverse video and
 * faint text independent of the terminal's palette, bold-brightening and dimming behavior.
 */
export function recolorCanvasLine(line: string, scheme: Scheme): string {
	const { ground, panel, muted, secondary, body, strong } = palette[scheme];
	let background = ground;
	let foreground = body;
	let inverse = false;
	let faint = false;
	let bold = false;
	let paintedBg = ground;
	let paintedFg = body;

	return line.replace(COLOR_OSC, "").replace(SGR, (_, params: string) => {
		const tokens = params.split(";");
		let output = "";
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			const parts = token.split(":");
			const code = Number(parts[0]);
			if (code === 0) {
				background = ground;
				foreground = body;
				inverse = faint = bold = false;
				paintedBg = paintedFg = -1;
				output += "\x1b[0m";
			} else if (code === 7 || code === 27) {
				inverse = code === 7;
			} else if (code === 2) {
				faint = true;
			} else if (code === 39) {
				foreground = body;
			} else if (code === 49) {
				background = ground;
			} else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
				foreground = code >= 90 ? strong : secondary;
			} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
				background = panel;
			} else if (code === 38 || code === 48 || code === 58) {
				// Consume an extended color as a unit, including an optional colon color-space id.
				const colon = parts.length > 1;
				const mode = Number(colon ? parts[1] : tokens[++i]);
				let level: number | undefined;
				if (mode === 2) {
					const rgb = colon ? parts.slice(-3) : tokens.slice(i + 1, i + 4);
					if (!colon) i += 3;
					const [r, g, b] = rgb.map(Number);
					if (r === g && r === b) level = r;
				} else if (mode === 5 && !colon) {
					i++;
				}
				if (code === 48) {
					background = level === ground || level === strong ? level : panel;
				} else if (code === 38) {
					// Underline color (58) is discarded so underlines follow the current ink.
					foreground = level === undefined ? secondary : [muted, secondary, body, strong].reduce(
						(a, b) => Math.abs(a - level) <= Math.abs(b - level) ? a : b,
					);
				}
			} else {
				if (code === 1) bold = true;
				if (code === 22) faint = bold = false;
				output += `\x1b[${token}m`;
			}
		}

		const bg = inverse ? strong : background;
		let fg = faint ? muted : bold && foreground === body ? strong : foreground;
		if (bg === strong) fg = ground;
		// Muted text has insufficient contrast against a raised panel.
		else if (bg === panel && fg === muted) fg = secondary;
		if (bg !== paintedBg) output += gray(48, bg);
		if (fg !== paintedFg) output += gray(38, fg);
		paintedBg = bg;
		paintedFg = fg;
		return output;
	});
}
