import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { PROVIDER_AUTH_ENV_VARS } from "./env-api-keys.ts";
import {
	type EnsureIsolatedMacOsKeychainOptions,
	ensureIsolatedMacOsKeychainSync,
	ISOLATED_MACOS_KEYCHAIN_FILENAME,
	ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME,
	type IsolatedMacOsKeychainPaths,
	invalidateIsolatedMacOsKeychainCache,
	resetIsolatedMacOsKeychainCache,
	resolveIsolatedMacOsKeychainPaths,
} from "./isolated-macos-keychain.ts";
import {
	isAmbientAuthAllowed,
	isAmbientAuthAllowedInContext,
	isAmbientAuthAllowedWithOverlay,
	isTruthyEnvFlag,
	PIGNULL_ALLOW_AMBIENT_AUTH_ENV,
} from "./utils/ambient-auth.ts";

export {
	type EnsureIsolatedMacOsKeychainOptions,
	ensureIsolatedMacOsKeychainSync,
	ISOLATED_MACOS_KEYCHAIN_FILENAME,
	ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME,
	type IsolatedMacOsKeychainPaths,
	invalidateIsolatedMacOsKeychainCache,
	isAmbientAuthAllowed,
	isAmbientAuthAllowedInContext,
	isAmbientAuthAllowedWithOverlay,
	isTruthyEnvFlag,
	PIGNULL_ALLOW_AMBIENT_AUTH_ENV,
	PROVIDER_AUTH_ENV_VARS,
	resetIsolatedMacOsKeychainCache,
	resolveIsolatedMacOsKeychainPaths,
};

export interface IsolatedHomePaths {
	root: string;
	home: string;
	xdgConfig: string;
	xdgData: string;
	xdgState: string;
	xdgCache: string;
	tmp: string;
}

export interface BareIsolatedEnvOptions {
	paths: IsolatedHomePaths;
	hostEnv?: Readonly<Record<string, string | undefined>>;
	/** Directory to prepend to PATH (defaults to `<agentDir>/bin`). Pass `null` to omit. */
	prependBinDir?: string | null;
	/**
	 * Preserve `USER` and `LOGNAME` strictly on macOS (`darwin`), used for
	 * external clients that scope macOS Keychain items by user and config dir.
	 */
	preserveMacosUser?: boolean;
	/** Explicit isolated or server-configured variables overlaid on top of the bare allowlist. */
	extraEnv?: Readonly<Record<string, string | undefined>>;
	/** Ensure all isolated directories exist on disk with mode 0700 (default: true). */
	ensureDirs?: boolean;
	/** Platform override for testing. Defaults to `process.platform`. */
	platform?: NodeJS.Platform;
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const LC_KEY_RE = /^LC_[A-Z0-9_]+$/;

const STATIC_ALLOWLIST_KEYS = new Set([
	"LANG",
	"TERM",
	"COLORTERM",
	"TZ",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"NO_COLOR",
	"FORCE_COLOR",
]);

const WINDOWS_ESSENTIAL_KEYS = new Set(["SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR"]);

function expandHostHome(value: string, hostEnv: Readonly<Record<string, string | undefined>>): string {
	const trimmed = value.trim();
	const hostHome = hostEnv.HOME || hostEnv.USERPROFILE || homedir();
	if (trimmed === "~") return hostHome;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return join(hostHome, trimmed.slice(2));
	}
	return resolve(trimmed);
}

/**
 * Resolve the root `<PIGNULL_HOME>` state directory.
 * Precedence: `PIGNULL_HOME` > parent of `PIGNULL_CODING_AGENT_DIR` > `~/.pignull`.
 */
export function resolvePignullHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
	const pignullHome = env.PIGNULL_HOME?.trim();
	if (pignullHome) {
		return expandHostHome(pignullHome, env);
	}
	const agentDir = env.PIGNULL_CODING_AGENT_DIR?.trim();
	if (agentDir) {
		const expanded = expandHostHome(agentDir, env);
		return basename(expanded) === "agent" ? dirname(expanded) : expanded;
	}
	const hostHome = env.HOME || env.USERPROFILE || homedir();
	return join(hostHome, ".pignull");
}

/** Resolve `<agentDir>` consistent with `getAgentDir()`. */
export function resolvePignullAgentDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
	const pignullHome = env.PIGNULL_HOME?.trim();
	if (pignullHome) {
		return join(expandHostHome(pignullHome, env), "agent");
	}
	const agentDir = env.PIGNULL_CODING_AGENT_DIR?.trim();
	if (agentDir) {
		return expandHostHome(agentDir, env);
	}
	return join(resolvePignullHome(env), "agent");
}

/** Sanitize a driver or MCP server identifier into a safe, traversal-free directory segment. */
export function sanitizeIsolationSegment(raw: string, fallback = "default"): string {
	const trimmed = raw.trim();
	if (trimmed && SAFE_SEGMENT_RE.test(trimmed) && !trimmed.includes("..")) {
		return trimmed;
	}
	const normalized = trimmed.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/\.{2,}/g, "-");
	let start = 0;
	let end = normalized.length;
	while (start < end && (normalized[start] === "-" || normalized[start] === ".")) start++;
	while (end > start && (normalized[end - 1] === "-" || normalized[end - 1] === ".")) end--;
	const cleaned = normalized.slice(start, Math.min(end, start + 48));
	const digest = createHash("sha256").update(raw).digest("hex").slice(0, 8);
	const prefix = cleaned || fallback;
	return `${prefix}-${digest}`;
}

function buildIsolatedPaths(root: string): IsolatedHomePaths {
	return {
		root,
		home: join(root, "home"),
		xdgConfig: join(root, "xdg", "config"),
		xdgData: join(root, "xdg", "data"),
		xdgState: join(root, "xdg", "state"),
		xdgCache: join(root, "xdg", "cache"),
		tmp: join(root, "tmp"),
	};
}

/** Resolve `<PIGNULL_HOME>/providers/<driver>/` isolated home layout. */
export function resolveProviderHome(
	driver: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
): IsolatedHomePaths {
	const safeDriver = sanitizeIsolationSegment(driver, "provider");
	return buildIsolatedPaths(join(resolvePignullHome(env), "providers", safeDriver));
}

/** Resolve `<PIGNULL_HOME>/mcp/<sanitized-server-id>/` isolated home layout. */
export function resolveMcpHome(
	serverId: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
): IsolatedHomePaths {
	const safeServer = sanitizeIsolationSegment(serverId, "server");
	return buildIsolatedPaths(join(resolvePignullHome(env), "mcp", safeServer));
}

/** Create isolated provider/MCP home directories with owner-only `0700` permissions. */
export function ensureIsolatedHomeDirs(paths: IsolatedHomePaths): void {
	const profile = dirname(dirname(paths.root));
	const group = dirname(paths.root);
	const dirs = [
		profile,
		group,
		paths.root,
		paths.home,
		join(paths.root, "xdg"),
		paths.xdgConfig,
		paths.xdgData,
		paths.xdgState,
		paths.xdgCache,
		paths.tmp,
	];
	for (const dir of dirs) {
		if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error("Cannot use a symlink as an isolated profile directory.");
		}
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (dir !== profile && dir !== group && process.platform !== "win32") {
			try {
				chmodSync(dir, 0o700);
			} catch {
				// Best effort when filesystem does not support POSIX chmod.
			}
		}
	}
}

function findHostEnvValue(
	hostEnv: Readonly<Record<string, string | undefined>>,
	targetKey: string,
	caseInsensitive: boolean,
): string | undefined {
	const direct = hostEnv[targetKey];
	if (direct) return direct;
	if (!caseInsensitive) return undefined;
	const upper = targetKey.toUpperCase();
	for (const [key, value] of Object.entries(hostEnv)) {
		if (value && key.toUpperCase() === upper) return value;
	}
	return undefined;
}

/**
 * Build a strictly bare allowlisted environment for spawned external AI harnesses
 * and local stdio MCP servers.
 *
 * Keeps only `PATH` (with `<agentDir>/bin` prepended), locale/terminal/cert/color
 * basics, Windows OS essentials, and `USER`/`LOGNAME` strictly on macOS when
 * `preserveMacosUser` is set. Sets synthetic `HOME`, `USERPROFILE`, `XDG_*`, and
 * `TMPDIR`/`TMP`/`TEMP` inside `paths`. Never forwards toolchain pointers
 * (`CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `GIT_CONFIG_GLOBAL`, `SSH_AUTH_SOCK`)
 * or host provider/cloud credentials.
 */
export function buildBareIsolatedEnv(options: BareIsolatedEnvOptions): Record<string, string> {
	const hostEnv = options.hostEnv ?? process.env;
	const platform = options.platform ?? process.platform;
	const isWindows = platform === "win32";

	if (options.ensureDirs !== false) {
		ensureIsolatedHomeDirs(options.paths);
		if (platform === "darwin" && options.preserveMacosUser === true) {
			ensureIsolatedMacOsKeychainSync(options.paths.home, { platform });
		}
	}

	const env: Record<string, string> = {};

	// PATH with <agentDir>/bin prepended
	const hostPath = findHostEnvValue(hostEnv, "PATH", isWindows);
	const binDir =
		options.prependBinDir === null
			? undefined
			: (options.prependBinDir ?? join(resolvePignullAgentDir(hostEnv), "bin"));
	if (binDir) {
		const pathParts = hostPath ? hostPath.split(delimiter).filter(Boolean) : [];
		env.PATH = pathParts[0] === binDir ? pathParts.join(delimiter) : [binDir, ...pathParts].join(delimiter);
	} else if (hostPath) {
		env.PATH = hostPath;
	}

	// Copy strictly allowlisted non-secret runtime vars
	for (const [key, value] of Object.entries(hostEnv)) {
		if (!value) continue;
		if (STATIC_ALLOWLIST_KEYS.has(key) || LC_KEY_RE.test(key)) {
			env[key] = value;
			continue;
		}
		if (isWindows && WINDOWS_ESSENTIAL_KEYS.has(key.toUpperCase())) {
			env[key] = value;
			continue;
		}
		if (options.preserveMacosUser === true && platform === "darwin" && (key === "USER" || key === "LOGNAME")) {
			env[key] = value;
		}
	}

	if (options.preserveMacosUser === true && platform === "darwin" && (!env.USER || !env.LOGNAME)) {
		try {
			const username = userInfo().username;
			if (username) {
				if (!env.USER) env.USER = username;
				if (!env.LOGNAME) env.LOGNAME = username;
			}
		} catch {
			// Ignore when OS user info is unavailable.
		}
	}

	// Synthetic isolated home & XDG directories
	env.HOME = options.paths.home;
	env.USERPROFILE = options.paths.home;
	env.XDG_CONFIG_HOME = options.paths.xdgConfig;
	env.XDG_DATA_HOME = options.paths.xdgData;
	env.XDG_STATE_HOME = options.paths.xdgState;
	env.XDG_CACHE_HOME = options.paths.xdgCache;
	env.TMPDIR = options.paths.tmp;
	env.TMP = options.paths.tmp;
	env.TEMP = options.paths.tmp;
	if (isWindows) {
		env.APPDATA = options.paths.xdgConfig;
		env.LOCALAPPDATA = options.paths.xdgData;
	}

	// Apply explicit isolated/server overrides last
	if (options.extraEnv) {
		for (const [key, value] of Object.entries(options.extraEnv)) {
			if (value !== undefined) {
				env[key] = value;
			}
		}
	}

	return env;
}
