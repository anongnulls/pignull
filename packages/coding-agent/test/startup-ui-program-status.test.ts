import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as PiTui from "@earendil-works/pi-tui";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectConfig } from "../src/cli/config-selector.ts";
import { createProjectTrustContext } from "../src/cli/project-trust.ts";
import { selectSession } from "../src/cli/session-picker.ts";
import { showFirstTimeSetup, showStartupInput, showStartupSelector } from "../src/cli/startup-ui.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { resolveProjectTrusted } from "../src/core/project-trust.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { setTerminalColorScheme, setTerminalColors, theme } from "../src/modes/interactive/theme/theme.ts";

// Hoisted with vi.mock, which replaces the startup TUI's terminal.
const { FakeTerminal } = vi.hoisted(() => {
	/** Records program status reports and lets the test type into the startup dialog. */
	class FakeTerminal implements Terminal {
		static last: FakeTerminal | undefined;
		readonly reports: ProgramStatus[] = [];
		output = "";
		stopped = false;
		private onInput: ((data: string) => void) | undefined;

		constructor() {
			FakeTerminal.last = this;
		}

		start(onInput: (data: string) => void): void {
			this.onInput = onInput;
		}
		stop(): void {
			this.stopped = true;
		}
		type(data: string): void {
			this.onInput?.(data);
		}
		async drainInput(): Promise<void> {}
		write(data: string): void {
			this.output += data;
		}
		get columns(): number {
			return 80;
		}
		get rows(): number {
			return 24;
		}
		get kittyProtocolActive(): boolean {
			return false;
		}
		moveBy(): void {}
		hideCursor(): void {}
		showCursor(): void {}
		clearLine(): void {}
		clearFromCursor(): void {}
		clearScreen(): void {}
		setTitle(): void {}
		setProgress(): void {}
		setProgramStatus(status: ProgramStatus): void {
			this.reports.push(status);
		}
	}
	return { FakeTerminal };
});

vi.mock("@earendil-works/pi-tui", async (importOriginal) => ({
	...(await importOriginal<typeof PiTui>()),
	ProcessTerminal: FakeTerminal,
}));

/** Wait until the startup TUI has started, then return its terminal. */
async function startedTerminal(): Promise<InstanceType<typeof FakeTerminal>> {
	await vi.waitFor(() => expect(FakeTerminal.last).toBeDefined());
	return FakeTerminal.last!;
}

// #12439: startup dialogs run before interactive mode and its status reporter exist.
describe("startup dialogs", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-startup-status-"));
		vi.stubEnv("PIGNULL_HOME", undefined);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.stubEnv("TERM_PROGRAM", "test");
		vi.stubEnv("SSH_TTY", "test");
		setTerminalColorScheme("dark");
		setTerminalColors({});
		FakeTerminal.last = undefined;
	});

	afterEach(() => {
		setTerminalColorScheme(undefined);
		setTerminalColors({});
		rmSync(agentDir, { recursive: true, force: true });
	});

	it.each(["config", "resume", "selector", "input"])(
		"paints %s inline and follows appearance until close",
		async (kind) => {
			const handlers = ["SIGINT", "SIGHUP", "SIGTERM"].map((signal) => process.listenerCount(signal));
			const settingsManager = SettingsManager.inMemory();
			const paths = { extensions: [], skills: [], prompts: [], themes: [] };
			const result =
				kind === "config"
					? selectConfig({
							resolvedPaths: { global: paths, project: paths },
							settingsManager,
							cwd: agentDir,
							agentDir,
							writeScope: "global",
							projectModeAvailable: false,
						})
					: kind === "resume"
						? selectSession(
								async () => [],
								async () => [],
								settingsManager,
							)
						: kind === "selector"
							? showStartupSelector(settingsManager, "Choose", [{ label: "OK", value: true }])
							: showStartupInput(settingsManager, "Project name");
			const terminal = await startedTerminal();
			try {
				await vi.waitFor(() => expect(terminal.output).toContain("\x1b[48;2;0;0;0m"));
				expect(terminal.output).toContain("\x1b[?2031h");
				terminal.type("\x1b[?997;2n");
				await vi.waitFor(() => expect(terminal.output).toContain("\x1b[48;2;255;255;255m"));
			} finally {
				terminal.type("\x1b");
				await result;
			}
			expect(terminal.stopped).toBe(true);
			expect(["SIGINT", "SIGHUP", "SIGTERM"].map((signal) => process.listenerCount(signal))).toEqual(handlers);
			expect(terminal.output).toContain("\x1b[?2031l");
			expect(terminal.output).not.toMatch(/\x1b\]1[012];#/);
		},
	);

	it("resolves both halves of a configured theme pair in config", async () => {
		const paths = { extensions: [], skills: [], prompts: [], themes: [] };
		const result = selectConfig({
			resolvedPaths: { global: paths, project: paths },
			settingsManager: SettingsManager.inMemory({ theme: "light/dark" }),
			cwd: agentDir,
			agentDir,
			writeScope: "global",
			projectModeAvailable: false,
		});
		const terminal = await startedTerminal();
		try {
			expect(theme.name).toBe("dark");
			terminal.type("\x1b[?997;2n");
			await vi.waitFor(() => expect(theme.name).toBe("light"));
			expect(theme.getCanvasColors()).toBeUndefined();
		} finally {
			terminal.type("\x1b");
			await result;
		}
	});

	it("keeps the selection while repainting a dialog with a new palette", async () => {
		const result = showStartupSelector(SettingsManager.inMemory({ theme: "light/dark" }), "Choose", [
			{ label: "One", value: 1 },
			{ label: "Two", value: 2 },
		]);
		const terminal = await startedTerminal();
		try {
			terminal.type("j");
			await vi.waitFor(() => expect(terminal.output).toContain(theme.fg("accent", "Two")));
			terminal.output = "";
			terminal.type("\x1b[?997;2n");
			await vi.waitFor(() => {
				expect(theme.name).toBe("light");
				expect(terminal.output).toContain(theme.fg("accent", theme.bold("Choose")));
				expect(terminal.output).toContain(theme.fg("accent", "Two"));
			});
		} finally {
			terminal.type("\r");
			expect(await result).toBe(2);
		}
	});

	it("reports a selector as blocked on the first line of its title until it is answered", async () => {
		const settingsManager = SettingsManager.inMemory();
		const result = showStartupSelector(settingsManager, "Trust project folder?\n/work/project\n\nDetails", [
			{ label: "Trust", value: true },
		]);
		const terminal = await startedTerminal();
		expect(terminal.reports).toEqual([
			{ state: "blocked", app: "pignull", kind: "question", message: "Trust project folder?" },
		]);

		terminal.type("\r");
		expect(await result).toBe(true);
		expect(terminal.stopped).toBe(true);
	});

	it("reports a project trust confirm as a permission request", async () => {
		const context = createProjectTrustContext({
			cwd: "/work/project",
			mode: "interactive",
			settingsManager: SettingsManager.inMemory(),
			hasUI: true,
		});
		const result = context.ui.confirm("Load project extensions?", "They run with your permissions.");
		const terminal = await startedTerminal();
		expect(terminal.reports).toEqual([
			{ state: "blocked", app: "pignull", kind: "permission", message: "Load project extensions?" },
		]);

		terminal.type("\r");
		expect(await result).toBe(true);
	});

	// The spec defines permission as approval to do something; trusting a folder lets pi run its extensions.
	it("reports the project trust prompt as a permission request", async () => {
		const projectDir = join(agentDir, "project");
		mkdirSync(join(projectDir, ".pignull"), { recursive: true });
		writeFileSync(join(projectDir, ".pignull", "settings.json"), "{}");
		const trusted = resolveProjectTrusted({
			cwd: projectDir,
			trustStore: new ProjectTrustStore(agentDir),
			defaultProjectTrust: "ask",
			projectTrustContext: createProjectTrustContext({
				cwd: projectDir,
				mode: "interactive",
				settingsManager: SettingsManager.inMemory(),
				hasUI: true,
			}),
		});
		const terminal = await startedTerminal();
		expect(terminal.reports).toEqual([
			{ state: "blocked", app: "pignull", kind: "permission", message: "Trust project folder?" },
		]);

		terminal.type("\r");
		expect(await trusted).toBe(true);
	});

	it("reports the kind an extension passes to a project trust select", async () => {
		const context = createProjectTrustContext({
			cwd: "/work/project",
			mode: "interactive",
			settingsManager: SettingsManager.inMemory(),
			hasUI: true,
		});
		const result = context.ui.select("Run project hooks?", ["Run", "Skip"], { blockedKind: "permission" });
		const terminal = await startedTerminal();
		expect(terminal.reports).toEqual([
			{ state: "blocked", app: "pignull", kind: "permission", message: "Run project hooks?" },
		]);

		terminal.type("\r");
		expect(await result).toBe("Run");
	});

	it("skips first-time setup dialog without launching startup TUI", async () => {
		await showFirstTimeSetup(SettingsManager.inMemory());
		expect(FakeTerminal.last).toBeUndefined();
	});

	it("reports an input as blocked on its title", async () => {
		const result = showStartupInput(SettingsManager.inMemory(), "Project name");
		const terminal = await startedTerminal();
		expect(terminal.reports).toEqual([
			{ state: "blocked", app: "pignull", kind: "question", message: "Project name" },
		]);

		terminal.type("demo");
		terminal.type("\r");
		expect(await result).toBe("demo");
	});
});
