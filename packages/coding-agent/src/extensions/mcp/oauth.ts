/**
 * OAuth sign-in and credential storage for remote MCP servers.
 *
 * Connections never start a browser flow on their own. They send the stored access token and, after
 * a 401, try the stored refresh token. When that is not possible they fail with
 * `McpOAuthAuthorizationRequiredError`. The user signs in through `/mcp` or `pignull mcp login` with
 * a pre-registered or dynamically registered client and a loopback callback or pasted redirect URL.
 *
 * Credentials live in `<agent-dir>/mcp-auth.json`, keyed by server name and URL.
 */

import { createHash, randomUUID } from "node:crypto";
import fs, { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
	completeMcpSignIn,
	createMcpAuthProvider as createAuthProvider,
	listenForLoopbackSignIn,
	type McpAuthProvider,
	type McpOAuthServerStore,
	type McpOAuthSettings,
	type McpOAuthState,
	McpRefreshLockBusyError,
	type OAuthCallbackPage,
	type OAuthChallenge,
	startMcpSignIn,
	waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import lockfile from "proper-lockfile";
import { APP_NAME, getAgentDir } from "../../config.ts";
import { type AuthStorageBackend, FileAuthStorageBackend } from "../../core/auth-storage.ts";

/** A refresh lock that its holder stopped renewing (the process was killed) is taken over after this. */
const REFRESH_LOCK_STALE_MS = 20_000;
/** How long to wait for another process's refresh: longer than a stale lock lives. */
const REFRESH_LOCK_WAIT_MS = 25_000;
const REFRESH_LOCK_RETRY_MS = 100;

type StoredStates = Record<string, McpOAuthState & { versioned?: string }>;

function parseStates(content: string | undefined): StoredStates {
	if (content === undefined) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		throw new Error("Cannot read mcp-auth.json. Check for an interrupted migration before signing in again.");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Invalid mcp-auth.json: expected an object");
	}
	return parsed as StoredStates;
}

function serializeStates(states: StoredStates): string {
	return `${JSON.stringify(states, null, 2)}\n`;
}

function syncDirectory(path: string): void {
	if (process.platform === "win32") return;
	const fd = fs.openSync(dirname(path), "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function writeVerified(path: string, value: string): void {
	fs.writeFileSync(path, value, { flag: "wx", mode: 0o600, flush: true });
	if (fs.readFileSync(path, "utf8") !== value) throw new Error("MCP credential file verification failed");
}

/** All replacements run under the same resolved file lock used by older clients. */
function fileBackend(path: string): Pick<AuthStorageBackend, "withLock"> {
	const backend = new FileAuthStorageBackend(path);
	return {
		withLock: (fn) => {
			if (!fs.existsSync(path) && fs.existsSync(`${path}.recovery`)) {
				throw new Error("Missing mcp-auth.json. Check the recovery copy before signing in again.");
			}
			return backend.withLock((current) => {
				if (current === undefined) throw new Error("Missing mcp-auth.json");
				const target = fs.realpathSync(path);
				const recovery = `${target}.recovery`;
				const pending = `${target}.pending`;
				// Parsing the live store must succeed before removing leftovers from a previous interruption.
				const { result, next } = fn(current);
				if (fs.existsSync(pending)) fs.unlinkSync(pending);
				if (fs.existsSync(recovery)) fs.unlinkSync(recovery);
				if (next !== undefined) {
					writeVerified(recovery, current);
					writeVerified(pending, next);
					syncDirectory(target);
					fs.renameSync(pending, target);
					syncDirectory(target);
					if (fs.readFileSync(target, "utf8") !== next) throw new Error("Cannot verify replaced MCP credentials");
					fs.unlinkSync(recovery);
				}
				return { result };
			});
		},
	};
}

/** Old binaries look up both unversioned keys and cannot enforce grant bindings. */
function storeKeys(name: string, serverUrl: string) {
	const url = new URL(serverUrl).href;
	const named = `${mcpNamespace(name)}|${url}`;
	return { key: `v2|${named}`, named, url };
}

/** A legacy access token can finish its lifetime. Never infer ownership of refresh or client secrets. */
function migrateAccess(state: McpOAuthState, url: string): McpOAuthState {
	if (state.serverUrl !== url || !state.tokens) return { serverUrl: url };
	const { access_token, token_type, scope } = state.tokens;
	return { serverUrl: url, tokens: { access_token, token_type, scope }, tokensExpireAt: state.tokensExpireAt };
}

type StoreKeys = ReturnType<typeof storeKeys>;

// Older clients may spread unknown fields into their writes. Only an untouched, empty marker counts.
function marker(state: StoredStates[string] | undefined, url: string): string | undefined {
	if (state?.serverUrl !== url || Object.keys(state).length !== 2) return undefined;
	return typeof state.versioned === "string" && state.versioned ? state.versioned : undefined;
}

function readState(states: StoredStates, { key, named, url }: StoreKeys): McpOAuthState | undefined {
	const nameMarker = marker(states[named], url);
	const urlMarker = marker(states[url], url);
	if (nameMarker && nameMarker === urlMarker) return states[key];
	// A rollback login replaces the legacy entry. Deleting it means sign-out.
	const legacy = (!nameMarker && states[named]) || (!urlMarker && states[url]);
	return legacy ? migrateAccess(legacy, url) : undefined;
}

function saveState(states: StoredStates, { key, named, url }: StoreKeys, state: McpOAuthState): void {
	// URL-only clients cannot distinguish names. Rotate the shared marker when they change accounts.
	const versioned = marker(states[url], url) ?? randomUUID();
	states[url] = { serverUrl: url, versioned };
	states[named] = { serverUrl: url, versioned };
	states[key] = state;
}

function removeState(states: StoredStates, { key, named, url }: StoreKeys): void {
	delete states[key];
	delete states[named];
	if (!marker(states[url], url) || !Object.keys(states).some((k) => k.startsWith("v2|") && k.endsWith(`|${url}`))) {
		delete states[url];
	}
}

/** Per-server OAuth state (client registration, tokens, pending PKCE verifier) in `mcp-auth.json`. */
export class McpOAuthCredentialStore {
	private readonly backend: Pick<AuthStorageBackend, "withLock">;
	/** Directory for the refresh lock files. Without one, refreshes are only serialized in this process. */
	private readonly lockDir: string | undefined;

	constructor(backend?: AuthStorageBackend, lockDir?: string) {
		this.backend = backend ?? fileBackend(join(getAgentDir(), "mcp-auth.json"));
		this.lockDir = backend ? lockDir : getAgentDir();
	}

	forServer(name: string, serverUrl: string): McpOAuthServerStore {
		const keys = storeKeys(name, serverUrl);
		const update: NonNullable<McpOAuthServerStore["update"]> = (mutate) =>
			this.backend.withLock((current) => {
				const states = parseStates(current);
				const next = mutate(readState(states, keys));
				if (!next) return { result: undefined };
				saveState(states, keys, next);
				return { result: undefined, next: serializeStates(states) };
			});
		return {
			load: () =>
				this.backend.withLock((current) => {
					const states = parseStates(current);
					const result = readState(states, keys);
					if (result === states[keys.key]) return { result };
					if (result) saveState(states, keys, result);
					else removeState(states, keys);
					return { result, next: serializeStates(states) };
				}),
			save: (state) => update(() => state),
			update,
			withRefreshLock: (fn) => this.withRefreshLock(keys.key, fn),
		};
	}

	/**
	 * A lock file per server. When the process exits, proper-lockfile removes the locks it holds; when
	 * it is killed, the lock goes stale because it is no longer renewed, and the next process takes it over.
	 * Throws `McpRefreshLockBusyError` when another process holds the lock for the whole wait.
	 */
	private async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		if (!this.lockDir) return fn();
		mkdirSync(this.lockDir, { recursive: true, mode: 0o700 });
		const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
		const release = await lockfile
			.lock(join(this.lockDir, `mcp-auth-refresh-${hash}`), {
				realpath: false,
				stale: REFRESH_LOCK_STALE_MS,
				retries: {
					retries: REFRESH_LOCK_WAIT_MS / REFRESH_LOCK_RETRY_MS,
					factor: 1,
					minTimeout: REFRESH_LOCK_RETRY_MS,
					maxTimeout: REFRESH_LOCK_RETRY_MS,
				},
				// The default throws from a timer. A lost lock at worst lets two refreshes overlap.
				onCompromised: () => {},
			})
			.catch((error: unknown) => {
				// proper-lockfile reports a lock held by another process as `ELOCKED`.
				if (error instanceof Error && "code" in error && error.code === "ELOCKED")
					throw new McpRefreshLockBusyError();
				throw error;
			});
		try {
			return await fn();
		} finally {
			await release().catch(() => undefined);
		}
	}

	/** The stored tokens of a server, for noticing sign-ins done by another process. Does not take over legacy state. */
	tokens(name: string, serverUrl: string): McpOAuthState["tokens"] {
		const keys = storeKeys(name, serverUrl);
		return this.backend.withLock((current) => ({ result: readState(parseStates(current), keys)?.tokens }));
	}

	/** Returns whether credentials were stored for the server. Removes legacy state the server would take over. */
	remove(name: string, serverUrl: string): boolean {
		const keys = storeKeys(name, serverUrl);
		return this.backend.withLock((current) => {
			const states = parseStates(current);
			const stored = readState(states, keys) !== undefined;
			if (!stored && !states[keys.key]) return { result: false };
			removeState(states, keys);
			return { result: stored, next: serializeStates(states) };
		});
	}
}

export function createMcpAuthProvider(options: {
	serverUrl: string;
	store: McpOAuthServerStore;
	settings: () => McpOAuthSettings;
	onChallenge: (challenge: OAuthChallenge) => void;
}): McpAuthProvider {
	return createAuthProvider({ ...options, clientName: APP_NAME });
}

export interface McpSignInPrompt {
	/** Show the authorization URL to the user and open it in a browser. */
	showAuthorizationUrl(url: URL): void;
	/**
	 * Ask for the redirect URL from the browser address bar, for when the browser cannot reach the
	 * loopback callback (for example over SSH). Aborted once the callback arrives or the sign-in is
	 * cancelled. Resolves to `undefined` or an empty string when the user cancels.
	 */
	promptForRedirectUrl(signal: AbortSignal): Promise<string | undefined>;
}

function renderCallbackPage(page: OAuthCallbackPage): string {
	return page.ok
		? oauthSuccessHtml("Signed in to the MCP server. You may now close this page.")
		: oauthErrorHtml(page.message, page.details);
}

/**
 * Sign in to an MCP server. Uses the stored refresh token when possible; otherwise runs the browser
 * authorization code flow against a loopback callback or a pasted redirect URL. Tokens are saved to
 * `store`. Aborting `signal` stops the sign-in at any step with `McpSignInCancelledError`; requests to
 * the authorization server are also time-limited.
 */
export async function signInMcpServer(options: {
	serverUrl: string;
	store: McpOAuthServerStore;
	settings: McpOAuthSettings;
	challenge?: OAuthChallenge;
	prompt: McpSignInPrompt;
	signal?: AbortSignal;
}): Promise<void> {
	const { serverUrl, store, settings, challenge, prompt, signal } = options;
	if (settings.clientRegistration === "cimd") {
		throw new Error('No Client ID Metadata Document is configured. Use oauth.clientRegistration "auto" or "dcr".');
	}
	const { callback, redirectUrl } = await listenForLoopbackSignIn({
		serverUrl,
		store,
		settings,
		renderPage: renderCallbackPage,
	});
	try {
		const signIn = { serverUrl, store, settings, redirectUrl, challenge, signal, clientName: APP_NAME };
		const authorization = await startMcpSignIn(signIn);
		if (authorization.kind === "authorized") return;
		prompt.showAuthorizationUrl(new URL(authorization.authorizationUrl));
		const response = await waitForLoopbackSignIn({
			callback,
			authorization,
			promptForRedirectUrl: (promptSignal) => prompt.promptForRedirectUrl(promptSignal),
			signal,
		});
		await completeMcpSignIn({ ...signIn, authorization, response });
	} finally {
		await callback.close();
	}
}
