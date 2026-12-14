/**
 * RPC Extension UI Example (TUI)
 *
 * A lightweight TUI chat client that spawns the agent in RPC mode.
 * Demonstrates how to build a custom UI on top of the RPC protocol,
 * including handling extension UI requests (select, confirm, input, editor).
 *
 * Usage: node examples/rpc-extension-ui.ts
 *
 * Slash commands:
 *   /select  - demo select dialog
 *   /confirm - demo confirm dialog
 *   /input   - demo input dialog
 *   /editor  - demo editor dialog
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { getSelectListTheme, SettingsManager, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Input,
	matchesKey,
	ProcessTerminal,
	SelectList,
	stripTerminalSequences,
	type TUI,
	TuiMainScreen,
	truncateToWidth,
} from "@earendil-works/pi-tui";

const __dirname = dirname(fileURLToPath(import.meta.url));

// This in-tree client shares the CLI's theme implementation. Load the built modules at runtime.
const { InteractiveThemeController } = (await import(
	import.meta.resolve("../dist/modes/interactive/theme/theme-controller.js")
)) as typeof import("../src/modes/interactive/theme/theme-controller.ts");
const { theme, stopThemeWatcher } = (await import(
	import.meta.resolve("../dist/modes/interactive/theme/theme.js")
)) as typeof import("../src/modes/interactive/theme/theme.ts");

function singleLine(text: string): string {
	return stripTerminalSequences(text).replace(/\p{Cc}/gu, " ");
}

function heading(text: string, fg: ThemeColor = "accent"): string {
	return theme.style(singleLine(text), { fg, bold: true });
}

// ============================================================================
// Extension UI request type (subset of rpc-types.ts)
// ============================================================================

interface ExtensionUIRequest {
	type: "extension_ui_request";
	id: string;
	method: string;
	title?: string;
	options?: string[];
	message?: string;
	placeholder?: string;
	prefill?: string;
	notifyType?: "info" | "warning" | "error";
	statusKey?: string;
	statusText?: string;
	widgetKey?: string;
	widgetLines?: string[];
	text?: string;
}

// ============================================================================
// Store plain text and apply the current theme each time the log is rendered.
// ============================================================================

class OutputLog implements Component {
	private lines: { text: string; label?: string; fg: ThemeColor }[] = [];

	append(text: string, label?: string, fg: ThemeColor = "text"): void {
		this.lines.push({ text, label, fg });
		if (this.lines.length > 1000) this.lines.shift();
	}

	notify(text: string, fg: ThemeColor = "accent"): void {
		this.append(text, "Notification:", fg);
	}

	appendRaw(text: string): void {
		const last = this.lines.at(-1);
		if (last) last.text += text;
		else this.append(text);
	}

	invalidate(): void {}

	render(width: number): string[] {
		return this.lines.map(({ text, label, fg }) => {
			const prefix = label ? heading(label, fg) + (text ? " " : "") : "";
			return truncateToWidth(prefix + theme.fg(label ? "text" : fg, singleLine(text)), width);
		});
	}
}

// ============================================================================
// Loading indicator: "Agent: Working." -> ".." -> "..." -> "."
// ============================================================================

class LoadingIndicator implements Component {
	private dots = 1;
	private intervalId: NodeJS.Timeout | null = null;
	private tui: TUI | null = null;

	start(tui: TUI): void {
		this.tui = tui;
		this.dots = 1;
		this.intervalId = setInterval(() => {
			this.dots = (this.dots % 3) + 1;
			this.tui?.requestRender();
		}, 400);
	}

	stop(): void {
		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const message = theme.fg("muted", `Working${".".repeat(this.dots)}`);
		return [truncateToWidth(`${heading("Agent:")} ${message}`, width)];
	}
}

// ============================================================================
// Prompt input: label + single-line input
// ============================================================================

class PromptInput implements Component {
	readonly input: Input;

	constructor() {
		this.input = new Input();
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): string[] {
		return [truncateToWidth(heading("You:", "text"), width), ...this.input.render(width)];
	}
}

// ============================================================================
// Dialog components: replace the prompt input during interactive requests
// ============================================================================

class SelectDialog implements Component {
	private list: SelectList;
	private title: string;
	onSelect?: (value: string) => void;
	onCancel?: () => void;

	constructor(title: string, options: string[]) {
		this.title = title;
		const items = options.map((o) => ({ value: o, label: singleLine(o) }));
		this.list = new SelectList(items, Math.min(items.length, 8), getSelectListTheme());
		this.list.onSelect = (item) => this.onSelect?.(item.value);
		this.list.onCancel = () => this.onCancel?.();
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}

	invalidate(): void {
		this.list.invalidate();
	}

	render(width: number): string[] {
		return [
			truncateToWidth(heading(this.title), width),
			...this.list.render(width),
			truncateToWidth(theme.fg("muted", "Up/Down, Enter to select, Esc to cancel"), width),
		];
	}
}

class InputDialog implements Component {
	private dialogInput: Input;
	private title: string;

	constructor(title: string, prefill?: string) {
		this.title = title;
		this.dialogInput = new Input();
		if (prefill) this.dialogInput.setValue(singleLine(prefill));
	}

	set onSubmit(fn: ((value: string) => void) | undefined) {
		this.dialogInput.onSubmit = fn;
	}

	set onEscape(fn: (() => void) | undefined) {
		this.dialogInput.onEscape = fn;
	}

	get inputComponent(): Input {
		return this.dialogInput;
	}

	invalidate(): void {
		this.dialogInput.invalidate();
	}

	render(width: number): string[] {
		return [
			truncateToWidth(heading(this.title), width),
			...this.dialogInput.render(width),
			truncateToWidth(theme.fg("muted", "Enter to submit, Esc to cancel"), width),
		];
	}
}

// ============================================================================
// Main
// ============================================================================

async function main() {
	const extensionPath = join(__dirname, "extensions/rpc-demo.ts");
	const cliPath = join(__dirname, "../dist/bundle/cli.js");

	const agent = spawn(
		process.execPath,
		[cliPath, "--mode", "rpc", "--no-session", "--no-extensions", "--extension", extensionPath],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);

	// -- TUI setup --

	const terminal = new ProcessTerminal();
	const tui: TUI = new TuiMainScreen(terminal);

	const outputLog = new OutputLog();
	const settings = SettingsManager.create(process.cwd());
	const themes = new InteractiveThemeController(tui, {
		getSettingsManager: () => settings,
		showError: (message) => outputLog.notify(message, "error"),
		onChanged: () => tui.requestRender(true),
	});
	const loadingIndicator = new LoadingIndicator();
	const promptInput = new PromptInput();

	const root = new Container();
	root.addChild(outputLog);
	root.addChild(promptInput);

	tui.addChild(root);
	tui.setFocus(promptInput.input);

	// -- Agent communication --

	function send(obj: Record<string, unknown>): void {
		agent.stdin!.write(`${JSON.stringify(obj)}\n`);
	}

	let isStreaming = false;
	let hasTextOutput = false;

	function exit(code = 0): never {
		loadingIndicator.stop();
		themes.dispose();
		stopThemeWatcher();
		tui.stop();
		if (agent.exitCode === null) agent.kill("SIGTERM");
		if (code !== 0) console.error("RPC client stopped. Check the local build and CLI configuration.");
		process.exit(code);
	}

	// -- Bottom area management --
	// The bottom of the screen is either the prompt input or a dialog.
	// These helpers swap between them.

	let activeDialog: Component | null = null;

	function setBottomComponent(component: Component): void {
		root.clear();
		root.addChild(outputLog);
		if (isStreaming) root.addChild(loadingIndicator);
		root.addChild(component);
		tui.setFocus(component);
		tui.requestRender();
	}

	function showPrompt(): void {
		activeDialog = null;
		setBottomComponent(promptInput);
		tui.setFocus(promptInput.input);
	}

	function showDialog(dialog: Component): void {
		activeDialog = dialog;
		setBottomComponent(dialog);
	}

	function showLoading(): void {
		if (!isStreaming) {
			isStreaming = true;
			hasTextOutput = false;
			root.clear();
			root.addChild(outputLog);
			root.addChild(loadingIndicator);
			root.addChild(activeDialog ?? promptInput);
			if (!activeDialog) tui.setFocus(promptInput.input);
			loadingIndicator.start(tui);
			tui.requestRender();
		}
	}

	function hideLoading(): void {
		loadingIndicator.stop();
		root.clear();
		root.addChild(outputLog);
		root.addChild(activeDialog ?? promptInput);
		if (!activeDialog) tui.setFocus(promptInput.input);
		tui.requestRender();
	}

	// -- Extension UI dialog handling --

	function showSelectDialog(title: string, options: string[], onDone: (value: string | undefined) => void): void {
		const dialog = new SelectDialog(title, options);
		dialog.onSelect = (value) => {
			showPrompt();
			onDone(value);
		};
		dialog.onCancel = () => {
			showPrompt();
			onDone(undefined);
		};
		showDialog(dialog);
	}

	function showInputDialog(title: string, prefill?: string, onDone?: (value: string | undefined) => void): void {
		const dialog = new InputDialog(title, prefill);
		dialog.onSubmit = (value) => {
			showPrompt();
			onDone?.(value.trim() || undefined);
		};
		dialog.onEscape = () => {
			showPrompt();
			onDone?.(undefined);
		};
		showDialog(dialog);
		tui.setFocus(dialog.inputComponent);
	}

	function handleExtensionUI(req: ExtensionUIRequest): void {
		const { id, method } = req;

		switch (method) {
			// Dialog methods: replace prompt with interactive component
			case "select": {
				showSelectDialog(req.title ?? "Select", req.options ?? [], (value) => {
					if (value !== undefined) {
						send({ type: "extension_ui_response", id, value });
					} else {
						send({ type: "extension_ui_response", id, cancelled: true });
					}
				});
				break;
			}

			case "confirm": {
				const title = req.message ? `${req.title}: ${req.message}` : (req.title ?? "Confirm");
				showSelectDialog(title, ["Yes", "No"], (value) => {
					send({ type: "extension_ui_response", id, confirmed: value === "Yes" });
				});
				break;
			}

			case "input": {
				const title = req.placeholder ? `${req.title} (${req.placeholder})` : (req.title ?? "Input");
				showInputDialog(title, undefined, (value) => {
					if (value !== undefined) {
						send({ type: "extension_ui_response", id, value });
					} else {
						send({ type: "extension_ui_response", id, cancelled: true });
					}
				});
				break;
			}

			case "editor": {
				const prefill = req.prefill?.replace(/\n/g, " ");
				showInputDialog(req.title ?? "Editor", prefill, (value) => {
					if (value !== undefined) {
						send({ type: "extension_ui_response", id, value });
					} else {
						send({ type: "extension_ui_response", id, cancelled: true });
					}
				});
				break;
			}

			// Fire-and-forget methods: display as notification
			case "notify": {
				outputLog.notify(
					req.message ?? "",
					req.notifyType === "error" || req.notifyType === "warning" ? req.notifyType : "accent",
				);
				tui.requestRender();
				break;
			}

			case "setStatus":
				outputLog.notify(`[status: ${req.statusKey}] ${req.statusText ?? "(cleared)"}`);
				tui.requestRender();
				break;

			case "setWidget": {
				const lines = req.widgetLines;
				if (lines && lines.length > 0) {
					outputLog.notify(`[widget: ${req.widgetKey}]`);
					for (const wl of lines) {
						outputLog.append(`  ${wl}`, undefined, "muted");
					}
					tui.requestRender();
				}
				break;
			}

			case "set_editor_text":
				promptInput.input.setValue(singleLine(req.text ?? ""));
				tui.requestRender();
				break;
		}
	}

	// -- Slash commands (local, not sent to agent) --

	function handleSlashCommand(cmd: string): boolean {
		switch (cmd) {
			case "/select":
				showSelectDialog("Pick a color", ["Red", "Green", "Blue", "Yellow"], (value) => {
					if (value) {
						outputLog.notify(`You picked: ${value}`);
					} else {
						outputLog.notify(`Selection cancelled`);
					}
					tui.requestRender();
				});
				return true;

			case "/confirm":
				showSelectDialog("Are you sure?", ["Yes", "No"], (value) => {
					const confirmed = value === "Yes";
					outputLog.notify(`Confirmed: ${confirmed}`);
					tui.requestRender();
				});
				return true;

			case "/input":
				showInputDialog("Enter your name", undefined, (value) => {
					if (value) {
						outputLog.notify(`You entered: ${value}`);
					} else {
						outputLog.notify(`Input cancelled`);
					}
					tui.requestRender();
				});
				return true;

			case "/editor":
				showInputDialog("Edit text", "Hello, world!", (value) => {
					if (value) {
						outputLog.notify(`Submitted: ${value}`);
					} else {
						outputLog.notify(`Editor cancelled`);
					}
					tui.requestRender();
				});
				return true;

			default:
				return false;
		}
	}

	// -- Process agent stdout --

	function handleAgentLine(line: string): void {
		let data: Record<string, unknown>;
		try {
			data = JSON.parse(line);
		} catch {
			return;
		}

		if (data.type === "response" && !data.success) {
			outputLog.append(`${data.command}: ${data.error}`, "[error]", "error");
			tui.requestRender();
			return;
		}

		if (data.type === "agent_start") {
			showLoading();
			return;
		}

		if (data.type === "extension_ui_request") {
			handleExtensionUI(data as unknown as ExtensionUIRequest);
			return;
		}

		if (data.type === "message_update") {
			const evt = data.assistantMessageEvent as Record<string, unknown> | undefined;
			if (evt?.type === "text_delta") {
				if (!hasTextOutput) {
					hasTextOutput = true;
					outputLog.append("");
					outputLog.append("", "Agent:", "accent");
				}
				const delta = evt.delta as string;
				const parts = delta.split("\n");
				for (let i = 0; i < parts.length; i++) {
					if (i > 0) outputLog.append("");
					if (parts[i]) outputLog.appendRaw(parts[i]);
				}
				tui.requestRender();
			}
			return;
		}

		if (data.type === "tool_execution_start") {
			outputLog.append(`[tool: ${data.toolName}]`, undefined, "muted");
			tui.requestRender();
			return;
		}

		if (data.type === "tool_execution_end") {
			outputLog.append(
				`[tool: ${data.toolName} ${data.isError ? "failed" : "completed"}]`,
				undefined,
				data.isError ? "error" : "muted",
			);
			tui.requestRender();
			return;
		}

		if (data.type === "agent_settled") {
			isStreaming = false;
			hideLoading();
			outputLog.append("");
			tui.requestRender();
			return;
		}
	}

	const stdoutDecoder = new StringDecoder("utf8");
	let stdoutBuffer = "";

	agent.stdout!.on("data", (chunk: Buffer) => {
		const text = stdoutDecoder.write(chunk);
		// Only the new text is scanned, so a long line arriving in many chunks is not rescanned per chunk.
		let start = 0;
		for (let newlineIndex = text.indexOf("\n"); newlineIndex !== -1; newlineIndex = text.indexOf("\n", start)) {
			const line = stdoutBuffer + text.slice(start, newlineIndex);
			stdoutBuffer = "";
			start = newlineIndex + 1;
			handleAgentLine(line.endsWith("\r") ? line.slice(0, -1) : line);
		}
		stdoutBuffer += text.slice(start);
	});

	agent.stdout!.on("end", () => {
		stdoutBuffer += stdoutDecoder.end();
		if (stdoutBuffer.length > 0) {
			handleAgentLine(stdoutBuffer.endsWith("\r") ? stdoutBuffer.slice(0, -1) : stdoutBuffer);
		}
	});

	// -- User input --

	promptInput.input.onSubmit = (value) => {
		const trimmed = value.trim();
		if (!trimmed) return;

		promptInput.input.setValue("");

		outputLog.append(trimmed, "You:");
		if (!handleSlashCommand(trimmed)) send({ type: "prompt", message: trimmed });
		tui.requestRender();
	};

	// Catch quit before the focused input or dialog receives it.
	tui.addInputListener((data) => {
		if (matchesKey(data, "ctrl+d") || matchesKey(data, "ctrl+c")) exit();
		return undefined;
	});

	promptInput.input.onEscape = () => {
		if (isStreaming) {
			send({ type: "abort" });
			outputLog.append("[aborted]", undefined, "warning");
			tui.requestRender();
		} else {
			exit();
		}
	};

	// -- Agent exit --

	agent.on("error", () => exit(1));
	agent.stdin.on("error", () => exit(1));
	agent.on("exit", (code) => exit(code ?? 1));
	process.once("SIGTERM", () => exit());
	process.once("SIGINT", () => exit());

	// -- Start --

	outputLog.append("", "RPC chat");
	outputLog.append("Type a message and press Enter. Esc to abort or exit. Ctrl+D to quit.", undefined, "muted");
	outputLog.append("Local commands: /select /confirm /input /editor", undefined, "muted");
	outputLog.append("");

	tui.start();
	themes.applyFromSettings();
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
