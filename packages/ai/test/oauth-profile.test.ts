import { afterEach, expect, it, vi } from "vitest";
import { resolveApiKey } from "./oauth.ts";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), readFileSync: read }));

afterEach(() => {
	vi.unstubAllEnvs();
	read.mockReset();
});

it("does not consult ambient profiles or resolve a relative test profile", async () => {
	for (const home of [undefined, "", "relative"]) {
		vi.stubEnv("PIGNULL_TEST_HOME", home);
		expect(await resolveApiKey("example")).toBeUndefined();
	}
	expect(read).not.toHaveBeenCalled();
});

it("resolves only the selected test profile", async () => {
	vi.stubEnv("PIGNULL_TEST_HOME", "/fixtures/provider");
	read.mockReturnValue(JSON.stringify({ example: { type: "api_key", key: "synthetic" } }));
	expect(await resolveApiKey("example")).toBe("synthetic");
	expect(read).toHaveBeenCalledWith(expect.stringMatching(/fixtures[\\/]provider[\\/]auth\.json$/), "utf8");
});
