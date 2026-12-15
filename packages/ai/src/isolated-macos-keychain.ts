import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const ISOLATED_MACOS_KEYCHAIN_FILENAME = "isolated.keychain-db";
export const ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME = ".keychain-pass";

const SECURITY_BINARY = "/usr/bin/security";
const KEYCHAIN_CACHE_TTL_MS = 60_000;
const KEYCHAIN_COMMAND_TIMEOUT_MS = 5_000;
const PASS_HEX_PATTERN = /^[0-9a-f]{32,128}$/u;
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;
const FORBIDDEN_ROOTS = ["/", "/System", "/Library", "/Users", "/private"];
// macOS `/usr/bin/security` exit code 51 is errSecAuthFailed (-25293).
// Corrupt DBs return -25295 (errSecInvalidKeychain, exit 49) with diagnostic text on stderr.
// Other non-zero exits (e.g. 36 errSecInteractionNotAllowed, 49 generic errSecNotAvailable,
// sandbox/securityd denial) are transient and MUST NOT wipe an existing valid keychain.
const AUTH_FAILED_EXIT_CODE = 51;
const AUTH_OR_CORRUPT_STDERR_RE =
	/(?:errSecAuthFailed|-25293|passphrase you entered is not correct|errSecInvalidKeychain|-25295|not a valid keychain|invalid keychain|CSSMERR_DL_DATABASE_CORRUPT|CSSMERR_DL_INVALID_DB_HANDLE)/i;

function isUnlockAuthOrCorrupt(status: number | null, stderr: string | undefined): boolean {
	if (status === AUTH_FAILED_EXIT_CODE) {
		return true;
	}
	return typeof stderr === "string" && AUTH_OR_CORRUPT_STDERR_RE.test(stderr);
}

const configuredKeychains = new Map<string, number>();

export interface IsolatedMacOsKeychainPaths {
	readonly libraryDir: string;
	readonly keychainsDir: string;
	readonly preferencesDir: string;
	readonly keychainPath: string;
	readonly passFilePath: string;
	readonly securityPlistPath: string;
}

export interface EnsureIsolatedMacOsKeychainOptions {
	readonly platform?: NodeJS.Platform | undefined;
	readonly forceUnlock?: boolean | undefined;
	readonly createHomeDir?: boolean | undefined;
	readonly securityBinary?: string | undefined;
}

type KeychainOpOutcome = "ok" | "auth_or_corrupt" | "transient_error";

export function resolveIsolatedMacOsKeychainPaths(homeDir: string): IsolatedMacOsKeychainPaths {
	const libraryDir = join(homeDir, "Library");
	const keychainsDir = join(libraryDir, "Keychains");
	const preferencesDir = join(libraryDir, "Preferences");
	return {
		libraryDir,
		keychainsDir,
		preferencesDir,
		keychainPath: join(keychainsDir, ISOLATED_MACOS_KEYCHAIN_FILENAME),
		passFilePath: join(keychainsDir, ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME),
		securityPlistPath: join(preferencesDir, "com.apple.security.plist"),
	};
}

export function resetIsolatedMacOsKeychainCache(): void {
	configuredKeychains.clear();
}

export function invalidateIsolatedMacOsKeychainCache(homeDir: string | undefined): void {
	const trimmed = homeDir?.trim();
	if (!trimmed) return;
	const canonical = realPathOrResolve(trimmed);
	configuredKeychains.delete(resolveIsolatedMacOsKeychainPaths(canonical).keychainPath);
}

function nowMonotonicMs(): number {
	return Number(process.hrtime.bigint() / 1_000_000n);
}

function realPathOrResolve(target: string): string {
	const resolved = resolve(target);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function normalizePathCase(value: string): string {
	// macOS APFS is case-insensitive by default and realpathSync preserves input casing.
	return value.toLowerCase();
}

function statInodeKey(targetPath: string): string | null {
	try {
		const stat = statSync(targetPath);
		return `${stat.dev}:${stat.ino}`;
	} catch {
		return null;
	}
}

function pathExistsNoFollow(targetPath: string): boolean {
	try {
		return !lstatSync(targetPath).isSymbolicLink();
	} catch {
		return false;
	}
}

function collectForbiddenHostHomes(): {
	readonly paths: ReadonlySet<string>;
	readonly logicalHomes: ReadonlySet<string>;
	readonly inodes: ReadonlySet<string>;
} {
	const paths = new Set<string>();
	const logicalHomes = new Set<string>();
	const inodes = new Set<string>();
	const hostHomeCandidates: Array<string | undefined> = [];
	try {
		hostHomeCandidates.push(homedir());
	} catch {
		// Ignore when unavailable.
	}
	try {
		hostHomeCandidates.push(userInfo().homedir);
	} catch {
		// Ignore when unavailable.
	}
	hostHomeCandidates.push(process.env.HOME);
	for (const candidate of hostHomeCandidates) {
		const trimmed = candidate?.trim();
		if (!trimmed) continue;
		logicalHomes.add(normalizePathCase(resolve(trimmed)));
	}
	const candidates: Array<string | undefined> = [...FORBIDDEN_ROOTS, ...hostHomeCandidates];
	for (const candidate of candidates) {
		const trimmed = candidate?.trim();
		if (!trimmed) continue;
		const resolved = resolve(trimmed);
		const canonical = realPathOrResolve(resolved);
		paths.add(normalizePathCase(resolved));
		paths.add(normalizePathCase(canonical));
		const inode = statInodeKey(canonical);
		if (inode !== null) inodes.add(inode);
	}
	return { paths, logicalHomes, inodes };
}

function isForbiddenTargetHome(candidatePath: string): boolean {
	const resolved = resolve(candidatePath);
	if (dirname(resolved) === resolved) return true;
	const canonical = realPathOrResolve(resolved);
	if (dirname(canonical) === canonical) return true;
	const forbidden = collectForbiddenHostHomes();
	if (forbidden.paths.has(normalizePathCase(resolved)) || forbidden.paths.has(normalizePathCase(canonical))) {
		return true;
	}
	const inode = statInodeKey(canonical);
	return inode !== null && forbidden.inodes.has(inode);
}

function hasUnsafeSymlinkAncestor(targetPath: string): boolean {
	const resolved = resolve(targetPath);
	const forbidden = collectForbiddenHostHomes();
	const root = parse(resolved).root;
	const segments = resolved.slice(root.length).split(sep).filter(Boolean);
	let current = root;
	for (let i = 0; i < segments.length; i++) {
		current = join(current, segments[i]!);
		try {
			const stat = lstatSync(current);
			if (stat.isSymbolicLink()) {
				// Reject if target itself is a symlink.
				if (i === segments.length - 1) return true;
				// Allow traversing the user's own logical $HOME when $HOME itself is a symlink
				// (e.g. /Users/<name> -> /Volumes/...), while still rejecting any other ancestor
				// symlink that redirects into a forbidden host home or system root.
				if (forbidden.logicalHomes.has(normalizePathCase(current))) continue;
				const linkReal = realPathOrResolve(current);
				if (forbidden.paths.has(normalizePathCase(linkReal))) return true;
				const linkInode = statInodeKey(linkReal);
				if (linkInode !== null && forbidden.inodes.has(linkInode)) return true;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				break;
			}
			return true;
		}
	}
	return false;
}

function isSafePathInsideHome(canonicalHome: string, targetPath: string): boolean {
	const rel = relative(canonicalHome, targetPath);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		return false;
	}
	let current = canonicalHome;
	for (const segment of rel.split(sep)) {
		current = join(current, segment);
		try {
			const stat = lstatSync(current);
			if (stat.isSymbolicLink()) return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				continue;
			}
			return false;
		}
	}
	if (pathExistsNoFollow(targetPath)) {
		const realTarget = realPathOrResolve(targetPath);
		if (!normalizePathCase(realTarget).startsWith(`${normalizePathCase(canonicalHome)}${sep}`)) {
			return false;
		}
	}
	return true;
}

function fchmodNoFollowSync(targetPath: string, mode: number, expectDirectory: boolean): boolean {
	const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (expectDirectory ? fsConstants.O_DIRECTORY : 0);
	let fd: number | undefined;
	try {
		fd = openSync(targetPath, flags);
		const stat = fstatSync(fd);
		if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) return false;
		fchmodSync(fd, mode);
		return true;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

function escapeSecurityInteractiveArg(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function ensurePrivateDirectorySync(canonicalHome: string, dir: string): boolean {
	if (!isSafePathInsideHome(canonicalHome, dir)) return false;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (!isSafePathInsideHome(canonicalHome, dir)) return false;
		return fchmodNoFollowSync(dir, 0o700, true);
	} catch {
		return false;
	}
}

function createFreshPassFileSync(canonicalHome: string, passFilePath: string): string | null {
	if (!isSafePathInsideHome(canonicalHome, passFilePath)) return null;
	const candidate = randomBytes(32).toString("hex");
	let fd: number | undefined;
	try {
		fd = openSync(
			passFilePath,
			fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
			0o600,
		);
		writeSync(fd, `${candidate}\n`, undefined, "utf8");
		fchmodSync(fd, 0o600);
		return candidate;
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

function readExistingPassFileSync(canonicalHome: string, passFilePath: string): string | null {
	if (!isSafePathInsideHome(canonicalHome, passFilePath)) return null;
	let fd: number | undefined;
	try {
		fd = openSync(passFilePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > 512) return null;
		const existing = readFileSync(fd, "utf8").trim();
		if (!PASS_HEX_PATTERN.test(existing)) return null;
		try {
			fchmodSync(fd, 0o600);
		} catch {
			// Best-effort permission tightening.
		}
		return existing;
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

function safeUnlinkInsideHome(canonicalHome: string, targetPath: string): boolean {
	if (!isSafePathInsideHome(canonicalHome, targetPath)) return false;
	try {
		const stat = lstatSync(targetPath);
		if (stat.isSymbolicLink()) return false;
		unlinkSync(targetPath);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function runSecurityCommand(securityBin: string, args: readonly string[], canonicalHome: string, stdin?: string) {
	return spawnSync(securityBin, args, {
		...(stdin === undefined ? {} : { input: stdin }),
		encoding: "utf8",
		timeout: KEYCHAIN_COMMAND_TIMEOUT_MS,
		env: {
			PATH: "/usr/bin:/bin",
			HOME: canonicalHome,
		},
		stdio: [stdin === undefined ? "ignore" : "pipe", "ignore", "pipe"],
	});
}

function unlockAndConfigureKeychain(
	securityBin: string,
	canonicalHome: string,
	paths: IsolatedMacOsKeychainPaths,
	pass: string,
	createFirst: boolean,
	skipConfigure: boolean,
): KeychainOpOutcome {
	const quotedKeychain = escapeSecurityInteractiveArg(paths.keychainPath);

	if (createFirst) {
		const createResult = runSecurityCommand(
			securityBin,
			["-i"],
			canonicalHome,
			`create-keychain -p ${pass} ${quotedKeychain}\n`,
		);
		// Treat concurrent create-keychain race as benign if the file now exists and is safe.
		if (
			(createResult.error || createResult.signal !== null || createResult.status !== 0) &&
			(!pathExistsNoFollow(paths.keychainPath) || !isSafePathInsideHome(canonicalHome, paths.keychainPath))
		) {
			return "transient_error";
		}
	}

	// Always unlock in its own single-command `-i` call so exit status 0 strictly proves unlock.
	const unlockResult = runSecurityCommand(
		securityBin,
		["-i"],
		canonicalHome,
		`unlock-keychain -p ${pass} ${quotedKeychain}\n`,
	);
	if (unlockResult.error || unlockResult.signal !== null) {
		return "transient_error";
	}
	if (unlockResult.status !== 0) {
		return isUnlockAuthOrCorrupt(unlockResult.status, unlockResult.stderr) ? "auth_or_corrupt" : "transient_error";
	}

	if (!skipConfigure) {
		// Run each non-password configuration command directly so every exit code is checked.
		const settingsRes = runSecurityCommand(securityBin, ["set-keychain-settings", paths.keychainPath], canonicalHome);
		if (settingsRes.error || settingsRes.signal !== null || settingsRes.status !== 0) {
			return "transient_error";
		}

		const defaultRes = runSecurityCommand(
			securityBin,
			["default-keychain", "-d", "user", "-s", paths.keychainPath],
			canonicalHome,
		);
		if (defaultRes.error || defaultRes.signal !== null || defaultRes.status !== 0) {
			return "transient_error";
		}

		const listRes = runSecurityCommand(
			securityBin,
			["list-keychains", "-d", "user", "-s", paths.keychainPath],
			canonicalHome,
		);
		if (listRes.error || listRes.signal !== null || listRes.status !== 0) {
			return "transient_error";
		}
	}

	for (const filePath of [paths.keychainPath, paths.securityPlistPath]) {
		if (!isSafePathInsideHome(canonicalHome, filePath)) return "transient_error";
		fchmodNoFollowSync(filePath, 0o600, false);
	}

	return pathExistsNoFollow(paths.keychainPath) && pathExistsNoFollow(paths.securityPlistPath)
		? "ok"
		: "transient_error";
}

/**
 * Provisions and unlocks an isolated macOS file keychain inside a synthetic `HOME`
 * (`<homeDir>/Library/Keychains/isolated.keychain-db`) so `/usr/bin/security` never touches
 * host Keychain or prompts "Keychain Not Found". Non-`login` naming avoids PAM unlock errors.
 */
export function ensureIsolatedMacOsKeychainSync(
	homeDir: string | undefined,
	options?: EnsureIsolatedMacOsKeychainOptions,
): boolean {
	const hostPlatform = process.platform;
	const targetPlatform = options?.platform ?? hostPlatform;
	if (targetPlatform !== "darwin" || hostPlatform !== "darwin") {
		return false;
	}
	const trimmedHome = homeDir?.trim();
	if (!trimmedHome || CONTROL_CHAR_PATTERN.test(trimmedHome)) {
		return false;
	}
	if (isForbiddenTargetHome(trimmedHome) || hasUnsafeSymlinkAncestor(trimmedHome)) {
		return false;
	}

	if (options?.createHomeDir === true && !pathExistsNoFollow(trimmedHome)) {
		try {
			mkdirSync(trimmedHome, { recursive: true, mode: 0o700 });
			if (!fchmodNoFollowSync(trimmedHome, 0o700, true)) return false;
		} catch {
			return false;
		}
	}

	let canonicalHome: string;
	try {
		const lstat = lstatSync(trimmedHome);
		if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
		canonicalHome = realpathSync(trimmedHome);
	} catch {
		return false;
	}

	if (CONTROL_CHAR_PATTERN.test(canonicalHome) || isForbiddenTargetHome(canonicalHome)) {
		return false;
	}

	const paths = resolveIsolatedMacOsKeychainPaths(canonicalHome);
	for (const pathToCheck of [
		paths.libraryDir,
		paths.keychainsDir,
		paths.preferencesDir,
		paths.keychainPath,
		paths.passFilePath,
		paths.securityPlistPath,
	]) {
		if (!isSafePathInsideHome(canonicalHome, pathToCheck)) {
			return false;
		}
	}

	const now = nowMonotonicMs();
	const cachedAt = configuredKeychains.get(paths.keychainPath);
	const filesPresent =
		pathExistsNoFollow(paths.keychainPath) &&
		pathExistsNoFollow(paths.securityPlistPath) &&
		pathExistsNoFollow(paths.passFilePath);
	const cacheFresh = cachedAt !== undefined && now - cachedAt < KEYCHAIN_CACHE_TTL_MS && filesPresent;
	if (cacheFresh && options?.forceUnlock !== true) {
		return true;
	}

	if (
		!ensurePrivateDirectorySync(canonicalHome, paths.libraryDir) ||
		!ensurePrivateDirectorySync(canonicalHome, paths.keychainsDir) ||
		!ensurePrivateDirectorySync(canonicalHome, paths.preferencesDir)
	) {
		return false;
	}

	const securityBin = options?.securityBinary ?? SECURITY_BINARY;
	const keychainExists = pathExistsNoFollow(paths.keychainPath);
	let pass = readExistingPassFileSync(canonicalHome, paths.passFilePath);

	// If keychain exists with a matching valid pass file, try unlocking (fast path skips configure if fresh).
	if (keychainExists && pass !== null) {
		const outcome = unlockAndConfigureKeychain(securityBin, canonicalHome, paths, pass, false, cacheFresh);
		if (outcome === "ok") {
			if (!cacheFresh) configuredKeychains.set(paths.keychainPath, nowMonotonicMs());
			return true;
		}
		// Never wipe a user's valid keychain on transient errors (timeout, spawn failure, lock contention).
		if (outcome === "transient_error") {
			configuredKeychains.delete(paths.keychainPath);
			return false;
		}
		// outcome === "auth_or_corrupt": fall through to recreate the unrecoverable isolated keychain.
	}

	// Only reset an existing isolated keychain when passfile is missing/corrupt or unlock failed with auth error.
	if (keychainExists) {
		if (
			!safeUnlinkInsideHome(canonicalHome, paths.keychainPath) ||
			!safeUnlinkInsideHome(canonicalHome, paths.passFilePath)
		) {
			configuredKeychains.delete(paths.keychainPath);
			return false;
		}
		pass = null;
	} else if (pass === null && pathExistsNoFollow(paths.passFilePath)) {
		if (!safeUnlinkInsideHome(canonicalHome, paths.passFilePath)) {
			configuredKeychains.delete(paths.keychainPath);
			return false;
		}
	}

	if (pass === null) {
		pass =
			createFreshPassFileSync(canonicalHome, paths.passFilePath) ??
			readExistingPassFileSync(canonicalHome, paths.passFilePath);
	}
	if (pass === null) {
		configuredKeychains.delete(paths.keychainPath);
		return false;
	}

	const outcome = unlockAndConfigureKeychain(
		securityBin,
		canonicalHome,
		paths,
		pass,
		!pathExistsNoFollow(paths.keychainPath),
		false,
	);
	if (outcome !== "ok") {
		configuredKeychains.delete(paths.keychainPath);
		return false;
	}

	configuredKeychains.set(paths.keychainPath, nowMonotonicMs());
	return true;
}
