import { createServer } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	authorizeMcp,
	buildAuthorizationServerDiscoveryUrls,
	discoverOAuthServerInfo,
	McpOAuthProvider,
	MemoryOAuthStateStore,
	refreshAuthorization,
	registerClient,
} from "../src/oauth/index.ts";
import { oauthLookup } from "../src/oauth/request.ts";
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

function flow() {
	const onRedirect = vi.fn();
	const provider = new McpOAuthProvider({
		serverUrl,
		redirectUrl: clientMetadata.redirect_uris[0],
		clientMetadata,
		store: new MemoryOAuthStateStore(),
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
