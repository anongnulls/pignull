import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";

/** In-process HTTP observations. A response can also come from a proxy or a test transport. */
export interface ToolNetworkSummary {
	/** Hostnames for which the HTTP client received response headers. */
	responded: string[];
	/** Requests started without an observed response by the end of the call. */
	attempted: string[];
	/** Child processes, workers and services can make further requests outside this observer. */
	unknown: boolean;
}

const active = new AsyncLocalStorage<ToolNetworkObserver>();
// The callback for a pooled socket can run in a different async context than the original request.
const requests = new WeakMap<object, { owner: ToolNetworkObserver; host: string }>();

function begin(message: unknown): void {
	const owner = active.getStore();
	if (!owner) return;
	const request = (message as { request?: { origin?: string; host?: string } })?.request;
	if (!request || typeof request !== "object") return;
	try {
		const url = request.origin ? new URL(request.origin) : new URL(`http://${request.host ?? ""}`);
		const host = url.hostname;
		if (!host || !["http:", "https:"].includes(url.protocol)) return;
		requests.set(request, { owner, host });
		owner.record(host, false);
	} catch {
		owner.unknown = true;
	}
}

function response(message: unknown): void {
	const request = (message as { request?: object })?.request;
	if (!request) return;
	const observed = requests.get(request);
	if (!observed) return;
	observed.owner.record(observed.host, true);
	requests.delete(request);
}

subscribe("undici:request:create", begin);
subscribe("undici:request:headers", response);
subscribe("http.client.request.start", begin);
subscribe("http.client.response.finish", response);
subscribe("child_process", () => {
	const owner = active.getStore();
	if (owner) owner.unknown = true;
});

export class ToolNetworkObserver {
	private readonly attempted = new Set<string>();
	private readonly responded = new Set<string>();
	private finished = false;

	unknown: boolean;

	constructor(unknown = false) {
		this.unknown = unknown;
	}

	run<T>(execute: () => T): T {
		return active.run(this, execute);
	}

	record(host: string, received: boolean): void {
		if (this.finished) return;
		if (this.attempted.size >= 64 && !this.attempted.has(host)) {
			this.unknown = true;
			return;
		}
		this.attempted.add(host);
		if (received) this.responded.add(host);
	}

	finish(): ToolNetworkSummary | undefined {
		this.finished = true;
		if (!this.attempted.size && !this.unknown) return undefined;
		return {
			responded: [...this.responded].sort(),
			attempted: [...this.attempted].filter((host) => !this.responded.has(host)).sort(),
			unknown: this.unknown,
		};
	}
}

export function formatToolNetworkSummary(summary: ToolNetworkSummary): string {
	const parts: string[] = [];
	if (summary.responded.length) parts.push(`HTTP replies from ${summary.responded.join(", ")}`);
	if (summary.attempted.length) parts.push(`HTTP attempts without a reply to ${summary.attempted.join(", ")}`);
	if (summary.unknown) parts.push("other destinations unknown");
	return parts.join(" · ");
}
