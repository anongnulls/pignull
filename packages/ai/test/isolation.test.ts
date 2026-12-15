import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildBareIsolatedEnv,
	isAmbientAuthAllowed,
	isAmbientAuthAllowedWithOverlay,
	resolveIsolatedMacOsKeychainPaths,
	resolveMcpHome,
	resolvePignullHome,
	resolveProviderHome,
	sanitizeIsolationSegment,
} from "../src/isolation.ts";

describe("isolation helpers", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("evaluates PIGNULL_ALLOW_AMBIENT_AUTH truthy values case-insensitively and defaults to false", () => {
		expect(isAmbientAuthAllowed({})).toBe(false);
		expect(isAmbientAuthAllowed({ PIGNULL_ALLOW_AMBIENT_AUTH: "" })).toBe(false);
		expect(isAmbientAuthAllowed({ PIGNULL_ALLOW_AMBIENT_AUTH: "0" })).toBe(false);
		expect(isAmbientAuthAllowed({ PIGNULL_ALLOW_AMBIENT_AUTH: "false" })).toBe(false);
		expect(isAmbientAuthAllowed({ PIGNULL_ALLOW_AMBIENT_AUTH: "no" })).toBe(false);
		for (const value of ["1", "true", "TRUE", "yes", "Yes", "on", " ON "]) {
			expect(isAmbientAuthAllowed({ PIGNULL_ALLOW_AMBIENT_AUTH: value })).toBe(true);
		}
		expect(isAmbientAuthAllowedWithOverlay({ PIGNULL_ALLOW_AMBIENT_AUTH: "0" })).toBe(false);
		expect(isAmbientAuthAllowedWithOverlay({ PIGNULL_ALLOW_AMBIENT_AUTH: "yes" })).toBe(true);
	});

	it("resolves uniform isolated provider and MCP home trees under PIGNULL_HOME", () => {
		const root = mkdtempSync(join(tmpdir(), "pignull-iso-test-"));
		tempDirs.push(root);
		const env = { PIGNULL_HOME: root, HOME: "/should/not/be/used" };

		expect(resolvePignullHome(env)).toBe(root);

		const claude = resolveProviderHome("claude", env);
		expect(claude.root).toBe(join(root, "providers", "claude"));
		expect(claude.home).toBe(join(root, "providers", "claude", "home"));
		expect(claude.xdgConfig).toBe(join(root, "providers", "claude", "xdg", "config"));
		expect(claude.xdgData).toBe(join(root, "providers", "claude", "xdg", "data"));
		expect(claude.xdgState).toBe(join(root, "providers", "claude", "xdg", "state"));
		expect(claude.xdgCache).toBe(join(root, "providers", "claude", "xdg", "cache"));

		const mcp = resolveMcpHome("my-server", env);
		expect(mcp.root).toBe(join(root, "mcp", "my-server"));
		expect(mcp.home).toBe(join(root, "mcp", "my-server", "home"));

		const traversal = sanitizeIsolationSegment("../../evil/name");
		expect(traversal).not.toContain("..");
		expect(traversal).not.toContain("/");
		expect(traversal).toMatch(/^evil-name-[a-f0-9]{8}$/);
	});

	it("trims punctuation before limiting the isolated directory prefix", () => {
		expect(sanitizeIsolationSegment("-.Team A.-")).toMatch(/^Team-A-[a-f0-9]{8}$/);
		expect(sanitizeIsolationSegment("---", "local")).toMatch(/^local-[a-f0-9]{8}$/);
		expect(sanitizeIsolationSegment(`.${"x".repeat(60)}.`)).toMatch(/^x{48}-[a-f0-9]{8}$/);
		expect(sanitizeIsolationSegment("team-")).toBe("team-");
	});

	it.skipIf(process.platform === "win32").each(["mcp", "providers"])(
		"rejects redirected %s profiles before creating or changing any target",
		(group) => {
			const root = mkdtempSync(join(tmpdir(), "pignull-iso-link-"));
			tempDirs.push(root);
			const target = join(root, "unrelated");
			mkdirSync(target);
			symlinkSync(target, join(root, group));
			const resolve = group === "mcp" ? resolveMcpHome : resolveProviderHome;
			const paths = resolve("example", { PIGNULL_HOME: root });
			expect(() => buildBareIsolatedEnv({ paths })).toThrow(/symlink/);
			expect(existsSync(join(target, "example"))).toBe(false);
		},
	);

	it("builds a strictly bare allowlisted environment with 0700 directories", () => {
		const root = mkdtempSync(join(tmpdir(), "pignull-iso-env-"));
		tempDirs.push(root);
		const fakeHostHome = join(root, "host-home");
		const pignullHome = join(root, "pignull-home");
		const hostEnv = {
			HOME: fakeHostHome,
			USERPROFILE: fakeHostHome,
			PIGNULL_HOME: pignullHome,
			PATH: "/usr/bin:/bin",
			LANG: "en_US.UTF-8",
			LC_CTYPE: "UTF-8",
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			TZ: "UTC",
			SSL_CERT_FILE: "/etc/ssl/cert.pem",
			NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
			NO_COLOR: "1",
			USER: "alice",
			LOGNAME: "alice",
			CARGO_HOME: "/host/cargo",
			RUSTUP_HOME: "/host/rustup",
			GOPATH: "/host/go",
			GIT_CONFIG_GLOBAL: "/host/gitconfig",
			SSH_AUTH_SOCK: "/tmp/ssh.sock",
			OPENAI_API_KEY: "sk-sentinel",
			ANTHROPIC_API_KEY: "sk-ant-sentinel",
			CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-sentinel",
			HF_TOKEN: "hf_sentinel",
			AWS_PROFILE: "sentinel-profile",
			GOOGLE_APPLICATION_CREDENTIALS: "/host/gcloud.json",
		};

		const mcpPaths = resolveMcpHome("demo", hostEnv);
		const mcpEnv = buildBareIsolatedEnv({
			paths: mcpPaths,
			hostEnv,
			extraEnv: { MCP_CUSTOM: "explicit" },
			platform: "darwin",
		});

		expect(mcpEnv.HOME).toBe(mcpPaths.home);
		expect(mcpEnv.USERPROFILE).toBe(mcpPaths.home);
		expect(mcpEnv.XDG_CONFIG_HOME).toBe(mcpPaths.xdgConfig);
		expect(mcpEnv.XDG_DATA_HOME).toBe(mcpPaths.xdgData);
		expect(mcpEnv.XDG_STATE_HOME).toBe(mcpPaths.xdgState);
		expect(mcpEnv.XDG_CACHE_HOME).toBe(mcpPaths.xdgCache);
		expect(mcpEnv.PATH).toBe(`${join(pignullHome, "agent", "bin")}${delimiter}/usr/bin:/bin`);
		expect(mcpEnv.LANG).toBe("en_US.UTF-8");
		expect(mcpEnv.LC_CTYPE).toBe("UTF-8");
		expect(mcpEnv.TERM).toBe("xterm-256color");
		expect(mcpEnv.COLORTERM).toBe("truecolor");
		expect(mcpEnv.TZ).toBe("UTC");
		expect(mcpEnv.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
		expect(mcpEnv.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/extra.pem");
		expect(mcpEnv.NO_COLOR).toBe("1");
		expect(mcpEnv.MCP_CUSTOM).toBe("explicit");
		// Non-claude processes never get USER/LOGNAME, toolchain pointers, or credentials
		for (const forbidden of [
			"USER",
			"LOGNAME",
			"CARGO_HOME",
			"RUSTUP_HOME",
			"GOPATH",
			"GIT_CONFIG_GLOBAL",
			"SSH_AUTH_SOCK",
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"CLAUDE_CODE_OAUTH_TOKEN",
			"HF_TOKEN",
			"AWS_PROFILE",
			"GOOGLE_APPLICATION_CREDENTIALS",
		]) {
			expect(mcpEnv[forbidden], `expected ${forbidden} to be stripped`).toBeUndefined();
		}

		if (process.platform !== "win32") {
			expect(statSync(mcpPaths.root).mode & 0o777).toBe(0o700);
			expect(statSync(mcpPaths.home).mode & 0o777).toBe(0o700);
			expect(statSync(mcpPaths.xdgConfig).mode & 0o777).toBe(0o700);
		}

		// preserveMacosUser forwards USER/LOGNAME ONLY on macOS
		const claudePaths = resolveProviderHome("claude", hostEnv);
		const claudeDarwin = buildBareIsolatedEnv({
			paths: claudePaths,
			hostEnv,
			preserveMacosUser: true,
			platform: "darwin",
		});
		expect(claudeDarwin.USER).toBe("alice");
		expect(claudeDarwin.LOGNAME).toBe("alice");

		if (process.platform === "darwin") {
			const claudeKc = resolveIsolatedMacOsKeychainPaths(realpathSync(claudePaths.home));
			const mcpKc = resolveIsolatedMacOsKeychainPaths(realpathSync(mcpPaths.home));
			expect(existsSync(claudeKc.keychainPath)).toBe(true);
			expect(existsSync(claudeKc.securityPlistPath)).toBe(true);
			expect(existsSync(mcpKc.keychainPath)).toBe(false);
		}

		const claudeLinux = buildBareIsolatedEnv({
			paths: claudePaths,
			hostEnv,
			preserveMacosUser: true,
			platform: "linux",
		});
		expect(claudeLinux.USER).toBeUndefined();
		expect(claudeLinux.LOGNAME).toBeUndefined();
	});
});
