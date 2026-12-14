import { describe, expect, it } from "vitest";
import {
	remapAnsiToMonochrome,
	sanitizeChildAnsiSgr,
	splitIncompleteAnsiSuffix,
	stripAnsi,
} from "../src/utils/ansi.ts";

function referenceAnsiRegex(): RegExp {
	const ST = "(?:\\u0007|\\u001B\\u005C|\\u009C)";
	const osc = `(?:\\u001B\\][\\s\\S]*?${ST})`;
	const csi = "[\\u001B\\u009B][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]";
	return new RegExp(`${osc}|${csi}`, "g");
}

const referenceRegex = referenceAnsiRegex();

function referenceStripAnsi(value: string): string {
	if (!value.includes("\u001B") && !value.includes("\u009B")) {
		return value;
	}
	return value.replace(referenceRegex, "");
}

function getCompatibilityInputs(): string[] {
	const inputs = [
		"plain",
		"a\x1b[31mred\x1b[0mz",
		"a\x1b]8;;https://example.com\x07link\x1b]8;;\x07z",
		"a\x1b]unterminated",
		"a\x1b]funterminated",
		"a\x1bPabc\x1b\\z",
		"a\x1b^abc\x07z",
		"a\x1b_abc\x9cz",
		"a\x90abc\x9cz",
		"a\x9dabc\x9cz",
		"a\x9b31mred",
		"a\x1b(0x",
		"a\x1b*0x",
		"a\x1b+c",
		"a\x1b/0x",
		"a\x1bcok",
		"a\x1b\\ok",
	];
	const chars = [
		"a",
		"f",
		"0",
		"1",
		";",
		":",
		"[",
		"]",
		"(",
		")",
		"#",
		"?",
		"m",
		"P",
		"_",
		"\\",
		"\x07",
		"\x1b",
		"\x9b",
		"\x9c",
		"\x90",
		"\x9d",
	];

	for (const char of chars) {
		inputs.push(`x\x1b${char}y`);
		inputs.push(`x\x9b${char}y`);
		for (let index = 0; index < chars.length; index += 3) {
			inputs.push(`x\x1b${char}${chars[index]}y`);
		}
	}

	return inputs;
}

describe("stripAnsi", () => {
	it("matches chalk strip-ansi for generated compatibility inputs", () => {
		for (const input of getCompatibilityInputs()) {
			expect(stripAnsi(input)).toBe(referenceStripAnsi(input));
		}
	});

	it("throws the same TypeError as chalk strip-ansi for non-string values", () => {
		const stripAnsiUnknown = stripAnsi as (value: unknown) => string;

		for (const value of [undefined, null, 123, {}, Object("x")]) {
			const message = `Expected a \`string\`, got \`${typeof value}\``;
			expect(() => stripAnsiUnknown(value)).toThrow(TypeError);
			expect(() => stripAnsiUnknown(value)).toThrow(message);
		}
	});

	it("strips RIS without leaking the final byte", () => {
		expect(stripAnsi("\x1bcdone")).toBe("done");
	});

	it("strips single-byte ESC sequences without leaking final bytes", () => {
		for (let code = "g".charCodeAt(0); code <= "m".charCodeAt(0); code++) {
			expect(stripAnsi(`\x1b${String.fromCharCode(code)}ok`)).toBe("ok");
		}
		for (let code = "r".charCodeAt(0); code <= "t".charCodeAt(0); code++) {
			expect(stripAnsi(`\x1b${String.fromCharCode(code)}ok`)).toBe("ok");
		}
	});

	it("strips common ANSI sequences used in tool output", () => {
		const input = "a\x1b[31mred\x1b[0m\x1b]8;;https://example.com\x07link\x1b]8;;\x07z";
		expect(stripAnsi(input)).toBe("aredlinkz");
	});

	// https://github.com/earendil-works/pi/issues/11377
	it("strips private-parameter CSI sequences with their parameters", () => {
		expect(stripAnsi("\x1b[<35;59;1Mstep 1")).toBe("step 1");
		expect(stripAnsi("a\x1b[<0;10;20mb")).toBe("ab");
		expect(stripAnsi("a\x1b[>0;276;0cb")).toBe("ab");
		expect(stripAnsi("a\x1b[>cb")).toBe("ab");
		expect(stripAnsi("a\x1b[=5hb")).toBe("ab");
		expect(stripAnsi("a\x9b<35;59;1Mb")).toBe("ab");
	});

	// https://github.com/earendil-works/pi/issues/11377
	it("keeps digits after bare ESC keypad-mode sequences", () => {
		expect(stripAnsi("\x1b[?1h\x1b=123 tests passed")).toBe("123 tests passed");
		expect(stripAnsi("\x1b[?1l\x1b>42 files")).toBe("42 files");
		expect(stripAnsi("\x1b<10 items")).toBe("10 items");
	});
});

describe("splitIncompleteAnsiSuffix", () => {
	// https://github.com/earendil-works/pi/issues/11377
	it("holds back unfinished private-parameter CSI sequences", () => {
		expect(splitIncompleteAnsiSuffix("x\x1b[<35;59")).toEqual({ complete: "x", pending: "\x1b[<35;59" });
		expect(splitIncompleteAnsiSuffix("x\x1b=")).toEqual({ complete: "x\x1b=", pending: "" });
	});
});

describe("sanitizeChildAnsiSgr", () => {
	it("preserves SGR attributes and strips cursor/OSC control sequences", () => {
		const input = "\x1b]11;#ff0000\x07\x1b[2J\x1b[1;31mFAIL\x1b[0m \x1b[?25ltext";
		expect(sanitizeChildAnsiSgr(input)).toBe("\x1b[1;31mFAIL\x1b[0m text");
	});

	it("discards binary controls without damaging styling, Unicode, tabs or line breaks", () => {
		const input = "\x00\x07\x9b31mα\x7f\tβ\uFFF9\x9b0m\r\n";
		expect(sanitizeChildAnsiSgr(input)).toBe("\x1b[31mα\tβ\x1b[0m\r\n");
		expect(sanitizeChildAnsiSgr("ok\x00\uFFFB")).toBe("ok");
	});
});

describe("remapAnsiToMonochrome", () => {
	it.each(["dark", "light"] as const)("keeps child backgrounds on the %s ground", (appearance) => {
		const ground = appearance === "dark" ? "0;0;0" : "255;255;255";
		for (const params of ["41", "107", "48;5;222", "48;2;1;2;3", "48:2::240:200:130"]) {
			expect(remapAnsiToMonochrome(`\x1b[${params}mX`, appearance)).toBe(`\x1b[48;2;${ground}mX`);
		}
	});

	it("remaps ANSI 16, 256-color, and 24-bit RGB SGR codes to neutral RGB channels (R === G === B)", () => {
		const input =
			"\x1b[1;31mERR\x1b[0m \x1b[38;5;196m256\x1b[0m \x1b[38;2;20;200;40mRGB\x1b[0m \x1b[48;2;30;120;240mBG\x1b[49m";
		const darkOut = remapAnsiToMonochrome(input, "dark");
		expect(stripAnsi(darkOut)).toBe("ERR 256 RGB BG");
		expect(darkOut).not.toContain("\x1b[1;31m");
		expect(darkOut).toContain("\x1b[1;38;2;");

		// Every RGB triplet emitted must be purely achromatic (R == G == B)
		const rgbMatches = [...darkOut.matchAll(/(?:38|48);2;(\d+);(\d+);(\d+)/g)];
		expect(rgbMatches.length).toBeGreaterThanOrEqual(4);
		for (const match of rgbMatches) {
			expect(match[1]).toBe(match[2]);
			expect(match[2]).toBe(match[3]);
		}

		const lightOut = remapAnsiToMonochrome(input, "light");
		expect(stripAnsi(lightOut)).toBe("ERR 256 RGB BG");
		const lightRgbMatches = [...lightOut.matchAll(/(?:38|48);2;(\d+);(\d+);(\d+)/g)];
		expect(lightRgbMatches.length).toBeGreaterThanOrEqual(4);
		for (const match of lightRgbMatches) {
			expect(match[1]).toBe(match[2]);
			expect(match[2]).toBe(match[3]);
		}
		expect(lightOut).not.toBe(darkOut);
	});

	it("preserves bold, dim, italic, underline, inverse and resets while stripping non-SGR CSI", () => {
		const input = "\x1b[2J\x1b[1;2;4;7;94mHI\x1b[0m";
		const out = remapAnsiToMonochrome(input, "dark");
		expect(out).toMatch(/^\x1b\[1;2;4;7;38;2;(\d+);\1;\1mHI\x1b\[0m$/);
	});
});
