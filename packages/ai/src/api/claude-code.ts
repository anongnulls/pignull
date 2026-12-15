import type { AuthContext } from "../auth/types.ts";
import { isAmbientAuthAllowed, isTruthyEnvFlag } from "../utils/ambient-auth.ts";
import type * as IsolationModuleType from "../isolation.ts";
import { CLAUDE_CODE_MODELS } from "../providers/claude-code.ts";
import type { AssistantMessage, SimpleStreamOptions, StreamFunction, TranscriptContext } from "../types.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { getCurrentTools } from "../utils/transcript.ts";

// Keep node-only dependencies out of the browser provider graph.
const importNode = (name: string): Promise<unknown> => import(name);

async function loadIsolationModule(): Promise<typeof IsolationModuleType> {
	const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
	try {
		return (await importNode(new URL(`../isolation${ext}`, import.meta.url).href)) as typeof IsolationModuleType;
	} catch (primaryError) {
		try {
			return (await importNode(
				new URL("./claude-isolation.js", import.meta.url).href,
			)) as typeof IsolationModuleType;
		} catch {
			throw primaryError;
		}
	}
}

// Only the native client implements these operations. Never replay a native tool call in the host.
const NATIVE_TOOLS = new Map([
	["read", "Read"],
	["write", "Write"],
	["edit", "Edit"],
	["bash", "Bash"],
	["grep", "Grep"],
	["find", "Glob"],
]);
const SESSION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function prepareTurn({ messages }: TranscriptContext, options?: SimpleStreamOptions) {
	const last = messages.findLastIndex((message) => message.role === "assistant");
	const previous = messages[last];
	const resume =
		previous?.role === "assistant" &&
		previous.provider === "claude-code" &&
		previous.api === "claude-code" &&
		previous.stopReason === "stop"
			? previous.responseId
			: undefined;
	if (resume !== undefined && !SESSION_ID.test(resume)) throw new Error("Invalid Claude Code session ID.");

	// Native history remains with the CLI. Keep unrelated transcripts, host instructions, tools and IDs out of stdin.
	const content: unknown[] = [];
	for (const message of messages.slice(last + 1)) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") content.push({ type: "text", text: message.content });
		else
			for (const block of message.content) {
				if (block.type === "text") content.push({ type: "text", text: block.text });
				else
					content.push({
						type: "image",
						source: { type: "base64", media_type: block.mimeType, data: block.data },
					});
			}
	}
	if (!content.length) throw new Error("Claude Code requires a user message.");
	const tools =
		options?.toolChoice === "none"
			? []
			: getCurrentTools(messages).flatMap(({ name }) => NATIVE_TOOLS.get(name) ?? []);
	return { resume, tools, input: JSON.stringify({ type: "user", message: { role: "user", content } }) };
}

const LOGIN_MARKER = ".login-completed";

/** A successful native login, never a credential or proof of current account access. */
export async function hasClaudeLoginMarker(ctx: AuthContext): Promise<boolean> {
	const { resolveProviderHome } = await loadIsolationModule();
	const paths = resolveProviderHome("claude", {
		PIGNULL_HOME: await ctx.env("PIGNULL_HOME"),
		PIGNULL_CODING_AGENT_DIR: await ctx.env("PIGNULL_CODING_AGENT_DIR"),
	});
	return ctx.fileExists(`${paths.root}/${LOGIN_MARKER}`);
}

export const CLAUDE_CODE_LOGIN_COMMAND = "pignull auth login claude-code";

export type ClaudeCodeAuthSubcommand = "login" | "logout" | "status";

export interface RunIsolatedClaudeAuthOptions {
	hostEnv?: Readonly<Record<string, string | undefined>>;
	signal?: AbortSignal;
	executable?: string;
	stdio?: "inherit" | "pipe" | "ignore";
}

export interface RunIsolatedClaudeAuthResult {
	status: number;
	errorCode?: string;
	errorMessage?: string;
	aborted?: boolean;
	profileDir: string;
}

// Build a bare allowlisted environment with synthetic HOME/XDG_* and an isolated
// CLAUDE_CONFIG_DIR under <PIGNULL_HOME>/providers/claude. Preserves USER/LOGNAME
// only on macOS so Claude CLI's per-CLAUDE_CONFIG_DIR Keychain scoping works.
export async function buildClaudeCodeEnvironment(
	hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Record<string, string>> {
	const { buildBareIsolatedEnv, resolveProviderHome } = await loadIsolationModule();
	const paths = resolveProviderHome("claude", hostEnv);
	const env = buildBareIsolatedEnv({
		paths,
		hostEnv,
		preserveMacosUser: true,
		extraEnv: {
			CLAUDE_CONFIG_DIR: paths.root,
			// The native subscription route must never fall back to API billing.
			CLAUDE_CODE_OAUTH_TOKEN: isAmbientAuthAllowed(hostEnv) ? hostEnv.CLAUDE_CODE_OAUTH_TOKEN : undefined,
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			DISABLE_TELEMETRY: "1",
			DO_NOT_TRACK: "1",
		},
	});
	// Claude scopes macOS credentials to the literal config path. Resolve parent
	// aliases only after buildBareIsolatedEnv has rejected linked profile directories.
	if (process.platform === "darwin") {
		const { realpathSync } = (await importNode("node:fs")) as typeof import("node:fs");
		env.CLAUDE_CONFIG_DIR = realpathSync(paths.root);
	}
	return env;
}

/**
 * Run `claude auth <login|logout|status>` inside the isolated `<PIGNULL_HOME>/providers/claude`
 * profile, ensuring and unlocking the isolated macOS file keychain first.
 */
export async function runIsolatedClaudeAuth(
	subcommand: ClaudeCodeAuthSubcommand,
	options?: RunIsolatedClaudeAuthOptions,
): Promise<RunIsolatedClaudeAuthResult> {
	const hostEnv = options?.hostEnv ?? process.env;
	const { ensureIsolatedMacOsKeychainSync, resolveProviderHome } = await loadIsolationModule();
	const paths = resolveProviderHome("claude", hostEnv);
	if (isTruthyEnvFlag(hostEnv.PIGNULL_STRICT_EGRESS) || isTruthyEnvFlag(hostEnv.PIGNULL_OFFLINE)) {
		return {
			status: 1,
			errorMessage: "ERR_PIGNULL_EGRESS_BLOCKED: external authentication disabled.",
			profileDir: paths.root,
		};
	}
	const env = await buildClaudeCodeEnvironment(hostEnv);
	// Sign-in and sign-out must address the profile, even when a task token is configured.
	delete env.CLAUDE_CODE_OAUTH_TOKEN;
	const fs = (await importNode("node:fs")) as typeof import("node:fs");
	const keychainReady = ensureIsolatedMacOsKeychainSync(env.HOME, { forceUnlock: true, createHomeDir: true });
	if (process.platform === "darwin" && !keychainReady) {
		return {
			status: 1,
			errorMessage: "Failed to initialize or unlock isolated macOS keychain for Claude Code.",
			profileDir: paths.root,
		};
	}

	if (options?.signal?.aborted) {
		return { status: 1, aborted: true, profileDir: paths.root };
	}

	const { spawn } = (await importNode("node:child_process")) as typeof import("node:child_process");
	return new Promise<RunIsolatedClaudeAuthResult>((resolveResult) => {
		let settled = false;
		let aborted = false;
		const finish = (result: RunIsolatedClaudeAuthResult) => {
			if (settled) return;
			settled = true;
			options?.signal?.removeEventListener("abort", onAbort);
			resolveResult(result);
		};

		const child = spawn(options?.executable ?? "claude", ["auth", subcommand], {
			cwd: paths.home,
			env,
			stdio: options?.stdio ?? "inherit",
			windowsHide: true,
		});

		const onAbort = () => {
			aborted = true;
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGTERM");
				} catch {
					// Already exited.
				}
			}
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (error: NodeJS.ErrnoException) => {
			finish({
				status: 1,
				errorCode: error.code,
				errorMessage: error.message,
				profileDir: paths.root,
			});
		});

		child.once("close", (code, signalCode) => {
			if (aborted || options?.signal?.aborted) {
				finish({ status: 1, aborted: true, profileDir: paths.root });
				return;
			}
			if (code === 0) {
				const marker = `${paths.root}/${LOGIN_MARKER}`;
				try {
					if (subcommand === "login") {
						if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
							fs.writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
						}
					} else if (subcommand === "logout") {
						fs.rmSync(marker, { force: true });
					}
				} catch {
					finish({
						status: 1,
						errorMessage: "Native auth succeeded but local sign-in state could not be updated.",
						profileDir: paths.root,
					});
					return;
				}
				finish({ status: 0, profileDir: paths.root });
				return;
			}
			finish({
				status: code ?? 1,
				...(signalCode ? { errorMessage: `Exited via signal ${signalCode}` } : {}),
				profileDir: paths.root,
			});
		});
	});
}

interface NativeEvent {
	type: string;
	event?: { type: string; delta?: { type: string; text?: string } };
	message?: { content?: { type: string; name?: string }[] };
	subtype?: string;
	is_error?: boolean;
	session_id?: string;
	result?: string;
	usage?: Record<string, number>;
}

async function invoke(
	args: string[],
	input: string,
	signal: AbortSignal | undefined,
	receive: (event: NativeEvent) => void,
) {
	const { spawn } = (await importNode("node:child_process")) as typeof import("node:child_process");
	const { createInterface } = (await importNode("node:readline")) as typeof import("node:readline");
	const { ensureIsolatedMacOsKeychainSync } = await loadIsolationModule();
	signal?.throwIfAborted();
	const env = await buildClaudeCodeEnvironment();
	const keychainReady = ensureIsolatedMacOsKeychainSync(env.HOME, { forceUnlock: true, createHomeDir: true });
	if (process.platform === "darwin" && !keychainReady) {
		throw new Error("Failed to initialize or unlock isolated macOS keychain for Claude Code.");
	}
	const group = process.platform !== "win32";
	const child = spawn("claude", args, {
		env,
		stdio: ["pipe", "pipe", "ignore"],
		detached: group,
		windowsHide: true,
	});
	const closed = new Promise<boolean>((resolve) => {
		child.once("error", () => resolve(false));
		child.once("close", (code) => resolve(code === 0));
	});
	const stop = () => {
		if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
		try {
			if (group) process.kill(-child.pid, "SIGKILL");
			else child.kill("SIGKILL");
		} catch {
			/* already stopped */
		}
	};
	signal?.addEventListener("abort", stop, { once: true });
	process.once("exit", stop);
	try {
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		child.stdin.on("error", stop);
		child.stdin.end(`${input}\n`);
		for await (const line of lines) {
			if (!line.trim()) continue;
			receive(JSON.parse(line) as NativeEvent);
		}
		return await closed;
	} finally {
		signal?.removeEventListener("abort", stop);
		process.off("exit", stop);
		stop();
		await closed;
	}
}

export const stream: StreamFunction<"claude-code", SimpleStreamOptions> = (model, context, options) => {
	const events = new AssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		stopReason: "pending",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	void (async () => {
		let failure = `Claude Code failed. Check that the current native CLI is installed on PATH and signed in with: ${CLAUDE_CODE_LOGIN_COMMAND}`;
		try {
			options?.signal?.throwIfAborted();
			if (
				(process.env.PIGNULL_CLAUDE_CODE !== undefined && !isTruthyEnvFlag(process.env.PIGNULL_CLAUDE_CODE)) ||
				options?.apiKey ||
				model.provider !== "claude-code" ||
				!CLAUDE_CODE_MODELS.some((id) => id === model.id)
			) {
				failure = "Select an enabled native Claude Code model without an API key.";
				throw new Error(failure);
			}
			if (/^(?:1|true|yes|on)$/i.test(process.env.PIGNULL_STRICT_EGRESS?.trim() ?? "")) {
				failure = "ERR_PIGNULL_EGRESS_BLOCKED: strict egress cannot constrain the external Claude Code process.";
				throw new Error(failure);
			}
			const { resume, tools, input } = prepareTurn(context, options);
			const args = [
				"--print",
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--verbose",
				"--include-partial-messages",
				"--safe-mode",
				"--strict-mcp-config",
				"--model",
				model.id,
				"--tools",
				tools.join(","),
			];
			if (resume) args.push("--resume", resume, "--fork-session");
			const timeout = options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined;
			const signal =
				timeout && options?.signal ? AbortSignal.any([timeout, options.signal]) : (timeout ?? options?.signal);
			const block = { type: "text" as const, text: "" };
			events.push({ type: "start", partial: output });
			output.content.push(block);
			events.push({ type: "text_start", contentIndex: 0, partial: output });
			const append = (delta: string) => {
				block.text += delta;
				events.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
			};
			let result: NativeEvent | undefined;
			const success = await invoke(args, input, signal, (event) => {
				if (
					event.type === "stream_event" &&
					event.event?.type === "content_block_delta" &&
					event.event.delta?.type === "text_delta" &&
					typeof event.event.delta.text === "string"
				) {
					append(event.event.delta.text);
				} else if (event.type === "assistant") {
					for (const part of event.message?.content ?? []) {
						if (part.type === "tool_use" && part.name && tools.includes(part.name)) {
							append(`\n[Claude Code tool: ${part.name} · network destinations unknown]\n`);
						}
					}
				} else if (event.type === "result") {
					result = event;
				}
			});
			if (timeout?.aborted) failure = "Claude Code timed out.";
			signal?.throwIfAborted();
			if (!success || !result || result.is_error || result.subtype !== "success") throw new Error(failure);
			if (typeof result.result === "string" && !block.text.endsWith(result.result)) append(result.result);
			if (result.session_id && SESSION_ID.test(result.session_id)) output.responseId = result.session_id;
			const usage = result.usage ?? {};
			output.usage.input = usage.input_tokens ?? 0;
			output.usage.output = usage.output_tokens ?? 0;
			output.usage.cacheRead = usage.cache_read_input_tokens ?? 0;
			output.usage.cacheWrite = usage.cache_creation_input_tokens ?? 0;
			output.usage.totalTokens =
				output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
			output.stopReason = "stop";
			events.push({ type: "text_end", contentIndex: 0, content: block.text, partial: output });
			events.push({ type: "done", reason: "stop", message: output });
		} catch {
			// Never expose raw client diagnostics, malformed protocol lines, or CLI error payloads.
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = options?.signal?.aborted ? "Claude Code cancelled." : failure;
			events.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			events.end();
		}
	})();
	return events;
};

export const streamSimple = stream;
