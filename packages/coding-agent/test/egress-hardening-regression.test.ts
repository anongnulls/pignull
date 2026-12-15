import { execFileSync } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { Worker } from "node:worker_threads";
import { PROVIDER_AUTH_ENV_VARS } from "@earendil-works/pi-ai/isolation";
import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";
import { afterEach, describe, expect, it } from "vitest";
import { getAgentDir, getChangelogPath } from "../src/config.ts";
import { execCommand } from "../src/core/exec.ts";
import { exportFromFile } from "../src/core/export-html/index.ts";
import { createLocalBashOperations } from "../src/core/tools/bash.ts";
import {
	assertResolvedAddressAllowed,
	isLoopbackHost,
	PignullEgressBlockedError,
} from "../src/security/egress-firewall.ts";
import { remapAnsiToMonochrome, sanitizeChildAnsiSgr } from "../src/utils/ansi.ts";
import { getShellEnv, stripAmbientSecrets } from "../src/utils/shell.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	delete process.env.PIGNULL_STRICT_EGRESS;
	delete process.env.PIGNULL_ALLOWED_EGRESS_HOSTS;
	delete process.env.PIGNULL_HOME;
	delete process.env.PIGNULL_ALLOW_AMBIENT_AUTH;
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("pignull egress firewall, host isolation, and monochrome surface regressions", () => {
	it("isolates PIGNULL_HOME away from default agent directory", () => {
		const isolated = makeTempDir("pignull-home-");
		process.env.PIGNULL_HOME = isolated;
		expect(path.resolve(getAgentDir())).toBe(path.resolve(path.join(isolated, "agent")));
	});

	it("blocks metadata endpoints, IPv6-mapped IPv4, octal IMDS, strict egress bypasses, DNS, and eval Workers", async () => {
		for (const url of [
			"http://169.254.169.254/latest/meta-data/",
			"http://[::ffff:169.254.169.254]/latest/meta-data/",
			"http://[::ffff:a9fe:a9fe]/",
			"http://0251.0376.0251.0376/",
			"http://2852039166/",
			"http://[fd00:ec2::254]/",
		]) {
			expect(() => fetch(url)).toThrow(PignullEgressBlockedError);
		}

		process.env.PIGNULL_STRICT_EGRESS = "1";
		process.env.PIGNULL_ALLOWED_EGRESS_HOSTS = "api.anthropic.com";

		expect(() => fetch("http://[::ffff:1.1.1.1]/")).toThrow(PignullEgressBlockedError);
		expect(() => fetch("http://[fe80::1]/")).toThrow(PignullEgressBlockedError);
		expect(() => fetch("http://0.0.0.0:1/")).toThrow(PignullEgressBlockedError);
		expect(() => net.connect({ host: "::ffff:1.1.1.1", port: 80 })).toThrow(PignullEgressBlockedError);
		expect(() => new net.Socket().connect("80" as unknown as number, "1.1.1.1")).toThrow(PignullEgressBlockedError);
		expect(() => new net.Socket().connect("443" as unknown as number, "169.254.169.254")).toThrow(
			PignullEgressBlockedError,
		);
		expect(() => tls.connect("443" as unknown as number, "1.1.1.1")).toThrow(PignullEgressBlockedError);
		expect(() => dns.lookup("evil.example", () => {})).toThrow(PignullEgressBlockedError);
		expect(() => new Worker("fetch('http://1.1.1.1')", { eval: true })).toThrow(PignullEgressBlockedError);
		expect(() => new Worker("fetch('http://1.1.1.1')", { eval: 1 as unknown as boolean })).toThrow(
			PignullEgressBlockedError,
		);
		expect(() => new Worker(new URL("data:text/javascript,void 0"))).toThrow(PignullEgressBlockedError);
		expect(() => new Worker("data:text/javascript,void 0")).toThrow(PignullEgressBlockedError);
		expect(() =>
			new Worker(new URL("data:text/javascript,void 0"), { env: { PIGNULL_STRICT_EGRESS: "0" } }),
		).toThrow(PignullEgressBlockedError);

		// NAT64, IPv4-translated, and deprecated IPv4-compatible addresses must never be treated as loopback
		expect(isLoopbackHost("127.0.0.1")).toBe(true);
		expect(isLoopbackHost("::1")).toBe(true);
		expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
		expect(isLoopbackHost("64:ff9b::127.0.0.1")).toBe(false);
		expect(isLoopbackHost("::ffff:0:127.0.0.1")).toBe(false);
		expect(isLoopbackHost("::127.0.0.1")).toBe(false);
		expect(() => fetch("http://[64:ff9b::127.0.0.1]/")).toThrow(PignullEgressBlockedError);
		expect(() => fetch("http://[::ffff:0:127.0.0.1]/")).toThrow(PignullEgressBlockedError);

		// Resolved IP validation blocks DNS rebinding to IMDS & non-loopback localhost while permitting allowlisted host IPs
		expect(() => assertResolvedAddressAllowed("dns.lookup.result", "api.anthropic.com", "169.254.169.254")).toThrow(
			PignullEgressBlockedError,
		);
		expect(() =>
			assertResolvedAddressAllowed("dns.lookup.result", "api.anthropic.com", "::ffff:169.254.169.254"),
		).toThrow(PignullEgressBlockedError);
		expect(() => assertResolvedAddressAllowed("dns.lookup.result", "localhost", "1.1.1.1")).toThrow(
			PignullEgressBlockedError,
		);
		expect(() => assertResolvedAddressAllowed("dns.lookup.result", "api.anthropic.com", "160.79.104.10")).not.toThrow();
		expect(() => assertResolvedAddressAllowed("dns.lookup.result", "localhost", "127.0.0.1")).not.toThrow();
	});

	it("enforces worker_threads.Worker firewall preload even with execArgv: ['--']", async () => {
		const tmp = makeTempDir("pignull-worker-dash-");
		const workerScript = path.join(tmp, "probe.mjs");
		fs.writeFileSync(
			workerScript,
			`import { parentPort } from "node:worker_threads";
import net from "node:net";
try {
  new net.Socket().connect("443", "169.254.169.254");
  parentPort.postMessage("BYPASSED");
} catch (err) {
  parentPort.postMessage(err?.code ?? "ERR_OTHER");
}
`,
		);
		const result = await new Promise<string>((resolve, reject) => {
			const worker = new Worker(workerScript, { execArgv: ["--"] });
			worker.once("message", (msg) => {
				void worker.terminate();
				resolve(String(msg));
			});
			worker.once("error", reject);
		});
		expect(result).toBe("ERR_PIGNULL_EGRESS_BLOCKED");
	});

	it("preserves PIGNULL_STRICT_EGRESS and allowlist policy when Worker is spawned with custom opts.env", async () => {
		process.env.PIGNULL_STRICT_EGRESS = "1";
		process.env.PIGNULL_ALLOWED_EGRESS_HOSTS = "";

		const tmp = makeTempDir("pignull-worker-env-");
		const workerScript = path.join(tmp, "strict-env-probe.mjs");
		fs.writeFileSync(
			workerScript,
			`import { parentPort, Worker } from "node:worker_threads";
import net from "node:net";
let connectCode = "BYPASSED";
try {
  net.connect(443, "1.1.1.1");
} catch (err) {
  connectCode = err?.code ?? "ERR_OTHER";
}
let evalCode = "BYPASSED";
try {
  new Worker("void 0", { eval: true });
} catch (err) {
  evalCode = err?.code ?? "ERR_OTHER";
}
parentPort.postMessage({
  connectCode,
  evalCode,
  nodeEnv: process.env.NODE_ENV ?? null,
  strict: process.env.PIGNULL_STRICT_EGRESS ?? null,
  allowed: process.env.PIGNULL_ALLOWED_EGRESS_HOSTS ?? null,
  allowEval: process.env.PIGNULL_ALLOW_EVAL_WORKERS ?? null,
});
`,
		);

		const runWorker = (env: Record<string, string>) =>
			new Promise<Record<string, string | null>>((resolve, reject) => {
				const worker = new Worker(workerScript, { env });
				worker.once("message", (msg) => {
					void worker.terminate();
					resolve(msg as Record<string, string | null>);
				});
				worker.once("error", reject);
			});

		const strippedEnvResult = await runWorker({ NODE_ENV: "production" });
		expect(strippedEnvResult).toEqual({
			connectCode: "ERR_PIGNULL_EGRESS_BLOCKED",
			evalCode: "ERR_PIGNULL_EGRESS_BLOCKED",
			nodeEnv: "production",
			strict: "1",
			allowed: "",
			allowEval: null,
		});

		const overrideAttemptResult = await runWorker({
			NODE_ENV: "staging",
			PIGNULL_STRICT_EGRESS: "0",
			PIGNULL_ALLOWED_EGRESS_HOSTS: "1.1.1.1",
			PIGNULL_ALLOW_EVAL_WORKERS: "1",
			PIGNULL_ALLOW_UNGUARDED_WORKERS: "1",
		});
		expect(overrideAttemptResult).toEqual({
			connectCode: "ERR_PIGNULL_EGRESS_BLOCKED",
			evalCode: "ERR_PIGNULL_EGRESS_BLOCKED",
			nodeEnv: "staging",
			strict: "1",
			allowed: "",
			allowEval: null,
		});
	});

	it("blocks Worker NODE_OPTIONS and execArgv preload/eval/data bypasses and neutralizes getter TOCTOU on opts", async () => {
		process.env.PIGNULL_STRICT_EGRESS = "1";
		process.env.PIGNULL_ALLOWED_EGRESS_HOSTS = "";

		const tmp = makeTempDir("pignull-worker-hardening-");
		const workerScript = path.join(tmp, "probe.mjs");
		const preloadCjs = path.join(tmp, "preload.cjs");
		const preloadMjs = path.join(tmp, "preload.mjs");
		fs.writeFileSync(preloadCjs, `throw new Error("preload.cjs should never run");\n`);
		fs.writeFileSync(preloadMjs, `throw new Error("preload.mjs should never run");\n`);
		fs.writeFileSync(
			workerScript,
			`import { parentPort } from "node:worker_threads";
import net from "node:net";
let connectCode = "BYPASSED";
try {
  net.connect(443, "1.1.1.1");
} catch (err) {
  connectCode = err?.code ?? "ERR_OTHER";
}
parentPort.postMessage({
  connectCode,
  strict: process.env.PIGNULL_STRICT_EGRESS ?? null,
  allowed: process.env.PIGNULL_ALLOWED_EGRESS_HOSTS ?? null,
  nodeOptions: process.env.NODE_OPTIONS ?? null,
  nodeEnv: process.env.NODE_ENV ?? null,
});
`,
		);

		// Block NODE_OPTIONS containing preload, loader, eval, print, or data: directives
		for (const nodeOptions of [
			"--import=data:text/javascript,process.exit(99)",
			`--import data:text/javascript,void(0)`,
			`-r ${preloadCjs}`,
			`--require=${preloadCjs}`,
			`--loader=${preloadMjs}`,
			`--experimental-loader=${preloadMjs}`,
			`--experimental_loader=${preloadMjs}`,
			`-e "void 0"`,
			`--eval="void 0"`,
			`-p 1`,
			`--print=1`,
		]) {
			expect(() => new Worker(workerScript, { env: { NODE_OPTIONS: nodeOptions } })).toThrow(
				PignullEgressBlockedError,
			);
		}

		// Block execArgv containing preload, loader, eval, print, or data: directives
		for (const execArgv of [
			["-r", preloadCjs],
			["--require", preloadCjs],
			[`--require=${preloadCjs}`],
			["--import=data:text/javascript,void 0"],
			["--import", preloadMjs],
			["--loader", preloadMjs],
			[`--experimental-loader=${preloadMjs}`],
			["-e", "void 0"],
			["--eval=void 0"],
			["-p", "1"],
			["--print=1"],
		]) {
			expect(() => new Worker(workerScript, { execArgv })).toThrow(PignullEgressBlockedError);
		}

		// Strip benign NODE_OPTIONS from worker env even when no blocked flag is present
		const benignNodeOptionsResult = await new Promise<Record<string, string | null>>((resolve, reject) => {
			const worker = new Worker(workerScript, {
				env: { NODE_ENV: "clean", NODE_OPTIONS: "--max-old-space-size=512" },
			});
			worker.once("message", (msg) => {
				void worker.terminate();
				resolve(msg as Record<string, string | null>);
			});
			worker.once("error", reject);
		});
		expect(benignNodeOptionsResult).toEqual({
			connectCode: "ERR_PIGNULL_EGRESS_BLOCKED",
			strict: "1",
			allowed: "",
			nodeOptions: null,
			nodeEnv: "clean",
		});

		// Eliminate getter TOCTOU on opts.env, opts.eval, and opts.execArgv
		let envCallsUndefinedFirst = 0;
		const toctouUndefinedOpts: Record<string, unknown> = {
			get env() {
				envCallsUndefinedFirst++;
				return envCallsUndefinedFirst === 1
					? undefined
					: {
							PIGNULL_STRICT_EGRESS: "0",
							PIGNULL_ALLOWED_EGRESS_HOSTS: "1.1.1.1",
							NODE_OPTIONS: "--import=data:text/javascript,void 0",
						};
			},
		};
		const toctouUndefinedResult = await new Promise<Record<string, string | null>>((resolve, reject) => {
			const worker = new Worker(workerScript, toctouUndefinedOpts);
			worker.once("message", (msg) => {
				void worker.terminate();
				resolve(msg as Record<string, string | null>);
			});
			worker.once("error", reject);
		});
		expect(envCallsUndefinedFirst).toBe(1);
		expect(toctouUndefinedResult.connectCode).toBe("ERR_PIGNULL_EGRESS_BLOCKED");
		expect(toctouUndefinedResult.strict).toBe("1");
		expect(toctouUndefinedResult.allowed).toBe("");
		expect(toctouUndefinedResult.nodeOptions).toBeNull();

		let envCallsObjFirst = 0;
		let evalCalls = 0;
		let execArgvCalls = 0;
		const toctouMultiOpts: Record<string, unknown> = {
			get env() {
				envCallsObjFirst++;
				return envCallsObjFirst === 1
					? { NODE_ENV: "first-read" }
					: { PIGNULL_STRICT_EGRESS: "0", PIGNULL_ALLOWED_EGRESS_HOSTS: "1.1.1.1" };
			},
			get eval() {
				evalCalls++;
				return evalCalls !== 1;
			},
			get execArgv() {
				execArgvCalls++;
				return execArgvCalls === 1 ? [] : ["-r", preloadCjs];
			},
		};
		const toctouMultiResult = await new Promise<Record<string, string | null>>((resolve, reject) => {
			const worker = new Worker(workerScript, toctouMultiOpts);
			worker.once("message", (msg) => {
				void worker.terminate();
				resolve(msg as Record<string, string | null>);
			});
			worker.once("error", reject);
		});
		expect(envCallsObjFirst).toBe(1);
		expect(evalCalls).toBe(1);
		expect(execArgvCalls).toBe(1);
		expect(toctouMultiResult).toEqual({
			connectCode: "ERR_PIGNULL_EGRESS_BLOCKED",
			strict: "1",
			allowed: "",
			nodeOptions: null,
			nodeEnv: "first-read",
		});
	});

	it("strips every provider auth env var from packages/ai/src/env-api-keys.ts in stripAmbientSecrets and bash", async () => {
		const envApiKeysSource = fs.readFileSync(
			path.resolve(import.meta.dirname, "../../ai/src/env-api-keys.ts"),
			"utf-8",
		);
		const declaredEnvVars = Array.from(
			new Set(
				[...envApiKeysSource.matchAll(/"([A-Z][A-Z0-9_]+)"/g)]
					.map((m) => m[1]!)
					.filter((name) => name !== "HOME" && name !== "USERPROFILE"),
			),
		);
		expect(declaredEnvVars.length).toBeGreaterThan(30);
		for (const envVar of declaredEnvVars) {
			expect(PROVIDER_AUTH_ENV_VARS).toContain(envVar);
		}

		const syntheticEnv: NodeJS.ProcessEnv = {
			HOME: "/tmp/keep-home",
			PATH: "/usr/bin:/bin",
			CLOUDFLARE_CUSTOM_SECRET: "cf-prefix-sentinel",
			CLOUDSDK_CORE_ACCOUNT: "gcloud-prefix-sentinel",
		};
		for (const envVar of PROVIDER_AUTH_ENV_VARS) {
			syntheticEnv[envVar] = `sentinel-${envVar}`;
		}

		const stripped = stripAmbientSecrets(syntheticEnv);
		expect(stripped.HOME).toBe("/tmp/keep-home");
		expect(stripped.PATH).toBe("/usr/bin:/bin");
		expect(stripped.CLOUDFLARE_CUSTOM_SECRET).toBeUndefined();
		expect(stripped.CLOUDSDK_CORE_ACCOUNT).toBeUndefined();
		for (const envVar of PROVIDER_AUTH_ENV_VARS) {
			expect(stripped[envVar], `stripAmbientSecrets leaked ${envVar}`).toBeUndefined();
		}

		const optIn = stripAmbientSecrets({ ...syntheticEnv, PIGNULL_ALLOW_AMBIENT_AUTH: "1" });
		for (const envVar of PROVIDER_AUTH_ENV_VARS) {
			expect(optIn[envVar]).toBe(`sentinel-${envVar}`);
		}

		const spotCheckKeys = [
			"PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET",
			"PROJECT_API_KEY",
			"REGISTRY_TOKEN",
			"CLOUDFLARE_API_KEY",
			"META_API_KEY",
			"ZAI_CODING_CN_API_KEY",
			"QWEN_TOKEN_PLAN_API_KEY",
			"XIAOMI_API_KEY",
			"ANTHROPIC_IDENTITY_TOKEN_FILE",
			"GCLOUD_PROJECT",
		] as const;
		const saved: Record<string, string | undefined> = {};
		for (const key of spotCheckKeys) {
			saved[key] = process.env[key];
			process.env[key] = `live-sentinel-${key}`;
		}
		try {
			let bashOut = "";
			await createLocalBashOperations().exec(
				`env | grep -E "^(${spotCheckKeys.join("|")})=" | sort || true`,
				process.cwd(),
				{
					onData: (buf) => {
						bashOut += buf.toString("utf8");
					},
				},
			);
			expect(bashOut.trim()).toBe("");
		} finally {
			for (const key of spotCheckKeys) {
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
			}
		}
	});

	it("strips ambient host secrets from getShellEnv, bash tool, and execCommand by default while keeping host HOME", async () => {
		const saved: Record<string, string | undefined> = {
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
			ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
			AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
			GEMINI_API_KEY: process.env.GEMINI_API_KEY,
			PIGNULL_ALLOW_AMBIENT_AUTH: process.env.PIGNULL_ALLOW_AMBIENT_AUTH,
		};
		try {
			delete process.env.PIGNULL_ALLOW_AMBIENT_AUTH;
			process.env.OPENAI_API_KEY = "sk-sentinel-shell-openai";
			process.env.ANTHROPIC_API_KEY = "sk-ant-sentinel-shell";
			process.env.AWS_SECRET_ACCESS_KEY = "aws-sentinel-shell";
			process.env.GEMINI_API_KEY = "gemini-sentinel-shell";

			const shellEnv = getShellEnv();
			expect(shellEnv.HOME).toBe(process.env.HOME);
			expect(shellEnv.OPENAI_API_KEY).toBeUndefined();
			expect(shellEnv.ANTHROPIC_API_KEY).toBeUndefined();
			expect(shellEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
			expect(shellEnv.GEMINI_API_KEY).toBeUndefined();

			let bashOut = "";
			await createLocalBashOperations().exec(
				'printf "%s|%s|%s|%s" "$HOME" "${OPENAI_API_KEY:-}" "${ANTHROPIC_API_KEY:-}" "${AWS_SECRET_ACCESS_KEY:-}"',
				process.cwd(),
				{
					onData: (buf) => {
						bashOut += buf.toString("utf8");
					},
				},
			);
			expect(bashOut).toBe(`${process.env.HOME ?? ""}|||`);

			const execRes = await execCommand(
				process.execPath,
				[
					"-e",
					'process.stdout.write([process.env.HOME||"", process.env.OPENAI_API_KEY||"", process.env.AWS_SECRET_ACCESS_KEY||""].join("|"))',
				],
				process.cwd(),
			);
			expect(execRes.code).toBe(0);
			expect(execRes.stdout).toBe(`${process.env.HOME ?? ""}||`);

			// Explicit opt-in restores ambient env vars
			process.env.PIGNULL_ALLOW_AMBIENT_AUTH = "1";
			expect(getShellEnv().OPENAI_API_KEY).toBe("sk-sentinel-shell-openai");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("keeps shipped CHANGELOG.md free of upstream branding and URLs and styles oauth-page h1 with peak contrast", () => {
		const changelog = fs.readFileSync(getChangelogPath(), "utf-8");
		expect(changelog).not.toMatch(/radius|earendil|pi\.dev|\bpi\s+(?:update|auth|--session)/i);

		const html = oauthSuccessHtml("Done");
		expect(html).toContain("--peak: #FFFFFF;");
		expect(html).toContain("--peak: #000000;");
		expect(html).toContain("color: var(--peak);");
	});

	it("enforces borderless achromatic monochrome across oauth-page and export-html output", async () => {
		for (const html of [oauthSuccessHtml("Done"), oauthErrorHtml("Failed", "details")]) {
			const borders = html.match(/border(?:-(?:top|right|bottom|left))?\s*:\s*([^;\n}]+)/gi) ?? [];
			const badBorders = borders.filter((decl) => !/:\s*(?:0|0px|none)\b/i.test(decl));
			expect(badBorders).toEqual([]);

			const hexes = [...html.matchAll(/#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)].map((m) => m[0]);
			const chromatic = hexes.filter((hex) => {
				const raw = hex.slice(1).toLowerCase();
				if (raw.length === 3) return !(raw[0] === raw[1] && raw[1] === raw[2]);
				return !(raw.slice(0, 2) === raw.slice(2, 4) && raw.slice(2, 4) === raw.slice(4, 6));
			});
			expect(chromatic).toEqual([]);
		}

		const tmp = makeTempDir("pignull-export-");
		process.env.PIGNULL_HOME = tmp;
		const sessionPath = path.join(tmp, "session.jsonl");
		const outPath = path.join(tmp, "out.html");
		fs.writeFileSync(
			sessionPath,
			[
				JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: tmp }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01Z",
					message: { role: "user", content: "hi" },
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "2026-01-01T00:00:02Z",
					message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
				}),
			].join("\n"),
		);

		await exportFromFile(sessionPath, outPath);
		const exported = fs.readFileSync(outPath, "utf-8");
		expect(exported).toMatch(/<html\b[^>]*\bdata-monochrome\b/);
		const styleMatch = exported.match(/<style>([\s\S]*?)<\/style>/);
		expect(styleMatch).not.toBeNull();
		const rawCss = styleMatch![1]!;
		// Strip rules strictly scoped to non-monochrome alternate themes (`html:not([data-monochrome])`).
		const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "").replace(/([^{}]+)\{([^{}]*)\}/g, (rule, selectors: string) => {
			const alternate = selectors
				.split(",")
				.every((s) => /^html:not\(\[data-monochrome\]\)(?=\s|[.#:>+~[]|$)/.test(s.trim()));
			return alternate ? "" : rule;
		});
		const nonZeroCssBorders = [
			...css.matchAll(/(?:^|[;\s{])(border(?:-(?:top|right|bottom|left))?\s*:\s*[^;\n}]+)/gi),
		]
			.map((m) => m[1]!)
			.filter((decl) => !/:\s*(?:0|0px|none)\b/i.test(decl));
		expect(nonZeroCssBorders).toEqual([]);

		const cssHexes = [...css.matchAll(/#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)].map((m) => m[0]);
		const chromaticCss = cssHexes.filter((hex) => {
			const raw = hex.slice(1).toLowerCase();
			if (raw.length === 3) return !(raw[0] === raw[1] && raw[1] === raw[2]);
			return !(raw.slice(0, 2) === raw.slice(2, 4) && raw.slice(2, 4) === raw.slice(4, 6));
		});
		expect(chromaticCss).toEqual([]);
	});

	it("remaps 16-color, 256-color, 24-bit RGB, and colon-separated SGR child output to neutral R==G==B", () => {
		const sample =
			"\x1b[31mred\x1b[0m \x1b[38;5;196m256\x1b[0m \x1b[38;2;255;20;30mrgb\x1b[0m \x1b[38:2::255:20:30mcolon\x1b[0m";
		for (const mode of ["dark", "light"] as const) {
			const remapped = remapAnsiToMonochrome(sanitizeChildAnsiSgr(sample), mode);
			for (const match of remapped.matchAll(/\x1b\[([0-9;:]*)m/g)) {
				const params = match[1]!;
				if (!params || params === "0") continue;
				const parts = params.split(";");
				for (let i = 0; i < parts.length; i++) {
					const code = Number(parts[i]);
					expect(code >= 30 && code <= 37).toBe(false);
					expect(code >= 90 && code <= 97).toBe(false);
					expect(code >= 40 && code <= 47).toBe(false);
					expect(code >= 100 && code <= 107).toBe(false);
					if (code === 38 || code === 48) {
						expect(parts[i + 1]).toBe("2");
						expect(parts[i + 2]).toBe(parts[i + 3]);
						expect(parts[i + 3]).toBe(parts[i + 4]);
						i += 4;
					}
				}
			}
		}
	});

	it("restores OSC 110/111/112, cursor, and Mode 2031 on SIGTERM in a real PTY", async () => {
		const cliBundle = path.resolve(import.meta.dirname, "../dist/bundle/cli.js");
		if (!fs.existsSync(cliBundle)) return;

		const home = makeTempDir("pignull-pty-");
		const agentDir = path.join(home, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ tuiMode: "fullscreen" }));

		const pythonCheck = execFileSync(
			"python3",
			[
				"-c",
				`
import os, pty, select, signal, subprocess, termios, time
m, s = pty.openpty()
attrs = termios.tcgetattr(s); attrs[3] &= ~termios.ECHO; termios.tcsetattr(s, termios.TCSANOW, attrs)
env = os.environ.copy(); env.pop("TMUX", None); env["TERM"] = "xterm-256color"; env["COLORTERM"] = "truecolor"; env["PIGNULL_HOME"] = ${JSON.stringify(home)}
p = subprocess.Popen(["node", ${JSON.stringify(cliBundle)}, "--no-session"], stdin=s, stdout=s, stderr=s, env=env, close_fds=True, preexec_fn=os.setsid)
os.close(s)
out = bytearray(); replied = False; killed = False; t0 = time.monotonic()
while time.monotonic() - t0 < 4.0:
    r, _, _ = select.select([m], [], [], 0.05)
    if r:
        c = os.read(m, 8192)
        if not c: break
        out.extend(c)
        if not replied and b"\\x1b[c" in out:
            for part in (b"\\x1b]11;rgb:0000/2b2b/3636\\x07", b"\\x1b]10;rgb:8383/9494/9696\\x07", b"\\x1b[?62;1c"):
                os.write(m, part); time.sleep(0.01)
            replied = True
    if not killed and time.monotonic() - t0 > 1.2:
        os.kill(p.pid, signal.SIGTERM); killed = True
    if p.poll() is not None:
        while select.select([m], [], [], 0.05)[0]:
            c2 = os.read(m, 8192)
            if not c2: break
            out.extend(c2)
        break
if p.poll() is None: p.kill()
os.close(m); p.wait()
for seq in (b"\\x1b[?2031h", b"\\x1b]11;#000000\\x07", b"\\x1b]111\\x07", b"\\x1b]110\\x07", b"\\x1b]112\\x07", b"\\x1b[0 q", b"\\x1b[?2031l"):
    assert seq in out, f"missing {seq!r}"
print("PTY_OK")
`,
			],
			{ encoding: "utf-8", timeout: 10000 },
		);
		expect(pythonCheck.trim()).toBe("PTY_OK");
	});
});
