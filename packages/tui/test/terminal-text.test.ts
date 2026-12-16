import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { Text } from "../src/components/text.ts";
import { TruncatedText } from "../src/components/truncated-text.ts";
import { encodeITerm2, encodeKitty, hyperlink } from "../src/terminal-image.ts";
import { plainTerminalText, styledTerminalText, terminalRow } from "../src/terminal-text.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const clipboard = "\x1b]52;c;ZHVtbXk=\x07";
const cursor = "\x1b[99;99H";
const controls = `${clipboard + cursor}\x9b2J\x9d0;title\x9c\x1bPdata\x1b\\\x1b]0;title\x1b\\\x08\r\x7f`;

class Recorder extends VirtualTerminal {
	output = "";

	override write(data: string): void {
		this.output += data;
		super.write(data);
	}
}

describe("terminal content boundaries", () => {
	it("drops complete charset designations and preserves supported style resets", () => {
		const text = "\x1b(Bhello\x1b(B\x1b[m";
		assert.equal(plainTerminalText(text), "hello");
		assert.equal(styledTerminalText(text), "hello\x1b[m");
		assert.equal(terminalRow(text), "hello\x1b[m");
	});

	it("keeps safe inline iTerm2 images without accepting file transfers or arbitrary parameters", () => {
		for (const dimensions of [
			{},
			{ height: 2 },
			{ width: 3, height: 2 },
			{ width: 3, height: "auto" },
			{ width: "50%", height: "32px", name: "test.png", preserveAspectRatio: false },
		]) {
			const image = encodeITerm2("AAAA", dimensions);
			assert.equal(terminalRow(image + clipboard), image);
			assert.equal(plainTerminalText(image), "");
		}
		const single = encodeITerm2("AAAA");
		assert.equal(terminalRow(`\x1b[2A${single}`), single);
		assert.equal(terminalRow(encodeITerm2("AAAA", { inline: false })), "");
		assert.equal(terminalRow(encodeITerm2("AAAA", { width: "2;inline=0" })), "");
		assert.equal(terminalRow("\x1b]1337;SetMark\x07"), "");
		assert.equal(terminalRow("\x1b_Ga=T,f=100,t=f;AAAA\x1b\\"), "");
	});

	it("filters every streamed prefix before measuring or wrapping text", () => {
		const text = new Text("", 0, 0);
		const markdown = new Markdown("", 0, 0, defaultMarkdownTheme);
		for (let end = 1; end <= controls.length; end++) {
			const source = `safe ${controls.slice(0, end)}`;
			text.setText(source);
			markdown.setText(source);
			for (const component of [text, markdown, new TruncatedText(source)]) {
				const output = component
					.render(20)
					.join("")
					.replace(/\x1b\[[\d;]*m/g, "");
				assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(output), `a control escaped at prefix ${end}`);
			}
		}
	});

	it("keeps Unicode, line breaks and styling, but strips input styles before Markdown transforms", () => {
		const markdown = new Markdown(`**猫**\r\n\n\x1b[8m🙂\x1b[0m${controls}`, 0, 0, defaultMarkdownTheme, undefined, {
			transform: (source) => {
				assert.equal(source, "**猫**\n\n🙂");
				return source + clipboard;
			},
		});
		const lines = markdown.render(30);
		assert.deepEqual(
			lines.map((line) => stripTerminalSequences(line).trimEnd()),
			["猫", "", "🙂"],
		);
		assert.ok(lines[0].includes("\x1b[1m"));
		assert.ok(!lines.join("").includes(clipboard));
		const text = new Text("\x1b[38;2;3;8;5mvisible\x1b[0m\x1b[8mhidden", 0, 0);
		assert.equal(text.render(30)[0].trimEnd(), "\x1b[38;2;3;8;5mvisible\x1b[0mhidden");
	});

	it("does not interpolate terminal controls into hyperlink targets", () => {
		assert.equal(hyperlink("label", `https://example.com/\x07${cursor}`), "label");
	});

	for (const Renderer of [TuiMainScreen, TuiAltScreen]) {
		it(`${Renderer.name} filters component output, stream updates and exit replay`, async () => {
			const terminal = new Recorder(60, 8);
			const tui = new Renderer(terminal);
			const message = new Markdown("**回答**\n\nok\x1b", 0, 0, defaultMarkdownTheme);
			tui.addChild(message);
			tui.addChild(new Text(`tool ${controls}done`, 0, 0));
			tui.addChild({ render: () => [`extension ${controls}end`], invalidate() {} });
			tui.start();
			try {
				await terminal.waitForRender();
				message.setText(`**回答**\n\nok${controls}🙂`);
				tui.requestRender();
				await terminal.waitForRender();
				const viewport = terminal.getViewport().map((line) => line.trimEnd());
				assert.deepEqual(viewport.slice(0, 5), ["回答", "", "ok🙂", "tool done", "extension end"]);
			} finally {
				tui.stop();
			}
			assert.ok(!terminal.output.includes(clipboard));
			assert.ok(!terminal.output.includes(cursor));
			assert.ok(!terminal.output.includes("\x1b]0;title"));
			assert.ok(!/[\x7f-\x9f]/.test(terminal.output));
			assert.ok(terminal.output.includes("\x1b[1m"));
		});
	}

	it("treats image sequences as data in source Markdown, including when a transform is present", () => {
		const image = encodeKitty("AAAA", { columns: 1, rows: 1, moveCursor: false });
		const markdown = new Markdown(`before${image}after`, 0, 0, defaultMarkdownTheme, undefined, {
			transform: (source) => source,
		});
		assert.equal(markdown.render(30)[0].trimEnd(), "beforeafter");
	});

	it("checks the entire row even if it contains an image", async () => {
		const terminal = new Recorder();
		const tui = new TuiMainScreen(terminal);
		const image = encodeKitty("AAAA", { columns: 1, rows: 1, moveCursor: false });
		tui.addChild({ render: () => [image + clipboard + cursor], invalidate() {} });
		tui.start();
		try {
			await terminal.waitForRender();
		} finally {
			tui.stop();
		}
		assert.ok(terminal.output.includes(image));
		assert.ok(!terminal.output.includes(clipboard));
		assert.ok(!terminal.output.includes(cursor));
	});
});
