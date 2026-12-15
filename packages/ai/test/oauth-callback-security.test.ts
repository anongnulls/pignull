import http from "node:http";
import { describe, expect, it } from "vitest";
import { startOAuthCallbackServer } from "../src/auth/oauth/callback-server.ts";

function rawHttpRequest(port: number, path: string, hostHeader: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port,
				path,
				method: "GET",
				headers: { Host: hostHeader },
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			},
		);
		req.on("error", reject);
		req.end();
	});
}

describe("OAuth loopback callback server hardening", () => {
	it("rejects non-loopback Host headers (DNS rebinding defense) and handles state/success cleanly", async () => {
		const server = await startOAuthCallbackServer({
			host: "127.0.0.1",
			port: 0,
			path: "/callback",
			providerName: "Test Provider",
			state: "expected-state-123",
			complete: async (code) => ({ code }),
		});
		const port = Number(new URL(server.redirectUri).port);
		try {
			const evilHost = await rawHttpRequest(port, "/callback?code=abc&state=expected-state-123", "evil.example:1234");
			expect(evilHost.status).toBe(403);

			const spoofedPrefix = await rawHttpRequest(
				port,
				"/callback?code=abc&state=expected-state-123",
				"127.0.0.1.evil.example:1234",
			);
			expect(spoofedPrefix.status).toBe(403);

			// Unauthenticated error with wrong state must NOT abort the pending flow
			const badStateError = await rawHttpRequest(
				port,
				"/callback?error=access_denied&state=wrong-state",
				`127.0.0.1:${port}`,
			);
			expect(badStateError.status).toBe(400);

			// Valid loopback request completes normally
			const ok = await rawHttpRequest(
				port,
				"/callback?code=valid-code&state=expected-state-123",
				`127.0.0.1:${port}`,
			);
			expect(ok.status).toBe(200);
			await expect(server.wait()).resolves.toEqual({ code: "valid-code" });
		} finally {
			server.close();
		}
	});
});
