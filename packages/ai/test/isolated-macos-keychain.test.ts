import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	ensureIsolatedMacOsKeychainSync,
	invalidateIsolatedMacOsKeychainCache,
	resetIsolatedMacOsKeychainCache,
	resolveIsolatedMacOsKeychainPaths,
} from "../src/isolated-macos-keychain.ts";

describe("isolated-macos-keychain", () => {
	it("no-ops on non-darwin targets, missing dirs, control chars, system roots, and real host HOME", () => {
		const tmp = mkdtempSync(join(tmpdir(), "isolated-kc-guards-"));
		try {
			expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "linux" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "win32" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(undefined, { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync("   ", { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(join(tmp, "does-not-exist"), { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(`${tmp}\nnewline`, { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(`${tmp}\rcarriage`, { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(`${tmp}\0nul`, { platform: "darwin" })).toBe(false);
			for (const root of [
				"/",
				"/System",
				"/SYSTEM",
				"/Library",
				"/LIBRARY",
				"/Users",
				"/USERS",
				"/private",
				"/PRIVATE",
			]) {
				expect(ensureIsolatedMacOsKeychainSync(root, { platform: "darwin" })).toBe(false);
			}
			expect(ensureIsolatedMacOsKeychainSync(homedir(), { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(homedir().toUpperCase(), { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(userInfo().homedir, { platform: "darwin" })).toBe(false);
			expect(ensureIsolatedMacOsKeychainSync(userInfo().homedir.toUpperCase(), { platform: "darwin" })).toBe(false);
			if (process.env.HOME) {
				expect(ensureIsolatedMacOsKeychainSync(process.env.HOME, { platform: "darwin" })).toBe(false);
				expect(ensureIsolatedMacOsKeychainSync(process.env.HOME.toUpperCase(), { platform: "darwin" })).toBe(false);
			}
			expect(existsSync(join(tmp, "Library"))).toBe(false);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform !== "darwin")(
		"rejects symlink traversal beneath synthetic HOME without mutating symlink targets",
		() => {
			resetIsolatedMacOsKeychainCache();
			const tmp = mkdtempSync(join(tmpdir(), "isolated-kc-sym-"));
			const outside = mkdtempSync(join(tmpdir(), "isolated-kc-outside-"));
			try {
				// Case 1: Library/Preferences is a symlink pointing outside synthetic HOME.
				mkdirSync(join(tmp, "Library"), { recursive: true, mode: 0o700 });
				symlinkSync(outside, join(tmp, "Library", "Preferences"));
				expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin" })).toBe(false);
				expect(readdirSync(outside)).toEqual([]);

				// Case 2: .keychain-pass is a symlink to an outside sentinel file.
				const tmp2 = mkdtempSync(join(tmpdir(), "isolated-kc-sym2-"));
				const sentinelFile = join(outside, "sentinel.txt");
				writeFileSync(sentinelFile, "do-not-overwrite", "utf8");
				try {
					mkdirSync(join(tmp2, "Library", "Keychains"), { recursive: true, mode: 0o700 });
					symlinkSync(sentinelFile, join(tmp2, "Library", "Keychains", ".keychain-pass"));
					expect(ensureIsolatedMacOsKeychainSync(tmp2, { platform: "darwin" })).toBe(false);
					expect(readFileSync(sentinelFile, "utf8")).toBe("do-not-overwrite");
				} finally {
					rmSync(tmp2, { recursive: true, force: true });
				}

				// Case 3: isolated.keychain-db is a symlink to an outside sentinel file.
				const tmp3 = mkdtempSync(join(tmpdir(), "isolated-kc-sym3-"));
				try {
					mkdirSync(join(tmp3, "Library", "Keychains"), { recursive: true, mode: 0o700 });
					symlinkSync(sentinelFile, join(tmp3, "Library", "Keychains", "isolated.keychain-db"));
					expect(ensureIsolatedMacOsKeychainSync(tmp3, { platform: "darwin" })).toBe(false);
					expect(readFileSync(sentinelFile, "utf8")).toBe("do-not-overwrite");
				} finally {
					rmSync(tmp3, { recursive: true, force: true });
				}

				// Case 4: target home itself is a symlink (must reject without mutating target).
				const symlinkHome = join(tmp, "symlink-home");
				symlinkSync(outside, symlinkHome);
				expect(ensureIsolatedMacOsKeychainSync(symlinkHome, { platform: "darwin", createHomeDir: true })).toBe(
					false,
				);
				expect(existsSync(join(outside, "Library"))).toBe(false);

				// Case 5: ancestor symlink points into real host home (must reject before createHomeDir mkdir).
				const hostLink = join(tmp, "link-to-host-home");
				symlinkSync(homedir(), hostLink);
				const probeSubdir = `.pignull-symlink-ancestor-probe-${process.pid}`;
				expect(
					ensureIsolatedMacOsKeychainSync(join(hostLink, probeSubdir), {
						platform: "darwin",
						createHomeDir: true,
					}),
				).toBe(false);
				expect(existsSync(join(homedir(), probeSubdir))).toBe(false);
			} finally {
				rmSync(tmp, { recursive: true, force: true });
				rmSync(outside, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"preserves existing isolated keychain and passfile on transient errors without unlinking",
		() => {
			resetIsolatedMacOsKeychainCache();
			const parent = mkdtempSync(join(tmpdir(), "isolated-kc-transient-"));
			const home = join(parent, "home");
			try {
				expect(ensureIsolatedMacOsKeychainSync(home, { platform: "darwin", createHomeDir: true })).toBe(true);
				const canonicalHome = realpathSync(home);
				const paths = resolveIsolatedMacOsKeychainPaths(canonicalHome);
				const isolatedEnv = { PATH: "/usr/bin:/bin", HOME: canonicalHome, USER: "testuser" };
				const service = "Claude Code-credentials-transient";
				const secret = "must-survive-transient-errors";
				const addRes = spawnSync("/usr/bin/security", ["-i"], {
					input: `add-generic-password -U -a "testuser" -s "${service}" -X "${Buffer.from(secret, "utf8").toString("hex")}"\n`,
					encoding: "utf8",
					env: isolatedEnv,
				});
				expect(addRes.status).toBe(0);
				const passBefore = readFileSync(paths.passFilePath, "utf8");
				const kcInoBefore = statSync(paths.keychainPath).ino;

				// 1. Spawn error (ENOENT security binary) is transient -> must return false and preserve keychain.
				invalidateIsolatedMacOsKeychainCache(home);
				expect(
					ensureIsolatedMacOsKeychainSync(home, {
						platform: "darwin",
						forceUnlock: true,
						securityBinary: join(parent, "nonexistent-security"),
					}),
				).toBe(false);
				expect(existsSync(paths.keychainPath)).toBe(true);
				expect(statSync(paths.keychainPath).ino).toBe(kcInoBefore);
				expect(readFileSync(paths.passFilePath, "utf8")).toBe(passBefore);

				// 2. Non-zero exit on non-password config command (set-keychain-settings) is transient -> must preserve.
				const failConfigSecurity = join(parent, "fail-config-security");
				writeFileSync(
					failConfigSecurity,
					`#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "-i") process.exit(0);
process.exit(1);
`,
					{ mode: 0o700 },
				);
				invalidateIsolatedMacOsKeychainCache(home);
				expect(
					ensureIsolatedMacOsKeychainSync(home, {
						platform: "darwin",
						forceUnlock: true,
						securityBinary: failConfigSecurity,
					}),
				).toBe(false);
				expect(existsSync(paths.keychainPath)).toBe(true);
				expect(statSync(paths.keychainPath).ino).toBe(kcInoBefore);
				expect(readFileSync(paths.passFilePath, "utf8")).toBe(passBefore);

				// 3. Non-auth exit code 36 (errSecInteractionNotAllowed) during unlock-keychain is transient -> must preserve.
				const interactionDeniedSecurity = join(parent, "interaction-denied-security");
				writeFileSync(
					interactionDeniedSecurity,
					`#!${process.execPath}
process.stderr.write("security: SecKeychainUnlock: User interaction is not allowed.\\n");
process.exit(36);
`,
					{ mode: 0o700 },
				);
				invalidateIsolatedMacOsKeychainCache(home);
				expect(
					ensureIsolatedMacOsKeychainSync(home, {
						platform: "darwin",
						forceUnlock: true,
						securityBinary: interactionDeniedSecurity,
					}),
				).toBe(false);
				expect(existsSync(paths.keychainPath)).toBe(true);
				expect(statSync(paths.keychainPath).ino).toBe(kcInoBefore);
				expect(readFileSync(paths.passFilePath, "utf8")).toBe(passBefore);

				// 4. Signal termination during unlock-keychain is transient -> must preserve.
				const signalSecurity = join(parent, "signal-security");
				writeFileSync(
					signalSecurity,
					`#!${process.execPath}
process.kill(process.pid, "SIGTERM");
`,
					{ mode: 0o700 },
				);
				invalidateIsolatedMacOsKeychainCache(home);
				expect(
					ensureIsolatedMacOsKeychainSync(home, {
						platform: "darwin",
						forceUnlock: true,
						securityBinary: signalSecurity,
					}),
				).toBe(false);
				expect(existsSync(paths.keychainPath)).toBe(true);
				expect(statSync(paths.keychainPath).ino).toBe(kcInoBefore);
				expect(readFileSync(paths.passFilePath, "utf8")).toBe(passBefore);

				// Keychain still unlocks normally afterwards with real /usr/bin/security and retains the stored secret.
				expect(ensureIsolatedMacOsKeychainSync(home, { platform: "darwin", forceUnlock: true })).toBe(true);
				expect(readFileSync(paths.passFilePath, "utf8")).toBe(passBefore);
				const findRes = spawnSync(
					"/usr/bin/security",
					["find-generic-password", "-a", "testuser", "-s", service, "-w"],
					{ encoding: "utf8", env: isolatedEnv },
				);
				expect(findRes.status).toBe(0);
				expect(findRes.stdout.trim()).toBe(secret);
			} finally {
				rmSync(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"never passes passwords in argv and isolates security env even when process.env.PATH is stubbed",
		() => {
			resetIsolatedMacOsKeychainCache();
			const parent = mkdtempSync(join(tmpdir(), "isolated-kc-mock-"));
			const home = join(parent, "home");
			const logFile = join(parent, "calls.jsonl");
			const mockSecurity = join(parent, "mock-security");
			writeFileSync(
				mockSecurity,
				`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const stdin = args[0] === "-i" ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin, env: { PATH: process.env.PATH, HOME: process.env.HOME, KEYS: Object.keys(process.env).sort() } }) + "\\n");
const kc = path.join(process.env.HOME, "Library", "Keychains", "isolated.keychain-db");
const plist = path.join(process.env.HOME, "Library", "Preferences", "com.apple.security.plist");
if (stdin.startsWith("create-keychain ")) fs.writeFileSync(kc, "mock-db");
if (args[0] === "default-keychain") fs.writeFileSync(plist, "mock-plist");
`,
				{ mode: 0o700 },
			);
			vi.stubEnv("PATH", "/nonexistent-stub-path");
			try {
				expect(
					ensureIsolatedMacOsKeychainSync(home, {
						platform: "darwin",
						createHomeDir: true,
						securityBinary: mockSecurity,
					}),
				).toBe(true);
				const canonicalHome = realpathSync(home);
				const pass = readFileSync(resolveIsolatedMacOsKeychainPaths(canonicalHome).passFilePath, "utf8").trim();
				const calls = readFileSync(logFile, "utf8")
					.trim()
					.split("\n")
					.map(
						(line) => JSON.parse(line) as { args: string[]; stdin: string; env: { PATH: string; HOME: string } },
					);
				expect(calls).toHaveLength(5);
				for (const call of calls) {
					expect(call.args.join(" ")).not.toContain(pass);
					expect(call.env.PATH).toBe("/usr/bin:/bin");
					expect(call.env.HOME).toBe(canonicalHome);
				}
				expect(calls[0]?.args).toEqual(["-i"]);
				expect(calls[0]?.stdin).toContain("create-keychain -p ");
				expect(calls[1]?.args).toEqual(["-i"]);
				expect(calls[1]?.stdin).toContain("unlock-keychain -p ");
				expect(calls[2]?.args[0]).toBe("set-keychain-settings");
				expect(calls[3]?.args.slice(0, 4)).toEqual(["default-keychain", "-d", "user", "-s"]);
				expect(calls[4]?.args.slice(0, 4)).toEqual(["list-keychains", "-d", "user", "-s"]);
			} finally {
				vi.unstubAllEnvs();
				rmSync(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"provisions an isolated 0600 macOS keychain, supports security -i add/find/delete, survives lock+unlock and missing/corrupt pass recovery, and never mutates host Keychain",
		() => {
			resetIsolatedMacOsKeychainCache();
			const hostDefaultBefore = spawnSync("/usr/bin/security", ["default-keychain"], { encoding: "utf8" }).stdout;
			const hostListBefore = spawnSync("/usr/bin/security", ["list-keychains"], { encoding: "utf8" }).stdout;

			const parent = mkdtempSync(join(tmpdir(), "isolated kc test-"));
			const tmp = join(parent, "nested-home");
			try {
				expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", createHomeDir: true })).toBe(true);
				const canonicalHome = realpathSync(tmp);

				const paths = resolveIsolatedMacOsKeychainPaths(canonicalHome);
				expect(existsSync(paths.keychainPath)).toBe(true);
				expect(existsSync(paths.passFilePath)).toBe(true);
				expect(existsSync(paths.securityPlistPath)).toBe(true);
				expect(statSync(paths.keychainsDir).mode & 0o777).toBe(0o700);
				expect(statSync(paths.preferencesDir).mode & 0o777).toBe(0o700);
				expect(statSync(paths.keychainPath).mode & 0o777).toBe(0o600);
				expect(statSync(paths.passFilePath).mode & 0o777).toBe(0o600);
				expect(statSync(paths.securityPlistPath).mode & 0o777).toBe(0o600);

				const isolatedEnv = { PATH: "/usr/bin:/bin", HOME: canonicalHome, USER: "testuser" };
				const defaultKc = spawnSync("/usr/bin/security", ["default-keychain"], {
					encoding: "utf8",
					env: isolatedEnv,
				});
				expect(defaultKc.status).toBe(0);
				expect(defaultKc.stdout).toContain(paths.keychainPath);

				const service = "Claude Code-credentials-01234567";
				const payload = JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-token" } });
				const hex = Buffer.from(payload, "utf8").toString("hex");

				const addRes = spawnSync("/usr/bin/security", ["-i"], {
					input: `add-generic-password -U -a "testuser" -s "${service}" -X "${hex}"\n`,
					encoding: "utf8",
					env: isolatedEnv,
				});
				expect(addRes.status).toBe(0);

				// Simulate reboot / logout by locking the keychain, then re-unlocking via forceUnlock (even while cached).
				const lockRes = spawnSync("/usr/bin/security", ["lock-keychain", paths.keychainPath], {
					encoding: "utf8",
					env: isolatedEnv,
				});
				expect(lockRes.status).toBe(0);

				expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true })).toBe(true);

				const findRes = spawnSync(
					"/usr/bin/security",
					["find-generic-password", "-a", "testuser", "-s", service, "-w"],
					{ encoding: "utf8", env: isolatedEnv },
				);
				expect(findRes.status).toBe(0);
				expect(findRes.stdout.trim()).toBe(payload);

				// Deleting com.apple.security.plist must self-heal on next call.
				unlinkSync(paths.securityPlistPath);
				expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin" })).toBe(true);
				expect(existsSync(paths.securityPlistPath)).toBe(true);

				const delRes = spawnSync(
					"/usr/bin/security",
					["delete-generic-password", "-a", "testuser", "-s", service],
					{
						encoding: "utf8",
						env: isolatedEnv,
					},
				);
				expect(delRes.status).toBe(0);

				// Missing .keychain-pass while keychain exists must self-heal instead of deadlocking.
				unlinkSync(paths.passFilePath);
				invalidateIsolatedMacOsKeychainCache(tmp);
				expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true })).toBe(true);
				const addAfterMissingRecover = spawnSync("/usr/bin/security", ["-i"], {
					input: `add-generic-password -U -a "testuser" -s "${service}" -X "${hex}"\n`,
					encoding: "utf8",
					env: isolatedEnv,
				});
				expect(addAfterMissingRecover.status).toBe(0);

				// Corrupt .keychain-pass while keychain exists must also self-heal.
				writeFileSync(paths.passFilePath, "not-valid-hex!\n", { mode: 0o600 });
				invalidateIsolatedMacOsKeychainCache(tmp);
				expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true })).toBe(true);
				const addAfterCorruptRecover = spawnSync("/usr/bin/security", ["-i"], {
					input: `add-generic-password -U -a "testuser" -s "${service}" -X "${hex}"\n`,
					encoding: "utf8",
					env: isolatedEnv,
				});
				expect(addAfterCorruptRecover.status).toBe(0);

				// Verify the host user's default keychain and search list were never touched.
				const hostDefaultAfter = spawnSync("/usr/bin/security", ["default-keychain"], { encoding: "utf8" }).stdout;
				const hostListAfter = spawnSync("/usr/bin/security", ["list-keychains"], { encoding: "utf8" }).stdout;
				expect(hostDefaultAfter).toBe(hostDefaultBefore);
				expect(hostListAfter).toBe(hostListBefore);
			} finally {
				rmSync(parent, { recursive: true, force: true });
			}
		},
	);
});
