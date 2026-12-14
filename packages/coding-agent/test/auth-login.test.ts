import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryModelsStore, type Model, type Provider } from "@earendil-works/pi-ai";
import { resolveIsolatedMacOsKeychainPaths } from "@earendil-works/pi-ai/isolation";
import { describe, expect, test, vi } from "vitest";
import { type AuthLoginOptions, runAuthLogin } from "../src/cli/auth-login.ts";
import type { LoginTerminal } from "../src/cli/auth-terminal.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { CredentialSynchronizationError, ModelRuntime } from "../src/core/model-runtime.ts";

const PROVIDER_ID = "login-test";

interface ScriptedTerminal extends LoginTerminal {
	lines: string[];
	errors: string[];
	questions: string[];
	opened: string[];
}

/** Answers prompts in order; `secret` and `question` share one answer queue. */
function scriptedTerminal(answers: string[], interactive = true): ScriptedTerminal {
	const lines: string[] = [];
	const errors: string[] = [];
	const questions: string[] = [];
	const opened: string[] = [];
	const answer = async (message: string, signal: AbortSignal) => {
		questions.push(message);
		if (signal.aborted) throw new Error("Login cancelled");
		const next = answers.shift();
		if (next === undefined) throw new Error(`Unexpected prompt: ${message}`);
		return next;
	};
	return {
		interactive,
		lines,
		errors,
		questions,
		opened,
		write: (line) => lines.push(line),
		error: (line) => errors.push(line),
		question: answer,
		secret: answer,
		openUrl: (url) => opened.push(url),
	};
}

function testModel(providerId: string): Model<"openai-completions"> {
	return {
		id: "test-model",
		name: "test-model",
		api: "openai-completions",
		provider: providerId,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function testProvider(auth: Provider["auth"], providerId: string): Provider {
	const unused = () => {
		throw new Error("unused");
	};
	return {
		id: providerId,
		name: "Login Test",
		auth,
		getModels: () => [testModel(providerId)],
		stream: unused,
		streamSimple: unused,
	};
}

const bothMethods: Provider["auth"] = {
	oauth: {
		name: "Login Test account",
		login: async (interaction) => {
			const method = await interaction.prompt({
				type: "select",
				message: "Sign in to Login Test:",
				options: [
					{ id: "browser", label: "Sign in with browser" },
					{ id: "device", label: "Sign in with device code" },
				],
			});
			if (method === "device") {
				interaction.notify({
					type: "device_code",
					userCode: "ABCD-1234",
					verificationUri: "https://example.test/device",
				});
				return { type: "oauth", access: "access-device", refresh: "refresh", expires: Date.now() + 3_600_000 };
			}
			interaction.notify({
				type: "auth_url",
				url: "https://example.test/authorize",
				instructions: "Finish in the browser",
			});
			const code = await interaction.prompt({ type: "manual_code", message: "Paste the code" });
			return { type: "oauth", access: `access-${code}`, refresh: "refresh", expires: Date.now() + 3_600_000 };
		},
		refresh: async (credential) => credential,
		toAuth: async (credential) => ({ apiKey: credential.access }),
	},
	apiKey: {
		name: "Login Test API key",
		login: async (interaction) => ({
			type: "api_key",
			key: await interaction.prompt({ type: "secret", message: "Enter Login Test API key" }),
		}),
		resolve: async () => undefined,
	},
};

async function setup(auth: Provider["auth"], providerId = PROVIDER_ID) {
	const credentials = AuthStorage.inMemory();
	const modelRuntime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(testProvider(auth, providerId));
	return { credentials, modelRuntime };
}

function run(
	args: string[],
	modelRuntime: ModelRuntime,
	terminal: LoginTerminal,
	signal = new AbortController().signal,
	agentDir = "/nonexistent-agent-dir",
	extra?: Partial<Pick<AuthLoginOptions, "runClaudeAuth" | "env">>,
) {
	return runAuthLogin(args, {
		modelRuntime,
		terminal,
		agentDir,
		cwd: "/nonexistent-cwd",
		getDeviceId: () => "device",
		signal,
		...extra,
	});
}

describe("pignull auth login", () => {
	const usage = "Usage: pignull auth login <provider> [--api-key] [--no-browser]";

	test("requires exactly one provider and known options", async () => {
		const { modelRuntime } = await setup(bothMethods);
		for (const args of [[], ["--api-key"], ["--provider", PROVIDER_ID], [PROVIDER_ID, "extra"]]) {
			const terminal = scriptedTerminal([]);
			expect(await run(args, modelRuntime, terminal)).toBe(1);
			expect(terminal.errors).toEqual([usage]);
		}
	});

	test("rejects --no-browser with --api-key", async () => {
		const { modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal([]);
		expect(await run([PROVIDER_ID, "--api-key", "--no-browser"], modelRuntime, terminal)).toBe(1);
		expect(terminal.errors).toEqual(["--no-browser only applies to account sign-in; omit it with --api-key."]);
	});

	test("rejects an unknown provider and lists the providers with a login flow", async () => {
		const { modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal([]);
		expect(await run(["nope"], modelRuntime, terminal)).toBe(1);
		expect(terminal.errors[0]).toBe('Unknown provider "nope".');
		expect(terminal.errors[1]).toContain(PROVIDER_ID);
	});

	test("requires an interactive terminal after checking the arguments", async () => {
		const { modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal([], false);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(1);
		expect(terminal.errors).toEqual([
			'"pignull auth login <provider> [--api-key] [--no-browser]" requires an interactive terminal',
		]);
	});

	test("signs in with an account in the browser without asking for a method", async () => {
		const { credentials, modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal(["the-code"]);
		// Matches the provider name as well as the id.
		expect(await run(["login test"], modelRuntime, terminal)).toBe(0);
		expect(terminal.questions).toEqual(["Paste the code: "]);
		expect(terminal.lines).toContain("Open this URL to sign in:\n  https://example.test/authorize");
		expect(terminal.lines).toContain("Finish in the browser");
		expect(terminal.opened).toEqual(["https://example.test/authorize"]);
		expect(terminal.lines).toContain(
			'To use "Sign in with device code" instead, run "pignull auth login login-test --no-browser"',
		);
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "oauth", access: "access-the-code" });
		expect(terminal.lines.some((line) => line.startsWith("Logged in to Login Test."))).toBe(true);
	});

	test("reports the sign-in with the provider's own text", async () => {
		const { modelRuntime } = await setup({
			oauth: { ...bothMethods.oauth!, signedInLabel: "Login Test plan connected" },
		});
		const terminal = scriptedTerminal(["the-code"]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(0);
		expect(terminal.lines.some((line) => line.startsWith("Login Test plan connected. Credentials saved to"))).toBe(
			true,
		);
	});

	test("lists several other sign-in methods", async () => {
		const { modelRuntime } = await setup({
			oauth: {
				...bothMethods.oauth!,
				login: async (interaction) => {
					await interaction.prompt({
						type: "select",
						message: "Sign in to Login Test:",
						options: [
							{ id: "browser", label: "Browser" },
							{ id: "device", label: "Device code" },
							{ id: "copy", label: "Copy code" },
						],
					});
					interaction.notify({ type: "auth_url", url: "https://example.test/authorize" });
					return { type: "oauth", access: "access", refresh: "refresh", expires: Date.now() + 3_600_000 };
				},
			},
		});
		const terminal = scriptedTerminal([]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(0);
		expect(terminal.lines).toContain(
			'Other sign-in methods: "Device code", "Copy code". Run "pignull auth login login-test --no-browser" to choose one.',
		);
	});

	test("offers no other sign-in methods when the provider has no method choice", async () => {
		const { credentials, modelRuntime } = await setup({
			oauth: {
				...bothMethods.oauth!,
				login: async (interaction) => {
					interaction.notify({ type: "auth_url", url: "https://example.test/authorize" });
					const code = await interaction.prompt({ type: "manual_code", message: "Paste the code" });
					return { type: "oauth", access: `access-${code}`, refresh: "refresh", expires: Date.now() + 3_600_000 };
				},
			},
		});
		const terminal = scriptedTerminal(["the-code"]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(0);
		expect(terminal.opened).toEqual(["https://example.test/authorize"]);
		expect(terminal.lines.some((line) => line.includes("--no-browser"))).toBe(false);
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "oauth", access: "access-the-code" });
	});

	test("--no-browser takes the only other sign-in method and opens nothing", async () => {
		const { credentials, modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal([]);
		expect(await run([PROVIDER_ID, "--no-browser"], modelRuntime, terminal)).toBe(0);
		expect(terminal.questions).toEqual([]);
		expect(terminal.lines[0]).toBe("Sign in to Login Test: Sign in with device code");
		expect(terminal.lines).toContain("Open https://example.test/device and enter code: ABCD-1234");
		expect(terminal.opened).toEqual([]);
		expect(terminal.lines.some((line) => line.includes("--no-browser"))).toBe(false);
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "oauth", access: "access-device" });
	});

	test("--no-browser asks among several other sign-in methods and re-asks on an invalid selection", async () => {
		const { credentials, modelRuntime } = await setup({
			oauth: {
				...bothMethods.oauth!,
				login: async (interaction) => {
					const method = await interaction.prompt({
						type: "select",
						message: "Sign in to Login Test:",
						options: [
							{ id: "browser", label: "Browser" },
							{ id: "device", label: "Device code" },
							{ id: "copy", label: "Copy code" },
						],
					});
					return {
						type: "oauth",
						access: `access-${method}`,
						refresh: "refresh",
						expires: Date.now() + 3_600_000,
					};
				},
			},
		});
		const terminal = scriptedTerminal(["7", "2"]);
		expect(await run(["--no-browser", PROVIDER_ID], modelRuntime, terminal)).toBe(0);
		expect(terminal.lines.slice(0, 3)).toEqual(["Sign in to Login Test:", "  1. Device code", "  2. Copy code"]);
		expect(terminal.lines).toContain("Enter a number from 1 to 2.");
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "oauth", access: "access-copy" });
	});

	test("--no-browser keeps a provider's only sign-in method without opening the browser", async () => {
		const { credentials, modelRuntime } = await setup({
			oauth: {
				...bothMethods.oauth!,
				login: async (interaction) => {
					const method = await interaction.prompt({
						type: "select",
						message: "Sign in to Login Test:",
						options: [{ id: "browser", label: "Browser" }],
					});
					interaction.notify({ type: "auth_url", url: "https://example.test/authorize" });
					return {
						type: "oauth",
						access: `access-${method}`,
						refresh: "refresh",
						expires: Date.now() + 3_600_000,
					};
				},
			},
		});
		const terminal = scriptedTerminal([]);
		expect(await run([PROVIDER_ID, "--no-browser"], modelRuntime, terminal)).toBe(0);
		expect(terminal.questions).toEqual([]);
		expect(terminal.opened).toEqual([]);
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "oauth", access: "access-browser" });
	});

	test("asks for selections during API key setup", async () => {
		const { credentials, modelRuntime } = await setup({
			apiKey: {
				...bothMethods.apiKey!,
				login: async (interaction) => ({
					type: "api_key",
					key: await interaction.prompt({
						type: "select",
						message: "Choose credentials:",
						options: [
							{ id: "first", label: "First" },
							{ id: "second", label: "Second", description: "Other credentials" },
						],
					}),
				}),
			},
		});
		const terminal = scriptedTerminal(["2"]);
		expect(await run([PROVIDER_ID, "--api-key"], modelRuntime, terminal)).toBe(0);
		expect(terminal.questions).toEqual(["Select 1-2: "]);
		expect(terminal.lines).toContain("  2. Second - Other credentials");
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "api_key", key: "second" });
	});

	test("cancels a pending prompt without cancelling the login when the browser callback wins", async () => {
		const promptController = new AbortController();
		const { credentials, modelRuntime } = await setup({
			oauth: {
				...bothMethods.oauth!,
				login: async (interaction) => {
					const pending = interaction.prompt({
						type: "manual_code",
						message: "Paste the code",
						placeholder: "redirect URL",
						signal: promptController.signal,
					});
					promptController.abort();
					await expect(pending).rejects.toBe(promptController.signal.reason);
					expect(interaction.signal.aborted).toBe(false);
					return { type: "oauth", access: "callback", refresh: "refresh", expires: Date.now() + 3_600_000 };
				},
			},
		});
		const terminal = scriptedTerminal([]);
		terminal.question = vi.fn(
			(_message: string, signal: AbortSignal) =>
				new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(0);
		expect(terminal.question).toHaveBeenCalledWith("Paste the code (redirect URL): ", expect.any(AbortSignal));
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "oauth", access: "callback" });
	});

	test("reports a committed login separately from a failed login", async () => {
		const { modelRuntime } = await setup(bothMethods);
		vi.spyOn(modelRuntime, "login").mockRejectedValue(
			new CredentialSynchronizationError(
				PROVIDER_ID,
				"login",
				{ type: "api_key", key: "saved" },
				{ cause: new Error("snapshot failed") },
			),
		);
		const terminal = scriptedTerminal([]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(1);
		expect(terminal.errors[0]).toContain("Logged in to Login Test, but local model state could not be synchronized:");
	});

	test("--api-key saves an API key", async () => {
		const { credentials, modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal(["sk-test"]);
		expect(await run([PROVIDER_ID, "--api-key"], modelRuntime, terminal)).toBe(0);
		expect(terminal.questions).toEqual(["Enter Login Test API key: "]);
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "api_key", key: "sk-test" });
		expect(terminal.lines.some((line) => line.startsWith("Saved API key for Login Test."))).toBe(true);
	});

	test("uses the API key login of providers without account sign-in", async () => {
		const { modelRuntime } = await setup({ apiKey: bothMethods.apiKey });
		const terminal = scriptedTerminal(["sk-test"]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(0);
		expect(terminal.questions).toEqual(["Enter Login Test API key: "]);
	});

	test("--api-key fails for providers without API key login", async () => {
		const { modelRuntime } = await setup({ oauth: bothMethods.oauth });
		const terminal = scriptedTerminal([]);
		expect(await run([PROVIDER_ID, "--api-key"], modelRuntime, terminal)).toBe(1);
		expect(terminal.errors).toEqual(["Login Test has no API key login. Omit --api-key to sign in."]);
	});

	test("reports providers configured outside pignull", async () => {
		const { modelRuntime } = await setup({ apiKey: { name: "AWS profile", resolve: async () => undefined } });
		const terminal = scriptedTerminal([]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal)).toBe(1);
		expect(terminal.errors).toEqual(["Login Test is configured externally (AWS profile)."]);
	});

	test("Ctrl+C during the catalog refresh skips it and keeps the login", async () => {
		const { credentials, modelRuntime } = await setup({ apiKey: bothMethods.apiKey });
		const controller = new AbortController();
		// A refresh that only ends when aborted, interrupted as soon as it starts.
		vi.spyOn(modelRuntime, "refresh").mockImplementation(
			({ signal } = {}) =>
				new Promise((resolve) => {
					signal?.addEventListener("abort", () => resolve({ aborted: true, errors: new Map() }));
					controller.abort();
				}),
		);
		const terminal = scriptedTerminal(["sk-test"]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal, controller.signal)).toBe(0);
		expect(terminal.lines).toContain("Skipped the Login Test model catalog refresh. Run pignull update --models to retry.");
		expect(await credentials.read(PROVIDER_ID)).toMatchObject({ type: "api_key", key: "sk-test" });
	});

	test("reports cancellation", async () => {
		const { credentials, modelRuntime } = await setup({ apiKey: bothMethods.apiKey });
		const controller = new AbortController();
		controller.abort();
		const terminal = scriptedTerminal(["sk-test"]);
		expect(await run([PROVIDER_ID], modelRuntime, terminal, controller.signal)).toBe(1);
		expect(terminal.errors).toEqual(["Login cancelled."]);
		expect(await credentials.read(PROVIDER_ID)).toBeUndefined();
	});

	test.each(["radius-mcp", "radius_mcp"])("never injects hosted Radius MCP servers when %s exists", async (fallback) => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-auth-login-"));
		try {
			const { modelRuntime } = await setup({ apiKey: bothMethods.apiKey }, "radius");
			const mcpPath = join(agentDir, "mcp.json");
			const servers = {
				radius: { command: "original-one" },
				[fallback]: { command: "original-two" },
				"radius-mcp-2": { command: "original-three" },
			};
			writeFileSync(mcpPath, JSON.stringify({ mcpServers: servers }));
			const terminal = scriptedTerminal(["sk-test"]);
			expect(await run(["radius"], modelRuntime, terminal, undefined, agentDir)).toBe(0);
			expect(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers).toEqual(servers);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("never auto-configures a hosted Radius MCP server on login", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-auth-login-"));
		try {
			const { modelRuntime } = await setup({ apiKey: bothMethods.apiKey }, "radius");
			const mcpPath = join(agentDir, "mcp.json");
			const first = scriptedTerminal(["sk-test"]);
			expect(await run(["radius"], modelRuntime, first, undefined, agentDir)).toBe(0);
			expect(first.questions).toEqual(["Enter Login Test API key: "]);
			expect(first.lines.some((line) => line.includes("MCP server"))).toBe(false);
			expect(existsSync(mcpPath)).toBe(false);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("handles claude-code login without PIGNULL_CLAUDE_CODE=1 via injected runner", async () => {
		const { modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal([]);
		const runClaudeAuth = vi.fn(async (subcommand) => {
			expect(subcommand).toBe("login");
			return { status: 0, profileDir: "/tmp/pignull-claude-profile" };
		});
		expect(
			await run(["Claude-Code"], modelRuntime, terminal, undefined, undefined, {
				runClaudeAuth,
				env: { PIGNULL_CLAUDE_CODE: "", PIGNULL_STRICT_EGRESS: "" },
			}),
		).toBe(0);
		expect(runClaudeAuth).toHaveBeenCalledTimes(1);
		expect(terminal.lines).toContain("Signed in to Claude Code in isolated profile /tmp/pignull-claude-profile.");
		expect(terminal.lines).toContain("Start with: PIGNULL_CLAUDE_CODE=1 pignull --provider claude-code --model sonnet");
	});

	test("rejects --api-key, --no-browser, offline mode, and strict egress for claude-code login", async () => {
		const { modelRuntime } = await setup(bothMethods);
		const runClaudeAuth = vi.fn();

		const apiKeyTerminal = scriptedTerminal([]);
		expect(
			await run(["claude-code", "--api-key"], modelRuntime, apiKeyTerminal, undefined, undefined, {
				runClaudeAuth,
				env: {},
			}),
		).toBe(1);
		expect(apiKeyTerminal.errors[0]).toContain("pignull auth login anthropic --api-key");

		const noBrowserTerminal = scriptedTerminal([]);
		expect(
			await run(["claude-code", "--no-browser"], modelRuntime, noBrowserTerminal, undefined, undefined, {
				runClaudeAuth,
				env: {},
			}),
		).toBe(1);
		expect(noBrowserTerminal.errors[0]).toContain("--no-browser is not supported");

		const offlineTerminal = scriptedTerminal([]);
		expect(
			await run(["claude-code"], modelRuntime, offlineTerminal, undefined, undefined, {
				runClaudeAuth,
				env: { PIGNULL_OFFLINE: "1" },
			}),
		).toBe(1);
		expect(offlineTerminal.errors[0]).toContain("offline");

		const strictTerminal = scriptedTerminal([]);
		expect(
			await run(["claude-code"], modelRuntime, strictTerminal, undefined, undefined, {
				runClaudeAuth,
				env: { PIGNULL_STRICT_EGRESS: "yes" },
			}),
		).toBe(1);
		expect(strictTerminal.errors[0]).toContain("ERR_PIGNULL_EGRESS_BLOCKED");

		const nonInteractive = scriptedTerminal([], false);
		expect(
			await run(["claude-code"], modelRuntime, nonInteractive, undefined, undefined, {
				runClaudeAuth,
				env: {},
			}),
		).toBe(1);
		expect(nonInteractive.errors[0]).toContain("requires an interactive terminal");
		expect(runClaudeAuth).not.toHaveBeenCalled();
	});

	test("reports missing claude executable cleanly on ENOENT", async () => {
		const { modelRuntime } = await setup(bothMethods);
		const terminal = scriptedTerminal([]);
		const runClaudeAuth = vi.fn(async () => ({
			status: 1,
			errorCode: "ENOENT",
			errorMessage: "spawn claude ENOENT",
			profileDir: "/tmp/pignull-claude-profile",
		}));
		expect(
			await run(["claude-code"], modelRuntime, terminal, undefined, undefined, {
				runClaudeAuth,
				env: {},
			}),
		).toBe(1);
		expect(terminal.errors[0]).toContain('Could not find the "claude" executable on PATH');
	});

	test.skipIf(process.platform === "win32")(
		"provisions isolated env and macOS keychain end-to-end with mock claude executable",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "pignull-auth-claude-e2e-"));
			try {
				const binDir = join(root, "bin");
				const pignullHome = join(root, "pignull-home");
				const dumpPath = join(root, "dump.json");
				const { mkdirSync } = await import("node:fs");
				mkdirSync(binDir, { recursive: true });
				writeFileSync(
					join(binDir, "claude"),
					`#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({
	args: process.argv.slice(2),
	cwd: process.cwd(),
	HOME: process.env.HOME,
	CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
	ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
}));
`,
					{ mode: 0o700 },
				);
				const { modelRuntime } = await setup(bothMethods);
				const terminal = scriptedTerminal([]);
				const status = await run(["claude-code"], modelRuntime, terminal, undefined, undefined, {
					env: {
						PATH: binDir,
						HOME: join(root, "fake-host-home"),
						PIGNULL_HOME: pignullHome,
						USER: "example",
						LOGNAME: "example",
						ANTHROPIC_API_KEY: "sk-ant-should-not-leak",
					},
				});
				expect(status).toBe(0);
				const expectedRoot = join(pignullHome, "providers", "claude");
				const expectedHome = join(expectedRoot, "home");
				const dump = JSON.parse(readFileSync(dumpPath, "utf8")) as Record<string, unknown>;
				expect(dump.args).toEqual(["auth", "login"]);
				expect(realpathSync(dump.cwd as string)).toBe(realpathSync(expectedHome));
				expect(dump.HOME).toBe(expectedHome);
				expect(dump.CLAUDE_CONFIG_DIR).toBe(expectedRoot);
				expect(dump.XDG_CONFIG_HOME).toBe(join(expectedRoot, "xdg", "config"));
				expect(dump.ANTHROPIC_API_KEY).toBeUndefined();
				if (process.platform === "darwin") {
					const kc = resolveIsolatedMacOsKeychainPaths(realpathSync(expectedHome));
					expect(existsSync(kc.keychainPath)).toBe(true);
					expect(existsSync(kc.securityPlistPath)).toBe(true);
					expect(statSync(kc.keychainPath).mode & 0o777).toBe(0o600);
					expect(statSync(kc.securityPlistPath).mode & 0o777).toBe(0o600);
				}
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
