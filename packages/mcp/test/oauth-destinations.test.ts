import { createServer } from "node:http";
import { TLSSocket } from "node:tls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	adaptOAuthProvider,
	authorizeMcp,
	buildAuthorizationServerDiscoveryUrls,
	completeMcpSignIn,
	createMcpAuthProvider,
	discoverOAuthServerInfo,
	McpOAuthAuthorizationRequiredError,
	McpOAuthProvider,
	MemoryOAuthStateStore,
	refreshAuthorization,
	registerClient,
	startMcpSignIn,
} from "../src/oauth/index.ts";
import { oauthLookup } from "../src/oauth/request.ts";
import { memoryStore } from "./authorization-server.ts";
import { closeServers, listen } from "./helpers.ts";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup }));

const serverUrl = "https://resource.example/mcp";
const issuer = "https://issuer.example";
const clientMetadata = { redirect_uris: ["http://127.0.0.1/callback"] };
const metadata = {
	issuer,
	authorization_endpoint: `${issuer}/authorize`,
	token_endpoint: `${issuer}/token`,
	registration_endpoint: `${issuer}/register`,
	response_types_supported: ["code"],
};
const publicAnswers = [{ address: "93.184.216.34", family: 4 }];
const client = { ...clientMetadata, client_id: "client" };

function flow(approvedRegistrationEndpoint?: URL, store = new MemoryOAuthStateStore()) {
	const onRedirect = vi.fn();
	const provider = new McpOAuthProvider({
		approvedRegistrationEndpoint,
		serverUrl,
		redirectUrl: clientMetadata.redirect_uris[0],
		clientMetadata,
		store,
		onRedirect,
	});
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ resource: serverUrl, authorization_servers: [issuer] }))
		.mockResolvedValueOnce(Response.json(metadata))
		.mockResolvedValueOnce(Response.json(client));
	return { provider, fetch, onRedirect };
}

describe("MCP OAuth destination policy", () => {
	beforeEach(() => {
		lookup.mockReset().mockResolvedValue(publicAnswers);
	});

	it("pins the checked addresses for every connection attempt", async () => {
		const { lookup: pinned } = await oauthLookup(new URL(issuer), undefined, new AbortController().signal);
		lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
		const callback = vi.fn();
		pinned("issuer.example", { all: true }, callback);
		expect(callback).toHaveBeenLastCalledWith(null, publicAnswers);
		pinned("issuer.example", {}, callback);
		expect(callback).toHaveBeenLastCalledWith(null, publicAnswers[0].address, 4);
		pinned("other.example", {}, callback);
		expect(callback).toHaveBeenLastCalledWith(expect.any(Error), []);
		expect(lookup).toHaveBeenCalledOnce();
	});

	it("retains the issuer origin when a discovery path starts with two slashes", () => {
		const urls = buildAuthorizationServerDiscoveryUrls(`${issuer}//path.example/realm`);
		expect(urls.map(({ url }) => url.origin)).toEqual([issuer, issuer, issuer]);
	});

	it("only permits the configured loopback server and port", async () => {
		const local = "http://127.0.0.1:8080";
		const fetch = vi.fn();
		await expect(registerClient(local, { clientMetadata, fetch })).rejects.toThrow();
		await expect(
			registerClient(local, { clientMetadata, fetch, serverUrl: "http://127.0.0.1:8081" }),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("connects to the pinned loopback address while preserving the original host", async () => {
		const hosts: string[] = [];
		const origin = await listen(async (request, response) => {
			hosts.push(request.headers.host ?? "");
			response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(client));
		});
		try {
			vi.stubEnv("http_proxy", "http://127.0.0.1:1");
			vi.stubEnv("no_proxy", "");
			const local = new URL(origin.replace("127.0.0.1", "localhost"));
			lookup.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
			await expect(registerClient(local, { clientMetadata, serverUrl: local })).resolves.toMatchObject(client);
			expect(hosts).toEqual([local.host]);
			expect(lookup).toHaveBeenCalledOnce();
		} finally {
			vi.unstubAllEnvs();
			await closeServers();
		}
	});

	it("uses the checked IP for a proxy tunnel without delegating DNS", async () => {
		const requests: string[] = [];
		const proxy = createServer();
		proxy.on("connect", (request, socket) => {
			requests.push(request.url ?? "");
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
		});
		await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
		try {
			const address = proxy.address();
			if (!address || typeof address === "string") throw new Error("Missing test proxy address");
			vi.stubEnv("https_proxy", `http://127.0.0.1:${address.port}`);
			vi.stubEnv("no_proxy", "");
			await expect(registerClient(issuer, { clientMetadata, metadata })).rejects.toThrow();
			expect(requests).toEqual([`${publicAnswers[0].address}:443`]);
		} finally {
			vi.unstubAllEnvs();
			proxy.close();
		}
	});

	it.each(["status", "socket"])(
		"retries a failed proxy CONNECT (%s) before TLS, retaining issuer SNI",
		async (failure) => {
			const targets: string[] = [];
			const names: string[] = [];
			const proxy = createServer();
			proxy.on("connect", (request, socket) => {
				targets.push(request.url ?? "");
				if (targets.length === 1) {
					if (failure === "socket") socket.destroy();
					else socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
					return;
				}
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				const tls = new TLSSocket(socket, {
					isServer: true,
					SNICallback: (hostname, callback) => {
						names.push(hostname);
						callback(new Error("Stop after server name"));
					},
				});
				tls.on("error", () => tls.destroy());
			});
			await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
			try {
				const address = proxy.address();
				if (!address || typeof address === "string") throw new Error("Missing test proxy address");
				vi.stubEnv("https_proxy", `http://127.0.0.1:${address.port}`);
				vi.stubEnv("no_proxy", "");
				lookup.mockResolvedValueOnce([
					{ address: "2606:4700:4700::1111", family: 6 },
					...publicAnswers,
					{ address: "93.184.216.35", family: 4 },
				]);
				await expect(registerClient(issuer, { clientMetadata, metadata })).rejects.toThrow();
				expect(targets).toEqual(["[2606:4700:4700::1111]:443", `${publicAnswers[0].address}:443`]);
				expect(names).toEqual(["issuer.example"]);
				expect(lookup).toHaveBeenCalledOnce();
			} finally {
				vi.unstubAllEnvs();
				proxy.close();
			}
		},
	);

	it.each(["provider", "adapter", "mismatch", "absent"])(
		"enforces registration approval on 401 (%s)",
		async (source) => {
			const endpoint = new URL("https://registry.example/register");
			const { provider, fetch, onRedirect } = flow(source === "provider" ? endpoint : undefined);
			const adapter = adaptOAuthProvider(provider, {
				approvedRegistrationEndpoint:
					source === "adapter" ? endpoint : source === "mismatch" ? new URL("/other", endpoint) : undefined,
			});
			fetch
				.mockReset()
				.mockResolvedValueOnce(Response.json({ resource: serverUrl, authorization_servers: [issuer] }))
				.mockResolvedValueOnce(Response.json({ ...metadata, registration_endpoint: endpoint.href }))
				.mockResolvedValueOnce(Response.json(client));
			const result = adapter.onUnauthorized?.({
				serverUrl: new URL(serverUrl),
				response: new Response(null, { status: 401 }),
				fetch,
			});
			if (source === "provider" || source === "adapter") {
				await expect(result).rejects.toBeInstanceOf(McpOAuthAuthorizationRequiredError);
				expect(fetch.mock.calls[2][0].href).toBe(endpoint.href);
				expect(onRedirect).toHaveBeenCalledOnce();
			} else {
				await expect(result).rejects.toThrow("issuer origin");
				expect(fetch).toHaveBeenCalledTimes(2);
				expect(onRedirect).not.toHaveBeenCalled();
			}
		},
	);

	it("uses an explicitly selected resource document to recover from a discovery redirect", async () => {
		const authServerMetadataUrl = new URL("https://issuer.example/metadata");
		const protectedResourceMetadataUrl = new URL("https://resource.example/metadata");
		const resourceMetadataUrl = new URL("https://resource.example/redirect");
		const requests: string[] = [];
		const fetch = vi.fn(async (url: URL) => {
			requests.push(url.href);
			if (url.href === authServerMetadataUrl.href) return Response.json(metadata);
			if (url.href === resourceMetadataUrl.href) return Response.redirect("https://unexpected.example/", 302);
			if (url.href === protectedResourceMetadataUrl.href)
				return Response.json({ resource: serverUrl, scopes_supported: ["read"] });
			throw new Error("Unexpected destination");
		});
		const settings = { clientId: "client", authServerMetadataUrl };
		const options = {
			serverUrl,
			clientName: "test",
			redirectUrl: clientMetadata.redirect_uris[0],
			store: memoryStore(),
			challenge: { resourceMetadataUrl },
			settings,
		};
		vi.stubGlobal("fetch", fetch);
		try {
			await expect(startMcpSignIn(options)).rejects.toThrow();
			expect(requests).toEqual([authServerMetadataUrl.href, resourceMetadataUrl.href]);
			requests.length = 0;
			const result = await startMcpSignIn({ ...options, settings: { ...settings, protectedResourceMetadataUrl } });
			expect(requests).toEqual([authServerMetadataUrl.href, protectedResourceMetadataUrl.href]);
			if (result.kind !== "redirect") throw new Error("Expected browser step");
			const url = new URL(result.authorizationUrl);
			expect(url.searchParams.get("scope")).toBe("read");
			expect(url.searchParams.get("resource")).toBe(serverUrl);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it.each(["resource", "issuer", "unchanged"] as const)(
		"pins the %s override through exchange and refresh without callback iss",
		async (mode) => {
			const protectedResourceMetadataUrl = new URL("https://resource.example/metadata");
			const authServerMetadataUrl = new URL("https://config.example/issuer");
			const settings = {
				clientId: "test",
				clientSecret: "fixture",
				...(mode === "issuer" ? { authServerMetadataUrl } : { protectedResourceMetadataUrl }),
			};
			const options = {
				serverUrl,
				clientName: "test",
				redirectUrl: clientMetadata.redirect_uris[0],
				store: memoryStore(),
				settings,
			};
			let current = issuer;
			let token = metadata.token_endpoint;
			const posts: string[] = [];
			const reads: string[] = [];
			const fetch = vi.fn(async (url: URL, init: RequestInit) => {
				if (init.method === "POST") {
					posts.push(url.href);
					return Response.json({ access_token: "access", refresh_token: "refresh", token_type: "Bearer" });
				}
				reads.push(url.href);
				if (url.pathname === "/issuer" || url.pathname === "/.well-known/oauth-authorization-server") {
					return Response.json({
						...metadata,
						issuer: current,
						token_endpoint: token,
						authorization_endpoint: `${current}/authorize`,
					});
				}
				return Response.json({ resource: serverUrl, authorization_servers: [current] });
			});
			vi.stubGlobal("fetch", fetch);
			try {
				const authorization = await startMcpSignIn(options);
				if (authorization.kind !== "redirect") throw new Error("Expected browser step");
				expect(new URL(authorization.authorizationUrl).origin).toBe(issuer);
				reads.length = 0;
				if (mode !== "unchanged") {
					current = "https://other.example";
					token = `${current}/token`;
				}
				await completeMcpSignIn({
					...options,
					authorization,
					response: { state: authorization.state, code: "code" },
				});
				expect(posts).toEqual([metadata.token_endpoint]);
				expect(await startMcpSignIn(options)).toEqual({ kind: "authorized" });
				expect(posts).toEqual([metadata.token_endpoint, metadata.token_endpoint]);
				expect(reads).toEqual([]);
				const stepUp = { ...options, challenge: { error: "insufficient_scope" } };
				const another = await startMcpSignIn(stepUp);
				if (another.kind !== "redirect") throw new Error("Expected fresh browser step");
				expect(new URL(another.authorizationUrl).origin).toBe(current);
				expect(await startMcpSignIn(options)).toEqual({ kind: "authorized" });
				expect(posts).toEqual([metadata.token_endpoint, metadata.token_endpoint, metadata.token_endpoint]);
				token = "https://third.example/token";
				await completeMcpSignIn({
					...stepUp,
					authorization: another,
					response: { state: another.state, code: "code2" },
				});
				expect(posts.at(-1)).toBe(`${current}/token`);
				const changed = {
					...options,
					settings: { ...settings, authServerMetadataUrl: new URL("https://changed.example/issuer") },
				};
				expect((await startMcpSignIn(changed)).kind).toBe("redirect");
				expect(posts).toHaveLength(4);
			} finally {
				vi.unstubAllGlobals();
			}
		},
	);

	it.each(["missing snapshot", "ignored binding"])("refuses a provider with %s before handoff", async (reason) => {
		const { provider, fetch, onRedirect } = flow();
		if (reason === "missing snapshot") Object.defineProperty(provider, "credentialSnapshot", { value: undefined });
		else vi.spyOn(provider, "saveCodeVerifier").mockResolvedValue();
		await expect(authorizeMcp(provider, { serverUrl, fetch })).rejects.toThrow("McpOAuthProvider");
		expect(onRedirect).not.toHaveBeenCalled();
		if (reason === "missing snapshot") expect(fetch).not.toHaveBeenCalled();
	});

	it("recovers the provider queue after stale exchanges and browser steps", async () => {
		const { provider } = flow();
		const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		const tokens = { access_token: "active", token_type: "Bearer" };
		await provider.saveTokens(tokens, discovery);
		await provider.saveCodeVerifier("latest", discovery, await provider.state());
		await expect(provider.saveTokens({ ...tokens, access_token: "stale" }, discovery, "old")).rejects.toThrow(
			"changed",
		);
		expect(await provider.tokens()).toEqual(tokens);
		await expect(provider.saveCodeVerifier("old", discovery, "stale")).rejects.toThrow("changed");
		expect(await provider.codeVerifier()).toBe("latest");
		await provider.invalidateCredentials("all");
		expect(await provider.tokens()).toBeUndefined();
	});

	it("uses both direct SDK metadata selections on 401 and refuses an unconfigured adapter", async () => {
		const { provider, fetch, onRedirect } = flow();
		const policy = {
			authorizationServerMetadataUrl: new URL("https://config.example/issuer"),
			protectedResourceMetadataUrl: new URL("https://resource.example/metadata"),
		};
		fetch
			.mockReset()
			.mockResolvedValueOnce(Response.json(metadata))
			.mockResolvedValueOnce(Response.json({ resource: serverUrl, authorization_servers: [issuer] }))
			.mockResolvedValueOnce(Response.json(client))
			.mockResolvedValueOnce(Response.json({ access_token: "first", refresh_token: "grant", token_type: "Bearer" }))
			.mockResolvedValueOnce(Response.json({ access_token: "second", token_type: "Bearer" }));
		await authorizeMcp(provider, { serverUrl, fetch, ...policy });
		await authorizeMcp(provider, { serverUrl, fetch, ...policy, authorizationCode: "code" });
		const context = {
			serverUrl: new URL(serverUrl),
			response: new Response(null, { status: 401 }),
			fetch,
		};
		await expect(adaptOAuthProvider(provider).onUnauthorized?.(context)).rejects.toThrow("metadata");
		expect(fetch).toHaveBeenCalledTimes(4);
		await adaptOAuthProvider(provider, policy).onUnauthorized?.(context);
		expect((await provider.tokens())?.access_token).toBe("second");
		expect(fetch.mock.calls.map(([url]) => url.href)).toEqual([
			policy.authorizationServerMetadataUrl.href,
			policy.protectedResourceMetadataUrl.href,
			metadata.registration_endpoint,
			metadata.token_endpoint,
			metadata.token_endpoint,
		]);
		expect(onRedirect).toHaveBeenCalledOnce();
	});

	it("keeps the active registration until exchange commits the step-up registration", async () => {
		const { provider, fetch } = flow();
		const policy = { serverUrl, fetch, protectedResourceMetadataUrl: new URL("https://resource.example/metadata") };
		const other = "https://other.example";
		const grant = { access_token: "access", refresh_token: "grant", token_type: "Bearer" };
		fetch
			.mockResolvedValueOnce(Response.json(grant))
			.mockResolvedValueOnce(Response.json({ resource: serverUrl, authorization_servers: [other] }))
			.mockResolvedValueOnce(
				Response.json({
					...metadata,
					issuer: other,
					registration_endpoint: `${other}/register`,
					authorization_endpoint: `${other}/authorize`,
					token_endpoint: `${other}/token`,
				}),
			)
			.mockResolvedValueOnce(Response.json({ ...client, client_id: "successor" }))
			.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }))
			.mockResolvedValueOnce(Response.json(grant))
			.mockResolvedValueOnce(Response.json(grant))
			.mockResolvedValueOnce(Response.json(grant));
		await authorizeMcp(provider, policy);
		await authorizeMcp(provider, { ...policy, authorizationCode: "first" });
		await authorizeMcp(provider, { ...policy, skipRefresh: true });
		expect(await provider.clientInformation()).toEqual(client);
		await expect(authorizeMcp(provider, { ...policy, authorizationCode: "rejected" })).rejects.toThrow(
			"invalid_grant",
		);
		expect(await provider.clientInformation()).toEqual(client);
		await expect(authorizeMcp(provider, { ...policy, refreshOnly: true })).resolves.toBe("AUTHORIZED");
		await authorizeMcp(provider, { ...policy, authorizationCode: "second" });
		await expect(authorizeMcp(provider, { ...policy, refreshOnly: true })).resolves.toBe("AUTHORIZED");
		expect(fetch.mock.calls.slice(-3).map(([url, init]) => [url.href, init.body.get("client_id")])).toEqual([
			[metadata.token_endpoint, "client"],
			[`${other}/token`, "successor"],
			[`${other}/token`, "successor"],
		]);
		expect((await provider.clientInformation())?.client_id).toBe("successor");
	});

	it.each(
		["success", "invalid_client", "invalid_grant"].flatMap((result) =>
			["matching", "changed issuer", "changed resource"].map((policy) => ({ result, policy })),
		),
	)("handles a late refresh $result after step-up with $policy metadata settings", async ({ result, policy }) => {
		const store = new MemoryOAuthStateStore();
		const update = vi.spyOn(store, "update");
		const { provider: first } = flow(undefined, store);
		const { provider: second } = flow(undefined, store);
		const service = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		const other = "https://other.example";
		const overrides = {
			authorizationServerMetadataUrl:
				policy === "changed issuer" ? new URL("https://config.example/issuer") : undefined,
			protectedResourceMetadataUrl:
				policy === "changed resource" ? new URL("https://config.example/resource") : undefined,
		};
		const successor = {
			authorizationServerMetadataUrl: overrides.authorizationServerMetadataUrl?.href,
			protectedResourceMetadataUrl: overrides.protectedResourceMetadataUrl?.href,
			authorizationServerUrl: other,
			authorizationServerMetadata: { ...metadata, issuer: other, token_endpoint: `${other}/token` },
		};
		// Token and client strings can be reused by different issuers.
		const grant = { access_token: "access", refresh_token: "refresh", token_type: "Bearer" };
		await first.saveClientInformation(client, service);
		await first.saveTokens(grant, service);
		await second.saveCodeVerifier("latest", successor, await second.state(), { ...client, client_secret: "new" });
		const before = store.load();
		update.mockClear();
		const exchange = vi.fn().mockResolvedValueOnce(Response.json(grant));
		const refresh = vi.fn().mockImplementationOnce(async () => {
			await authorizeMcp(second, { serverUrl, ...overrides, authorizationCode: "code", fetch: exchange });
			return result === "success"
				? Response.json({ ...grant, access_token: "stale" })
				: Response.json({ error: result }, { status: 400 });
		});
		await expect(authorizeMcp(first, { serverUrl, fetch: refresh, refreshOnly: true })).resolves.toBe(
			policy === "matching" ? "AUTHORIZED" : "REDIRECT",
		);
		const after = store.load();
		expect(refresh).toHaveBeenCalledOnce();
		expect(exchange).toHaveBeenCalledOnce();
		expect(after?.tokens).toEqual(grant);
		expect(after?.tokenDiscovery).toEqual(successor);
		expect(after?.clientDiscovery).toEqual(successor);
		expect(after?.clientInformation?.client_secret).toBe("new");
		expect(after?.grantId).not.toBe(before?.grantId);
		expect(update).toHaveBeenCalledTimes(2);
	});

	it.each(["success", "invalid_grant", "server_error"])(
		"preserves a concurrent sign-out on late %s without promising a browser handoff",
		async (result) => {
			for (const refreshOnly of [true, false]) {
				const store = new MemoryOAuthStateStore();
				const { provider, onRedirect } = flow(undefined, store);
				const second = flow(undefined, store).provider;
				const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
				const tokens = { access_token: "current", refresh_token: "refresh", token_type: "Bearer" };
				await provider.saveClientInformation(client, discovery);
				await provider.saveTokens(tokens, discovery);
				const fetch = vi.fn(async () => {
					await second.invalidateCredentials("all");
					return result === "success" ? Response.json(tokens) : Response.json({ error: result }, { status: 400 });
				});
				const operation = authorizeMcp(provider, { serverUrl, fetch, refreshOnly });
				if (refreshOnly) await expect(operation).resolves.toBe("REDIRECT");
				else await expect(operation).rejects.toThrow("superseded");
				expect(fetch).toHaveBeenCalledOnce();
				expect(onRedirect).not.toHaveBeenCalled();
				expect(store.load()).toEqual({ serverUrl });
			}
		},
	);

	it("does not accept a mismatched replacement on the adapter's late 401 path", async () => {
		const { provider, fetch, onRedirect } = flow();
		const discovery = {
			authorizationServerUrl: issuer,
			authorizationServerMetadataUrl: "https://config.example/new",
		};
		await provider.saveTokens({ access_token: "replacement", token_type: "Bearer" }, discovery);
		const context = {
			serverUrl: new URL(serverUrl),
			response: new Response(null, { status: 401 }),
			token: "old",
			fetch,
		};
		expect(await adaptOAuthProvider(provider).token()).toBeUndefined();
		await expect(adaptOAuthProvider(provider).onUnauthorized?.(context)).rejects.toThrow("metadata");
		await adaptOAuthProvider(provider, {
			authorizationServerMetadataUrl: new URL(discovery.authorizationServerMetadataUrl),
		}).onUnauthorized?.(context);
		expect(onRedirect).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("withholds a mismatched replacement during early refresh and a late 401", async () => {
		const store = memoryStore();
		const initial = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		const tokens = { access_token: "old", refresh_token: "refresh", token_type: "Bearer" };
		await store.save({ serverUrl, tokens, tokensExpireAt: 0, tokenDiscovery: initial, grantId: "first" });
		const settings = vi.fn(() => ({ clientId: client.client_id }));
		const provider = createMcpAuthProvider({ serverUrl, store, clientName: "test", settings, onChallenge: vi.fn() });
		const fetch = vi.fn(async () => {
			await store.save({
				serverUrl,
				tokens: { ...tokens, access_token: "replacement" },
				tokenDiscovery: { ...initial, protectedResourceMetadataUrl: "https://config.example/new" },
				grantId: "second",
			});
			return Response.json(tokens);
		});
		vi.stubGlobal("fetch", fetch);
		try {
			expect(await provider.token()).toBeUndefined();
			await expect(
				provider.onUnauthorized?.({
					serverUrl: new URL(serverUrl),
					response: new Response(null, { status: 401 }),
					token: "old",
					fetch,
				}),
			).rejects.toBeInstanceOf(McpOAuthAuthorizationRequiredError);
			expect(fetch).toHaveBeenCalledOnce();
			expect((await store.load())?.tokens?.access_token).toBe("replacement");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("retains a matching token on a temporary early refresh failure and resolves settings lazily", async () => {
		const store = memoryStore();
		const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		const tokens = { access_token: "current", refresh_token: "refresh", token_type: "Bearer" };
		const state = { serverUrl, tokens, tokenDiscovery: discovery, grantId: "first" };
		await store.save(state);
		const settings = vi.fn(() => ({ clientId: client.client_id }));
		const provider = createMcpAuthProvider({
			serverUrl,
			store,
			clientName: "test",
			settings,
			metadataSettings: () => ({}),
			onChallenge: vi.fn(),
		});
		expect(await provider.token()).toBe("current");
		expect(settings).not.toHaveBeenCalled();
		await store.save({ ...state, tokensExpireAt: 0 });
		const fetch = vi.fn().mockRejectedValue(new Error("offline"));
		vi.stubGlobal("fetch", fetch);
		try {
			expect(await provider.token()).toBe("current");
			expect(fetch).toHaveBeenCalledOnce();
			expect(settings).toHaveBeenCalledOnce();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("fences an old refresh even when the new grant reuses the service and token strings", async () => {
		const { provider } = flow();
		const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		const tokens = { access_token: "access", refresh_token: "refresh", token_type: "Bearer" };
		await provider.saveTokens(tokens, discovery);
		const previous = await provider.credentialSnapshot();
		await provider.saveTokens(tokens, discovery);
		await provider.saveTokens({ ...tokens, access_token: "stale" }, discovery, undefined, previous);
		expect(await provider.tokens()).toEqual(tokens);
		await provider.invalidateCredentials("tokens", previous);
		expect(await provider.tokens()).toEqual(tokens);
	});

	it("replaces a rejected registration only on the next sign-in", async () => {
		const { provider, fetch, onRedirect } = flow();
		fetch
			.mockResolvedValueOnce(Response.json({ error: "invalid_client" }, { status: 400 }))
			.mockResolvedValueOnce(Response.json({ ...client, client_id: "replacement" }));
		await authorizeMcp(provider, { serverUrl, fetch });
		await expect(authorizeMcp(provider, { serverUrl, fetch, authorizationCode: "rejected" })).rejects.toThrow(
			"invalid_client",
		);
		expect(await provider.clientInformation()).toBeUndefined();
		expect(fetch).toHaveBeenCalledTimes(4);
		expect(onRedirect).toHaveBeenCalledOnce();
		await authorizeMcp(provider, { serverUrl, fetch });
		expect(fetch.mock.calls[4][0].href).toBe(metadata.registration_endpoint);
		expect(onRedirect.mock.calls[1][0].searchParams.get("client_id")).toBe("replacement");
	});

	it.each(["new verifier", "active grant"])("preserves the %s after a rejected exchange", async (change) => {
		const { provider, fetch } = flow();
		const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		const tokens = { access_token: "current", token_type: "Bearer" };
		await authorizeMcp(provider, { serverUrl, fetch });
		fetch.mockImplementationOnce(async () => {
			if (change === "new verifier") await provider.saveCodeVerifier("new", discovery);
			else await provider.saveTokens(tokens, discovery);
			return Response.json({ error: "invalid_client" }, { status: 400 });
		});
		await expect(authorizeMcp(provider, { serverUrl, fetch, authorizationCode: "rejected" })).rejects.toThrow(
			"invalid_client",
		);
		expect(await provider.clientInformation()).toEqual(client);
		if (change === "new verifier") expect(await provider.codeVerifier()).toBe("new");
		else expect(await provider.tokens()).toEqual(tokens);
	});

	it.each(["no discovery", "cached discovery"])(
		"requires an explicit issuer for SDK imports with %s",
		async (mode) => {
			const provider = new McpOAuthProvider({
				serverUrl,
				clientMetadata,
				clientId: "test",
				clientSecret: "fixture",
				redirectUrl: clientMetadata.redirect_uris[0],
				onRedirect: vi.fn(),
			});
			const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
			const tokens = { access_token: "access", refresh_token: "refresh", token_type: "Bearer" };
			const fetch = vi.fn().mockResolvedValueOnce(Response.json(tokens));
			if (mode === "cached discovery") await provider.saveDiscoveryState(discovery);
			await provider.saveTokens(tokens);
			await expect(authorizeMcp(provider, { serverUrl, fetch, refreshOnly: true })).resolves.toBe("REDIRECT");
			expect((await provider.credentialSnapshot()).tokenDiscovery).toBeUndefined();
			expect(fetch).not.toHaveBeenCalled();
			await provider.saveClientInformation(client, discovery);
			await provider.saveTokens(tokens, discovery);
			fetch.mockReset().mockResolvedValueOnce(Response.json(tokens));
			await expect(authorizeMcp(provider, { serverUrl, fetch, refreshOnly: true })).resolves.toBe("AUTHORIZED");
			expect(fetch.mock.calls[0][0].href).toBe(metadata.token_endpoint);
		},
	);

	it.each(["before state", "before verifier", "changed grant", "unchanged"])(
		"checks a failed refresh at browser fallback (%s)",
		async (mode) => {
			const store = new MemoryOAuthStateStore();
			const { provider, onRedirect } = flow(undefined, store);
			const other = flow(undefined, store).provider;
			const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
			const tokens = { access_token: "current", refresh_token: "refresh", token_type: "Bearer" };
			await provider.saveClientInformation(client, discovery);
			await provider.saveTokens(tokens, discovery);
			const state = provider.state.bind(provider);
			vi.spyOn(provider, "state").mockImplementation(async (...args) => {
				if (mode === "before state") await other.invalidateCredentials("all");
				const result = await state(...args);
				if (mode === "before verifier") await other.invalidateCredentials("all");
				if (mode === "changed grant") await other.saveTokens(tokens, discovery);
				return result;
			});
			const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: "server_error" }, { status: 500 }));
			const operation = authorizeMcp(provider, { serverUrl, fetch });
			if (mode === "unchanged") {
				await expect(operation).resolves.toBe("REDIRECT");
				expect(onRedirect).toHaveBeenCalledOnce();
			} else {
				await expect(operation).rejects.toThrow(/changed|superseded/);
				expect(onRedirect).not.toHaveBeenCalled();
				expect(store.load()?.codeVerifier).toBeUndefined();
				if (mode !== "changed grant") expect(store.load()).toEqual({ serverUrl });
			}
		},
	);

	it.each(["invalid_grant", "invalid_client"].flatMap((error) => [true, false].map((legacy) => ({ error, legacy }))))(
		"checks the post-invalidation snapshot before retrying $error (legacy grant: $legacy)",
		async ({ error, legacy }) => {
			for (const change of ["sign-out", "new sign-in", "unchanged"]) {
				const store = new MemoryOAuthStateStore();
				const onRedirect = vi.fn();
				const provider = new McpOAuthProvider({
					serverUrl,
					store,
					clientMetadata,
					clientId: client.client_id,
					redirectUrl: clientMetadata.redirect_uris[0],
					onRedirect,
				});
				const other = flow(undefined, store).provider;
				const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
				await provider.saveDiscoveryState(discovery);
				await provider.saveTokens(
					{ access_token: "access", refresh_token: "refresh", token_type: "Bearer" },
					discovery,
				);
				if (legacy) store.save({ ...store.load()!, grantId: undefined });
				const read = provider.credentialSnapshot.bind(provider);
				let intervened = false;
				vi.spyOn(provider, "credentialSnapshot").mockImplementation(async (...args) => {
					const current = await read(...args);
					if (!current.tokens && !intervened) {
						intervened = true;
						if (change === "sign-out") await other.invalidateCredentials("all");
						if (change === "new sign-in") await other.saveCodeVerifier("latest", discovery, await other.state());
					}
					return current;
				});
				const fetch = vi
					.fn()
					.mockResolvedValueOnce(Response.json({ error }, { status: 400 }))
					.mockResolvedValueOnce(Response.json({ resource: serverUrl, authorization_servers: [issuer] }))
					.mockResolvedValueOnce(Response.json(metadata));
				const result = authorizeMcp(provider, { serverUrl, fetch });
				if (change === "unchanged") {
					await expect(result).resolves.toBe("REDIRECT");
					expect(onRedirect).toHaveBeenCalledOnce();
					expect(store.load()?.codeVerifier).toBeTruthy();
				} else {
					await expect(result).rejects.toThrow("superseded");
					expect(fetch).toHaveBeenCalledOnce();
					expect(onRedirect).not.toHaveBeenCalled();
					if (change === "sign-out") expect(store.load()).toEqual({ serverUrl });
					else expect(store.load()?.codeVerifier).toBe("latest");
				}
				expect(intervened).toBe(true);
			}
		},
	);

	it.each(["success", "invalid_grant"])("checks access-only replacements after a late refresh %s", async (result) => {
		for (const expired of [true, false]) {
			const store = new MemoryOAuthStateStore();
			const { provider } = flow(undefined, store);
			const other = flow(undefined, store).provider;
			const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
			await provider.saveClientInformation(client, discovery);
			await provider.saveTokens(
				{ access_token: "access", refresh_token: "refresh", token_type: "Bearer" },
				discovery,
			);
			const fetch = vi.fn(async () => {
				await other.saveTokens(
					{ access_token: "new", token_type: "Bearer", expires_in: expired ? 0 : 3600 },
					discovery,
				);
				return result === "success"
					? Response.json({ access_token: "stale", token_type: "Bearer" })
					: Response.json({ error: result }, { status: 400 });
			});
			await expect(authorizeMcp(provider, { serverUrl, fetch, refreshOnly: true })).resolves.toBe(
				expired ? "REDIRECT" : "AUTHORIZED",
			);
			expect(await adaptOAuthProvider(provider).token()).toBe(expired ? undefined : "new");
			expect(fetch).toHaveBeenCalledOnce();
		}
	});

	it("does not open a browser when cancellation arrives during verifier readback", async () => {
		const { provider, fetch, onRedirect } = flow();
		const controller = new AbortController();
		const read = provider.credentialSnapshot.bind(provider);
		vi.spyOn(provider, "credentialSnapshot").mockImplementation(async (...args) => {
			const state = await read(...args);
			if (state.codeVerifier) controller.abort();
			return state;
		});
		await expect(authorizeMcp(provider, { serverUrl, fetch, signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(onRedirect).not.toHaveBeenCalled();
	});

	it("does not restart sign-in after a sign-out during the two-part refresh", async () => {
		const store = memoryStore();
		const other = new McpOAuthProvider({
			serverUrl,
			store,
			clientMetadata,
			redirectUrl: clientMetadata.redirect_uris[0],
			onRedirect: vi.fn(),
		});
		const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		await other.saveTokens({ access_token: "access", refresh_token: "refresh", token_type: "Bearer" }, discovery);
		const fetch = vi.fn().mockImplementationOnce(async () => {
			await other.invalidateCredentials("all");
			return Response.json({ error: "server_error" }, { status: 500 });
		});
		vi.stubGlobal("fetch", fetch);
		try {
			await expect(
				startMcpSignIn({
					serverUrl,
					store,
					clientName: "test",
					settings: { clientId: "test" },
					redirectUrl: clientMetadata.redirect_uris[0],
				}),
			).rejects.toThrow("superseded");
			expect(fetch).toHaveBeenCalledOnce();
			expect(await store.load()).toEqual({ serverUrl });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it.each(["issuer", "resource", "expired", "legacy"])(
		"checks metadata settings on the first token read (%s)",
		async (mode) => {
			const store = memoryStore();
			const first = new URL("https://config.example/first");
			const second = new URL("https://config.example/second");
			const tokenDiscovery =
				mode === "legacy"
					? undefined
					: {
							authorizationServerUrl: issuer,
							authorizationServerMetadataUrl: mode !== "resource" ? first.href : undefined,
							protectedResourceMetadataUrl: mode === "resource" ? first.href : undefined,
						};
			const tokens = { access_token: "access", token_type: "Bearer" };
			const state = { serverUrl, tokens, tokenDiscovery, tokensExpireAt: mode === "expired" ? 0 : undefined };
			await store.save(state);
			let configured: URL | undefined = second;
			const settings = vi.fn(() => {
				throw new Error("unexpected secret resolution");
			});
			const provider = createMcpAuthProvider({
				serverUrl,
				store,
				clientName: "test",
				settings,
				onChallenge: vi.fn(),
				metadataSettings: () =>
					mode === "resource"
						? { protectedResourceMetadataUrl: configured }
						: { authServerMetadataUrl: configured },
			});
			expect(await provider.token()).toBeUndefined();
			configured = mode === "legacy" ? undefined : first;
			expect(await provider.token()).toBe(mode === "expired" ? undefined : "access");
			await store.save({ ...state, tokensExpireAt: 0 });
			expect(await provider.token()).toBeUndefined();
			expect(settings).not.toHaveBeenCalled();
		},
	);

	it("retires a rejected legacy token without resolving secrets or attempting refresh", async () => {
		const store = memoryStore();
		await store.save({ serverUrl, tokens: { access_token: "legacy", token_type: "Bearer" } });
		const settings = vi.fn(() => {
			throw new Error("unexpected secret resolution");
		});
		const provider = createMcpAuthProvider({
			serverUrl,
			store,
			clientName: "test",
			settings,
			metadataSettings: () => ({}),
			onChallenge: vi.fn(),
		});
		const fetch = vi.fn();
		expect(await provider.token()).toBe("legacy");
		await expect(
			provider.onUnauthorized?.({
				response: new Response(null, { status: 401 }),
				serverUrl: new URL(serverUrl),
				token: "legacy",
				fetch,
			}),
		).rejects.toBeInstanceOf(McpOAuthAuthorizationRequiredError);
		expect(await provider.token()).toBeUndefined();
		expect((await store.load())?.tokens).toBeUndefined();
		expect(fetch).not.toHaveBeenCalled();
		expect(settings).not.toHaveBeenCalled();
	});

	it("requires fresh authorization for legacy state without a bound token service", async () => {
		const store = memoryStore();
		await store.save({
			serverUrl,
			tokens: { access_token: "access", refresh_token: "refresh", token_type: "Bearer" },
			codeVerifier: "verifier",
			discovery: { authorizationServerUrl: issuer, authorizationServerMetadata: metadata },
		});
		const provider = new McpOAuthProvider({
			serverUrl,
			clientMetadata,
			clientId: "client",
			redirectUrl: clientMetadata.redirect_uris[0],
			store,
			onRedirect: vi.fn(),
		});
		const fetch = vi.fn();
		await expect(authorizeMcp(provider, { serverUrl, fetch, refreshOnly: true })).resolves.toBe("REDIRECT");
		await expect(authorizeMcp(provider, { serverUrl, fetch, authorizationCode: "code" })).rejects.toThrow("binding");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("does not reuse dynamically issued client authentication after the token endpoint changes", async () => {
		const { provider } = flow();
		const discovery = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		await provider.saveClientInformation(client, discovery);
		expect(await provider.clientInformation(discovery)).toEqual(client);
		expect(
			await provider.clientInformation({
				...discovery,
				authorizationServerMetadata: { ...metadata, token_endpoint: `${issuer}/new` },
			}),
		).toBeUndefined();
	});

	it("keeps explicitly selected discovery separate from cached metadata", async () => {
		const { provider, fetch } = flow();
		const cached = { authorizationServerUrl: issuer, authorizationServerMetadata: metadata };
		await provider.saveDiscoveryState(cached);
		const protectedResourceMetadataUrl = new URL("https://resource.example/metadata");
		await expect(authorizeMcp(provider, { serverUrl, fetch, protectedResourceMetadataUrl })).resolves.toBe(
			"REDIRECT",
		);
		expect(fetch.mock.calls[0][0].href).toBe(protectedResourceMetadataUrl.href);
		expect(await provider.discoveryState()).toEqual(cached);
	});

	it.each(["missing", "malformed", "mismatched"])(
		"requires valid protected metadata when explicitly selected (%s)",
		async (kind) => {
			const { provider, fetch, onRedirect } = flow();
			const resource =
				kind === "missing"
					? new Response(null, { status: 404 })
					: Response.json(kind === "malformed" ? {} : { resource: "https://other.example" });
			fetch.mockReset().mockResolvedValueOnce(Response.json(metadata)).mockResolvedValueOnce(resource);
			await expect(
				authorizeMcp(provider, {
					serverUrl,
					fetch,
					authorizationServerMetadataUrl: new URL("https://issuer.example/metadata"),
					resourceMetadataUrl: new URL("https://resource.example/metadata"),
				}),
			).rejects.toThrow();
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(onRedirect).not.toHaveBeenCalled();
		},
	);

	it("allows same-origin registration after public discovery", async () => {
		const { provider, fetch, onRedirect } = flow();
		await expect(authorizeMcp(provider, { serverUrl, fetch })).resolves.toBe("REDIRECT");
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(fetch.mock.calls[2][0].href).toBe(metadata.registration_endpoint);
		expect(fetch.mock.calls[2][1].method).toBe("POST");
		for (const [, init] of fetch.mock.calls) {
			expect(init.redirect).toBe("error");
			expect(init.dispatcher).toBeDefined();
		}
		expect(onRedirect).toHaveBeenCalledOnce();
	});

	it.each(["http://127.0.0.1", "https://[::1]", "https://other.example", `${issuer}:444`])(
		"rejects registration outside the issuer origin (%s)",
		async (origin) => {
			const fetch = vi.fn().mockResolvedValue(Response.json(client));
			await expect(
				registerClient(issuer, {
					clientMetadata,
					metadata: { ...metadata, registration_endpoint: `${origin}/register` },
					fetch,
				}),
			).rejects.toThrow();
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("does not register at a different server on a discovery miss or issuer mismatch", async () => {
		const fetch = vi.fn();
		await expect(registerClient(issuer, { serverUrl, clientMetadata, fetch })).rejects.toThrow();
		await expect(
			registerClient(issuer, {
				serverUrl,
				clientMetadata,
				fetch,
				metadata: { ...metadata, issuer: "https://wrong.example" },
			}),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("requires an exact approved alternative, still subject to address checks", async () => {
		const fetch = vi.fn().mockImplementation(async () => Response.json(client));
		const approvedRegistrationEndpoint = new URL("https://registry.example/register");
		const options = {
			clientMetadata,
			metadata: { ...metadata, registration_endpoint: approvedRegistrationEndpoint.href },
			fetch,
			approvedRegistrationEndpoint,
		};
		await expect(registerClient(issuer, options)).resolves.toMatchObject(client);
		await expect(
			registerClient(issuer, {
				...options,
				approvedRegistrationEndpoint: new URL("/other", approvedRegistrationEndpoint),
			}),
		).rejects.toThrow();
		lookup.mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
		await expect(registerClient(issuer, options)).rejects.toThrow();
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each([
		"127.1",
		"10.0.0.1",
		"100.64.0.1",
		"169.254.169.254",
		"172.20.1.1",
		"192.168.1.1",
		"0.0.0.0",
		"224.1.1.1",
		"[::1]",
		"[::ffff:7f00:1]",
		"[fc00::1]",
		"[fe80::1]",
		"[64:ff9b::1]",
		"[2002:7f00:1::]",
		"[2001:db8::1]",
	])("blocks nonpublic resource metadata at %s without fallback", async (host) => {
		const fetch = vi.fn();
		await expect(
			discoverOAuthServerInfo(serverUrl, {
				resourceMetadataUrl: new URL(`https://${host}/metadata`),
				fetch,
			}),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rejects a registration destination supplied through the complete discovery flow", async () => {
		const { provider, fetch, onRedirect } = flow();
		fetch
			.mockReset()
			.mockResolvedValueOnce(Response.json({ resource: serverUrl, authorization_servers: [issuer] }))
			.mockResolvedValueOnce(Response.json({ ...metadata, registration_endpoint: "http://127.0.0.1/register" }));
		await expect(authorizeMcp(provider, { serverUrl, fetch })).rejects.toThrow("issuer origin");
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(onRedirect).not.toHaveBeenCalled();
		expect(await provider.clientInformation()).toBeUndefined();
	});

	it("blocks a private issuer before discovery", async () => {
		const fetch = vi.fn().mockResolvedValueOnce(
			Response.json({
				resource: serverUrl,
				authorization_servers: ["https://10.0.0.1"],
			}),
		);
		await expect(discoverOAuthServerInfo(serverUrl, { fetch })).rejects.toThrow();
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("rechecks DNS before registration and rejects mixed answers", async () => {
		const { provider, fetch, onRedirect } = flow();
		lookup
			.mockResolvedValueOnce(publicAnswers)
			.mockResolvedValueOnce(publicAnswers)
			.mockResolvedValueOnce([...publicAnswers, { address: "fd00::1", family: 6 }]);
		await expect(authorizeMcp(provider, { serverUrl, fetch })).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(onRedirect).not.toHaveBeenCalled();
	});

	it("rejects redirects instead of following them to a private service", async () => {
		const fetch = vi.fn().mockResolvedValueOnce(Response.redirect("https://[::1]/token", 307));
		await expect(discoverOAuthServerInfo(serverUrl, { fetch })).rejects.toThrow();
		expect(fetch).toHaveBeenCalledOnce();
		expect(fetch.mock.calls[0][1].redirect).toBe("error");
	});

	it("blocks a registration redirect before sending another POST", async () => {
		const fetch = vi.fn().mockResolvedValueOnce(Response.redirect("https://127.0.0.1/", 308));
		await expect(registerClient(issuer, { clientMetadata, metadata, fetch })).rejects.toThrow();
		expect(fetch).toHaveBeenCalledOnce();
		expect(fetch.mock.calls[0][1].redirect).toBe("error");
	});

	it("refuses a private authorization destination before browser handoff", async () => {
		const { provider, fetch, onRedirect } = flow();
		await provider.saveDiscoveryState({
			authorizationServerUrl: issuer,
			authorizationServerMetadata: { ...metadata, authorization_endpoint: "https://[::1]/authorize" },
		});
		await provider.saveClientInformation(client);
		await expect(authorizeMcp(provider, { serverUrl, fetch })).rejects.toThrow();
		expect(onRedirect).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rejects a token endpoint resolving to a private address", async () => {
		lookup.mockResolvedValueOnce([{ address: "192.168.0.1", family: 4 }]);
		const fetch = vi.fn();
		await expect(
			refreshAuthorization(issuer, { clientInformation: client, refreshToken: "fixture", fetch }),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});
});
