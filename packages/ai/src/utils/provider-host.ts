/** Infer provider capabilities only from the HTTP endpoint, never from paths or query strings. */
export function providerHostname(baseUrl: string): string {
	try {
		const url = new URL(baseUrl);
		if (url.protocol !== "https:" && url.protocol !== "http:") return "";
		return url.hostname.replace(/\.$/, "");
	} catch {
		return "";
	}
}

/** For providers with regional or product-specific subdomains. */
export function isProviderDomain(hostname: string, domain: string): boolean {
	return hostname === domain || hostname.endsWith(`.${domain}`);
}
