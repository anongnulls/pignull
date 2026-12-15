import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildClaudeCodeEnvironment,
	CLAUDE_CODE_LOGIN_COMMAND,
	runIsolatedClaudeAuth,
} from "../src/api/claude-code.ts";
import { resolveIsolatedMacOsKeychainPaths } from "../src/isolation.ts";
import { builtinModels, getBuiltinProviders } from "../src/providers/all.ts";
import { claudeCodeProvider } from "../src/providers/claude-code.ts";
import type { Context, UserMessage } from "../src/types.ts";

const firstSession = "00112233-0000-4000-8000-0123456789ab";
const nextSession = "00112233-0000-4000-8000-0123456789ac";
const user = (content: string): UserMessage => ({ role: "user", content, timestamp: 1 });
const request: Context = {
	systemPrompt: "Local instructions only",
	messages: [user("first message")],
	tools: ["read", "find", "custom"].map((name) => ({ name, description: "local", parameters: {} })),
};

describe.skipIf(process.platform === "win32")("native Claude Code adapter", () => {
	let directory: string;
	let pignullHome: string;
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "native-client-test-"));
		pignullHome = join(directory, "pignull-home");
		vi.stubEnv("PATH", directory);
		vi.stubEnv("HOME", join(directory, "fake-host-home"));
		vi.stubEnv("PIGNULL_HOME", pignullHome);
		vi.stubEnv("USER", "example");
		vi.stubEnv("LOGNAME", "example");
		vi.stubEnv("PIGNULL_CLAUDE_CODE", "1");
		vi.stubEnv("PIGNULL_STRICT_EGRESS", "");
		vi.stubEnv("ANTHROPIC_API_KEY", "synthetic");
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "synthetic");
		vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic");
		vi.stubEnv("ANTHROPIC_BASE_URL", "https://example.invalid");
		vi.stubEnv("CARGO_HOME", "/tmp/sentinel-cargo");
		vi.stubEnv("RUSTUP_HOME", "/tmp/sentinel-rustup");
		vi.stubEnv("GOPATH", "/tmp/sentinel-go");
		vi.stubEnv("GIT_CONFIG_GLOBAL", "/tmp/sentinel-gitconfig");
		vi.stubEnv("SSH_AUTH_SOCK", "/tmp/sentinel-ssh.sock");
		// No shell or live account. The only executable on this PATH validates the client protocol.
		writeFileSync(
			join(directory, "claude"),
			`#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const expectedRoot = ${JSON.stringify(join(pignullHome, "providers", "claude"))};
assert.equal(process.env.CLAUDE_CONFIG_DIR, process.platform === "darwin" ? fs.realpathSync(expectedRoot) : expectedRoot);
assert.equal(process.env.HOME, path.join(expectedRoot, "home"));
assert.equal(process.env.USERPROFILE, path.join(expectedRoot, "home"));
assert.equal(process.env.XDG_CONFIG_HOME, path.join(expectedRoot, "xdg", "config"));
assert.equal(process.env.XDG_DATA_HOME, path.join(expectedRoot, "xdg", "data"));
assert.equal(process.env.XDG_STATE_HOME, path.join(expectedRoot, "xdg", "state"));
assert.equal(process.env.XDG_CACHE_HOME, path.join(expectedRoot, "xdg", "cache"));
assert.equal(process.env.CARGO_HOME, undefined);
assert.equal(process.env.RUSTUP_HOME, undefined);
assert.equal(process.env.GOPATH, undefined);
assert.equal(process.env.GIT_CONFIG_GLOBAL, undefined);
assert.equal(process.env.SSH_AUTH_SOCK, undefined);
fs.writeFileSync(${JSON.stringify(join(directory, "started"))}, "");
const args = process.argv.slice(2);
const emit = (value) => console.log(JSON.stringify(value));
const {message} = JSON.parse(fs.readFileSync(0, "utf8"));
const prompt = message.content[0].text;
assert.equal(message.role, "user");
assert.ok(!args.includes(prompt));
assert.ok(!Object.keys(process.env).some((key) => /TOKEN|API_KEY|AUTH|BASE_URL|NODE_OPTIONS/.test(key)));
assert.equal(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
if (process.platform === "darwin") {
	assert.equal(process.env.USER, "example");
} else {
	assert.equal(process.env.USER, undefined);
}
assert.deepEqual(args.slice(0, 12), ["--print", "--input-format", "stream-json", "--output-format",
	"stream-json", "--verbose", "--include-partial-messages", "--safe-mode", "--strict-mcp-config", "--model", "sonnet", "--tools"]);
if (prompt === "broken") console.log("private malformed output");
else if (prompt === "client failure") {
	console.error("private diagnostic");
	emit({type: "result", subtype: "success", is_error: true, result: "private diagnostic"});
} else if (prompt === "wait") {
	emit({type: "stream_event", event: {type: "content_block_delta", delta: {type: "text_delta", text: "waiting"}}});
	setInterval(() => {}, 1000);
} else if (prompt === "first message") {
	assert.deepEqual(message.content, [{type:"text", text: "first message"}]);
	assert.deepEqual(args.slice(12), ["Read,Glob"]);
	emit({type:"assistant", message:{content:[{type:"tool_use", name:"Read", input:{path:"private"}}]}});
	for (const text of ["fi", "rst"]) emit({type:"stream_event", event:{type:"content_block_delta", delta:{type:"text_delta", text}}});
	emit({type: "result", subtype: "success", result: "first", session_id: "${firstSession}", usage: {input_tokens:2, output_tokens:3,cache_read_input_tokens:1}});
} else {
	assert.equal(prompt, "second message");
	assert.deepEqual(message.content, [{type:"text", text: "second message"}, {type:"image", source: {type:"base64", media_type:"image/png", data:"YQ=="}}]);
	assert.deepEqual(args.slice(12), ["", "--resume", "${firstSession}", "--fork-session"]);
	emit({type: "result", subtype: "success", result: "second", session_id: "${nextSession}"});
}
`,
			{ mode: 0o700 },
		);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	it("registers the subscription without auto-selecting an unsigned client or advertising disabled services", async () => {
		vi.stubEnv("PIGNULL_CLAUDE_CODE", undefined);
		expect(builtinModels().getProvider("claude-code")).toBeDefined();
		expect(await builtinModels().getAvailable("claude-code")).toEqual([]);
		expect(builtinModels().getProvider("radius")).toBeUndefined();
		expect(getBuiltinProviders()).not.toContain("radius");
		vi.stubEnv("PIGNULL_CLAUDE_CODE", "1");
		const models = builtinModels();
		expect((await models.getAvailable("claude-code")).map((model) => model.id)).toEqual(["sonnet", "opus", "haiku"]);
		expect((await models.getAuth("claude-code"))?.auth).toEqual({});
		expect(claudeCodeProvider().auth.oauth).toBeUndefined();
		expect(claudeCodeProvider().auth.apiKey?.login).toBeUndefined();
		expect(existsSync(join(directory, "started"))).toBe(false);
	});

	it("streams native results without executing tools twice and resumes only the matching native session", async () => {
		const models = builtinModels();
		const model = models.getModel("claude-code", "sonnet")!;
		const first = models.streamSimple(model, request, { sessionId: "local-id" });
		const types = [];
		for await (const event of first) types.push(event.type);
		const result = await first.result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			{ type: "text", text: "\n[Claude Code tool: Read · network destinations unknown]\nfirst" },
		]);
		expect(result.responseId).toBe(firstSession);
		expect(result.usage.totalTokens).toBe(6);
		expect(types).toEqual(["start", "text_start", "text_delta", "text_delta", "text_delta", "text_end", "done"]);
		const restored = JSON.parse(JSON.stringify(result));
		const next = await models
			.streamSimple(
				model,
				{
					...request,
					messages: [
						...request.messages,
						restored,
						{
							role: "user",
							timestamp: 2,
							content: [
								{ type: "text", text: "second message" },
								{ type: "image", mimeType: "image/png", data: "YQ==" },
							],
						},
					],
				},
				{ toolChoice: "none" },
			)
			.result();
		expect(next.content).toEqual([{ type: "text", text: "second" }]);
		expect(next.responseId).toBe(nextSession);
		if (process.platform === "darwin") {
			const kcPaths = resolveIsolatedMacOsKeychainPaths(
				realpathSync(join(pignullHome, "providers", "claude", "home")),
			);
			expect(existsSync(kcPaths.keychainPath)).toBe(true);
			expect(existsSync(kcPaths.passFilePath)).toBe(true);
			expect(existsSync(kcPaths.securityPlistPath)).toBe(true);
			expect(statSync(kcPaths.keychainPath).mode & 0o777).toBe(0o600);
		}
	});

	it("fails closed for strict egress, explicit API keys and revoked opt-in", async () => {
		const models = builtinModels();
		const model = models.getModel("claude-code", "sonnet")!;
		const keyed = await models.streamSimple(model, request, { apiKey: "synthetic" }).result();
		expect(keyed.stopReason).toBe("error");
		vi.stubEnv("PIGNULL_STRICT_EGRESS", " YES ");
		expect((await models.streamSimple(model, request).result()).errorMessage).toContain("ERR_PIGNULL_EGRESS_BLOCKED");
		vi.stubEnv("PIGNULL_STRICT_EGRESS", "");
		vi.stubEnv("PIGNULL_CLAUDE_CODE", "");
		expect((await models.streamSimple(model, request).result()).stopReason).toBe("error");
		expect(existsSync(join(directory, "started"))).toBe(false);
	});

	it.each(["broken", "client failure"])("does not relay private client diagnostics on %s", async (prompt) => {
		const models = builtinModels();
		const result = await models
			.streamSimple(models.getModel("claude-code", "sonnet")!, { messages: [user(prompt)] })
			.result();
		expect(existsSync(join(directory, "started"))).toBe(true);
		expect(result.stopReason).toBe("error");
		expect(JSON.stringify(result)).not.toContain("private");
	});

	it("surfaces missing native clients without retrying through another provider", async () => {
		rmSync(join(directory, "claude"));
		const models = builtinModels();
		const result = await models.streamSimple(models.getModel("claude-code", "sonnet")!, request).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("installed on PATH");
		expect(result.errorMessage).toContain(CLAUDE_CODE_LOGIN_COMMAND);
		expect(CLAUDE_CODE_LOGIN_COMMAND).toBe("pignull auth login claude-code");
	});

	it.each(["1", "on", "Yes", "TRUE"])(
		"honors explicit ambient subscription auth (%s) without forwarding API billing keys",
		async (flag) => {
			vi.stubEnv("PIGNULL_ALLOW_AMBIENT_AUTH", flag);
			vi.stubEnv("PIGNULL_CLAUDE_CODE", undefined);
			expect((await builtinModels().getAuth("claude-code"))?.source).toBe("CLAUDE_CODE_OAUTH_TOKEN");
			const env = await buildClaudeCodeEnvironment();
			expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("synthetic");
			expect(env.ANTHROPIC_API_KEY).toBeUndefined();
			expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
		},
	);

	it("runs isolated claude auth subcommands with synthetic HOME, CLAUDE_CONFIG_DIR, and macOS isolated keychain", async () => {
		const authDumpPath = join(directory, "auth-dump.json");
		writeFileSync(
			join(directory, "claude"),
			`#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(authDumpPath)}, JSON.stringify({
	args: process.argv.slice(2),
	cwd: process.cwd(),
	CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
	HOME: process.env.HOME,
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
	CARGO_HOME: process.env.CARGO_HOME,
	ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
}));
`,
			{ mode: 0o700 },
		);
		vi.stubEnv("PIGNULL_CLAUDE_CODE", undefined);
		const result = await runIsolatedClaudeAuth("login", { stdio: "ignore" });
		expect((await builtinModels().getAvailable("claude-code")).map((m) => m.id)).toEqual(["sonnet", "opus", "haiku"]);
		expect(result.status).toBe(0);
		expect(result.profileDir).toBe(join(pignullHome, "providers", "claude"));
		const dump = JSON.parse(readFileSync(authDumpPath, "utf8")) as Record<string, unknown>;
		expect(dump.args).toEqual(["auth", "login"]);
		expect(realpathSync(dump.cwd as string)).toBe(realpathSync(join(pignullHome, "providers", "claude", "home")));
		const root = join(pignullHome, "providers", "claude");
		expect(dump.CLAUDE_CONFIG_DIR).toBe(process.platform === "darwin" ? realpathSync(root) : root);
		expect(dump.HOME).toBe(join(pignullHome, "providers", "claude", "home"));
		expect(dump.XDG_CONFIG_HOME).toBe(join(pignullHome, "providers", "claude", "xdg", "config"));
		expect(dump.CARGO_HOME).toBeUndefined();
		expect(dump.ANTHROPIC_API_KEY).toBeUndefined();
		expect((await runIsolatedClaudeAuth("logout", { stdio: "ignore" })).status).toBe(0);
		expect(await builtinModels().getAvailable("claude-code")).toEqual([]);
		if (process.platform === "darwin") {
			const kcPaths = resolveIsolatedMacOsKeychainPaths(
				realpathSync(join(pignullHome, "providers", "claude", "home")),
			);
			expect(existsSync(kcPaths.keychainPath)).toBe(true);
			expect(existsSync(kcPaths.securityPlistPath)).toBe(true);
		}
	});

	it.skipIf(process.platform !== "darwin")(
		"uses one native login across parent aliases while rejecting linked profiles",
		async () => {
			const alias = join(directory, "parent-alias");
			symlinkSync(directory, alias);
			const aliasHome = join(alias, "pignull-home");
			vi.stubEnv("PIGNULL_CLAUDE_CODE", undefined);
			writeFileSync(
				join(directory, "claude"),
				`#!${process.execPath}
const fs = require("node:fs");
const root = process.env.CLAUDE_CONFIG_DIR;
const state = require("node:path").join(root, "mock-profile");
if (process.argv[3] === "login") fs.writeFileSync(state, root);
else if (fs.readFileSync(state, "utf8") !== root) process.exit(1);
else if (process.argv[2] === "--print") {
	fs.readFileSync(0);
	console.log(JSON.stringify({type:"result", subtype:"success", result:"ok"}));
}
`,
				{ mode: 0o700 },
			);
			expect((await runIsolatedClaudeAuth("login", { stdio: "ignore" })).status).toBe(0);
			vi.stubEnv("PIGNULL_HOME", aliasHome);
			expect((await runIsolatedClaudeAuth("status", { stdio: "ignore" })).status).toBe(0);
			const models = builtinModels();
			expect(await models.getAvailable("claude-code")).toHaveLength(3);
			const result = await models.streamSimple(models.getModel("claude-code", "sonnet")!, request).result();
			expect(result.stopReason).toBe("stop");
			expect((await runIsolatedClaudeAuth("logout", { stdio: "ignore" })).status).toBe(0);
			vi.stubEnv("PIGNULL_HOME", pignullHome);
			expect(await builtinModels().getAvailable("claude-code")).toEqual([]);
			const linked = join(directory, "linked-profile");
			symlinkSync(pignullHome, linked);
			await expect(buildClaudeCodeEnvironment({ PIGNULL_HOME: linked })).rejects.toThrow("symlink");
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"fails closed without spawning claude when isolated macOS keychain initialization fails",
		async () => {
			const outside = mkdtempSync(join(tmpdir(), "claude-kc-poison-"));
			try {
				const claudeHome = join(pignullHome, "providers", "claude", "home");
				mkdirSync(join(claudeHome, "Library"), { recursive: true, mode: 0o700 });
				symlinkSync(outside, join(claudeHome, "Library", "Preferences"));

				const authResult = await runIsolatedClaudeAuth("login", { stdio: "ignore" });
				expect(authResult.status).toBe(1);
				expect(authResult.errorMessage).toContain("isolated macOS keychain");
				expect(existsSync(join(directory, "started"))).toBe(false);

				const models = builtinModels();
				const streamResult = await models.streamSimple(models.getModel("claude-code", "sonnet")!, request).result();
				expect(streamResult.stopReason).toBe("error");
				expect(existsSync(join(directory, "started"))).toBe(false);
			} finally {
				rmSync(outside, { recursive: true, force: true });
			}
		},
	);

	it("cancels the running native client", async () => {
		const models = builtinModels();
		const controller = new AbortController();
		const stream = models.streamSimple(
			models.getModel("claude-code", "sonnet")!,
			{ messages: [user("wait")] },
			{ signal: controller.signal, timeoutMs: 3000 },
		);
		for await (const event of stream) if (event.type === "text_delta") controller.abort();
		expect((await stream.result()).stopReason).toBe("aborted");
	});
});
