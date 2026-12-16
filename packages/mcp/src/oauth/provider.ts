import type { OAuthClientMetadataDocument, OAuthClientProvider } from "./flow.ts";
import type {
	AuthorizationServerMetadata,
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthDiscoveryState,
	OAuthTokens,
} from "./types.ts";
import { sameTokenService } from "./types.ts";

export interface McpOAuthState {
	serverUrl: string;
	clientInformation?: OAuthClientInformationMixed;
	tokens?: OAuthTokens;
	/** Fresh on each successful exchange or refresh, even if the server reuses token strings. */
	grantId?: string;
	/** When the access token expires, in milliseconds since the epoch, from `expires_in` at the time it was saved. */
	tokensExpireAt?: number;
	codeVerifier?: string;
	oauthState?: string;
	discovery?: OAuthDiscoveryState;
	/** The pending browser step, current grant and dynamically registered client can coexist. */
	pendingDiscovery?: OAuthDiscoveryState;
	/** Dynamic registration used by the pending authorization, independent of the live grant. */
	pendingClientInformation?: OAuthClientInformationMixed;
	tokenDiscovery?: OAuthDiscoveryState;
	clientDiscovery?: OAuthDiscoveryState;
}

/** Use a new storage key for bound credentials so earlier clients cannot read them. */
export interface McpOAuthStateStore {
	load(): McpOAuthState | undefined | Promise<McpOAuthState | undefined>;
	save(state: McpOAuthState): void | Promise<void>;
	/** Read, mutate and persist under one shared lock. Returning undefined leaves the record untouched. */
	update?(mutate: (state: McpOAuthState | undefined) => McpOAuthState | undefined): void | Promise<void>;
}

/** Stores without transactions require caller serialization across all providers sharing the record. */
export async function updateOAuthState(
	store: McpOAuthStateStore,
	mutate: (state: McpOAuthState | undefined) => McpOAuthState | undefined,
): Promise<void> {
	if (store.update) return store.update(mutate);
	const next = mutate(await store.load());
	if (next) await store.save(next);
}

export interface McpOAuthProviderOptions {
	/** Explicit approval for this exact registration URL on a separate public origin. */
	approvedRegistrationEndpoint?: URL;
	serverUrl: string | URL;
	redirectUrl: string | URL;
	clientMetadata: Omit<OAuthClientMetadata, "redirect_uris"> & { redirect_uris?: string[] };
	/** See `OAuthClientProvider.clientMetadataDocument`. */
	clientMetadataDocument?: (
		metadata: AuthorizationServerMetadata | undefined,
	) => OAuthClientMetadataDocument | undefined;
	clientId?: string;
	clientSecret?: string;
	store?: McpOAuthStateStore;
	onRedirect(url: URL): void | Promise<void>;
}

export class MemoryOAuthStateStore implements McpOAuthStateStore {
	private value: McpOAuthState | undefined;

	load(): McpOAuthState | undefined {
		return this.value === undefined ? undefined : structuredClone(this.value);
	}

	save(state: McpOAuthState): void {
		this.value = structuredClone(state);
	}

	update(mutate: (state: McpOAuthState | undefined) => McpOAuthState | undefined): void {
		const next = mutate(this.load());
		if (next) this.save(next);
	}
}

/** Compare the observed grant before changing credentials in the shared store. */
function sameGrant(current: McpOAuthState, expected: McpOAuthState): boolean {
	return (
		current.grantId === expected.grantId &&
		current.tokens?.access_token === expected.tokens?.access_token &&
		current.tokens?.refresh_token === expected.tokens?.refresh_token &&
		current.clientInformation?.client_id === expected.clientInformation?.client_id &&
		current.clientInformation?.client_secret === expected.clientInformation?.client_secret &&
		(!expected.tokenDiscovery ||
			(!!current.tokenDiscovery && sameTokenService(current.tokenDiscovery, expected.tokenDiscovery)))
	);
}

/** Default stateful provider for one exact MCP server URL. Applications inject durable storage if needed. */
export class McpOAuthProvider implements OAuthClientProvider {
	readonly redirectUrl: string;
	readonly approvedRegistrationEndpoint?: URL;
	readonly clientMetadata: OAuthClientMetadata;
	readonly clientMetadataDocument?: (
		metadata: AuthorizationServerMetadata | undefined,
	) => OAuthClientMetadataDocument | undefined;
	private serverUrl: string;
	private configuredClient: OAuthClientInformationMixed | undefined;
	private store: McpOAuthStateStore;
	private onRedirect: (url: URL) => void | Promise<void>;
	private writes: Promise<void> = Promise.resolve();

	constructor(options: McpOAuthProviderOptions) {
		this.serverUrl = String(new URL(options.serverUrl));
		this.redirectUrl = String(options.redirectUrl);
		this.approvedRegistrationEndpoint =
			options.approvedRegistrationEndpoint && new URL(options.approvedRegistrationEndpoint);
		this.clientMetadata = {
			...options.clientMetadata,
			redirect_uris: options.clientMetadata.redirect_uris ?? [this.redirectUrl],
			grant_types: options.clientMetadata.grant_types ?? ["authorization_code", "refresh_token"],
			response_types: options.clientMetadata.response_types ?? ["code"],
			token_endpoint_auth_method:
				options.clientMetadata.token_endpoint_auth_method ?? (options.clientSecret ? "client_secret_post" : "none"),
		};
		this.clientMetadataDocument = options.clientMetadataDocument;
		this.configuredClient = options.clientId
			? { client_id: options.clientId, ...(options.clientSecret ? { client_secret: options.clientSecret } : {}) }
			: undefined;
		this.store = options.store ?? new MemoryOAuthStateStore();
		this.onRedirect = options.onRedirect;
	}

	async state(expected?: McpOAuthState): Promise<string> {
		let state = "";
		await this.update((value) => {
			if (
				expected &&
				(!sameGrant(value, expected) ||
					value.oauthState !== expected.oauthState ||
					value.codeVerifier !== expected.codeVerifier)
			)
				throw new Error("OAuth authorization superseded by a credential change");
			state = value.oauthState ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
			return value.oauthState ? undefined : { ...value, oauthState: state };
		});
		return state;
	}

	async credentialSnapshot(forRefresh = false): Promise<McpOAuthState> {
		const snapshot = await this.load();
		if (!forRefresh || !snapshot.tokens?.refresh_token || !snapshot.tokenDiscovery || snapshot.grantId)
			return snapshot;
		// Legacy SDK stores can hold a bound grant without a generation. Claim it before sending
		// the refresh, so a later sign-out cannot look like the record left by invalidation.
		const grantId = crypto.randomUUID();
		await this.update((current) => {
			if (
				!sameGrant(current, snapshot) ||
				current.oauthState !== snapshot.oauthState ||
				current.codeVerifier !== snapshot.codeVerifier
			)
				throw new Error("OAuth refresh superseded by a credential change");
			return { ...current, grantId };
		});
		return { ...snapshot, grantId };
	}

	async clientInformation(discovery?: OAuthDiscoveryState): Promise<OAuthClientInformationMixed | undefined> {
		if (this.configuredClient) return this.configuredClient;
		const state = await this.load();
		if (!discovery || !state.clientInformation) return state.clientInformation;
		// Never carry dynamically issued client authentication to a different token service.
		const owner = state.clientDiscovery;
		if (!owner || !sameTokenService(owner, discovery)) return undefined;
		return state.clientInformation;
	}

	async saveClientInformation(
		information: OAuthClientInformationMixed,
		discovery?: OAuthDiscoveryState,
	): Promise<void> {
		if (this.configuredClient) return;
		await this.update((value) => ({
			...value,
			clientInformation: information,
			clientDiscovery: discovery ?? value.discovery,
		}));
	}

	async tokens(): Promise<OAuthTokens | undefined> {
		return (await this.load()).tokens;
	}

	async saveTokens(
		tokens: OAuthTokens,
		discovery?: OAuthDiscoveryState,
		verifier?: string,
		refreshing?: McpOAuthState,
	): Promise<void> {
		const expiresAt = tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
		await this.update((value) => {
			if (refreshing && !sameGrant(value, refreshing)) return undefined;
			const next: McpOAuthState = {
				...value,
				tokens: { ...tokens },
				grantId: crypto.randomUUID(),
				// Neither the resource URL nor the discovery cache proves who issued an imported grant.
				tokenDiscovery: discovery,
			};
			if (!discovery) delete next.tokens?.refresh_token;
			if (verifier !== undefined) {
				if (value.codeVerifier !== verifier) throw new Error("OAuth sign-in changed during exchange");
				if (value.pendingClientInformation) {
					next.clientInformation = value.pendingClientInformation;
					next.clientDiscovery = value.pendingDiscovery;
				} else if (value.clientDiscovery && discovery && !sameTokenService(value.clientDiscovery, discovery)) {
					delete next.clientInformation;
					delete next.clientDiscovery;
				}
				delete next.codeVerifier;
				delete next.pendingDiscovery;
				delete next.pendingClientInformation;
			}
			if (expiresAt === undefined) delete next.tokensExpireAt;
			else next.tokensExpireAt = expiresAt;
			return next;
		});
	}

	async redirectToAuthorization(url: URL): Promise<void> {
		await this.onRedirect(url);
	}

	async saveCodeVerifier(
		verifier: string,
		discovery?: OAuthDiscoveryState,
		state?: string,
		registration?: OAuthClientInformationMixed,
		expected?: McpOAuthState,
	): Promise<void> {
		await this.update((value) => {
			if (expected && (!sameGrant(value, expected) || value.codeVerifier !== expected.codeVerifier))
				throw new Error("OAuth authorization superseded by a credential change");
			if (state !== undefined && value.oauthState !== state)
				throw new Error("OAuth sign-in changed during authorization");
			const next: McpOAuthState = {
				...value,
				codeVerifier: verifier,
				pendingDiscovery: discovery ?? value.discovery,
				pendingClientInformation: registration,
			};
			// A registration without a grant can be reused if the user restarts sign-in.
			if (registration && !value.tokens) {
				next.clientInformation = registration;
				next.clientDiscovery = next.pendingDiscovery;
			}
			return next;
		});
	}

	async codeVerifier(): Promise<string> {
		const verifier = (await this.load()).codeVerifier;
		if (!verifier) throw new Error("No OAuth PKCE code verifier is stored");
		return verifier;
	}

	async invalidateCredentials(
		kind: "all" | "client" | "tokens" | "verifier" | "discovery" | "grant",
		expected?: McpOAuthState,
	): Promise<void> {
		await this.update((value) => {
			if (expected && !sameGrant(value, expected)) return undefined;
			const rejectedRegistration = expected && kind === "client";
			if (rejectedRegistration && (value.tokens || value.codeVerifier !== expected.codeVerifier)) return undefined;
			const next = { ...value };
			if (kind === "all" || kind === "grant" || kind === "client") {
				delete next.clientInformation;
				delete next.clientDiscovery;
			}
			if (kind === "all" || kind === "grant" || kind === "tokens") {
				delete next.tokens;
				// A rejected refresh can proceed to a browser step for this generation. Sign-out clears it.
				if (!expected || kind === "all") delete next.grantId;
				delete next.tokenDiscovery;
				delete next.tokensExpireAt;
			}
			if (kind === "all" || kind === "verifier" || rejectedRegistration) {
				delete next.codeVerifier;
				delete next.pendingDiscovery;
				delete next.pendingClientInformation;
			}
			if (kind === "all" || kind === "grant" || kind === "discovery") delete next.discovery;
			if (kind === "all" || rejectedRegistration) delete next.oauthState;
			return next;
		});
	}

	async saveDiscoveryState(discovery: OAuthDiscoveryState): Promise<void> {
		await this.update((value) => ({ ...value, discovery }));
	}

	async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
		return (await this.load()).discovery;
	}

	private async load(): Promise<McpOAuthState> {
		await this.writes;
		return this.own(await this.store.load());
	}

	private async update(update: (state: McpOAuthState) => McpOAuthState | undefined): Promise<void> {
		const write = this.writes.then(() => updateOAuthState(this.store, (state) => update(this.own(state))));
		// Reject this caller on failure, but let the next operation read the last committed state.
		this.writes = write.catch(() => undefined);
		await write;
	}

	/** Stored state for another server URL is ignored so credentials never leak across servers. */
	private own(state: McpOAuthState | undefined): McpOAuthState {
		return state?.serverUrl === this.serverUrl ? state : { serverUrl: this.serverUrl };
	}
}
