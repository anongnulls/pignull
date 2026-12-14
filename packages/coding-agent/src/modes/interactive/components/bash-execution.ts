/**
 * Component for displaying bash command execution with streaming output.
 */

import { Container, Loader, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { bashTruncationNote } from "../../../core/messages.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type TruncationResult,
	truncateTail,
} from "../../../core/tools/truncate.ts";
import { remapAnsiToMonochrome, sanitizeChildAnsiSgr, stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { truncateToVisualLines } from "./visual-truncate.ts";

// Preview line limit when not expanded (matches tool execution behavior)
const PREVIEW_LINES = 20;

export class BashExecutionComponent extends Container {
	private command: string;
	private outputLines: string[] = [];
	private rawOutputLines: string[] = [];
	private status: "running" | "complete" | "cancelled" | "error" = "running";
	private exitCode: number | undefined = undefined;
	private loader: Loader;
	private truncationResult?: TruncationResult;
	private fullOutputPath?: string;
	private fullOutputError?: string;
	private expanded = false;
	private contentContainer: Container;
	/** `dim` marks `!!` commands, whose output is excluded from the model context. */
	private readonly colorKey: "dim" | "bashMode";
	private outputPad: number;

	constructor(command: string, ui: TUI, excludeFromContext = false, outputPad = 1) {
		super();
		this.command = command;
		this.colorKey = excludeFromContext ? "dim" : "bashMode";
		this.outputPad = outputPad;
		const borderColor = (str: string) => theme.fg(this.colorKey, str);

		// Add spacer
		this.addChild(new Spacer(1));

		// Top border
		this.addChild(new DynamicBorder(borderColor));

		// Content container (holds dynamic content between borders)
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		this.loader = new Loader(
			ui,
			(spinner) => theme.fg(this.colorKey, spinner),
			(text) => theme.fg("muted", text),
			`Running... (${keyText("app.interrupt")} to cancel)`, // Plain text for loader
		);

		// Bottom border
		this.addChild(new DynamicBorder(borderColor));

		this.updateDisplay();
	}

	/**
	 * Set whether the output is expanded (shows full output) or collapsed (preview only).
	 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	appendOutput(chunk: string): void {
		// Normalize line endings; keep plain text in outputLines for session/LLM context,
		// and retain safe SGR codes in rawOutputLines so monochrome remapping can preserve contrast.
		const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
		const safeSgr = sanitizeChildAnsiSgr(normalized);
		const clean = stripAnsi(safeSgr);

		const newCleanLines = clean.split("\n");
		if (this.outputLines.length > 0 && newCleanLines.length > 0) {
			this.outputLines[this.outputLines.length - 1] += newCleanLines[0];
			this.outputLines.push(...newCleanLines.slice(1));
		} else {
			this.outputLines.push(...newCleanLines);
		}

		const newRawLines = safeSgr.split("\n");
		if (this.rawOutputLines.length > 0 && newRawLines.length > 0) {
			this.rawOutputLines[this.rawOutputLines.length - 1] += newRawLines[0];
			this.rawOutputLines.push(...newRawLines.slice(1));
		} else {
			this.rawOutputLines.push(...newRawLines);
		}

		this.updateDisplay();
	}

	setComplete(
		exitCode: number | undefined,
		cancelled: boolean,
		truncationResult?: TruncationResult,
		fullOutputPath?: string,
		fullOutputError?: string,
	): void {
		this.exitCode = exitCode;
		this.status = cancelled
			? "cancelled"
			: exitCode !== 0 && exitCode !== undefined && exitCode !== null
				? "error"
				: "complete";
		this.truncationResult = truncationResult;
		this.fullOutputPath = fullOutputPath;
		this.fullOutputError = fullOutputError;

		// Stop loader
		this.loader.stop();

		this.updateDisplay();
	}

	private updateDisplay(): void {
		// Apply truncation for LLM context limits (same limits as bash tool)
		const fullOutput = this.outputLines.join("\n");
		const contextTruncation = truncateTail(fullOutput, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		});

		// Count only visible text against the byte limit. A byte offset in styled output
		// could cut through an escape, so render an overlong partial line as plain text.
		let availableLines = fullOutput ? this.rawOutputLines : [];
		if (contextTruncation.truncated) {
			const { content, lastLinePartial, outputLines, totalLines } = contextTruncation;
			availableLines = lastLinePartial
				? content.split("\n")
				: this.rawOutputLines.slice(totalLines - outputLines, totalLines);
		}

		// Apply preview truncation based on expanded state
		const previewLogicalLines = availableLines.slice(-PREVIEW_LINES);
		const hiddenLineCount = availableLines.length - previewLogicalLines.length;

		const styleOutputLine = (line: string): string => {
			const remapped = theme.isMonochromeCanvas ? remapAnsiToMonochrome(line, theme.appearance) : line;
			const mutedFg = theme.getFgAnsi("muted");
			const restored = remapped.replace(/\x1b\[(?:0|39)?m/g, (match) => `${match}${mutedFg}`);
			return `${mutedFg}${restored}${remapped.includes("\x1b") ? "\x1b[0m" : "\x1b[39m"}`;
		};

		// Rebuild content container
		this.contentContainer.clear();

		// Command header
		const header = new Text(theme.fg(this.colorKey, theme.bold(`$ ${this.command}`)), this.outputPad, 0);
		this.contentContainer.addChild(header);

		// Output
		if (availableLines.length > 0) {
			if (this.expanded) {
				// Show all lines
				const displayText = availableLines.map(styleOutputLine).join("\n");
				this.contentContainer.addChild(new Text(`\n${displayText}`, this.outputPad, 0));
			} else {
				// Use shared visual truncation utility with width-aware caching
				const styledOutput = previewLogicalLines.map(styleOutputLine).join("\n");
				const styledInput = `\n${styledOutput}`;
				let cachedWidth: number | undefined;
				let cachedLines: readonly string[] | undefined;
				this.contentContainer.addChild({
					render: (width: number) => {
						if (cachedLines === undefined || cachedWidth !== width) {
							const result = truncateToVisualLines(styledInput, PREVIEW_LINES, width, this.outputPad);
							cachedLines = result.visualLines;
							cachedWidth = width;
						}
						return cachedLines ?? [];
					},
					invalidate: () => {
						cachedWidth = undefined;
						cachedLines = undefined;
					},
				});
			}
		}

		// Loader or status
		if (this.status === "running") {
			this.contentContainer.addChild(this.loader);
		} else {
			const statusParts: string[] = [];

			// Show how many lines are hidden (collapsed preview)
			if (hiddenLineCount > 0) {
				if (this.expanded) {
					statusParts.push(
						`${theme.fg("muted", "(")}${keyHint("app.tools.expand", "to collapse")}${theme.fg("muted", ")")}`,
					);
				} else {
					statusParts.push(
						`${theme.fg("muted", `... ${hiddenLineCount} more lines (`)}${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
					);
				}
			}

			if (this.status === "cancelled") {
				statusParts.push(theme.fg("warning", "(cancelled)"));
			} else if (this.status === "error") {
				statusParts.push(theme.fg("error", `(exit ${this.exitCode})`));
			}

			// Add truncation warning (context truncation, not preview truncation)
			const wasTruncated = this.truncationResult?.truncated || contextTruncation.truncated;
			if (wasTruncated) {
				statusParts.push(
					theme.fg(
						"warning",
						bashTruncationNote({ fullOutputPath: this.fullOutputPath, fullOutputError: this.fullOutputError }),
					),
				);
			}

			if (statusParts.length > 0) {
				this.contentContainer.addChild(new Text(`\n${statusParts.join("\n")}`, this.outputPad, 0));
			}
		}
	}

	/**
	 * Get the raw output for creating BashExecutionMessage.
	 */
	getOutput(): string {
		return this.outputLines.join("\n");
	}

	/**
	 * Get the command that was executed.
	 */
	getCommand(): string {
		return this.command;
	}
}
