import type { ClientIdentity } from "@earendil-works/pi-ai";

export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "short",
		attribution: null,
	};
}
