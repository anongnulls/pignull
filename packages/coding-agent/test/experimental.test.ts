import { afterEach, describe, expect, it } from "vitest";
import { areExperimentalFeaturesEnabled } from "../src/core/experimental.ts";

describe("areExperimentalFeaturesEnabled", () => {
	const originalExperimental = process.env.PIGNULL_EXPERIMENTAL;

	afterEach(() => {
		if (originalExperimental === undefined) {
			delete process.env.PIGNULL_EXPERIMENTAL;
		} else {
			process.env.PIGNULL_EXPERIMENTAL = originalExperimental;
		}
	});

	it("returns false when PIGNULL_EXPERIMENTAL is unset", () => {
		delete process.env.PIGNULL_EXPERIMENTAL;

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns false when PIGNULL_EXPERIMENTAL is empty", () => {
		process.env.PIGNULL_EXPERIMENTAL = "";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns true when PIGNULL_EXPERIMENTAL is set to 1", () => {
		process.env.PIGNULL_EXPERIMENTAL = "1";

		expect(areExperimentalFeaturesEnabled()).toBe(true);
	});

	it("returns false when PIGNULL_EXPERIMENTAL is set to 0", () => {
		process.env.PIGNULL_EXPERIMENTAL = "0";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns false when PIGNULL_EXPERIMENTAL is set to a non-1 value", () => {
		process.env.PIGNULL_EXPERIMENTAL = "true";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});
});
