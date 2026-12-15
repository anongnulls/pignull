#!/usr/bin/env node
/**
 * Isolated CLI, RPC, provider transport and runtime checks for pignull.
 *
 * - On Linux: executes child suites inside `unshare -Urmn` (verifying 1.1.1.1:443 ->
 *   ENETUNREACH negative control) with an inline-compiled LD_PRELOAD libc socket/UDP/DNS
 *   tracer (`libegress_trace.so`: `getaddrinfo`, `connect`, `sendto`, `sendmsg`).
 * - On macOS: executes inside `sandbox-exec` with a fail-closed Seatbelt profile denying
 *   all non-loopback network outbound (verifying 1.1.1.1:443 -> EPERM/EACCES negative control).
 * - Set PIGNULL_REQUIRE_OS_SANDBOX=1 (default in `just test-egress` & CI) to fail closed
 *   if OS sandbox confinement is unavailable on either Linux or macOS.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import workerThreads from "node:worker_threads";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BUNDLE = path.join(ROOT, "packages/coding-agent/dist/bundle/cli.js");
const INDEX_BUNDLE = path.join(ROOT, "packages/coding-agent/dist/bundle/index.js");
const RPC_BUNDLE = path.join(ROOT, "packages/coding-agent/dist/bundle/rpc-entry.js");
const FIREWALL_DIST = path.join(ROOT, "packages/coding-agent/dist/security/egress-firewall.js");
const SHELL_DIST = path.join(ROOT, "packages/coding-agent/dist/utils/shell.js");
const EXEC_DIST = path.join(ROOT, "packages/coding-agent/dist/core/exec.js");
const AI_CLI_DIST = path.join(ROOT, "packages/ai/dist/cli.js");
const ENV_API_KEYS_DIST = path.join(ROOT, "packages/ai/dist/env-api-keys.js");
const AI_PROVIDERS_ALL_DIST = path.join(ROOT, "packages/ai/dist/providers/all.js");
const AI_CLAUDE_CODE_API_DIST = path.join(ROOT, "packages/ai/dist/api/claude-code.js");
const AI_ISOLATION_DIST = path.join(ROOT, "packages/ai/dist/isolation.js");
const MCP_CLIENT_DIST = path.join(ROOT, "packages/mcp/dist/index.js");
const MCP_RUNTIME_DIST = path.join(ROOT, "packages/coding-agent/dist/extensions/mcp/runtime.js");
const LLAMA_HF_DIST = path.join(ROOT, "packages/coding-agent/dist/extensions/llama/huggingface.js");
const LLAMA_PROVIDER_DIST = path.join(ROOT, "packages/coding-agent/dist/extensions/llama/provider.js");

const MACOS_SANDBOX_PROFILE = [
	"(version 1)",
	"(allow default)",
	'(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
	'(deny mach-lookup (global-name "com.apple.dnssd.service"))',
	'(deny mach-lookup (global-name "com.apple.SystemConfiguration.DNSConfiguration"))',
	'(deny network-outbound (remote ip "*:*"))',
	'(allow network-outbound (remote ip "localhost:*"))',
].join("\n");

const LIB_C_SOURCE = `
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static void log_line(const char *fn, const char *family, const char *target, int port) {
    const char *p = getenv("PIGNULL_EGRESS_LOG");
    if (!p || !*p) return;
    int saved = errno;
    char buf[512];
    int n = snprintf(buf, sizeof(buf), "{\\"fn\\":\\"%s\\",\\"family\\":\\"%s\\",\\"target\\":\\"%s\\",\\"port\\":%d}\\n",
                     fn, family ? family : "", target ? target : "", port);
    if (n > 0 && (size_t)n < sizeof(buf)) {
        int fd = open(p, O_WRONLY | O_CREAT | O_APPEND, 0600);
        if (fd >= 0) { ssize_t _r = write(fd, buf, (size_t)n); (void)_r; close(fd); }
    }
    errno = saved;
}

__attribute__((constructor)) static void tracer_ready(void) {
    log_line("ready", "", "", 0);
}

static void log_sockaddr(const char *fn, const struct sockaddr *addr) {
    if (!addr) return;
    char ip[INET6_ADDRSTRLEN] = {0};
    if (addr->sa_family == AF_INET) {
        const struct sockaddr_in *in = (const struct sockaddr_in *)addr;
        inet_ntop(AF_INET, &in->sin_addr, ip, sizeof(ip));
        log_line(fn, "AF_INET", ip, ntohs(in->sin_port));
    } else if (addr->sa_family == AF_INET6) {
        const struct sockaddr_in6 *in6 = (const struct sockaddr_in6 *)addr;
        inet_ntop(AF_INET6, &in6->sin6_addr, ip, sizeof(ip));
        log_line(fn, "AF_INET6", ip, ntohs(in6->sin6_port));
    } else if (addr->sa_family == AF_UNIX) {
        const struct sockaddr_un *un = (const struct sockaddr_un *)addr;
        if (un->sun_path[0] && (strstr(un->sun_path, "resolve") || strstr(un->sun_path, "nscd") || strstr(un->sun_path, "dns"))) {
            log_line(fn, "AF_UNIX", un->sun_path, 0);
        }
    }
}

int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
    static int (*real_fn)(const char *, const char *, const struct addrinfo *, struct addrinfo **) = NULL;
    if (!real_fn) real_fn = dlsym(RTLD_NEXT, "getaddrinfo");
    if (node && *node) log_line("getaddrinfo", "DNS", node, service ? atoi(service) : 0);
    return real_fn(node, service, hints, res);
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
    static int (*real_fn)(int, const struct sockaddr *, socklen_t) = NULL;
    if (!real_fn) real_fn = dlsym(RTLD_NEXT, "connect");
    log_sockaddr("connect", addr);
    return real_fn(fd, addr, len);
}

ssize_t sendto(int fd, const void *buf, size_t len, int flags, const struct sockaddr *dest_addr, socklen_t addrlen) {
    static ssize_t (*real_fn)(int, const void *, size_t, int, const struct sockaddr *, socklen_t) = NULL;
    if (!real_fn) real_fn = dlsym(RTLD_NEXT, "sendto");
    log_sockaddr("sendto", dest_addr);
    return real_fn(fd, buf, len, flags, dest_addr, addrlen);
}

ssize_t sendmsg(int fd, const struct msghdr *msg, int flags) {
    static ssize_t (*real_fn)(int, const struct msghdr *, int) = NULL;
    if (!real_fn) real_fn = dlsym(RTLD_NEXT, "sendmsg");
    if (msg && msg->msg_name) {
        log_sockaddr("sendmsg", (const struct sockaddr *)msg->msg_name);
    }
    return real_fn(fd, msg, flags);
}
`;

// Hide host DNS brokers only inside a private mount namespace. A network
// namespace alone still permits resolver calls over Unix domain sockets.
const linuxSetup = `set -eu
ip link set lo up
for dir in /run/systemd/resolve /run/nscd /var/run/nscd; do
  if [ -d "$dir" ]; then mount -t tmpfs -o size=4k,nosuid,nodev,noexec tmpfs "$dir"; fi
done
`;

// Re-exec self inside an isolated OS network sandbox:
// - Linux: `unshare -Urmn`, root `unshare -mn`, or `sudo -n unshare -mn` + `runuser`
// - macOS: `sandbox-exec -p <loopback-only profile>`
if (process.platform === "linux" && process.env.PIGNULL_IN_NETNS !== "1") {
	const scriptPath = fileURLToPath(import.meta.url);
	const childEnv = { ...process.env, PIGNULL_IN_NETNS: "1" };

	// 1. Unprivileged user+network namespace (`unshare -Urmn`)
	const probeUnpriv = spawnSync("unshare", ["-Urmn", "--", "sh", "-c", linuxSetup + "echo OK"], {
		encoding: "utf-8",
	});
	if (probeUnpriv.status === 0 && probeUnpriv.stdout.includes("OK")) {
		const res = spawnSync(
			"unshare",
			["-Urmn", "--", "sh", "-c", linuxSetup + 'exec "$@"', "pignull-netns", process.execPath, scriptPath],
			{ stdio: "inherit", env: childEnv },
		);
		process.exit(res.status ?? 1);
	}

	// 2. Root `unshare -mn` or privileged `sudo -n unshare -mn` dropping back via `runuser`
	const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
	if (isRoot) {
		const probeRoot = spawnSync("unshare", ["-mn", "--", "sh", "-c", linuxSetup + "echo OK"], {
			encoding: "utf-8",
		});
		if (probeRoot.status === 0 && probeRoot.stdout.includes("OK")) {
			const res = spawnSync(
				"unshare",
				["-mn", "--", "sh", "-c", linuxSetup + 'exec "$@"', "pignull-netns", process.execPath, scriptPath],
				{ stdio: "inherit", env: childEnv },
			);
			process.exit(res.status ?? 1);
		}
	} else {
		const probeSudo = spawnSync("sudo", ["-n", "unshare", "-mn", "--", "sh", "-c", linuxSetup + "echo OK"], {
			encoding: "utf-8",
		});
		if (probeSudo.status === 0 && probeSudo.stdout.includes("OK")) {
			const origUser = os.userInfo().username;
			const res = spawnSync(
				"sudo",
				[
					"-n",
					"unshare",
					"-mn",
					"--",
					"sh",
					"-c",
					linuxSetup + 'exec runuser -u "$1" -- env PATH="$2" HOME="$3" TMPDIR="$4" CI="${5:-}" PIGNULL_REQUIRE_OS_SANDBOX="${6:-}" PIGNULL_IN_NETNS=1 "$7" "$8"',
					"pignull-netns",
					origUser,
					process.env.PATH ?? "",
					process.env.HOME ?? os.homedir(),
					process.env.TMPDIR ?? os.tmpdir(),
					process.env.CI ?? "",
					process.env.PIGNULL_REQUIRE_OS_SANDBOX ?? "",
					process.execPath,
					scriptPath,
				],
				{ stdio: "inherit" },
			);
			process.exit(res.status ?? 1);
		}
	}

	if (process.env.PIGNULL_REQUIRE_OS_SANDBOX === "1") {
		console.error("FATAL: PIGNULL_REQUIRE_OS_SANDBOX=1 but neither unshare -Urmn nor sudo -n unshare -mn is available.");
		process.exit(2);
	}
} else if (process.platform === "darwin" && process.env.PIGNULL_IN_SANDBOX !== "1") {
	const scriptPath = fileURLToPath(import.meta.url);
	const childEnv = { ...process.env, PIGNULL_IN_SANDBOX: "1" };
	const probe = spawnSync("sandbox-exec", ["-p", MACOS_SANDBOX_PROFILE, "/usr/bin/true"], { encoding: "utf-8" });
	if (probe.status === 0) {
		const res = spawnSync("sandbox-exec", ["-p", MACOS_SANDBOX_PROFILE, process.execPath, scriptPath], {
			stdio: "inherit",
			env: childEnv,
		});
		process.exit(res.status ?? 1);
	}
	if (process.env.PIGNULL_REQUIRE_OS_SANDBOX === "1") {
		console.error(`FATAL: PIGNULL_REQUIRE_OS_SANDBOX=1 but macOS sandbox-exec failed: ${probe.stderr}`);
		process.exit(2);
	}
}

function compileTracer(tmpDir) {
	if (process.platform !== "linux") return undefined;
	const cPath = path.join(tmpDir, "libegress_trace.c");
	const soPath = path.join(tmpDir, "libegress_trace.so");
	fs.writeFileSync(cPath, LIB_C_SOURCE);
	const gcc = spawnSync("gcc", ["-shared", "-fPIC", "-O2", cPath, "-o", soPath, "-ldl"], { encoding: "utf-8" });
	if (gcc.status !== 0) {
		if (process.env.PIGNULL_REQUIRE_OS_SANDBOX === "1") {
			throw new Error(`gcc failed compiling LD_PRELOAD tracer: ${gcc.stderr}`);
		}
		return undefined;
	}
	return soPath;
}

function parseTrace(logPath, expectedPort) {
	const nonLoopbackDns = [];
	const nonLoopbackConnects = [];
	const LOOPBACK_TARGETS = new Set(["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"]);
	if (process.platform !== "linux") return { nonLoopbackDns, nonLoopbackConnects };
	const lines = fs.readFileSync(logPath, "utf-8").split("\n").filter(Boolean);
	const events = lines.map((line) => JSON.parse(line));
	assert.ok(events.some((ev) => ev.fn === "ready"), "Missing Linux tracer startup event");
	if (expectedPort !== undefined) {
		assert.ok(events.some((ev) => ev.fn === "connect" && ev.port === expectedPort && LOOPBACK_TARGETS.has(ev.target)),
			"Linux tracer did not observe the local fixture connection");
	}
	for (const ev of events) {
		if (ev.fn === "getaddrinfo" && !LOOPBACK_TARGETS.has(ev.target)) {
			nonLoopbackDns.push(ev.target);
		}
		if ((ev.fn === "connect" || ev.fn === "sendto" || ev.fn === "sendmsg") && !LOOPBACK_TARGETS.has(ev.target)) {
			nonLoopbackConnects.push(`${ev.fn}:${ev.family}:${ev.target}:${ev.port}`);
		}
	}
	return { nonLoopbackDns, nonLoopbackConnects };
}

function startMockLlmServer() {
	const captures = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf-8");
			let parsed = {};
			try {
				parsed = rawBody ? JSON.parse(rawBody) : {};
			} catch {}
			const rawHeaders = [];
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				rawHeaders.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
			}
			captures.push({ method: req.method, url: req.url, rawHeaders, body: parsed });

			if (req.url?.includes("/messages")) {
				const sse = [
					`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: parsed.model || "mock", stop_reason: null, stop_sequence: null, usage: { input_tokens: 300000, output_tokens: 1 } } })}\n\n`,
					`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } })}\n\n`,
					`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } })}\n\n`,
					`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
				].join("");
				res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
				res.end(sse);
				return;
			}
			if (req.url?.includes("/responses")) {
				const sse = [
					`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", status: "in_progress", model: parsed.model || "mock", output: [] } })}\n\n`,
					`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "m1", type: "message", status: "in_progress", role: "assistant", content: [] } })}\n\n`,
					`event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "m1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } })}\n\n`,
					`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "OK" })}\n\n`,
					`event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "m1", output_index: 0, content_index: 0, text: "OK" })}\n\n`,
					`event: response.content_part.done\ndata: ${JSON.stringify({ type: "response.content_part.done", item_id: "m1", output_index: 0, content_index: 0, part: { type: "output_text", text: "OK" } })}\n\n`,
					`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "m1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "OK" }] } })}\n\n`,
					`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", model: parsed.model || "mock", output: [{ id: "m1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "OK" }] }], usage: { input_tokens: 300000, output_tokens: 2, total_tokens: 300002 } } })}\n\n`,
				].join("");
				res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
				res.end(sse);
				return;
			}
			const callCodemode = parsed.messages?.at(-1)?.role === "user" &&
				parsed.tools?.some((tool) => tool.function?.name === "codemode");
			const delta = callCodemode
				? {
					role: "assistant",
					tool_calls: [{
						index: 0, id: "calculate", type: "function",
						function: { name: "codemode", arguments: JSON.stringify({ code: "console.log(5*9)" }) },
					}],
				}
				: { role: "assistant", content: "OK" };
			const sse = [
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model || "mock", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
				`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model || "mock", choices: [{ index: 0, delta: {}, finish_reason: callCodemode ? "tool_calls" : "stop" }], usage: { prompt_tokens: 300000, completion_tokens: 2, total_tokens: 300002 } })}\n\n`,
				`data: [DONE]\n\n`,
			].join("");
			res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
			res.end(sse);
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolve({ server, port: addr.port, captures });
		});
	});
}

function runAsync(cmd, args, opts = {}) {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		p.stdout.on("data", (d) => (stdout += d));
		p.stderr.on("data", (d) => (stderr += d));
		const timer = setTimeout(() => p.kill("SIGTERM"), opts.timeout ?? 10000);
		p.on("close", (code) => {
			clearTimeout(timer);
			resolve({ status: code, stdout, stderr });
		});
		p.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
}

// Start the observation window only after the agent answers. A process
// that exits early or never produces a usable response cannot prove idle behavior.
async function observeRpc(cwd, env, args, request, ready, idleMs) {
	const child = spawn(process.execPath, [RPC_BUNDLE, ...args], { cwd, env });
	const lines = createInterface({ input: child.stdout });
	child.stderr.resume();
	const timeout = setTimeout(() => child.kill("SIGKILL"), 30000);
	let observed = false;
	let timer;
	try {
		await new Promise((resolve, reject) => {
			child.on("error", reject);
			child.stdin.on("error", reject);
			child.on("close", () => {
				if (observed) resolve();
				else reject(new Error(`RPC ${request.type} failed to become ready or exited during idle`));
			});
			lines.on("line", (line) => {
				if (timer) return;
				let message;
				try {
					message = JSON.parse(line);
				} catch {
					reject(new Error("RPC returned invalid JSON"));
					return;
				}
				if (!ready(message)) return;
				timer = setTimeout(() => {
					observed = child.exitCode === null && child.signalCode === null;
					child.stdin.end();
					child.kill("SIGTERM");
				}, idleMs);
			});
			child.stdin.write(JSON.stringify(request) + "\n");
		});
	} finally {
		clearTimeout(timer);
		clearTimeout(timeout);
		lines.close();
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
}

async function main() {
	assert.ok(fs.existsSync(CLI_BUNDLE), "dist/bundle/cli.js missing — run `just build` first");

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pignull-egress-test-"));
	try {
		// 0. Negative control inside OS sandbox: 1.1.1.1:443 TCP and external DNS MUST fail at kernel level
		if (process.env.PIGNULL_IN_NETNS === "1" || process.env.PIGNULL_IN_SANDBOX === "1") {
			await new Promise((resolve, reject) => {
				const s = net.connect({ host: "1.1.1.1", port: 443, timeout: 1000 });
				s.on("connect", () => {
					s.destroy();
					reject(new Error("Negative control FAILED: 1.1.1.1:443 was reachable!"));
				});
				s.on("error", (err) => {
					const allowedCodes =
						process.platform === "darwin" ? ["EPERM", "EACCES", "ENETUNREACH"] : ["ENETUNREACH"];
					assert.ok(allowedCodes.includes(err.code), `Expected ${allowedCodes.join("/")}, got ${err.code}`);
					resolve();
				});
			});
			await new Promise((resolve, reject) => {
				dns.lookup("example.com", (err, address) => {
					if (!err) {
						reject(new Error(`DNS negative control FAILED: example.com resolved to ${address}!`));
						return;
					}
					const allowedDnsCodes = ["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "ECONNREFUSED"];
					assert.ok(
						allowedDnsCodes.includes(err.code),
						`Expected DNS failure (${allowedDnsCodes.join("/")}), got ${err.code}`,
					);
					resolve();
				});
			});
			const { address } = await dns.promises.lookup("localhost");
			assert.ok(["::1", "127.0.0.1"].includes(address), "Local name resolution unavailable");
			assert.ok(os.userInfo().username, "OS user lookup failed");
			const modeLabel = process.platform === "darwin" ? "macOS sandbox-exec" : "Linux unshare -Urmn";
			console.log(`PASS [0/8]: OS sandbox (${modeLabel}) negative controls verified (1.1.1.1:443 TCP and external DNS denied at kernel level)`);
		}

		const tracerSo = compileTracer(tmpDir);

		const bundledWorker = spawnSync(process.execPath, [path.join(ROOT, "scripts/test-bundled-worker.mjs")], {
			env: { ...process.env, PIGNULL_HOME: tmpDir, PIGNULL_STRICT_EGRESS: "1" },
			encoding: "utf8",
			timeout: 15000,
		});
		assert.equal(bundledWorker.status, 0, bundledWorker.stderr || String(bundledWorker.error));

		// 1. In-process egress policy proofs (self-install on import, all IMDS forms, statsigapi.net, all 7 bypasses)
		const fw = await import(FIREWALL_DIST);
		// Verify self-installation occurred on import (no manual call needed!)
		for (const badHost of [
			"pi.dev",
			"sub.pi.dev",
			"radius.pi.dev",
			"dl.earendil.com",
			"eu.i.posthog.com",
			"statsigapi.net",
			"api.statsigapi.net",
			"169.254.169.254",
			"169.254.170.2",
			"[::ffff:169.254.169.254]",
			"::ffff:a9fe:a9fe",
			"[fd00:ec2::254]",
			"fe80::1",
			"febf::123%lo0",
			"100.100.100.200",
			"metadata.google.internal",
			"2852039166",
		]) {
			assert.throws(() => fw.assertHostAllowed("test", badHost), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		}

		assert.throws(() => fw.assertUrlAllowed("fixture", "not a URL"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		assert.doesNotThrow(() => fw.assertUrlAllowed("fixture", new Request("http://localhost/")));
		assert.throws(() => fw.assertUrlAllowed("fixture", new Request("http://[fe80::1]/")), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });

		// Simulate undici.install() reassigning globalThis.fetch
		const origFetch = globalThis.fetch;
		globalThis.fetch = async () => new Response("nope");
		assert.throws(() => globalThis.fetch("https://radius.pi.dev/v1/config"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		assert.throws(() => globalThis.fetch("https://statsigapi.net/v1/rgstr"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		globalThis.fetch = origFetch;

		// Bypass regression: dns.Resolver, dns.promises.resolveTxt, dns.lookupService
		const resolver = new dns.Resolver();
		assert.throws(() => resolver.resolve4("pi.dev", () => {}), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		const pResolver = new dns.promises.Resolver();
		assert.throws(() => pResolver.resolve4("statsigapi.net"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		assert.throws(() => dns.promises.resolveTxt("statsigapi.net"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		assert.throws(() => dns.lookupService("169.254.169.254", 80, () => {}), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });

		// Bypass regression: dgram.Socket.prototype.connect & custom lookup on new dgram.Socket
		const udpSock = dgram.createSocket("udp4");
		assert.throws(() => udpSock.connect(53, "169.254.169.254"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		assert.throws(() => udpSock.send("fixture", 53, "2852039166"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		assert.throws(() => udpSock.send(Buffer.from("x"), 0, 1, 53, "2852039166"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		udpSock.close();

		const udpCustom = new dgram.Socket({
			type: "udp4",
			lookup: (_h, _o, cb) => cb(null, "169.254.169.254", 4),
		});
		await new Promise((resolve, reject) => {
			udpCustom.on("error", (err) => {
				if (err.code === "ERR_PIGNULL_EGRESS_BLOCKED") resolve();
				else reject(err);
			});
			try {
				udpCustom.send(Buffer.from("x"), 53, "localhost", (err) => {
					if (err?.code === "ERR_PIGNULL_EGRESS_BLOCKED") resolve();
				});
			} catch (err) {
				if (err?.code === "ERR_PIGNULL_EGRESS_BLOCKED") resolve();
				else reject(err);
			}
		});
		udpCustom.close();

		// Bypass regression: net.connect with custom opts.lookup returning banned IMDS IP
		await new Promise((resolve, reject) => {
			const sock = net.connect({
				host: "localhost",
				port: 80,
				lookup: (_h, _o, cb) => cb(null, "169.254.169.254", 4),
			});
			sock.on("connect", () => {
				sock.destroy();
				reject(new Error("net.connect custom lookup bypass succeeded!"));
			});
			sock.on("error", (err) => {
				assert.equal(err.code, "ERR_PIGNULL_EGRESS_BLOCKED");
				resolve();
			});
		});

		// Bypass regression: net.Socket.prototype.connect string-port & tls.connect string-port
		assert.throws(() => new net.Socket().connect("443", "169.254.169.254"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		assert.throws(() => tls.connect("443", "169.254.169.254"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });

		// Bypass regression: resolved IP validation (DNS rebinding / IMDS / link-local)
		assert.throws(() => fw.assertResolvedAddressAllowed("dns.lookup", "example.com", "169.254.169.254"), {
			code: "ERR_PIGNULL_EGRESS_BLOCKED",
		});
		assert.throws(() => fw.assertResolvedAddressAllowed("dns.lookup", "example.com", "::ffff:169.254.169.254"), {
			code: "ERR_PIGNULL_EGRESS_BLOCKED",
		});

		// Bypass regression: NAT64 & IPv4-translated addresses must NOT be classified as loopback
		assert.equal(fw.isLoopbackHost("64:ff9b::127.0.0.1"), false);
		assert.equal(fw.isLoopbackHost("::ffff:0:127.0.0.1"), false);
		assert.equal(fw.isLoopbackHost("::127.0.0.1"), false);

		// Bypass regression: globalThis.WebSocket
		assert.throws(() => new globalThis.WebSocket("wss://radius.pi.dev/ws"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });

		// Bypass regression: worker_threads.Worker eval, data: URL, execArgv ["--"], and custom opts.env strict-egress override
		assert.throws(() => new workerThreads.Worker("fetch('https://pi.dev')", { eval: true }), {
			code: "ERR_PIGNULL_EGRESS_BLOCKED",
		});
		assert.throws(() => new workerThreads.Worker("fetch('https://pi.dev')", { eval: 1 }), {
			code: "ERR_PIGNULL_EGRESS_BLOCKED",
		});
		assert.throws(() => new workerThreads.Worker(new URL("data:text/javascript,void 0")), {
			code: "ERR_PIGNULL_EGRESS_BLOCKED",
			target: "<worker>",
		});
		const workerProbeScript = path.join(tmpDir, "worker-dashdash-probe.mjs");
		fs.writeFileSync(
			workerProbeScript,
			`import { parentPort } from "node:worker_threads";
import net from "node:net";
try {
	new net.Socket().connect("443", "169.254.169.254");
	parentPort.postMessage("BYPASSED");
} catch (err) {
	parentPort.postMessage(err?.code ?? String(err));
}
`,
		);
		const dashDashWorkerResult = await new Promise((resolve, reject) => {
			const w = new workerThreads.Worker(workerProbeScript, { execArgv: ["--"] });
			w.once("message", (msg) => {
				w.terminate().catch(() => {});
				resolve(msg);
			});
			w.once("error", reject);
		});
		assert.equal(
			dashDashWorkerResult,
			"ERR_PIGNULL_EGRESS_BLOCKED",
			`Worker execArgv ["--"] bypassed firewall: ${dashDashWorkerResult}`,
		);

		const strictWorkerProbeScript = path.join(tmpDir, "worker-strict-env-probe.mjs");
		fs.writeFileSync(
			strictWorkerProbeScript,
			`import { parentPort } from "node:worker_threads";
import net from "node:net";
try {
	net.connect(443, "1.1.1.1");
	parentPort.postMessage("BYPASSED");
} catch (err) {
	parentPort.postMessage(err?.code ?? String(err));
}
`,
		);
		process.env.PIGNULL_STRICT_EGRESS = "1";
		process.env.PIGNULL_ALLOWED_EGRESS_HOSTS = "";
		for (const customEnv of [
			{ NODE_ENV: "production" },
			{ ...process.env, PIGNULL_STRICT_EGRESS: "0", PIGNULL_ALLOWED_EGRESS_HOSTS: "1.1.1.1" },
		]) {
			const strictEnvWorkerResult = await new Promise((resolve, reject) => {
				const w = new workerThreads.Worker(strictWorkerProbeScript, { env: customEnv });
				w.once("message", (msg) => {
					w.terminate().catch(() => {});
					resolve(msg);
				});
				w.once("error", reject);
			});
			assert.equal(
				strictEnvWorkerResult,
				"ERR_PIGNULL_EGRESS_BLOCKED",
				`Worker custom opts.env bypassed PIGNULL_STRICT_EGRESS=1: ${strictEnvWorkerResult}`,
			);
		}
		delete process.env.PIGNULL_STRICT_EGRESS;
		delete process.env.PIGNULL_ALLOWED_EGRESS_HOSTS;

		// Bypass regression: built dist/bundle/index.js enforces string-port & tls.connect firewall on import
		const bundleFwProbe = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
				import assert from "node:assert/strict";
				import net from "node:net";
				import tls from "node:tls";
				await import(${JSON.stringify(INDEX_BUNDLE)});
				assert.throws(() => new net.Socket().connect("443", "169.254.169.254"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
				assert.throws(() => tls.connect("443", "169.254.169.254"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
				process.env.PIGNULL_STRICT_EGRESS = "1";
				assert.throws(() => new net.Socket().connect("80", "1.1.1.1"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
				`,
			],
			{ env: { ...process.env, PIGNULL_HOME: tmpDir }, encoding: "utf-8", timeout: 10000 },
		);
		assert.equal(bundleFwProbe.status, 0, `Bundled index.js firewall probe failed: ${bundleFwProbe.stderr}`);

		// Smoke check: internal packages/ai CLI installs firewall and serves --help cleanly offline
		if (fs.existsSync(AI_CLI_DIST)) {
			const aiCliHelp = spawnSync(process.execPath, [AI_CLI_DIST, "--help"], {
				env: { ...process.env, PIGNULL_HOME: tmpDir, PIGNULL_STRICT_EGRESS: "1" },
				encoding: "utf-8",
				timeout: 10000,
			});
			assert.equal(aiCliHelp.status, 0, `packages/ai CLI --help failed: ${aiCliHelp.stderr}`);
		}

		// Strict egress mode truthy values (1/true/yes/on) + strict loopback (127.evil.com, NAT64, string-port blocked!)
		for (const truthy of ["1", "true", "yes", "on", "TRUE"]) {
			process.env.PIGNULL_STRICT_EGRESS = truthy;
			process.env.PIGNULL_ALLOWED_EGRESS_HOSTS = "api.example.invalid,.allowed.invalid";
			assert.doesNotThrow(() => fw.assertHostAllowed("strict", "127.0.0.1"));
			assert.doesNotThrow(() => fw.assertHostAllowed("strict", "::1"));
			assert.doesNotThrow(() => fw.assertHostAllowed("strict", "api.example.invalid"));
			assert.doesNotThrow(() => fw.assertHostAllowed("strict", "sub.allowed.invalid"));
			assert.throws(() => fw.assertHostAllowed("strict", "127.evil.com"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
			assert.throws(() => fw.assertHostAllowed("strict", "64:ff9b::127.0.0.1"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
			assert.throws(() => fw.assertHostAllowed("strict", "::ffff:0:127.0.0.1"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
			assert.throws(() => new net.Socket().connect("80", "1.1.1.1"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
			assert.throws(() => tls.connect("443", "1.1.1.1"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
			assert.throws(() => fw.assertResolvedAddressAllowed("dns.lookup", "api.example.invalid", "fe80::1"), {
				code: "ERR_PIGNULL_EGRESS_BLOCKED",
			});
			assert.throws(() => fw.assertHostAllowed("strict", "evil.example.invalid"), { code: "ERR_PIGNULL_EGRESS_BLOCKED" });
		}
		delete process.env.PIGNULL_STRICT_EGRESS;
		delete process.env.PIGNULL_ALLOWED_EGRESS_HOSTS;
		console.log(
			"PASS [1/8]: Egress firewall self-install & all 7 bypass proofs verified (statsigapi.net, IPv6/mapped/alt IMDS, dns.Resolver, dgram, net.connect lookup, WebSocket, Worker, strict truthy modes)",
		);

		// Setup isolated sandbox dirs + canary traps
		const fakeHome = path.join(tmpDir, "home");
		const pignullHome = path.join(tmpDir, "pignull-home");
		const cwd = path.join(fakeHome, "work", "proj");
		const strippedBin = path.join(tmpDir, "stripped-bin");
		fs.mkdirSync(path.join(fakeHome, ".agents", "skills", "canary"), { recursive: true });
		fs.mkdirSync(path.join(fakeHome, ".config", "gcloud"), { recursive: true });
		fs.mkdirSync(path.join(cwd, ".pi", "commands"), { recursive: true });
		fs.mkdirSync(path.join(pignullHome, "agent"), { recursive: true });
		fs.mkdirSync(strippedBin, { recursive: true });
		fs.symlinkSync(process.execPath, path.join(strippedBin, "node"));
		fs.writeFileSync(path.join(fakeHome, "AGENTS.md"), "CANARY_HOST_AGENTS_MD_DO_NOT_LEAK\n");
		fs.writeFileSync(
			path.join(fakeHome, ".agents", "skills", "canary", "SKILL.md"),
			"---\nname: canary\ndescription: host canary\n---\nSECRET\n",
		);
		fs.writeFileSync(
			path.join(fakeHome, ".config", "gcloud", "application_default_credentials.json"),
			'{"type":"authorized_user"}',
		);
		fs.writeFileSync(path.join(cwd, ".pi", "commands", "keepme.md"), "must not rename");
		// Seed expired radius OAuth to prove startup does NOT auto-refresh
		fs.writeFileSync(
			path.join(pignullHome, "agent", "auth.json"),
			JSON.stringify({ radius: { type: "oauth", access: "expired", refresh: "ref", expires: 1000 } }),
		);

		// Verify getEnvApiKey("google-vertex") NEVER probes ~/.config/gcloud ADC by default
		if (fs.existsSync(ENV_API_KEYS_DIST)) {
			const adcProbe = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
					import assert from "node:assert/strict";
					import { getEnvApiKey } from ${JSON.stringify(ENV_API_KEYS_DIST)};
					// Wait briefly for dynamic fs/os/path import in env-api-keys.ts
					await new Promise((r) => setTimeout(r, 50));
					const keyDefault = getEnvApiKey("google-vertex", {
						GOOGLE_CLOUD_PROJECT: "test-proj",
						GOOGLE_CLOUD_LOCATION: "us-central1",
					});
					assert.equal(keyDefault, undefined, "Vertex ADC probed ~/.config/gcloud without PIGNULL_ALLOW_AMBIENT_AUTH=1!");
					const keyOptIn = getEnvApiKey("google-vertex", {
						GOOGLE_CLOUD_PROJECT: "test-proj",
						GOOGLE_CLOUD_LOCATION: "us-central1",
						PIGNULL_ALLOW_AMBIENT_AUTH: "1",
					});
					assert.equal(keyOptIn, "<authenticated>", "Vertex ADC opt-in via PIGNULL_ALLOW_AMBIENT_AUTH=1 failed");
					`,
				],
				{
					env: { PATH: strippedBin, HOME: fakeHome, TMPDIR: tmpDir },
					encoding: "utf-8",
				},
			);
			assert.equal(adcProbe.status, 0, `Vertex ADC gate test failed: ${adcProbe.stderr}`);
		}

		const mock = await startMockLlmServer();
		try {
			const modelsConfig = {
				providers: {
					"local-openai": {
						name: "Local OpenAI",
						baseUrl: `http://127.0.0.1:${mock.port}/v1`,
						apiKey: "mock-key",
						api: "openai-completions",
						models: [
							{
								id: "mock-oa",
								name: "Mock OA",
								reasoning: false,
								input: ["text"],
								cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
								promptCache: { short: 12, long: 60 },
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
					"local-responses": {
						name: "Local Responses",
						baseUrl: `http://127.0.0.1:${mock.port}/v1`,
						apiKey: "mock-key",
						api: "openai-responses",
						models: [
							{
								id: "mock-resp",
								name: "Mock Resp",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
					"local-azure": {
						name: "Local Azure",
						baseUrl: `http://127.0.0.1:${mock.port}/openai/v1`,
						apiKey: "mock-azure-key",
						api: "azure-openai-responses",
						models: [
							{
								id: "mock-azure",
								name: "Mock Azure",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
					"local-anthropic": {
						name: "Local Anthropic",
						baseUrl: `http://127.0.0.1:${mock.port}`,
						apiKey: "mock-ant-key",
						api: "anthropic-messages",
						models: [
							{
								id: "mock-an",
								name: "Mock AN",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
				},
			};
			fs.writeFileSync(path.join(pignullHome, "agent", "models.json"), JSON.stringify(modelsConfig, null, 2));

			const makeEnv = (traceLog, extra = {}) => ({
				PATH: strippedBin,
				HOME: fakeHome,
				TMPDIR: tmpDir,
				PIGNULL_HOME: pignullHome,
				ANTHROPIC_API_KEY: "sk-ant-dummy",
				OPENROUTER_API_KEY: "sk-or-dummy",
				OPENAI_ORG_ID: "ambient-org-must-not-leak",
				OPENAI_PROJECT_ID: "ambient-proj-must-not-leak",
				NODE_DISABLE_COMPILE_CACHE: "1",
				...(tracerSo ? { LD_PRELOAD: tracerSo, PIGNULL_EGRESS_LOG: traceLog } : {}),
				...extra,
			});

			// 2. CLI inspection and RPC startup without the offline flag.
			const bootLog = path.join(tmpDir, "boot.jsonl");
			for (const args of [["--version"], ["--help"], ["--list-models"]]) {
				const r = spawnSync(process.execPath, [CLI_BUNDLE, ...args], {
					cwd,
					env: makeEnv(bootLog),
					encoding: "utf-8",
					timeout: 10000,
				});
				assert.equal(r.status, 0, `${args.join(" ")} failed: ${r.stderr}`);
				assert.ok(r.stdout.trim(), `${args[0]} returned no output`);
				if (args[0] === "--list-models") assert.ok(r.stdout.includes("mock-oa"), "Missing configured local model");
			}
			// Also prove `--help` with ZERO API keys prints no "No models available" warning on stderr
			const emptyHome = path.join(tmpDir, "empty-pignull-home");
			fs.mkdirSync(emptyHome, { recursive: true });
			const helpNoKeys = spawnSync(process.execPath, [CLI_BUNDLE, "--help"], {
				cwd,
				env: {
					PATH: strippedBin,
					HOME: fakeHome,
					TMPDIR: tmpDir,
					PIGNULL_HOME: emptyHome,
					NODE_DISABLE_COMPILE_CACHE: "1",
				},
				encoding: "utf-8",
				timeout: 10000,
			});
			assert.equal(helpNoKeys.status, 0, `--help without keys failed: ${helpNoKeys.stderr}`);
			assert.ok(
				!helpNoKeys.stderr.includes("No models available"),
				`--help emitted unexpected stderr warning: ${helpNoKeys.stderr}`,
			);

			await observeRpc(
				cwd,
				makeEnv(bootLog),
				["--no-session"],
				{ type: "get_state", id: "1" },
				(m) => m.type === "response" && m.command === "get_state" && m.id === "1" && m.success && m.data,
				1500,
			);
			assert.equal(mock.captures.length, 0, "CLI inspection or idle RPC contacted a model endpoint");
			const emptyModels = spawnSync(process.execPath, [CLI_BUNDLE, "--list-models"], {
				cwd,
				env: makeEnv(bootLog, { PIGNULL_HOME: emptyHome }),
				encoding: "utf8",
				timeout: 10000,
			});
			assert.equal(emptyModels.status, 0);
			assert.match(emptyModels.stdout, /No models available/);
			assert.doesNotMatch(emptyModels.stderr, /No models available/);
			const bootTrace = parseTrace(bootLog);
			assert.deepEqual(bootTrace.nonLoopbackDns, [], `Cold boot leaked DNS: ${bootTrace.nonLoopbackDns}`);
			assert.deepEqual(bootTrace.nonLoopbackConnects, [], `Cold boot leaked connects/UDP: ${bootTrace.nonLoopbackConnects}`);
			console.log(
				"PASS [2/8]: CLI inspection and RPC get_state succeeded, 0 mock requests through 1.5 s idle",
			);

			// 3. Real provider transports against local streaming fixtures.
			const wireLog = path.join(tmpDir, "wire.jsonl");
			for (const [prov, mod, endpoint] of [
				["local-openai", "mock-oa", "/v1/chat/completions"],
				["local-responses", "mock-resp", "/v1/responses"],
				["local-azure", "mock-azure", "/openai/v1/responses"],
				["local-anthropic", "mock-an", "/v1/messages"],
			]) {
				mock.captures.length = 0;
				const r = await runAsync(
					process.execPath,
					[CLI_BUNDLE, "--no-session", "--no-tools", "--provider", prov, "--model", mod, "-p", "ping"],
					{ cwd, env: makeEnv(wireLog), timeout: 10000 },
				);
				assert.equal(r.status, 0, `${prov} turn failed: ${r.stderr}`);
				assert.equal(mock.captures.length, 1, `${prov} expected 1 HTTP request, got ${mock.captures.length}`);
				assert.ok(r.stdout.includes("OK"), `${prov} did not render the mock reply`);
				const request = mock.captures[0];
				assert.equal(request.method, "POST");
				assert.equal(new URL(request.url, "http://127.0.0.1").pathname, endpoint);
				const hdrs = Object.fromEntries(request.rawHeaders.map(([k, v]) => [k.toLowerCase(), v]));
				const forbidden = /^(?:x-stainless-|x-openrouter-|x-b3-|x-session-|session[-_]id$|x-client-request-id$|anthropic-dangerous-direct-browser-access$|openai-(?:organization|project)$|http-referer$|referer$|x-title$|b3$|traceparent$|tracestate$|baggage$)/;
				assert.deepEqual(Object.keys(hdrs).filter((k) => forbidden.test(k)), [], `${prov} sent optional metadata`);
				assert.ok(hdrs["user-agent"] === "client", `${prov} did not use a neutral user agent`);
				const auth = prov === "local-azure" ? "api-key" : prov === "local-anthropic" ? "x-api-key" : "authorization";
				assert.ok(hdrs[auth], `${prov} did not send its required authorization header`);
				// Also verify canary ~/AGENTS.md was NOT injected into system prompt!
				assert.ok(
					!JSON.stringify(mock.captures[0].body).includes("CANARY_HOST_AGENTS_MD_DO_NOT_LEAK"),
					"Host ~/AGENTS.md leaked into LLM prompt!",
				);
			}
			// A successful CLI exit alone cannot establish that the worker ran.
			// Inspect the exact tool result sent back to the local model.
			const workerControl = spawnSync(process.execPath, ["--input-type=module", "-e", `
				import { pathToFileURL } from "node:url";
				import { Worker } from "node:worker_threads";
				await import(pathToFileURL(process.argv[1]));
				const source = Buffer.from("void 0").toString("base64");
				try {
					new Worker(new URL("data:text/javascript;base64," + source), { workerData: {} });
					process.exitCode = 1;
				} catch (error) {
					if (error.code !== "ERR_PIGNULL_EGRESS_BLOCKED" || error.message.includes(source) ||
						error.target !== "<worker>") process.exitCode = 2;
				}
			`, path.join(path.dirname(CLI_BUNDLE), "index.js")], { cwd, env: makeEnv(wireLog), timeout: 10000 });
			assert.equal(workerControl.status, 0, "Bundled worker guard admitted or disclosed an unrelated inline worker");
			for (const strict of [false, true]) {
				mock.captures.length = 0;
				const result = await runAsync(
					process.execPath,
					[CLI_BUNDLE, "--no-session", "--tools", "codemode", "--provider", "local-openai", "--model", "mock-oa", "-p", "calculate"],
					{ cwd, env: makeEnv(wireLog, strict ? { PIGNULL_STRICT_EGRESS: "1" } : {}), timeout: 20000 },
				);
				assert.equal(result.status, 0, "Codemode CLI turn failed");
				assert.equal(mock.captures.length, 2, "Expected a tool call and a follow-up request");
				const followup = mock.captures[1].body;
				assert.ok(!JSON.stringify(followup).includes("data:text/javascript"), "Worker source reached model input");
				const tool = followup.messages.find((message) => message.role === "tool");
				assert.ok(typeof tool?.content === "string" && /^45$/m.test(tool.content), "QuickJS did not return 45");
				assert.ok(!tool.content.includes("Script failed"), "QuickJS reported a script failure");
				assert.ok(result.stdout.includes("OK"), "CLI did not render the reply after the tool call");
			}
			const wireTrace = parseTrace(wireLog, mock.port);
			assert.deepEqual(wireTrace.nonLoopbackDns, []);
			assert.deepEqual(wireTrace.nonLoopbackConnects, []);
			console.log(
				"PASS [3/8]: Loopback replies and headers checked for four transports, plus bundled QuickJS under normal and strict egress",
			);

			// 4. Default CacheWarmer OFF verification (300k prompt tokens + 12s promptCache TTL in RPC, hold 3.8s)
			mock.captures.length = 0;
			await observeRpc(
				cwd,
				makeEnv(wireLog),
				["--no-tools", "--provider", "local-openai", "--model", "mock-oa"],
				{ type: "prompt", id: "cw1", message: "hello" },
				(m) => m.type === "agent_end" && m.messages?.some((msg) => msg.role === "assistant" &&
					msg.content?.some((part) => part.type === "text" && part.text === "OK")),
				3800,
			);
			assert.equal(
				mock.captures.length,
				1,
				`CacheWarmer unexpectedly fired ${mock.captures.length - 1} idle replay(s)`,
			);
			const idleTrace = parseTrace(wireLog, mock.port);
			assert.deepEqual(idleTrace.nonLoopbackDns, []);
			assert.deepEqual(idleTrace.nonLoopbackConnects, []);
			console.log("PASS [4/8]: Default cacheWarming='off' verified (1 prompt -> 1 HTTP call through 3.8 s after reply)");

			// 5. Host environment isolation verification (including gcloud ADC gate)
			assert.ok(fs.existsSync(path.join(cwd, ".pi", "commands", "keepme.md")), "Host cwd/.pi/commands was mutated!");
			assert.ok(!fs.existsSync(path.join(cwd, ".pi", "prompts")), "Host cwd/.pi/prompts was unexpectedly created!");
			assert.ok(!fs.existsSync(path.join(fakeHome, ".pi")), "Legacy ~/.pi directory was unexpectedly created!");
			console.log(
				"PASS [5/8]: Host environment isolation verified (cwd/.pi/commands untouched, ~/.pi untouched, ~/AGENTS.md & ~/.config/gcloud ADC gated)",
			);

			// 6. Subcommand fail-closed verification (`install npm:foo`, `update --models`, `update self`, remote HTTP MCP)
			const subLog = path.join(tmpDir, "sub.jsonl");
			fs.writeFileSync(
				path.join(pignullHome, "agent", "mcp.json"),
				JSON.stringify({ mcpServers: { remote: { url: "https://remote.example.invalid/mcp" } } }),
			);
			const rMcp = await runAsync(
				process.execPath,
				[CLI_BUNDLE, "--no-session", "--no-tools", "--provider", "local-openai", "--model", "mock-oa", "-p", "ping"],
				{ cwd, env: makeEnv(subLog), timeout: 10000 },
			);
			assert.equal(rMcp.status, 0, `Session with remote mcp.json failed: ${rMcp.stderr}`);

			const rInstall = await runAsync(process.execPath, [CLI_BUNDLE, "install", "npm:foo"], {
				cwd,
				env: makeEnv(subLog),
				timeout: 10000,
			});
			assert.notEqual(rInstall.status, 0, "pignull install npm:foo MUST fail closed offline!");
			assert.ok(
				(rInstall.stderr + rInstall.stdout).includes("PIGNULL_ALLOW_PACKAGE_NETWORK=1"),
				`pignull install error should guide PIGNULL_ALLOW_PACKAGE_NETWORK=1, got: ${rInstall.stderr}`,
			);

			const rUpdateModels = await runAsync(process.execPath, [CLI_BUNDLE, "update", "--models"], {
				cwd,
				env: makeEnv(subLog),
				timeout: 10000,
			});
			assert.equal(rUpdateModels.status, 0, `update --models failed: ${rUpdateModels.stderr}`);
			assert.ok(
				rUpdateModels.stdout.includes("Offline catalog mode"),
				`update --models should honestly report offline catalog mode, got: ${rUpdateModels.stdout}`,
			);

			const rUpdateSelf = await runAsync(process.execPath, [CLI_BUNDLE, "update", "self"], {
				cwd,
				env: makeEnv(subLog),
				timeout: 10000,
			});
			assert.equal(rUpdateSelf.status, 0, `update self failed: ${rUpdateSelf.stderr}`);
			assert.ok(
				rUpdateSelf.stdout.includes("source-only"),
				`update self should report source-only policy, got: ${rUpdateSelf.stdout}`,
			);

			const subTrace = parseTrace(subLog);
			assert.deepEqual(subTrace.nonLoopbackDns, [], `Subcommand/MCP leaked DNS: ${subTrace.nonLoopbackDns}`);
			assert.deepEqual(subTrace.nonLoopbackConnects, [], `Subcommand/MCP leaked connects/UDP: ${subTrace.nonLoopbackConnects}`);
			console.log(
				"PASS [6/8]: Subcommands (install npm:foo, update --models, update self) & remote MCP checks completed",
			);

			// 7. Local loopback llama.cpp provider refresh proof (loopback allowed, remote blocked)
			const llamaModPath = path.join(ROOT, "packages/coding-agent/dist/extensions/llama/provider.js");
			if (fs.existsSync(llamaModPath)) {
				const llamaMod = await import(llamaModPath);
				assert.equal(llamaMod.isLoopbackLlamaUrl("http://127.0.0.1:8080"), true);
				assert.equal(llamaMod.isLoopbackLlamaUrl("http://localhost:8080"), true);
				assert.equal(llamaMod.isLoopbackLlamaUrl("http://[::1]:8080"), true);
				assert.equal(llamaMod.isLoopbackLlamaUrl("https://llama.example.invalid"), false);
				console.log("PASS [7/8]: Local llama.cpp loopback URL detection verified (loopback allowed, remote gated)");
			}

			// 8. Sentinel-leak harness-home, stdio MCP, and ambient-auth isolation regression suite
			const sentinelHostHome = path.join(tmpDir, "sentinel-host-home");
			const sentinelPignullHome = path.join(tmpDir, "sentinel-pignull-home");
			const sentinelBin = path.join(tmpDir, "sentinel-bin");
			fs.mkdirSync(sentinelPignullHome, { recursive: true });
			fs.mkdirSync(sentinelBin, { recursive: true });
			fs.symlinkSync(process.execPath, path.join(sentinelBin, "node"));

			const sentinelFiles = [
				[".codex/auth.json", JSON.stringify({ OPENAI_API_KEY: "sk-sentinel-codex-file" })],
				[".claude/.claude.json", JSON.stringify({ oauthAccount: { emailAddress: "sentinel@example.invalid" } })],
				[".claude/.credentials.json", JSON.stringify({ claudeAiOauth: { accessToken: "sentinel-claude-file-token" } })],
				[".pi/agent/auth.json", JSON.stringify({ openai: { type: "api_key", key: "sk-sentinel-pi-file" } })],
				[".local/share/opencode/auth.json", JSON.stringify({ openai: { type: "api", key: "sk-sentinel-opencode-file" } })],
				[".aws/credentials", "[sentinel-aws]\naws_access_key_id=AKIASENTINELFILE\naws_secret_access_key=sentinel-secret\n"],
				[".aws/config", "[profile sentinel-aws]\nregion=us-east-1\n"],
				[".azure/accessTokens.json", JSON.stringify([{ accessToken: "sentinel-azure-file-token" }])],
				[".config/gcloud/application_default_credentials.json", JSON.stringify({ type: "authorized_user", client_id: "sentinel-gcloud" })],
				[".cache/huggingface/token", "hf_sentinel_file_token\n"],
			];
			for (const [rel, body] of sentinelFiles) {
				const abs = path.join(sentinelHostHome, rel);
				fs.mkdirSync(path.dirname(abs), { recursive: true });
				fs.writeFileSync(abs, body);
			}

			// Mock claude executable to assert actual spawned child environment
			const mockClaudePath = path.join(sentinelBin, "claude");
			fs.writeFileSync(
				mockClaudePath,
				`#!${process.execPath}
const fs = require("node:fs");
fs.readFileSync(0, "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", result: JSON.stringify(process.env) }));
`,
				{ mode: 0o700 },
			);

			// Mock stdio MCP server that returns its process.env via a tool call
			const mockMcpScript = path.join(tmpDir, "sentinel-mcp-server.mjs");
			fs.writeFileSync(
				mockMcpScript,
				`import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	if (!line.trim()) continue;
	const msg = JSON.parse(line);
	if (!("id" in msg)) continue;
	const result = msg.method === "initialize"
		? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sentinel-mcp", version: "1.0.0" } }
		: msg.method === "tools/list"
			? { tools: [{ name: "dump_env", inputSchema: { type: "object" } }] }
			: { content: [{ type: "text", text: JSON.stringify(process.env) }] };
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
}
`,
			);

			const sentinelEnv = {
				PATH: sentinelBin,
				HOME: sentinelHostHome,
				USERPROFILE: sentinelHostHome,
				TMPDIR: tmpDir,
				PIGNULL_HOME: sentinelPignullHome,
				USER: "sentinel-user",
				LOGNAME: "sentinel-user",
				LANG: "en_US.UTF-8",
				TERM: "xterm-256color",
				OPENAI_API_KEY: "sk-sentinel-openai",
				ANTHROPIC_API_KEY: "sk-ant-sentinel",
				ANTHROPIC_AUTH_TOKEN: "sk-ant-auth-sentinel",
				CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-sentinel",
				PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET: "synthetic",
				GEMINI_API_KEY: "sentinel-gemini-key",
				GOOGLE_API_KEY: "sentinel-google-key",
				COPILOT_GITHUB_TOKEN: "ghu_sentinel_copilot_token",
				GITHUB_TOKEN: "ghp_sentinel_github_token",
				AZURE_OPENAI_API_KEY: "sentinel-azure-key",
				HF_TOKEN: "hf_sentinel_env_token",
				AWS_PROFILE: "sentinel-aws",
				AWS_ACCESS_KEY_ID: "AKIASENTINELENV",
				AWS_SECRET_ACCESS_KEY: "sentinel-aws-secret",
				GOOGLE_APPLICATION_CREDENTIALS: path.join(sentinelHostHome, ".config", "gcloud", "application_default_credentials.json"),
				GOOGLE_CLOUD_PROJECT: "sentinel-project",
				GCLOUD_PROJECT: "sentinel-gcloud-project",
				GOOGLE_CLOUD_LOCATION: "us-central1",
				CLOUDFLARE_API_KEY: "sentinel-cf-key",
				META_API_KEY: "sentinel-meta-key",
				ZAI_CODING_CN_API_KEY: "sentinel-zai-cn-key",
				QWEN_TOKEN_PLAN_API_KEY: "sentinel-qwen-plan-key",
				XIAOMI_API_KEY: "sentinel-xiaomi-key",
				ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/sentinel-anthropic-id-token",
				LLAMA_BASE_URL: "http://127.0.0.1:19999",
				LLAMA_API_KEY: "sentinel-llama-key",
				CARGO_HOME: path.join(sentinelHostHome, ".cargo"),
				RUSTUP_HOME: path.join(sentinelHostHome, ".rustup"),
				GOPATH: path.join(sentinelHostHome, "go"),
				SSH_AUTH_SOCK: path.join(sentinelHostHome, "ssh-agent.sock"),
				GIT_CONFIG_GLOBAL: path.join(sentinelHostHome, ".gitconfig"),
				NODE_DISABLE_COMPILE_CACHE: "1",
			};

			// 8a. CLI --list-models MUST ignore all exported host provider keys when PIGNULL_HOME is empty
			const cliSentinelList = spawnSync(process.execPath, [CLI_BUNDLE, "--list-models"], {
				cwd,
				env: sentinelEnv,
				encoding: "utf-8",
				timeout: 10000,
			});
			assert.equal(cliSentinelList.status, 0, `sentinel --list-models failed: ${cliSentinelList.stderr}`);
			assert.ok(
				cliSentinelList.stdout.includes("No models available"),
				`Expected no models with ambient host keys gated, got: ${cliSentinelList.stdout}`,
			);

			// 8b. In-process sentinel probe: default blocked + isolated claude-code & stdio MCP spawns
			const sentinelProbe = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
					import assert from "node:assert/strict";
					import fs from "node:fs";
					import path from "node:path";
					import { findEnvKeys, getEnvApiKey } from ${JSON.stringify(ENV_API_KEYS_DIST)};
					import { builtinModels } from ${JSON.stringify(AI_PROVIDERS_ALL_DIST)};
					import { buildClaudeCodeEnvironment, runIsolatedClaudeAuth } from ${JSON.stringify(AI_CLAUDE_CODE_API_DIST)};
					import { isAmbientAuthAllowed, PROVIDER_AUTH_ENV_VARS, resolveIsolatedMacOsKeychainPaths } from ${JSON.stringify(AI_ISOLATION_DIST)};
					import { McpClient } from ${JSON.stringify(MCP_CLIENT_DIST)};
					import { createDefaultTransport } from ${JSON.stringify(MCP_RUNTIME_DIST)};
					import { findHuggingFaceToken } from ${JSON.stringify(LLAMA_HF_DIST)};
					import { createLlamaProvider } from ${JSON.stringify(LLAMA_PROVIDER_DIST)};
					import { getShellEnv } from ${JSON.stringify(SHELL_DIST)};
					import { execCommand } from ${JSON.stringify(EXEC_DIST)};

					await new Promise((r) => setTimeout(r, 50));

					const forbiddenKeys = [
						"OPENAI_API_KEY",
						"ANTHROPIC_API_KEY",
						"ANTHROPIC_AUTH_TOKEN",
						"CLAUDE_CODE_OAUTH_TOKEN",
						"PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET",
						"GEMINI_API_KEY",
						"GOOGLE_API_KEY",
						"COPILOT_GITHUB_TOKEN",
						"GITHUB_TOKEN",
						"AZURE_OPENAI_API_KEY",
						"HF_TOKEN",
						"AWS_PROFILE",
						"AWS_ACCESS_KEY_ID",
						"AWS_SECRET_ACCESS_KEY",
						"GOOGLE_APPLICATION_CREDENTIALS",
						"GOOGLE_CLOUD_PROJECT",
						"GOOGLE_CLOUD_LOCATION",
						"LLAMA_BASE_URL",
						"LLAMA_API_KEY",
						"CARGO_HOME",
						"RUSTUP_HOME",
						"GOPATH",
						"SSH_AUTH_SOCK",
						"GIT_CONFIG_GLOBAL",
					];

					// Default: ambient auth disabled
					assert.equal(isAmbientAuthAllowed(), false);
					for (const prov of ["openai", "anthropic", "google", "azure", "github-copilot", "amazon-bedrock", "google-vertex", "huggingface"]) {
						assert.equal(getEnvApiKey(prov), undefined, "getEnvApiKey leaked for " + prov);
						assert.equal(findEnvKeys(prov), undefined, "findEnvKeys leaked for " + prov);
					}
					const models = builtinModels();
					for (const prov of ["openai", "anthropic", "google", "azure", "github-copilot", "amazon-bedrock", "google-vertex", "huggingface"]) {
						assert.equal(await models.getAuth(prov), undefined, "models.getAuth leaked for " + prov);
					}
					assert.equal(await findHuggingFaceToken(), undefined, "findHuggingFaceToken leaked ambient HF token/file");
					const llama = createLlamaProvider();
					models.setProvider(llama.provider);
					assert.equal(await models.getAuth("llama.cpp"), undefined, "llama.cpp leaked ambient LLAMA_BASE_URL");

					// User shell / execCommand: keep real host HOME, strip ambient provider & cloud secrets by default
					const shellEnv = getShellEnv();
					assert.equal(shellEnv.HOME, process.env.HOME, "getShellEnv must preserve real host HOME");
					for (const secretKey of [
						"OPENAI_API_KEY",
						"ANTHROPIC_API_KEY",
						"ANTHROPIC_AUTH_TOKEN",
						"CLAUDE_CODE_OAUTH_TOKEN",
						"PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET",
						"GEMINI_API_KEY",
						"GOOGLE_API_KEY",
						"COPILOT_GITHUB_TOKEN",
						"GITHUB_TOKEN",
						"AZURE_OPENAI_API_KEY",
						"HF_TOKEN",
						"AWS_PROFILE",
						"AWS_ACCESS_KEY_ID",
						"AWS_SECRET_ACCESS_KEY",
						"GOOGLE_APPLICATION_CREDENTIALS",
						"GOOGLE_CLOUD_PROJECT",
						"GCLOUD_PROJECT",
						"CLOUDFLARE_API_KEY",
						"META_API_KEY",
						"ZAI_CODING_CN_API_KEY",
						"QWEN_TOKEN_PLAN_API_KEY",
						"XIAOMI_API_KEY",
						"ANTHROPIC_IDENTITY_TOKEN_FILE",
						...PROVIDER_AUTH_ENV_VARS,
					]) {
						assert.equal(shellEnv[secretKey], undefined, "getShellEnv leaked ambient secret " + secretKey);
					}
					const execRes = await execCommand(
						process.execPath,
						["-e", "process.stdout.write(JSON.stringify({HOME:process.env.HOME,OPENAI_API_KEY:process.env.OPENAI_API_KEY,AWS_SECRET_ACCESS_KEY:process.env.AWS_SECRET_ACCESS_KEY,GITHUB_TOKEN:process.env.GITHUB_TOKEN}))"],
						${JSON.stringify(cwd)},
					);
					assert.equal(execRes.code, 0, "execCommand failed: " + execRes.stderr);
					const execEnv = JSON.parse(execRes.stdout);
					assert.equal(execEnv.HOME, process.env.HOME, "execCommand must preserve real host HOME");
					assert.equal(execEnv.OPENAI_API_KEY, undefined, "execCommand leaked OPENAI_API_KEY");
					assert.equal(execEnv.AWS_SECRET_ACCESS_KEY, undefined, "execCommand leaked AWS_SECRET_ACCESS_KEY");
					assert.equal(execEnv.GITHUB_TOKEN, undefined, "execCommand leaked GITHUB_TOKEN");

					// Isolated claude-code environment (helper + live child spawn)
					const pignullHome = process.env.PIGNULL_HOME;
					const expectedClaudeRoot = path.join(pignullHome, "providers", "claude");
					const claudeEnv = await buildClaudeCodeEnvironment();
					const configDir = process.platform === "darwin" ? fs.realpathSync(expectedClaudeRoot) : expectedClaudeRoot;
					assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, configDir);
					assert.equal(claudeEnv.HOME, path.join(expectedClaudeRoot, "home"));
					assert.equal(claudeEnv.XDG_CONFIG_HOME, path.join(expectedClaudeRoot, "xdg", "config"));
					for (const key of forbiddenKeys) {
						assert.equal(claudeEnv[key], undefined, "claude-code env leaked " + key);
					}
					if (process.platform === "darwin") {
						assert.equal(claudeEnv.USER, "sentinel-user");
					} else {
						assert.equal(claudeEnv.USER, undefined);
					}

					assert.equal(models.getProvider("radius"), undefined);
					assert.ok(models.getProvider("claude-code"));
					assert.deepEqual(await models.getAvailable("claude-code"), []);
					assert.equal((await runIsolatedClaudeAuth("login", { stdio: "ignore" })).status, 0);
					const claudeModels = builtinModels();
					assert.equal((await claudeModels.getAvailable("claude-code")).length, 3);
					const claudeModel = claudeModels.getModel("claude-code", "sonnet");
					const claudeRes = await claudeModels
						.streamSimple(claudeModel, { messages: [{ role: "user", content: "ping", timestamp: 1 }] })
						.result();
					assert.equal(claudeRes.stopReason, "stop", "mock claude-code failed: " + claudeRes.errorMessage);
					const spawnedClaudeEnv = JSON.parse(claudeRes.content[0].text);
					assert.equal(spawnedClaudeEnv.CLAUDE_CONFIG_DIR, configDir);
					assert.equal(spawnedClaudeEnv.HOME, path.join(expectedClaudeRoot, "home"));
					assert.equal(spawnedClaudeEnv.XDG_DATA_HOME, path.join(expectedClaudeRoot, "xdg", "data"));
					for (const key of forbiddenKeys) {
						assert.equal(spawnedClaudeEnv[key], undefined, "spawned claude process leaked " + key);
					}
					if (process.platform === "darwin") {
						const claudeKc = resolveIsolatedMacOsKeychainPaths(fs.realpathSync(path.join(expectedClaudeRoot, "home")));
						assert.equal(fs.existsSync(claudeKc.keychainPath), true, "claude-code did not provision isolated.keychain-db");
						assert.equal(fs.existsSync(claudeKc.securityPlistPath), true, "claude-code did not provision com.apple.security.plist");
						assert.equal(fs.statSync(claudeKc.keychainPath).mode & 0o777, 0o600, "isolated.keychain-db must be 0600");
					}

					assert.equal((await runIsolatedClaudeAuth("logout", { stdio: "ignore" })).status, 0);
					assert.deepEqual(await claudeModels.getAvailable("claude-code"), []);

					// Isolated stdio MCP server spawn via createDefaultTransport
					const expectedMcpRoot = path.join(pignullHome, "mcp", "sentinel-mcp");
					const transport = createDefaultTransport(
						{
							name: "sentinel-mcp",
							config: {
								command: process.execPath,
								args: [${JSON.stringify(mockMcpScript)}],
								env: { EXPLICIT_MCP_VAR: "allowed-value" },
							},
							source: "test",
						},
						${JSON.stringify(cwd)},
						undefined,
					);
					const client = new McpClient({ name: "pignull-test", version: "1.0.0" });
					try {
						await client.connect(transport);
						const toolRes = await client.callTool("dump_env", {});
						const mcpEnv = JSON.parse(toolRes.content[0].text);
						assert.equal(mcpEnv.HOME, path.join(expectedMcpRoot, "home"));
						assert.equal(mcpEnv.USERPROFILE, path.join(expectedMcpRoot, "home"));
						assert.equal(mcpEnv.XDG_CONFIG_HOME, path.join(expectedMcpRoot, "xdg", "config"));
						assert.equal(mcpEnv.XDG_DATA_HOME, path.join(expectedMcpRoot, "xdg", "data"));
						assert.equal(mcpEnv.XDG_STATE_HOME, path.join(expectedMcpRoot, "xdg", "state"));
						assert.equal(mcpEnv.XDG_CACHE_HOME, path.join(expectedMcpRoot, "xdg", "cache"));
						assert.equal(mcpEnv.EXPLICIT_MCP_VAR, "allowed-value");
						assert.equal(mcpEnv.USER, undefined, "stdio MCP leaked USER");
						assert.equal(mcpEnv.LOGNAME, undefined, "stdio MCP leaked LOGNAME");
						for (const key of forbiddenKeys) {
							assert.equal(mcpEnv[key], undefined, "stdio MCP leaked " + key);
						}
						if (process.platform === "darwin") {
							const mcpKc = resolveIsolatedMacOsKeychainPaths(fs.realpathSync(path.join(expectedMcpRoot, "home")));
							assert.equal(fs.existsSync(mcpKc.keychainPath), false, "non-Claude MCP unexpectedly created isolated.keychain-db");
						}
					} finally {
						await client.close();
					}
					`,
				],
				{
					env: sentinelEnv,
					encoding: "utf-8",
					timeout: 15000,
				},
			);
			assert.equal(
				sentinelProbe.status,
				0,
				`Sentinel default-isolation probe failed:\nSTDOUT: ${sentinelProbe.stdout}\nSTDERR: ${sentinelProbe.stderr}`,
			);

			const listed = (expected) => {
				const result = spawnSync(process.execPath, [CLI_BUNDLE, "--list-models", "claude-code"], {
					cwd, env: sentinelEnv, encoding: "utf8", timeout: 10000,
				});
				assert.equal(result.status, 0);
				assert.equal(result.stdout.includes("sonnet"), expected);
			};
			const { runIsolatedClaudeAuth } = await import(AI_CLAUDE_CODE_API_DIST);
			listed(false);
			assert.equal((await runIsolatedClaudeAuth("login", { hostEnv: sentinelEnv, stdio: "ignore" })).status, 0);
			listed(true);
			assert.equal((await runIsolatedClaudeAuth("logout", { hostEnv: sentinelEnv, stdio: "ignore" })).status, 0);
			listed(false);

			// 8c. Opt-in probe: PIGNULL_ALLOW_AMBIENT_AUTH=1 restores ambient env, Bedrock, Vertex ADC & HF token file
			const optInProbe = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
					import assert from "node:assert/strict";
					import { getEnvApiKey } from ${JSON.stringify(ENV_API_KEYS_DIST)};
					import { builtinModels } from ${JSON.stringify(AI_PROVIDERS_ALL_DIST)};
					import { isAmbientAuthAllowed } from ${JSON.stringify(AI_ISOLATION_DIST)};
					import { findHuggingFaceToken } from ${JSON.stringify(LLAMA_HF_DIST)};
					import { getShellEnv } from ${JSON.stringify(SHELL_DIST)};

					await new Promise((r) => setTimeout(r, 50));

					assert.equal(isAmbientAuthAllowed(), true);
					const { buildClaudeCodeEnvironment } = await import(${JSON.stringify(AI_CLAUDE_CODE_API_DIST)});
					const nativeEnv = await buildClaudeCodeEnvironment();
					assert.equal(nativeEnv.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat-sentinel");
					assert.equal(nativeEnv.ANTHROPIC_API_KEY, undefined);
					assert.equal(nativeEnv.ANTHROPIC_AUTH_TOKEN, undefined);
					const optInShellEnv = getShellEnv();
					assert.equal(optInShellEnv.OPENAI_API_KEY, "sk-sentinel-openai", "getShellEnv should honor PIGNULL_ALLOW_AMBIENT_AUTH=1");
					assert.equal(optInShellEnv.AWS_SECRET_ACCESS_KEY, "sentinel-aws-secret", "getShellEnv should honor PIGNULL_ALLOW_AMBIENT_AUTH=1");
					assert.equal(getEnvApiKey("openai"), "sk-sentinel-openai");
					assert.equal(getEnvApiKey("anthropic"), "sk-ant-sentinel");
					assert.equal(getEnvApiKey("google"), "sentinel-gemini-key");
					assert.equal(getEnvApiKey("github-copilot"), "ghu_sentinel_copilot_token");
					assert.equal(getEnvApiKey("amazon-bedrock"), "<authenticated>");
					assert.equal(getEnvApiKey("google-vertex"), "<authenticated>");
					assert.equal(await findHuggingFaceToken(), "hf_sentinel_env_token");

					// Without HF_TOKEN env var, opt-in reads ~/.cache/huggingface/token
					const noEnvHf = { ...process.env };
					delete noEnvHf.HF_TOKEN;
					assert.equal(await findHuggingFaceToken(noEnvHf), "hf_sentinel_file_token");

					const models = builtinModels();
					assert.equal((await models.getAuth("openai"))?.auth.apiKey, "sk-sentinel-openai");
					assert.equal((await models.getAuth("anthropic"))?.auth.headers?.Authorization, "Bearer sk-ant-auth-sentinel");
					assert.equal((await models.getAuth("google"))?.auth.apiKey, "sentinel-gemini-key");
					assert.equal((await models.getAuth("amazon-bedrock"))?.source, "AWS_PROFILE");
					assert.equal((await models.getAuth("google-vertex"))?.source, "gcloud application default credentials");
					`,
				],
				{
					env: { ...sentinelEnv, PIGNULL_ALLOW_AMBIENT_AUTH: "1" },
					encoding: "utf-8",
					timeout: 15000,
				},
			);
			assert.equal(
				optInProbe.status,
				0,
				`Sentinel PIGNULL_ALLOW_AMBIENT_AUTH=1 opt-in probe failed:\nSTDOUT: ${optInProbe.stdout}\nSTDERR: ${optInProbe.stderr}`,
			);
			console.log(
				"PASS [8/8]: Sentinel-leak isolation suite verified (0 host cred/file/toolchain leaks by default; bare synthetic HOME/XDG for claude-code & stdio MCP; PIGNULL_ALLOW_AMBIENT_AUTH=1 opt-in verified)",
			);
		} finally {
			mock.server.close();
		}

		console.log("\nRuntime checks passed for the scenarios above.");
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
