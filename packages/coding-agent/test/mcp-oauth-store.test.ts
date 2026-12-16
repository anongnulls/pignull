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
			expect(states[key]).toEqual({ serverUrl: SERVER_URL, versioned: expect.any(String) });
			states[key] = { ...states[key], ...old };
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(credentials.tokens("work", SERVER_URL)).toEqual(state("old").tokens);
		expect(await store.load()).toEqual(state("old"));
		expect(await store.load()).toEqual(state("old"));
		expect(credentials.remove("work", SERVER_URL)).toBe(true);
		expect(storedKeys(backend)).toEqual([]);
	});

	it.each([SERVER_URL, `mcp__work|${SERVER_URL}`])("honors a sign-out by a legacy client using %s", async (key) => {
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
		expect(storedKeys(backend)).toEqual([]);
	});

	it("preserves other named grants but invalidates all names after a URL-only account change", async () => {
		const backend = new InMemoryAuthStorageBackend();
		const credentials = new McpOAuthCredentialStore(backend);
		const work = credentials.forServer("work", SERVER_URL);
		const personal = credentials.forServer("personal", SERVER_URL);
		await work.save(state("first"));
		await personal.save(state("second"));
		const replace = (key: string) =>
			backend.withLock((current) => ({
				result: undefined,
				next: JSON.stringify({ ...JSON.parse(current!), [key]: state("third") }),
			}));
		replace(`mcp__work|${SERVER_URL}`);
		expect(await work.load()).toEqual(state("third"));
		expect(await personal.load()).toEqual(state("second"));
		replace(SERVER_URL);
		expect(await work.load()).toEqual(state("third"));
		expect(credentials.tokens("personal", SERVER_URL)).toBeUndefined();
		expect(await personal.load()).toBeUndefined();
		expect(await work.load()).toEqual(state("third"));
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
			const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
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
			const damaged = vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
				replace(from, to);
				writeFileSync(to, "{");
			});
			await expect(async () => store.load()).rejects.toThrow("Cannot verify replaced MCP credentials");
			damaged.mockRestore();
			await expect(async () => store.load()).rejects.toThrow("Cannot read mcp-auth.json");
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

	it("signs out of credentials stored by SERVER_URL", () => {
		const backend = new InMemoryAuthStorageBackend();
		backend.withLock(() => ({ result: undefined, next: JSON.stringify({ [SERVER_URL]: state("legacy-token") }) }));
		const store = new McpOAuthCredentialStore(backend);

		expect(store.remove("work", SERVER_URL)).toBe(true);
		expect(storedKeys(backend)).toEqual([]);
		expect(store.remove("work", SERVER_URL)).toBe(false);
	});
});
