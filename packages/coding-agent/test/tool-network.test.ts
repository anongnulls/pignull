import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { describe, expect, it } from "vitest";
import { formatToolNetworkSummary, ToolNetworkObserver } from "../src/core/tool-network.ts";

describe("tool HTTP destinations", () => {
	it("keeps overlapping tools separate, including late replies and failed attempts", async () => {
		const first = new ToolNetworkObserver();
		const second = new ToolNetworkObserver(true);
		const request = { origin: "https://first.example/private?query=hidden" };
		const other = { origin: "https://second.example:8443/path" };
		const start = channel("undici:request:create");
		const headers = channel("undici:request:headers");
		const background = { origin: "https://unrelated.example" };
		start.publish({ request: background });
		await Promise.all([
			first.run(async () => {
				await Promise.resolve();
				start.publish({ request });
			}),
			second.run(async () => {
				await Promise.resolve();
				start.publish({ request: other });
				headers.publish({ request: background });
			}),
		]);
		second.run(() => headers.publish({ request }));
		const result = first.finish();
		expect(result).toEqual({ responded: ["first.example"], attempted: [], unknown: false });
		expect(formatToolNetworkSummary(result!)).toBe("HTTP replies from first.example");
		const missing = second.finish();
		headers.publish({ request: other });
		expect(missing).toEqual({ responded: [], attempted: ["second.example"], unknown: true });
		expect(formatToolNetworkSummary(missing!)).toContain("other destinations unknown");
	});

	it("observes fetch and HTTP replies without retaining arguments or URLs", async () => {
		const server = createServer((_req, res) => res.writeHead(204).end());
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing test listener");
			const endpoint = `http://127.0.0.1:${address.port}/private?query=hidden`;
			for (const send of [
				() => fetch(endpoint),
				() =>
					new Promise<void>((resolve, reject) => {
						get(endpoint, (res) => res.resume().once("end", resolve)).once("error", reject);
					}),
			]) {
				const observer = new ToolNetworkObserver();
				await observer.run(async () => send());
				expect(observer.finish()).toEqual({ responded: ["127.0.0.1"], attempted: [], unknown: false });
			}
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});
});
