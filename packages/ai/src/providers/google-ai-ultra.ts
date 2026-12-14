import { googleInteractionsApi } from "../api/google-interactions.lazy.ts";
import { lazyOAuth } from "../auth/helpers.ts";
import type { GoogleAiUltraClient } from "../auth/oauth/google-ai-ultra.ts";
import { loadGoogleAiUltraOAuth } from "../auth/oauth/load.ts";
import { createProvider, type Provider } from "../models.ts";
import { GOOGLE_AI_ULTRA_MODELS } from "./google-ai-ultra.models.ts";

export type { GoogleAiUltraClient };

/**
 * Google AI Ultra plan provider, signing in with the app's own Google client. Not part of `builtinProviders()`:
 * Google approves each app's client separately, so an app must register its own and add this provider itself.
 */
export function googleAiUltraProvider(client: GoogleAiUltraClient): Provider<"google-interactions"> {
	return createProvider({
		id: "google-ai-ultra",
		name: "Google AI Ultra plan",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		auth: {
			oauth: lazyOAuth({
				name: "Google AI Ultra plan",
				isSubscription: true,
				loginLabel: "Sign in with Google (AI Ultra)",
				signedInLabel: "Google AI Ultra plan connected",
				load: () => loadGoogleAiUltraOAuth(client),
			}),
		},
		models: Object.values(GOOGLE_AI_ULTRA_MODELS),
		api: googleInteractionsApi(),
	});
}

/** The command-line apps require their own approved Desktop app client only for sign-in and renewal. */
export function googleAiUltraProviderFromEnv(): Provider<"google-interactions"> {
	function readClient(): GoogleAiUltraClient {
		const clientId = process.env.PIGNULL_GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
		const clientSecret = process.env.PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
		if (!clientId || !clientSecret) {
			throw new Error(
				"Google AI Ultra requires an approved Google Desktop app client. Set PIGNULL_GOOGLE_AI_ULTRA_CLIENT_ID and PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET.",
			);
		}
		return { clientId, clientSecret };
	}

	return googleAiUltraProvider({
		get clientId() {
			return readClient().clientId;
		},
		get clientSecret() {
			return readClient().clientSecret;
		},
	});
}
