/*
 * Adapted from modelcontextprotocol/typescript-sdk v1.29.0 src/client/auth.ts.
 * Copyright (c) 2024 Anthropic, PBC. Licensed under MIT; see THIRD_PARTY_NOTICES/.
 * Modified to remove SDK/Zod dependencies and use WebCrypto for PKCE.
 */

import type { AuthProvider, McpFetch, UnauthorizedContext } from "../auth-provider.ts";
import { isObject } from "../protocol/jsonrpc.ts";
import { discoverOAuthServerInfo, parseWwwAuthenticate, selectResource } from "./discovery.ts";
import {
	McpOAuthAuthorizationRequiredError,
	OAuthError,
	OAuthInsecureEndpointError,
	OAuthIssuerMismatchError,
	OAuthRegistrationError,
} from "./errors.ts";
import type { McpOAuthState } from "./provider.ts";
import {
	OAuthDestinationError,
	type OAuthRequestOptions,
	oauthDeadline,
	oauthLookup,
	oauthRequest,
} from "./request.ts";
import {
	type AuthorizationServerMetadata,
	isHttpUrl,
	type OAuthClientInformation,
	type OAuthClientInformationFull,
	type OAuthClientInformationMixed,
	type OAuthClientMetadata,
	type OAuthDiscoveryState,
	type OAuthTokens,
	parseClientInformation,
	parseOAuthTokens,
	sameTokenService,
} from "./types.ts";

export type AddClientAuthentication = (
	headers: Headers,
	params: URLSearchParams,
	url: string | URL,
	metadata?: AuthorizationServerMetadata,
) => void | Promise<void>;

/** A Client ID Metadata Document: an https URL used as `client_id`, and a redirect URI it lists. */
export interface OAuthClientMetadataDocument {
	url: string;
	redirectUrl: string;
}

export interface OAuthClientProvider {
	readonly redirectUrl: string | URL;
	readonly approvedRegistrationEndpoint?: URL;
	readonly clientMetadata: OAuthClientMetadata;
	/**
	 * Client ID Metadata Document to identify as instead of registering dynamically, or `undefined` to
	 * register. Called when no client information is stored; the document is not stored. `metadata` is
	 * `undefined` when the authorization server has none; check `client_id_metadata_document_supported`.
	 */
	clientMetadataDocument?(metadata: AuthorizationServerMetadata | undefined): OAuthClientMetadataDocument | undefined;
	/** Create state only if the expected grant and pending authorization still match. */
	state?(expected?: McpOAuthState): string | Promise<string>;
	/** Load credentials together with their bindings. Reserve a grant generation before refresh. */
	credentialSnapshot(forRefresh?: boolean): McpOAuthState | Promise<McpOAuthState>;
	clientInformation(
		discovery?: OAuthDiscoveryState,
	): OAuthClientInformationMixed | undefined | Promise<OAuthClientInformationMixed | undefined>;
	/** Support for dynamic client registration. The flow stages new registrations with the verifier. */
	saveClientInformation?(
		information: OAuthClientInformationMixed,
		discovery?: OAuthDiscoveryState,
	): void | Promise<void>;
	tokens(): OAuthTokens | undefined | Promise<OAuthTokens | undefined>;
	/** Commit tokens and tokenDiscovery together. Promote only the matching verifier or refresh the initiating grant. */
	saveTokens(
		tokens: OAuthTokens,
		discovery: OAuthDiscoveryState,
		verifier?: string,
		refreshing?: McpOAuthState,
	): void | Promise<void>;
	redirectToAuthorization(url: URL): void | Promise<void>;
	/** Save the verifier, pendingDiscovery and the registration used, including reused dynamic clients. */
	saveCodeVerifier(
		verifier: string,
		discovery: OAuthDiscoveryState,
		state?: string,
		registration?: OAuthClientInformationMixed,
		expected?: McpOAuthState,
	): void | Promise<void>;
	codeVerifier(): string | Promise<string>;
	addClientAuthentication?: AddClientAuthentication;
	/** Invalidate only the expected record. "grant" preserves a pending sign-in. */
	invalidateCredentials?(
		kind: "all" | "client" | "tokens" | "verifier" | "discovery" | "grant",
		expected?: McpOAuthState,
	): void | Promise<void>;
	saveDiscoveryState?(state: OAuthDiscoveryState): void | Promise<void>;
	discoveryState?(): OAuthDiscoveryState | undefined | Promise<OAuthDiscoveryState | undefined>;
}

export interface OAuthFlowOptions {
	serverUrl: string | URL;
	authorizationCode?: string;
	/** The state reserved for a browser fallback or the pending authorization whose code is being exchanged. */
	authorizationState?: string;
	/** `iss` parameter of the authorization response that delivered `authorizationCode` (RFC 9207). */
	iss?: string;
	scope?: string;
	/** Resource metadata advertised in the challenge. */
	resourceMetadataUrl?: URL;
	/** Explicit operator selection takes precedence over a challenge and bypasses cached discovery. */
	protectedResourceMetadataUrl?: URL;
	/**
	 * Authorization server metadata document to use instead of discovery, for servers that advertise a
	 * wrong authorization server or none. It is trusted as configured. Must use https, except on loopback.
	 */
	authorizationServerMetadataUrl?: URL;
	/** Explicit exception for a registration endpoint on another public origin. */
	approvedRegistrationEndpoint?: URL;
	fetch?: McpFetch;
	/** Aborts every request of the flow. Each request also has a 15 second timeout. */
	signal?: AbortSignal;
	skipIssuerValidation?: boolean;
	/**
	 * Go straight to the authorization redirect instead of refreshing stored tokens, for example when the
	 * server asks for scopes the current grant lacks (a refresh keeps the old scope).
	 */
	skipRefresh?: boolean;
	/**
	 * Only refresh the stored tokens: return `REDIRECT` instead of registering a client or preparing an
	 * authorization request, so a pending authorization (its `state` and PKCE verifier) stays usable.
	 */
	refreshOnly?: boolean;
	/**
	 * With `authorizationCode`: the redirect URI the authorization request used. The exchange fails before
	 * sending the code when the flow would send another one (RFC 6749 section 4.1.3 requires the same).
	 */
	authorizationRedirectUrl?: string;
}

export type OAuthFlowResult = "AUTHORIZED" | "REDIRECT";
type ClientAuthMethod = "client_secret_basic" | "client_secret_post" | "none";

export interface TokenRequestOptions extends OAuthRequestOptions {
	metadata?: AuthorizationServerMetadata;
	clientInformation: OAuthClientInformationMixed;
	resource?: string;
	addClientAuthentication?: AddClientAuthentication;
}

function loopback(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/**
 * The OpenID Connect `application_type` for `redirect_uris` (MCP SEP-837). Without one, OpenID Connect servers
 * assume `web`, which rejects http loopback redirect URIs. Loopback hosts and custom schemes are native (RFC 8252).
 */
function applicationType(redirectUris: readonly string[]): "native" | "web" {
	const native = redirectUris.some((uri) => {
		if (!URL.canParse(uri)) return false;
		const url = new URL(uri);
		return (url.protocol !== "http:" && url.protocol !== "https:") || loopback(url.hostname);
	});
	return native ? "native" : "web";
}

function secureEndpoint(value: string | URL): URL {
	const url = new URL(value);
	if (url.protocol !== "https:" && !loopback(url.hostname)) throw new OAuthInsecureEndpointError(url.href);
	return url;
}

function selectClientAuthMethod(information: OAuthClientInformationMixed, supported: string[]): ClientAuthMethod {
	const hinted = "token_endpoint_auth_method" in information ? information.token_endpoint_auth_method : undefined;
	if (
		hinted &&
		["client_secret_basic", "client_secret_post", "none"].includes(hinted) &&
		(supported.length === 0 || supported.includes(hinted))
	) {
		return hinted as ClientAuthMethod;
	}
	if (supported.length === 0) return information.client_secret ? "client_secret_basic" : "none";
	if (information.client_secret && supported.includes("client_secret_basic")) return "client_secret_basic";
	if (information.client_secret && supported.includes("client_secret_post")) return "client_secret_post";
	if (supported.includes("none")) return "none";
	return information.client_secret ? "client_secret_post" : "none";
}

function applyClientAuthentication(
	method: ClientAuthMethod,
	information: OAuthClientInformation,
	headers: Headers,
	params: URLSearchParams,
): void {
	if (method === "client_secret_basic") {
		if (!information.client_secret) throw new Error("client_secret_basic requires a client secret");
		headers.set(
			"Authorization",
			`Basic ${Buffer.from(`${information.client_id}:${information.client_secret}`).toString("base64")}`,
		);
	} else {
		params.set("client_id", information.client_id);
		if (method === "client_secret_post" && information.client_secret)
			params.set("client_secret", information.client_secret);
	}
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const verifier = Buffer.from(bytes).toString("base64url");
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return { verifier, challenge: Buffer.from(digest).toString("base64url") };
}

export async function startAuthorization(
	authorizationServerUrl: string | URL,
	options: {
		metadata?: AuthorizationServerMetadata;
		clientInformation: OAuthClientInformationMixed;
		redirectUrl: string | URL;
		scope?: string;
		state?: string;
		resource?: string;
	},
): Promise<{ authorizationUrl: URL; codeVerifier: string }> {
	const metadata = options.metadata;
	if (metadata && !metadata.response_types_supported.includes("code")) {
		throw new Error("Authorization server does not support authorization codes");
	}
	if (metadata?.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes("S256")) {
		throw new Error("Authorization server does not support PKCE S256");
	}
	const url = new URL(metadata?.authorization_endpoint ?? new URL("/authorize", authorizationServerUrl));
	// Callers open this URL with the platform URL handler, which also launches files and custom protocols.
	if (!isHttpUrl(url)) throw new Error(`Invalid authorization endpoint ${url.href}`);
	const { verifier, challenge } = await pkce();
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", options.clientInformation.client_id);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("redirect_uri", String(options.redirectUrl));
	if (options.state) url.searchParams.set("state", options.state);
	if (options.scope) url.searchParams.set("scope", options.scope);
	if (options.scope?.split(/\s+/).includes("offline_access")) url.searchParams.set("prompt", "consent");
	if (options.resource) url.searchParams.set("resource", options.resource);
	return { authorizationUrl: url, codeVerifier: verifier };
}

async function tokenRequest(
	authorizationServerUrl: string | URL,
	options: TokenRequestOptions,
	params: URLSearchParams,
): Promise<OAuthTokens> {
	const url = secureEndpoint(options.metadata?.token_endpoint ?? new URL("/token", authorizationServerUrl));
	const headers = new Headers({ Accept: "application/json", "content-type": "application/x-www-form-urlencoded" });
	if (options.resource) params.set("resource", options.resource);
	if (options.addClientAuthentication) {
		await options.addClientAuthentication(headers, params, url, options.metadata);
	} else {
		applyClientAuthentication(
			selectClientAuthMethod(
				options.clientInformation,
				options.metadata?.token_endpoint_auth_methods_supported ?? [],
			),
			options.clientInformation,
			headers,
			params,
		);
	}
	const response = await oauthRequest(url, options, {
		method: "POST",
		headers,
		body: params,
	});
	const text = await response.text();
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {}
	// Servers may report OAuth errors with any status, so check the body before the status.
	if (isObject(value) && typeof value.error === "string") {
		throw new OAuthError(
			value.error,
			typeof value.error_description === "string" ? value.error_description : value.error,
			typeof value.error_uri === "string" ? value.error_uri : undefined,
		);
	}
	if (!response.ok) throw new OAuthError("server_error", `HTTP ${response.status}: ${text}`);
	return parseOAuthTokens(value);
}

export async function registerClient(
	authorizationServerUrl: string | URL,
	options: OAuthRequestOptions & {
		metadata?: AuthorizationServerMetadata;
		clientMetadata: OAuthClientMetadata;
		scope?: string;
		approvedRegistrationEndpoint?: URL;
	},
): Promise<OAuthClientInformationFull> {
	const endpoint = options.metadata?.registration_endpoint;
	if (options.metadata && !endpoint)
		throw new Error("Authorization server does not support dynamic client registration");
	const issuer = new URL(authorizationServerUrl);
	if (options.metadata) {
		const advertised = new URL(options.metadata.issuer);
		if (advertised.origin !== issuer.origin) throw new OAuthIssuerMismatchError(issuer.origin, advertised.origin);
	}
	const url = new URL(endpoint ?? new URL("/register", issuer));
	// Without metadata only the configured MCP origin is authoritative for the legacy /register fallback.
	const expected = !options.metadata && options.serverUrl ? new URL(options.serverUrl).origin : issuer.origin;
	if (url.origin !== expected && url.href !== options.approvedRegistrationEndpoint?.href) {
		throw new OAuthDestinationError("OAuth registration endpoint must match the issuer origin");
	}
	const response = await oauthRequest(url, options, {
		method: "POST",
		headers: { Accept: "application/json", "content-type": "application/json" },
		body: JSON.stringify({
			...options.clientMetadata,
			application_type:
				options.clientMetadata.application_type ?? applicationType(options.clientMetadata.redirect_uris),
			...(options.scope ? { scope: options.scope } : {}),
		}),
	});
	if (!response.ok) throw new OAuthRegistrationError(response.status, await response.text());
	return parseClientInformation(await response.json());
}

export async function exchangeAuthorizationCode(
	authorizationServerUrl: string | URL,
	options: TokenRequestOptions & { code: string; codeVerifier: string; redirectUrl: string | URL },
): Promise<OAuthTokens> {
	return tokenRequest(
		authorizationServerUrl,
		options,
		new URLSearchParams({
			grant_type: "authorization_code",
			code: options.code,
			code_verifier: options.codeVerifier,
			redirect_uri: String(options.redirectUrl),
		}),
	);
}

export async function refreshAuthorization(
	authorizationServerUrl: string | URL,
	options: TokenRequestOptions & { refreshToken: string },
): Promise<OAuthTokens> {
	const tokens = await tokenRequest(
		authorizationServerUrl,
		options,
		new URLSearchParams({ grant_type: "refresh_token", refresh_token: options.refreshToken }),
	);
	return { refresh_token: options.refreshToken, ...tokens };
}

function withScope(tokens: OAuthTokens, scope: string | undefined): OAuthTokens {
	return tokens.scope === undefined && scope ? { ...tokens, scope } : tokens;
}

/**
 * Scopes for a step-up authorization: the challenged scopes plus the ones granted so far, since a
 * challenge may list only the missing scopes and a token with just those would lose access the old
 * one had (SEP-2350). Without challenged scopes, `undefined` lets the flow pick its default.
 */
export function stepUpScope(granted: string | undefined, challenged: string | undefined): string | undefined {
	if (!challenged) return undefined;
	const scopes = [granted, challenged].flatMap((scope) => scope?.split(/\s+/).filter(Boolean) ?? []);
	return [...new Set(scopes)].join(" ");
}

/** What a flow used, for deciding what to invalidate after it failed. */
interface FlowUse {
	snapshot?: McpOAuthState;
	/** `client_id` of the stored client the flow used; `undefined` when none was stored. */
	storedClientId?: string;
}

export function matchesSettings(
	discovery: OAuthDiscoveryState,
	options: Pick<OAuthFlowOptions, "authorizationServerMetadataUrl" | "protectedResourceMetadataUrl">,
): boolean {
	return (
		discovery.authorizationServerMetadataUrl === options.authorizationServerMetadataUrl?.href &&
		discovery.protectedResourceMetadataUrl === options.protectedResourceMetadataUrl?.href
	);
}

/** A migrated access-only credential may finish its lifetime under default metadata settings. */
export function usableAccessToken(
	state: McpOAuthState,
	policy: Pick<OAuthFlowOptions, "authorizationServerMetadataUrl" | "protectedResourceMetadataUrl">,
): string | undefined {
	if (!state.tokens) return undefined;
	if (state.tokenDiscovery) {
		if (!matchesSettings(state.tokenDiscovery, policy)) return undefined;
	} else if (
		policy.authorizationServerMetadataUrl ||
		policy.protectedResourceMetadataUrl ||
		state.tokens.refresh_token
	) {
		return undefined;
	}
	if (!state.tokens.refresh_token && state.tokensExpireAt !== undefined && state.tokensExpireAt <= Date.now())
		return undefined;
	return state.tokens.access_token;
}

async function newDiscovery(options: OAuthFlowOptions): Promise<OAuthDiscoveryState> {
	const metadataUrl = options.authorizationServerMetadataUrl && secureEndpoint(options.authorizationServerMetadataUrl);
	const discovered = await discoverOAuthServerInfo(options.serverUrl, {
		resourceMetadataUrl: options.protectedResourceMetadataUrl ?? options.resourceMetadataUrl,
		authorizationServerMetadataUrl: metadataUrl,
		fetch: options.fetch,
		skipIssuerValidation: options.skipIssuerValidation,
		signal: options.signal,
	});
	return {
		...discovered,
		authorizationServerMetadataUrl: metadataUrl?.href,
		protectedResourceMetadataUrl: options.protectedResourceMetadataUrl?.href,
		resourceMetadataUrl: options.resourceMetadataUrl?.href,
	};
}

const BINDING_REQUIRED =
	"OAuth provider must persist grant bindings. Use McpOAuthProvider or implement credentialSnapshot and atomic verifier and token saves.";

async function readCredentials(
	provider: OAuthClientProvider,
	serverUrl?: string | URL,
	forRefresh = false,
): Promise<McpOAuthState> {
	if (typeof provider.credentialSnapshot !== "function") throw new Error(BINDING_REQUIRED);
	const snapshot = await provider.credentialSnapshot(forRefresh);
	if (!snapshot?.serverUrl || (serverUrl !== undefined && snapshot.serverUrl !== new URL(serverUrl).href))
		throw new Error(BINDING_REQUIRED);
	return snapshot;
}

/** A concurrent sign-in can replace the grant under different operator-selected metadata. */
function refreshResult(current: McpOAuthState, options: OAuthFlowOptions): OAuthFlowResult {
	if (current.tokenDiscovery && usableAccessToken(current, options)) return "AUTHORIZED";
	if (options.refreshOnly) return "REDIRECT";
	throw new Error("OAuth refresh was superseded and no usable grant remains for these metadata settings");
}

/** A failed refresh may retry only while it still owns the same grant and pending authorization. */
function checkRetry(
	expected: McpOAuthState,
	current: McpOAuthState,
	options: OAuthFlowOptions,
): OAuthFlowResult | undefined {
	if (expected.grantId !== current.grantId) return refreshResult(current, options);
	if (
		!expected.grantId ||
		expected.oauthState !== current.oauthState ||
		expected.codeVerifier !== current.codeVerifier
	) {
		if (options.refreshOnly) return "REDIRECT";
		throw new Error("OAuth retry superseded or missing a grant generation");
	}
	return undefined;
}

async function runFlow(
	provider: OAuthClientProvider,
	options: OAuthFlowOptions,
	use: FlowUse,
	retry?: McpOAuthState,
): Promise<OAuthFlowResult> {
	const configured = options.authorizationServerMetadataUrl || options.protectedResourceMetadataUrl;
	const snapshot = await readCredentials(
		provider,
		options.serverUrl,
		!options.skipRefresh && !options.authorizationCode,
	);
	if (retry) {
		const result = checkRetry(retry, snapshot, options);
		if (result) return result;
	}
	if (
		!options.authorizationCode &&
		options.authorizationState !== undefined &&
		options.authorizationState !== snapshot.oauthState
	)
		throw new Error("OAuth sign-in superseded by a credential change");
	const cached = snapshot.discovery;
	let existing = options.skipRefresh || options.authorizationCode ? undefined : snapshot.tokens;
	if (options.refreshOnly && !existing?.refresh_token) return "REDIRECT";

	// A step-up can be pending while the previous grant refreshes. Neither may inherit
	// discovery from the other or from a document that changed after authorization.
	let bound: OAuthDiscoveryState | undefined;
	if (options.authorizationCode) {
		bound = snapshot.pendingDiscovery;
		const changedState =
			options.authorizationState !== undefined && options.authorizationState !== snapshot.oauthState;
		if (!bound || !matchesSettings(bound, options) || !snapshot.codeVerifier || changedState) {
			throw new Error("OAuth authorization binding is missing or changed; sign in again");
		}
	} else if (existing?.refresh_token) {
		bound = snapshot.tokenDiscovery;
		if (!bound || !matchesSettings(bound, options)) {
			if (options.refreshOnly) return "REDIRECT";
			bound = undefined;
			existing = undefined;
		}
	}
	const reusable = !configured && cached && matchesSettings(cached, options) ? cached : undefined;
	const discovered = bound ?? reusable ?? (await newDiscovery(options));
	const resource = selectResource(options.serverUrl, discovered.resourceMetadata);
	if (!bound && !configured) await provider.saveDiscoveryState?.(discovered);
	const metadata = discovered.authorizationServerMetadata;
	// `||`, not `??`: an empty scope (for example from `scopes_supported: []`) falls through to the next source.
	const scope =
		options.scope || discovered.resourceMetadata?.scopes_supported?.join(" ") || provider.clientMetadata.scope;
	const staged = options.authorizationCode ? snapshot.pendingClientInformation : undefined;
	const stored = staged ?? (await provider.clientInformation(discovered));
	use.snapshot = snapshot;
	use.storedClientId = stored?.client_id;
	const clientDocument = stored ? undefined : provider.clientMetadataDocument?.(metadata);
	if (clientDocument) {
		const url = new URL(clientDocument.url);
		if (url.protocol !== "https:" || url.pathname === "/") throw new Error("Invalid OAuth client metadata URL");
	}
	// The document's redirect URI may differ from the provider's, for example by a server-specific path.
	const redirectUrl = clientDocument?.redirectUrl ?? String(provider.redirectUrl);
	// Checked first: another redirect URI also explains a client that is missing for the exchange.
	if (options.authorizationCode && options.authorizationRedirectUrl !== undefined) {
		if (redirectUrl !== options.authorizationRedirectUrl) {
			throw new Error(
				`The code exchange would use the redirect URI ${redirectUrl}, but the authorization request used ${options.authorizationRedirectUrl}`,
			);
		}
	}
	let registration: OAuthClientInformationMixed | undefined;
	let client = stored ?? (clientDocument && { client_id: clientDocument.url });
	if (!client) {
		if (options.refreshOnly) return "REDIRECT";
		if (options.authorizationCode) {
			throw new Error(
				"OAuth client information is missing during code exchange: the authorization request's client was removed, or the client settings changed",
			);
		}
		if (!provider.saveClientInformation) throw new Error("OAuth client information cannot be persisted");
		client = await registerClient(discovered.authorizationServerUrl, {
			serverUrl: options.serverUrl,
			approvedRegistrationEndpoint: options.approvedRegistrationEndpoint ?? provider.approvedRegistrationEndpoint,
			metadata,
			clientMetadata: provider.clientMetadata,
			scope,
			fetch: options.fetch,
			signal: options.signal,
		});
		// A new registration cannot refresh the previous client's grant.
		registration = client;
		existing = undefined;
	}
	const tokenOptions: TokenRequestOptions = {
		serverUrl: options.serverUrl,
		metadata,
		clientInformation: client,
		resource,
		addClientAuthentication: provider.addClientAuthentication,
		fetch: options.fetch,
		signal: options.signal,
	};
	if (options.authorizationCode) {
		// RFC 9207: never send a code from another authorization server to this one. Without metadata there
		// is no issuer to compare with, so any `iss` is rejected.
		const iss = options.iss;
		if (iss !== undefined || metadata?.authorization_response_iss_parameter_supported) {
			if (iss !== metadata?.issuer) throw new OAuthIssuerMismatchError(metadata?.issuer, iss);
		}
		const verifier = snapshot.codeVerifier;
		if (!verifier) throw new Error(BINDING_REQUIRED);
		const tokens = await exchangeAuthorizationCode(discovered.authorizationServerUrl, {
			...tokenOptions,
			code: options.authorizationCode,
			codeVerifier: verifier,
			redirectUrl,
		});
		// A response without `scope` grants the requested scope (RFC 6749 §5.1). Recorded so a step-up can
		// keep it. Callers pass the options of the authorization request, so `scope` is what was requested.
		await provider.saveTokens(withScope(tokens, scope), discovered, verifier);
		return "AUTHORIZED";
	}
	if (existing?.refresh_token) {
		let refreshed: OAuthTokens | undefined;
		try {
			refreshed = await refreshAuthorization(discovered.authorizationServerUrl, {
				...tokenOptions,
				refreshToken: existing.refresh_token,
			});
		} catch (error) {
			if (
				options.signal?.aborted ||
				error instanceof OAuthInsecureEndpointError ||
				error instanceof OAuthDestinationError
			)
				throw error;
			// A temporary failure may normally start a browser step. A concurrent sign-out must win.
			const current = await readCredentials(provider, options.serverUrl);
			if (!current.tokens) return refreshResult(current, options);
			if (error instanceof OAuthError && error.code !== "server_error") throw error;
			if (current.grantId !== snapshot.grantId) return refreshResult(current, options);
		}
		if (refreshed) {
			// A refresh without `scope` keeps the scope of the grant (RFC 6749 §6).
			await provider.saveTokens(withScope(refreshed, existing.scope), discovered, undefined, snapshot);
			return refreshResult(await readCredentials(provider, options.serverUrl), options);
		}
	}
	if (options.refreshOnly) return "REDIRECT";
	const state = await provider.state?.(snapshot);
	const authorization = await startAuthorization(discovered.authorizationServerUrl, {
		metadata,
		clientInformation: client,
		redirectUrl,
		scope,
		state,
		resource,
	});
	// Check the initial browser destination before handing off to the caller. The browser owns its connection.
	await oauthLookup(authorization.authorizationUrl, options.serverUrl, oauthDeadline(options.signal));
	// Keep the dynamic registration used by this browser step, even if a refresh subsequently
	// invalidates the active client. Configured secrets and client documents stay out of storage.
	if (
		stored &&
		snapshot.clientDiscovery &&
		sameTokenService(snapshot.clientDiscovery, discovered) &&
		snapshot.clientInformation?.client_id === stored.client_id &&
		snapshot.clientInformation.client_secret === stored.client_secret
	)
		registration = snapshot.clientInformation;
	options.signal?.throwIfAborted();
	await provider.saveCodeVerifier(authorization.codeVerifier, discovered, state, registration, snapshot);
	const saved = await readCredentials(provider, options.serverUrl);
	if (
		saved.codeVerifier !== authorization.codeVerifier ||
		!saved.pendingDiscovery ||
		!sameTokenService(saved.pendingDiscovery, discovered) ||
		!matchesSettings(saved.pendingDiscovery, options) ||
		(state !== undefined && saved.oauthState !== state) ||
		(registration &&
			(saved.pendingClientInformation?.client_id !== registration.client_id ||
				saved.pendingClientInformation.client_secret !== registration.client_secret))
	)
		throw new Error(BINDING_REQUIRED);
	options.signal?.throwIfAborted();
	await provider.redirectToAuthorization(authorization.authorizationUrl);
	return "REDIRECT";
}

export async function authorizeMcp(provider: OAuthClientProvider, options: OAuthFlowOptions): Promise<OAuthFlowResult> {
	const use: FlowUse = {};
	try {
		return await runFlow(provider, options, use);
	} catch (error) {
		const expected = use.snapshot;
		if (!(error instanceof OAuthError) || !expected) throw error;
		const rejectedClient = error.code === "invalid_client" || error.code === "unauthorized_client";
		if (options.authorizationCode) {
			// Never replay a code with a replacement client. Retire only the rejected registration
			// for this verifier when no live grant depends on it.
			if (
				rejectedClient &&
				!expected.tokens &&
				expected.clientInformation?.client_id === use.storedClientId &&
				use.storedClientId
			) {
				await provider.invalidateCredentials?.("client", expected);
			}
			throw error;
		}
		if (rejectedClient || error.code === "invalid_grant") {
			await provider.invalidateCredentials?.(rejectedClient ? "grant" : "tokens", expected);
			const current = await readCredentials(provider, options.serverUrl);
			return checkRetry(expected, current, options) ?? runFlow(provider, options, use, current);
		}
		throw error;
	}
}

/**
 * Auth provider for `StreamableHttpTransport`. After a 401 it refreshes the tokens, or throws
 * `McpOAuthAuthorizationRequiredError` when the user has to authorize (again). Concurrent 401s share
 * one refresh, and a request whose token was already replaced is just retried: with rotating refresh
 * tokens, a second refresh with the old refresh token would fail and discard the new grant.
 */
export function adaptOAuthProvider(
	provider: OAuthClientProvider,
	options: Pick<
		OAuthFlowOptions,
		"approvedRegistrationEndpoint" | "authorizationServerMetadataUrl" | "protectedResourceMetadataUrl"
	> = {},
): AuthProvider {
	let inFlight: Promise<void> | undefined;
	return {
		token: async () => {
			const snapshot = await readCredentials(provider);
			return usableAccessToken(snapshot, options);
		},
		onUnauthorized: async (context: UnauthorizedContext) => {
			const challenge = parseWwwAuthenticate(context.response.headers.get("www-authenticate"));
			const insufficientScope = challenge.error === "insufficient_scope";
			inFlight ??= readCredentials(provider, context.serverUrl)
				.then(async (snapshot) => {
					const policy = {
						serverUrl: context.serverUrl,
						approvedRegistrationEndpoint: options.approvedRegistrationEndpoint,
						authorizationServerMetadataUrl: options.authorizationServerMetadataUrl,
						protectedResourceMetadataUrl: options.protectedResourceMetadataUrl,
					};
					if (snapshot.tokenDiscovery && !matchesSettings(snapshot.tokenDiscovery, policy))
						throw new Error("Pass the same metadata URLs to adaptOAuthProvider and authorizeMcp");
					const current = usableAccessToken(snapshot, policy);
					if (!insufficientScope && context.token !== undefined && current && current !== context.token)
						return "AUTHORIZED";
					if (!insufficientScope && current && current === context.token && !snapshot.tokenDiscovery)
						await provider.invalidateCredentials?.("tokens", snapshot);
					return authorizeMcp(provider, {
						...policy,
						resourceMetadataUrl: challenge.resourceMetadataUrl,
						scope: insufficientScope ? stepUpScope(snapshot.tokens?.scope, challenge.scope) : challenge.scope,
						fetch: context.fetch,
						skipRefresh: insufficientScope,
					});
				})
				.then((result) => {
					if (result === "REDIRECT") throw new McpOAuthAuthorizationRequiredError();
				})
				.finally(() => {
					inFlight = undefined;
				});
			await inFlight;
		},
	};
}
