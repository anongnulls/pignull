/**
 * Optional credentials for integration tests. No default application profile.
 * The fixture is read-only. Refreshed credentials stay in this process.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { OAuthCredential } from "../src/auth/types.ts";
import { builtinProviders } from "../src/providers/all.ts";

type AuthCredential = { type: "api_key"; key: string } | OAuthCredential;
const refreshed = new Map<string, Map<string, OAuthCredential>>();

export async function resolveApiKey(provider: string): Promise<string | undefined> {
	const profile = process.env.PIGNULL_TEST_HOME;
	if (!profile || !isAbsolute(profile)) return undefined;

	let entry: AuthCredential | undefined;
	try {
		const storage = JSON.parse(readFileSync(join(profile, "auth.json"), "utf8"));
		if (Object.hasOwn(storage, provider)) entry = storage[provider];
	} catch {
		return undefined;
	}

	if (entry?.type === "api_key") return entry.key;
	if (entry?.type !== "oauth") return undefined;
	const oauth = builtinProviders().find((candidate) => candidate.id === provider)?.auth.oauth;
	if (!oauth) return undefined;
	const cache = refreshed.get(profile) ?? new Map<string, OAuthCredential>();
	let credential = cache.get(provider) ?? entry;
	try {
		if (Date.now() >= credential.expires) {
			credential = await oauth.refresh(credential, new AbortController().signal);
			cache.set(provider, credential);
			refreshed.set(profile, cache);
		}
		return (await oauth.toAuth(credential)).apiKey;
	} catch {
		return undefined;
	}
}
