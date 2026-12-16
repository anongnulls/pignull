import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import { McpOAuthCredentialStore } from "../src/extensions/mcp/oauth.ts";

const SERVER_URL = "https://mcp.example.com/mcp";

function state(accessToken: string) {
	return { serverUrl: SERVER_URL, tokens: { access_token: accessToken, token_type: "Bearer" } };
}

function storedKeys(backend: InMemoryAuthStorageBackend): string[] {
	return Object.keys(JSON.parse(backend.withLock((current) => ({ result: current ?? "{}" }))));
}

function expectSignedOut(backend: InMemoryAuthStorageBackend) {
	const named = `mcp__work|${SERVER_URL}`;
	const versioned = `v2|${named}`;
	const states = JSON.parse(backend.withLock((current) => ({ result: current! })));
	expect(states).toEqual({
		[named]: { serverUrl: SERVER_URL, versioned },
		[versioned]: { serverUrl: SERVER_URL, signedOut: true },
	});
}

function interceptPromotion(fn: typeof fs.renameSync) {
	const rename = fs.renameSync;
	return vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (String(to).endsWith(".recovery")) return rename(from, to);
		return fn(from, to);
	});
}

describe("MCP OAuth credential store", () => {
	// https://github.com/earendil-works/pi/issues/10252
	it("keeps separate credentials for servers sharing a SERVER_URL", async () => {
		const store = new McpOAuthCredentialStore(new InMemoryAuthStorageBackend());
		await store.forServer("work", SERVER_URL).save(state("work-token"));
		await store.forServer("personal", SERVER_URL).save(state("personal-token"));

		expect((await store.forServer("work", SERVER_URL).load())?.tokens?.access_token).toBe("work-token");
		expect((await store.forServer("personal", SERVER_URL).load())?.tokens?.access_token).toBe("personal-token");

		expect(store.remove("work", SERVER_URL)).toBe(true);
		expect(await store.forServer("work", SERVER_URL).load()).toBeUndefined();
		expect(store.tokens("personal", SERVER_URL)?.access_token).toBe("personal-token");
	});

	it.each(["load", "logout"])(
		"keeps a named grant when the previous client tries to %s an absent alias",
		async (action) => {
			const backend = new InMemoryAuthStorageBackend();
			const credentials = new McpOAuthCredentialStore(backend);
			const work = credentials.forServer("work", SERVER_URL);
			await work.save(state("first"));
			const alias = `mcp__personal|${SERVER_URL}`;
			backend.withLock((current) => {
				const states = JSON.parse(current!);
				// The previous client moves the URL fallback to an absent name on load, or deletes it on logout.
				if (!states[alias] && states[SERVER_URL]) {
					if (action === "load") states[alias] = states[SERVER_URL];
					delete states[SERVER_URL];
				}
				return { result: undefined, next: JSON.stringify(states) };
			});
			expect(credentials.tokens("work", SERVER_URL)).toEqual(state("first").tokens);
			expect(await work.load()).toEqual(state("first"));
			expect(await credentials.forServer("personal", SERVER_URL).load()).toBeUndefined();
			expect(await work.load()).toEqual(state("first"));
		},
	);

	it("moves credentials stored by SERVER_URL to the first server that loads them", async () => {
		const backend = new InMemoryAuthStorageBackend();
		backend.withLock(() => ({ result: undefined, next: JSON.stringify({ [SERVER_URL]: state("legacy-token") }) }));
		const store = new McpOAuthCredentialStore(backend);

		// Reading tokens does not take the legacy state over.
		expect(store.tokens("work", SERVER_URL)?.access_token).toBe("legacy-token");
		expect(storedKeys(backend)).toEqual([SERVER_URL]);

		expect((await store.forServer("my_work", SERVER_URL).load())?.tokens?.access_token).toBe("legacy-token");
		// Names differing only in `-` and `_` are the same server.
		expect(store.tokens("my-work", SERVER_URL)?.access_token).toBe("legacy-token");
		expect(await store.forServer("personal", SERVER_URL).load()).toBeUndefined();
		expect(storedKeys(backend)).toContain(`v2|mcp__my_work|${SERVER_URL}`);
	});

	it.each([SERVER_URL, `mcp__work|${SERVER_URL}`])("isolates new grants from legacy readers of %s", async (key) => {
		const backend = new InMemoryAuthStorageBackend();
		const old = {
			...state("old"),
			tokens: { ...state("old").tokens, refresh_token: "unbound" },
			discovery: { authorizationServerUrl: "https://first.example" },
			clientInformation: { client_id: "old" },
			codeVerifier: "pending",
		};
		backend.withLock(() => ({ result: undefined, next: JSON.stringify({ [key]: old }) }));
		const credentials = new McpOAuthCredentialStore(backend);
		const store = credentials.forServer("work", SERVER_URL);
		expect(credentials.tokens("work", SERVER_URL)).toEqual(state("old").tokens);
		expect(await store.load()).toEqual(state("old"));

		const grant = {
			...state("new"),
			tokens: { ...state("new").tokens, refresh_token: "bound" },
			tokenDiscovery: { authorizationServerUrl: "https://second.example" },
			discovery: old.discovery,
		};
		await store.save(grant);
		expect(await store.load()).toEqual(grant);
		// Old binaries spread the existing record into their updates, preserving unknown fields.
		backend.withLock((current) => {
			const states = JSON.parse(current!);
			expect(states[SERVER_URL]).toBeUndefined();
			const named = `mcp__work|${SERVER_URL}`;
			expect(states[named]).toEqual({ serverUrl: SERVER_URL, versioned: expect.any(String) });
			states[named] = { ...states[named], ...old };
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(credentials.tokens("work", SERVER_URL)).toEqual(state("old").tokens);
		expect(await store.load()).toEqual(state("old"));
		expect(await store.load()).toEqual(state("old"));
		expect(credentials.remove("work", SERVER_URL)).toBe(true);
		expectSignedOut(backend);
	});

	it("retains the active grant when preparation by a previous named client is cancelled", async () => {
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const store = credentials.forServer("work", SERVER_URL);
		const key = `mcp__work|${SERVER_URL}`;
		const grant = {
			...state("active"),
			grantId: "active",
			tokens: { ...state("active").tokens, refresh_token: "bound" },
		};
		await store.save(grant);
		backend.withLock((current) => {
			const states = JSON.parse(current!);
			states[key] = {
				...states[key],
				oauthState: "pending",
				codeVerifier: "pending",
				clientInformation: { client_id: "pending" },
			};
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(credentials.tokens("work", SERVER_URL)).toEqual(grant.tokens);
		expect(await store.load()).toEqual(grant);
		await store.update!((current) => {
			expect(current).toEqual(grant);
			return undefined;
		});
		backend.withLock((current) => {
			const states = JSON.parse(current!);
			states[key] = { ...states[key], ...state("completed") };
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(await store.load()).toEqual(state("completed"));
	});

	it("honors sign-out by a previous named client", async () => {
		const key = `mcp__work|${SERVER_URL}`;
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const store = credentials.forServer("work", SERVER_URL);
		await store.save(state("first"));
		backend.withLock((current) => {
			const states = JSON.parse(current!);
			delete states[key];
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(credentials.tokens("work", SERVER_URL)).toBeUndefined();
		expect(await store.load()).toBeUndefined();
		expectSignedOut(backend);
	});

	it("preserves named grants across independent named and URL-only account changes", async () => {
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const work = credentials.forServer("work", SERVER_URL);
		const personal = credentials.forServer("personal", SERVER_URL);
		await work.save(state("first"));
		await personal.save(state("second"));
		const replace = (key: string, value: string) =>
			backend.withLock((current) => ({
				result: undefined,
				next: JSON.stringify({ ...JSON.parse(current!), [key]: state(value) }),
			}));
		replace(`mcp__work|${SERVER_URL}`, "third");
		expect(await work.load()).toEqual(state("third"));
		expect(await personal.load()).toEqual(state("second"));
		replace(SERVER_URL, "fourth");
		expect(await work.load()).toEqual(state("third"));
		expect(credentials.tokens("personal", SERVER_URL)).toEqual(state("second").tokens);
		expect(await personal.load()).toEqual(state("second"));
		expect(credentials.remove("work", SERVER_URL)).toBe(true);
		expect(await work.load()).toBeUndefined();
		expect(await credentials.forServer("other", SERVER_URL).load()).toEqual(state("fourth"));
		expect(await personal.load()).toEqual(state("second"));
	});

	it.each(["before", "after"])("keeps a name signed out when a URL account appears %s logout", async (when) => {
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const work = credentials.forServer("work", SERVER_URL);
		const named = `mcp__work|${SERVER_URL}`;
		const addUrlAccount = () =>
			backend.withLock((current) => ({
				result: undefined,
				next: JSON.stringify({ ...JSON.parse(current!), [SERVER_URL]: state("unrelated") }),
			}));
		await work.save(state("active"));
		if (when === "before") addUrlAccount();
		expect(credentials.remove("work", SERVER_URL)).toBe(true);
		// The previous named client deletes only the named marker on a second sign-out.
		backend.withLock((current) => {
			const states = JSON.parse(current!);
			delete states[named];
			return { result: undefined, next: JSON.stringify(states) };
		});
		if (when === "after") addUrlAccount();
		const reopened = new McpOAuthCredentialStore(backend);
		expect(reopened.tokens("work", SERVER_URL)).toBeUndefined();
		expect(await work.load()).toBeUndefined();
		expect(await work.load()).toBeUndefined();
		expect(reopened.remove("work", SERVER_URL)).toBe(false);
		await work.update!((current) => {
			expect(current).toBeUndefined();
			return undefined;
		});
		expect(await reopened.forServer("new", SERVER_URL).load()).toEqual(state("unrelated"));
		await work.save(state("explicit"));
		expect(await work.load()).toEqual(state("explicit"));
		expect(reopened.tokens("new", SERVER_URL)).toEqual(state("unrelated").tokens);
	});

	it("rejects a previous client's implicit URL takeover after logout while accepting a new named sign-in", async () => {
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const work = credentials.forServer("work", SERVER_URL);
		const named = `mcp__work|${SERVER_URL}`;
		await work.save(state("initial"));
		expect(credentials.remove("work", SERVER_URL)).toBe(true);
		backend.withLock((current) => {
			const states = JSON.parse(current!);
			states[named] = state("implicit");
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(await work.load()).toBeUndefined();
		expect(credentials.tokens("work", SERVER_URL)).toBeUndefined();
		await work.save(state("explicit"));
		expect(await work.load()).toEqual(state("explicit"));
	});

	it("accepts a completed previous-client sign-in that retains the signed-out name's marker", async () => {
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const work = credentials.forServer("work", SERVER_URL);
		const named = `mcp__work|${SERVER_URL}`;
		await work.save(state("active"));
		expect(credentials.remove("work", SERVER_URL)).toBe(true);
		backend.withLock((current) => {
			const states = JSON.parse(current!);
			states[named] = { ...states[named], ...state("replacement") };
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(await work.load()).toEqual(state("replacement"));
		expect(await work.load()).toEqual(state("replacement"));
	});

	it("updates the authoritative state under the lock and skips writes for unchanged state", async () => {
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const store = credentials.forServer("work", SERVER_URL);
		await store.save(state("first"));
		const key = `mcp__work|${SERVER_URL}`;
		backend.withLock((current) => ({
			result: undefined,
			next: JSON.stringify({ ...JSON.parse(current!), [key]: state("second") }),
		}));
		const before = backend.withLock((current) => ({ result: current }));
		await store.update!((current) => {
			expect(current).toEqual(state("second"));
			return undefined;
		});
		expect(backend.withLock((current) => ({ result: current }))).toBe(before);
		await store.update!((current) => ({ ...current!, grantId: "replacement" }));
		expect(await store.load()).toEqual({ ...state("second"), grantId: "replacement" });
	});

	it("publishes a complete initial file without overwriting a concurrent initializer", async () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-init-"));
		const path = join(home, "agent", "mcp-auth.json");
		try {
			vi.stubEnv("PIGNULL_HOME", home);
			const link = fs.linkSync;
			const publish = vi.spyOn(fs, "linkSync").mockImplementationOnce((source, target) => {
				expect(readFileSync(source, "utf8")).toBe("{}");
				expect(fs.existsSync(path)).toBe(false);
				const winner = new McpOAuthCredentialStore().forServer("work", SERVER_URL);
				winner.save(state("winner"));
				link(source, target);
			});
			const store = new McpOAuthCredentialStore().forServer("work", SERVER_URL);
			expect(await store.load()).toEqual(state("winner"));
			expect(publish).toHaveBeenCalled();
			expect(readdirSync(join(home, "agent"))).toEqual(["mcp-auth.json"]);
			writeFileSync(path, "");
			await expect(async () => store.load()).rejects.toThrow("Cannot read mcp-auth.json");
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("initializes MCP credentials atomically on filesystems without hard links", async () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-init-"));
		const dir = join(home, "agent");
		try {
			vi.stubEnv("PIGNULL_HOME", home);
			vi.spyOn(fs, "linkSync").mockImplementation(() => {
				throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
			});
			const store = new McpOAuthCredentialStore().forServer("work", SERVER_URL);
			expect(await store.load()).toBeUndefined();
			expect(readFileSync(join(dir, "mcp-auth.json"), "utf8")).toBe("{}");
			await store.save(state("active"));
			expect(await store.load()).toEqual(state("active"));
			expect(readdirSync(dir)).toEqual(["mcp-auth.json"]);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("keeps the live store usable after a partial recovery write", async () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-recovery-"));
		const dir = join(home, "agent");
		try {
			vi.stubEnv("PIGNULL_HOME", home);
			const store = new McpOAuthCredentialStore().forServer("work", SERVER_URL);
			await store.save(state("active"));
			const write = fs.writeFileSync;
			const interrupted = vi.spyOn(fs, "writeFileSync").mockImplementation((path, value, options) => {
				if (String(path).endsWith(".sha256")) return write(path, value, options);
				write(path, "{", options);
				throw new Error("storage full");
			});
			await expect(async () => store.save(state("replacement"))).rejects.toThrow("storage full");
			interrupted.mockRestore();
			expect(await store.load()).toEqual(state("active"));
			expect(readdirSync(dir)).toEqual(["mcp-auth.json"]);
			await store.save(state("replacement"));
			expect(await store.load()).toEqual(state("replacement"));
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("keeps a verified recovery copy across replacement and preserves unrelated accounts", async () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-migration-"));
		const dir = join(home, "agent");
		const path = join(dir, "mcp-auth.json");
		const original = JSON.stringify({ [SERVER_URL]: state("first"), other: state("unrelated") });
		try {
			vi.stubEnv("PIGNULL_HOME", home);
			mkdirSync(dir);
			writeFileSync(path, original, { mode: 0o600 });
			const store = new McpOAuthCredentialStore().forServer("work", SERVER_URL);
			const rename = interceptPromotion(() => {
				expect(readFileSync(path, "utf8")).toBe(original);
				expect(readFileSync(`${path}.recovery`, "utf8")).toBe(original);
				if (process.platform !== "win32") expect(statSync(`${path}.recovery`).mode & 0o777).toBe(0o600);
				throw new Error("interrupted replacement");
			});
			await expect(async () => store.load()).rejects.toThrow("interrupted replacement");
			rename.mockRestore();
			expect(readFileSync(path, "utf8")).toBe(original);
			// A damaged replacement must leave the previous verified file available for recovery.
			const replace = fs.renameSync;
			const damaged = interceptPromotion((from, to) => {
				replace(from, to);
				writeFileSync(to, "{");
			});
			await expect(async () => store.load()).rejects.toThrow("Cannot verify replaced MCP credentials");
			damaged.mockRestore();
			await expect(async () => store.load()).rejects.toThrow("Cannot read mcp-auth.json");
			expect(readFileSync(`${path}.recovery`, "utf8")).toBe(original);
			writeFileSync(path, "{}");
			const reopened = new McpOAuthCredentialStore();
			expect(() => reopened.tokens("work", SERVER_URL)).toThrow("Cannot verify");
			await expect(async () => store.save(state("replacement"))).rejects.toThrow("Cannot verify");
			expect(readFileSync(`${path}.recovery`, "utf8")).toBe(original);
			fs.renameSync(`${path}.recovery`, path);
			expect(await store.load()).toEqual(state("first"));
			expect(JSON.parse(readFileSync(path, "utf8")).other).toEqual(state("unrelated"));
			expect(readdirSync(dir)).toEqual(["mcp-auth.json"]);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("recognizes the intended replacement if interrupted before verification", async () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-verify-"));
		const dir = join(home, "agent");
		try {
			vi.stubEnv("PIGNULL_HOME", home);
			const store = new McpOAuthCredentialStore().forServer("work", SERVER_URL);
			const replace = fs.renameSync;
			const interrupted = interceptPromotion((from, to) => {
				replace(from, to);
				throw new Error("interrupted verification");
			});
			await expect(async () => store.save(state("accepted"))).rejects.toThrow("interrupted verification");
			interrupted.mockRestore();
			expect(readdirSync(dir)).toContain("mcp-auth.json.recovery");
			expect(await new McpOAuthCredentialStore().forServer("work", SERVER_URL).load()).toEqual(state("accepted"));
			expect(readdirSync(dir)).toEqual(["mcp-auth.json"]);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("preserves a previous client's logout and recovery files after an interrupted promotion", async () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-sign-out-"));
		const path = join(home, "agent", "mcp-auth.json");
		try {
			vi.stubEnv("PIGNULL_HOME", home);
			const store = new McpOAuthCredentialStore().forServer("work", SERVER_URL);
			await store.save(state("active"));
			const replace = fs.renameSync;
			const interrupted = interceptPromotion((from, to) => {
				replace(from, to);
				throw new Error("interrupted verification");
			});
			await expect(async () => store.save(state("replacement"))).rejects.toThrow("interrupted verification");
			interrupted.mockRestore();
			const recovery = readFileSync(`${path}.recovery`, "utf8");
			const states = JSON.parse(readFileSync(path, "utf8"));
			delete states[`mcp__work|${SERVER_URL}`];
			const signedOut = JSON.stringify(states);
			writeFileSync(path, signedOut);
			await expect(async () => store.load()).rejects.toThrow("Cannot verify");
			expect(readFileSync(path, "utf8")).toBe(signedOut);
			expect(readFileSync(`${path}.recovery`, "utf8")).toBe(recovery);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("signs out of credentials stored by SERVER_URL", () => {
		const backend = new InMemoryAuthStorageBackend();
		backend.withLock(() => ({ result: undefined, next: JSON.stringify({ [SERVER_URL]: state("legacy-token") }) }));
		const store = new McpOAuthCredentialStore(backend);

		expect(store.remove("work", SERVER_URL)).toBe(true);
		expectSignedOut(backend);
		expect(store.remove("work", SERVER_URL)).toBe(false);
	});
});
