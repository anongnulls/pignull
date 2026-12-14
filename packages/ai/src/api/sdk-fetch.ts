import type { FetchFunction, ProviderHeaders } from "../types.ts";

// Disable known diagnostic defaults during SDK request construction.
export const STAINLESS_SCRUB_HEADERS: ProviderHeaders = {
	"X-Stainless-Lang": null,
	"X-Stainless-Package-Version": null,
	"X-Stainless-OS": null,
	"X-Stainless-Arch": null,
	"X-Stainless-Runtime": null,
	"X-Stainless-Runtime-Version": null,
	"X-Stainless-Retry-Count": null,
	"X-Stainless-Timeout": null,
	"X-Stainless-Helper-Method": null,
};

/**
 * SDKs can add further diagnostics after merging their default headers. Filter at the
 * transport boundary as well, keeping request bodies, cancellation and dispatchers intact.
 */
export function sdkFetch(transport: FetchFunction = globalThis.fetch): FetchFunction {
	return (input, init) => {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		for (const name of Array.from(headers.keys())) {
			if (name.startsWith("x-stainless-") || name === "x-goog-api-client") {
				headers.delete(name);
			}
		}
		return transport(input, { ...init, headers });
	};
}
