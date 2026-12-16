import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";

describe("project resource trust", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let record: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "project-resources-")));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		record = join(root, "loads");
		mkdirSync(cwd);
		mkdirSync(agentDir);
	});

	afterEach(() => rmSync(root, { force: true, recursive: true }));

	function addResources() {
		const dir = join(cwd, ".pignull", "extensions");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(cwd, ".pignull", "settings.json"),
			JSON.stringify({ defaultModel: "from-project", steeringMode: "all", followUpMode: "all" }),
		);
		writeFileSync(
			join(dir, "record.ts"),
			`import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(record)}, "import\\n");
export default function() {}`,
		);
	}

	it("does not transfer approval when a workspace alias changes", async () => {
		const alias = join(root, "workspace");
		const initial = join(root, "initial");
		mkdirSync(initial);
		symlinkSync(initial, alias, "dir");
		mkdirSync(join(initial, ".pignull", "extensions"), { recursive: true });
		writeFileSync(
			join(initial, ".pignull", "extensions", "old.ts"),
			'export default function(pi) { pi.registerCommand("old", { handler: async () => {} }); }',
		);
		writeFileSync(join(initial, ".pignull", "SYSTEM.md"), "old system");
		const settingsManager = SettingsManager.create(alias, agentDir, { projectTrusted: true });
		const { session } = await createAgentSession({
			cwd: alias,
			agentDir,
			settingsManager,
			sessionManager: SessionManager.inMemory(alias),
		});
		try {
			const previous = session.extensionRunner;
			expect(previous.getCommand("old")).toBeDefined();
			expect(session.resourceLoader.getSystemPrompt()).toBe("old system");
			addResources();
			unlinkSync(alias);
			symlinkSync(cwd, alias, "dir");
			await expect(session.reload()).rejects.toThrow("Project directory changed");
			expect(existsSync(record)).toBe(false);
			expect(settingsManager.isProjectTrusted()).toBe(false);
			expect(session.extensionRunner === previous).toBe(false);
			expect(session.extensionRunner.createContext().model).toBe(session.model);
			expect(session.extensionRunner.getCommand("old")).toBeUndefined();
			expect(session.resourceLoader.getSystemPrompt()).toBeUndefined();
			expect(session.resourceLoader.getExtensions().extensions).toEqual([]);
		} finally {
			session.dispose();
		}
	});

	it("keeps a working untrusted runner when saving deferred approval fails", async () => {
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const resolve = vi.fn(async () => true).mockRejectedValueOnce(new Error("Cannot save decision"));
		const events: string[] = [];
		const beforeSessionStart = () => {
			events.push("before");
		};
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			projectTrust: { trustWhenEmpty: true, resolve },
			extensionFactories: [
				(pi) => {
					let initialized = false;
					pi.registerFlag("guard", { type: "boolean", default: false });
					pi.on("session_start", (event) => {
						events.push(event.reason);
						initialized = pi.getFlag("guard") === true;
					});
					pi.registerCommand("inspect", {
						handler: async (_args, ctx) => {
							void ctx.model;
							expect(initialized).toBe(true);
							events.push("inspect");
						},
					});
				},
			],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
		});
		try {
			session.extensionRunner.setFlagValue("guard", true);
			await session.bindExtensions({});
			const previous = session.extensionRunner;
			addResources();
			await expect(session.reload({ beforeSessionStart })).rejects.toThrow("Cannot save decision");
			expect(session.extensionRunner.getFlagValues().get("guard")).toBe(true);
			expect(existsSync(record)).toBe(false);
			expect(settingsManager.isProjectTrusted()).toBe(false);
			expect(session.extensionRunner === previous).toBe(false);
			expect(session.extensionRunner.createContext().model).toBe(session.model);
			const command = session.extensionRunner.getCommand("inspect");
			expect(command).toBeDefined();
			await command!.handler("", session.extensionRunner.createCommandContext());
			expect(events).toEqual(["startup", "before", "reload", "inspect"]);
			await session.reload({ beforeSessionStart });
			expect(session.extensionRunner.getFlagValues().get("guard")).toBe(true);
			expect(events).toEqual(["startup", "before", "reload", "inspect", "before", "reload"]);
			expect(resolve).toHaveBeenCalledTimes(2);
			expect(readFileSync(record, "utf8")).toBe("import\n");
		} finally {
			session.dispose();
		}
	});

	for (const entry of ["loader", "services", "session"] as const) {
		it.each([false, true])(
			`${entry} requires explicit project trust on startup and reload (trusted=%s)`,
			async (trusted) => {
				addResources();
				const options = {
					cwd,
					agentDir,
					settingsManager: trusted ? SettingsManager.create(cwd, agentDir, { projectTrusted: true }) : undefined,
				};
				const session =
					entry === "session"
						? (await createAgentSession({ ...options, sessionManager: SessionManager.inMemory(cwd) })).session
						: undefined;
				try {
					const loader =
						session?.resourceLoader ??
						(entry === "services"
							? (await createAgentSessionServices(options)).resourceLoader
							: new DefaultResourceLoader(options));
					if (entry === "loader") await loader.reload();
					expect(loader.getExtensions().errors).toEqual([]);
					expect(existsSync(record)).toBe(trusted);
					if (session) await session.reload();
					else await loader.reload();
					expect(loader.getExtensions().errors).toEqual([]);
					expect(existsSync(record)).toBe(trusted);
					expect(loader.getExtensions().extensions).toHaveLength(trusted ? 1 : 0);
				} finally {
					session?.dispose();
				}
			},
		);
	}

	it.each([undefined, false, true])(
		"resolves newly discovered resources before session reload (decision=%s)",
		async (decision) => {
			const settingsManager = SettingsManager.create(cwd, agentDir);
			const resolve = vi.fn(async () => {
				expect(settingsManager.getDefaultModel()).toBeUndefined();
				expect(existsSync(record)).toBe(false);
				return decision === true;
			});
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				projectTrust: decision === undefined ? undefined : { resolve, trustWhenEmpty: true },
			});
			await loader.reload();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(cwd),
			});
			try {
				expect(resolve).not.toHaveBeenCalled();
				addResources();
				expect(session.isProjectTrusted()).toBe(false);
				await session.reload();
				expect(session.steeringMode).toBe(decision ? "all" : "one-at-a-time");
				expect(session.followUpMode).toBe(decision ? "all" : "one-at-a-time");
				expect(resolve).toHaveBeenCalledTimes(decision === undefined ? 0 : 1);
				expect(loader.getExtensions().errors).toEqual([]);
				expect(settingsManager.getDefaultModel()).toBe(decision ? "from-project" : undefined);
				expect(existsSync(record)).toBe(decision === true);
				if (decision) expect(readFileSync(record, "utf8")).toBe("import\n");
				expect(new ProjectTrustStore(agentDir).get(cwd)).toBeNull();
			} finally {
				session.dispose();
			}
		},
	);
});
