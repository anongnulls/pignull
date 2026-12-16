import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Client, type Dispatcher, Dispatcher1Wrapper, EnvHttpProxyAgent } from "undici";
import type { McpFetch } from "../auth-provider.ts";
import { OAuthInsecureEndpointError } from "./errors.ts";

export interface OAuthRequestOptions {
	/** Only the explicitly configured MCP server may opt its own loopback origin into local access. */
	serverUrl?: string | URL;
	/** Custom transports must preserve the dispatcher and redirect policy. */
	fetch?: McpFetch;
	signal?: AbortSignal;
}

// Reject special-use IPv4, including shared, documentation, benchmarking and multicast ranges.
const reserved = new BlockList();
for (const [network, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const)
	reserved.addSubnet(network, bits);
reserved.addAddress("168.63.129.16"); // Azure platform virtual address

// Restrict IPv6 to global unicast, excluding protocol assignments, documentation and 6to4.
// This also excludes IPv4-mapped addresses, NAT64, loopback, link-local and unique-local space.
const unicast = new BlockList();
unicast.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");

function publicAddress(address: string): boolean {
	switch (isIP(address)) {
		case 4:
			return !reserved.check(address, "ipv4");
		case 6:
			return unicast.check(address, "ipv6") && !reserved.check(address, "ipv6");
		default:
			return false;
	}
}

export class OAuthDestinationError extends TypeError {}

async function resolveAddresses(host: string, signal: AbortSignal) {
	const family = isIP(host);
	if (family) return [{ address: host, family }];
	return new Promise<LookupAddress[]>((resolve, reject) => {
		const listener = addAbortListener(signal, () => reject(signal.reason));
		lookup(host, { all: true })
			.then(resolve, (cause) => reject(new OAuthDestinationError("Could not resolve OAuth endpoint", { cause })))
			.finally(() => listener[Symbol.dispose]());
	});
}

/** Check every answer before invoking the transport. Never resolve a second time at connect. */
export async function oauthLookup(url: URL, serverUrl: string | URL | undefined, signal: AbortSignal) {
	signal.throwIfAborted();
	const local =
		["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
		serverUrl !== undefined &&
		new URL(serverUrl).origin === url.origin;
	if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
		throw new OAuthInsecureEndpointError(url.origin);
	if (url.username || url.password || url.hash) throw new OAuthDestinationError("Invalid OAuth endpoint");
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const answers = await resolveAddresses(host, signal);
	const allowed = (address: string) => (local ? address === "127.0.0.1" || address === "::1" : publicAddress(address));
	if (!answers.length || !answers.every(({ address, family }) => family === isIP(address) && allowed(address))) {
		throw new OAuthDestinationError("OAuth endpoint resolved to a restricted destination");
	}
	const pinned: LookupFunction = (hostname, options, callback) => {
		if (hostname !== host) return callback(new OAuthDestinationError("Unexpected OAuth connection host"), []);
		if (options.all) return callback(null, answers);
		callback(null, answers[0].address, answers[0].family);
	};
	const addresses = answers.map(({ address, family }) => (family === 6 ? `[${address}]` : address));
	return { local, lookup: pinned, addresses };
}

// Only the proxy client sees this interceptor. Once a tunnel succeeds, TLS and the OAuth
// request run outside this retry loop, so an application POST can never be replayed here.
function proxyTunnels(targets: string[], signal: AbortSignal): Dispatcher.DispatcherComposeInterceptor {
	return (dispatch) => (request, handler) => {
		if (request.method !== "CONNECT") throw new OAuthDestinationError("Expected an OAuth proxy tunnel");
		const attempt = (index: number): boolean => {
			const target = targets[index];
			const next = () => index + 1 < targets.length && !signal.aborted;
			return dispatch(
				{ ...request, path: target, headers: { ...request.headers, host: target } },
				{
					onRequestStart: (controller, context) => handler.onRequestStart?.(controller, context),
					onRequestUpgrade(controller, status, headers, socket) {
						if (status === 200 || status === 407 || !next()) {
							handler.onRequestUpgrade?.(controller, status, headers, socket);
							return;
						}
						socket.on("error", () => {}).destroy();
						attempt(index + 1);
					},
					onResponseError(controller, error) {
						if (next() && error.name !== "AbortError") attempt(index + 1);
						else handler.onResponseError?.(controller, error);
					},
				},
			);
		};
		return attempt(0);
	};
}

// Preserve HTTP(S)_PROXY and NO_PROXY without letting the proxy resolve the destination again.
// CONNECT targets a checked address. TLS and the HTTP request still use the original hostname.
function oauthDispatcher(url: URL, pinned: Awaited<ReturnType<typeof oauthLookup>>, signal: AbortSignal) {
	for (const proxy of [
		process.env.https_proxy ?? process.env.HTTPS_PROXY,
		process.env.http_proxy ?? process.env.HTTP_PROXY,
	]) {
		if (proxy && !/^https?:\/\//i.test(proxy))
			throw new OAuthDestinationError("OAuth requires an HTTP or HTTPS proxy");
	}
	const port = url.port || (url.protocol === "https:" ? 443 : 80);
	const targets = pinned.addresses.map((address) => `${address}:${port}`);
	const agent = new EnvHttpProxyAgent({
		connect: { lookup: pinned.lookup },
		// Local access applies only to this machine, never the proxy's loopback interface.
		noProxy: pinned.local ? "*" : undefined,
		proxyTunnel: true,
		clientFactory: (origin, opts) => new Client(origin, opts).compose(proxyTunnels(targets, signal)),
	});
	// Node's built-in fetch can use the legacy dispatcher API. The wrapper also accepts modern handlers.
	return new Dispatcher1Wrapper(agent);
}

/** Bound lookup and transport together so a stalled resolver cannot hold the refresh lock. */
export function oauthDeadline(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(15_000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function oauthRequest(endpoint: URL, options: OAuthRequestOptions, init: RequestInit): Promise<Response> {
	const url = new URL(endpoint);
	const signal = oauthDeadline(options.signal);
	const pinned = await oauthLookup(url, options.serverUrl, signal);
	signal.throwIfAborted();
	const dispatcher = oauthDispatcher(url, pinned, signal);
	try {
		// Node and npm distribute incompatible FormData declarations in their dispatcher types.
		const request: RequestInit = {
			...init,
			signal,
			redirect: "error",
			dispatcher: dispatcher as unknown as RequestInit["dispatcher"],
		};
		const response = await (options.fetch ?? globalThis.fetch)(url, request);
		if (response.redirected || (response.status >= 300 && response.status < 400)) {
			void response.body?.cancel().catch(() => {});
			throw new OAuthDestinationError("OAuth endpoint redirected");
		}
		return response;
	} finally {
		// Graceful close waits for the caller to consume the body.
		void dispatcher.close().catch(() => {});
	}
}
