/**
 * Loopback OAuth redirect handler shared by the browser sign-in flows.
 *
 * NOTE: This module uses node:http. It is only reachable through the lazily
 * loaded OAuth flow modules, never from browser-facing entry points.
 */

import { createServer, type ServerResponse } from "node:http";
import { oauthErrorHtml, oauthSuccessHtml } from "../../utils/oauth-page.ts";
import type { ProviderAuthInteraction } from "../types.ts";

export interface OAuthCallbackServerOptions<T> {
	/** Provider name used on the browser page, for example `OpenAI`. */
	providerName: string;
	/** Address to listen on. */
	host: string;
	/** Port to listen on; `0` picks a free port. */
	port: number;
	path: string;
	/** Host in `redirectUri` when it differs from `host`, for example `localhost`. */
	redirectHost?: string;
	/** Expected `state` parameter. Omit when the provider does not send one. */
	state?: string;
	/**
	 * Finishes the sign-in with the received code before the browser page is sent, so the page can
	 * show exchange failures. Pass `async (code) => code` to exchange the code later.
	 */
	complete: (code: string) => Promise<T>;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface OAuthCallbackServer<T> {
	redirectUri: string;
	/**
	 * Resolves with the result of `complete`, or `undefined` after `cancel()`. Rejects when the provider
	 * redirects with an error, `complete` fails, the signal aborts, or the timeout elapses.
	 */
	wait(): Promise<T | undefined>;
	/** Stop waiting for the browser unless a callback is already being completed. */
	cancel(): void;
	close(): void;
}

/** Never echo provider-supplied callback text in the browser or terminal. */
export function oauthFailureReason(code: string): string {
	switch (code) {
		case "access_denied":
			return "User denied access";
		case "server_error":
		case "temporarily_unavailable":
			return "The provider is temporarily unavailable. Try again later.";
		default:
			return "Please try signing in again.";
	}
}

export function sendOAuthPage(response: ServerResponse, status: number, html: string): void {
	response.writeHead(status, {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"content-security-policy":
			"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	});
	response.end(html);
}

export async function startOAuthCallbackServer<T>(
	options: OAuthCallbackServerOptions<T>,
): Promise<OAuthCallbackServer<T>> {
	const { providerName, signal } = options;
	if (signal?.aborted) throw new Error("Login cancelled");

	let resolveWait: (value: T | undefined) => void = () => {};
	let rejectWait: (error: Error) => void = () => {};
	const waitPromise = new Promise<T | undefined>((resolve, reject) => {
		resolveWait = resolve;
		rejectWait = reject;
	});
	// A cancelled or closed wait may never be observed.
	waitPromise.catch(() => undefined);

	let claimed = false;
	let settled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => finish({ error: new Error("Login cancelled") });
	const finish = (result: { value: T | undefined } | { error: Error }): void => {
		if (settled) return;
		settled = true;
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		if ("error" in result) rejectWait(result.error);
		else resolveWait(result.value);
	};

	const isLoopbackHostHeader = (raw: string | undefined): boolean => {
		if (typeof raw !== "string") return false;
		const trimmed = raw.trim().toLowerCase();
		if (!trimmed) return false;
		if (trimmed.startsWith("[")) {
			const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
			return match !== null && match[1] === "::1";
		}
		const match = /^([^:\s]+)(?::(\d+))?$/.exec(trimmed);
		return match !== null && (match[1] === "localhost" || match[1] === "127.0.0.1");
	};

	const server = createServer((request, response) => {
		void (async () => {
			try {
				if (!isLoopbackHostHeader(request.headers.host)) {
					sendOAuthPage(response, 403, oauthErrorHtml("Forbidden host header."));
					return;
				}
				const rawUrl = request.url ?? "/";
				if (!URL.canParse(rawUrl, "http://localhost")) {
					sendOAuthPage(response, 400, oauthErrorHtml("Malformed callback URL."));
					return;
				}
				const url = new URL(rawUrl, "http://localhost");
				if (request.method !== "GET" || url.pathname !== options.path) {
					sendOAuthPage(response, 404, oauthErrorHtml("Callback route not found."));
					return;
				}
				if (options.state !== undefined && url.searchParams.get("state") !== options.state) {
					sendOAuthPage(response, 400, oauthErrorHtml("State mismatch."));
					return;
				}
				if (claimed || settled) {
					sendOAuthPage(response, 409, oauthErrorHtml("This sign-in has already been handled."));
					return;
				}
				const error = url.searchParams.get("error");
				if (error) {
					const description = oauthFailureReason(error);
					sendOAuthPage(response, 400, oauthErrorHtml(`${providerName} authorization failed.`, description));
					finish({ error: new Error(`${providerName} authorization failed: ${description}`) });
					return;
				}
				const code = url.searchParams.get("code");
				if (!code) {
					sendOAuthPage(response, 400, oauthErrorHtml("Missing authorization code."));
					return;
				}
				claimed = true;
				try {
					const value = await options.complete(code);
					sendOAuthPage(
						response,
						200,
						oauthSuccessHtml(`Signed in to ${providerName}. You may now close this page.`),
					);
					finish({ value });
				} catch (error) {
					const failure = error instanceof Error ? error : new Error(String(error));
					sendOAuthPage(
						response,
						502,
						oauthErrorHtml(
							`${providerName} sign-in failed.`,
							"The token exchange failed. Please try signing in again.",
						),
					);
					finish({ error: failure });
				}
			} catch {
				if (!response.headersSent) {
					sendOAuthPage(response, 400, oauthErrorHtml("Malformed callback request."));
				}
			}
		})();
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("OAuth callback server did not bind to TCP");
	}

	server.on("error", (error) => finish({ error }));
	signal?.addEventListener("abort", onAbort, { once: true });
	if (options.timeoutMs !== undefined) {
		timer = setTimeout(() => finish({ error: new Error(`${providerName} sign-in timed out`) }), options.timeoutMs);
	}
	const redirectHost = options.redirectHost ?? options.host;
	return {
		redirectUri: `http://${redirectHost.includes(":") ? `[${redirectHost}]` : redirectHost}:${address.port}${options.path}`,
		wait: () => waitPromise,
		cancel: () => {
			if (!claimed) finish({ value: undefined });
		},
		close: () => {
			finish({ error: new Error("OAuth callback server closed") });
			server.close();
			// close() only stops accepting new connections. A browser may keep a connection open that has not
			// sent a request (a preconnect or a spare keep-alive socket), and Node does not count it as idle.
			// It stays attached to this server, so the callback of a later login on the same port can arrive
			// here and fail with "State mismatch.". The callback page has been sent by now, so drop them all.
			server.closeAllConnections();
		},
	};
}

/**
 * Wait for the browser callback, or for the user to paste the code or redirect URL when the browser
 * cannot reach the loopback server (for example over SSH). Without a callback server only the manual
 * prompt is used.
 */
export async function waitForCallbackOrManualInput<T>(
	interaction: ProviderAuthInteraction,
	callback: OAuthCallbackServer<T> | undefined,
	prompt: { message: string; placeholder: string },
): Promise<{ type: "callback"; value: T } | { type: "manual"; input: string }> {
	const manualAbort = new AbortController();
	let manualError: Error | undefined;
	const manual = interaction
		.prompt({ type: "manual_code", ...prompt, signal: manualAbort.signal })
		.then((input) => {
			callback?.cancel();
			return input;
		})
		.catch((error: unknown) => {
			manualError = error instanceof Error ? error : new Error(String(error));
			callback?.cancel();
			return undefined;
		});
	try {
		const value = await callback?.wait();
		if (manualError) throw manualError;
		if (value !== undefined) return { type: "callback", value };
		const input = await manual;
		if (manualError) throw manualError;
		return { type: "manual", input: input ?? "" };
	} finally {
		manualAbort.abort();
	}
}
