import { afterEach, describe, expect, it } from "vitest";
import { findEnvKeys, getEnvApiKey } from "../src/env-api-keys.ts";

const originalAllowAmbientAuth = process.env.PIGNULL_ALLOW_AMBIENT_AUTH;
const originalCopilotGitHubToken = process.env.COPILOT_GITHUB_TOKEN;
const originalGhToken = process.env.GH_TOKEN;
const originalGitHubToken = process.env.GITHUB_TOKEN;
const originalZaiCodingCnApiKey = process.env.ZAI_CODING_CN_API_KEY;
const originalAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;

afterEach(() => {
	if (originalAllowAmbientAuth === undefined) {
		delete process.env.PIGNULL_ALLOW_AMBIENT_AUTH;
	} else {
		process.env.PIGNULL_ALLOW_AMBIENT_AUTH = originalAllowAmbientAuth;
	}

	if (originalCopilotGitHubToken === undefined) {
		delete process.env.COPILOT_GITHUB_TOKEN;
	} else {
		process.env.COPILOT_GITHUB_TOKEN = originalCopilotGitHubToken;
	}

	if (originalGhToken === undefined) {
		delete process.env.GH_TOKEN;
	} else {
		process.env.GH_TOKEN = originalGhToken;
	}

	if (originalGitHubToken === undefined) {
		delete process.env.GITHUB_TOKEN;
	} else {
		process.env.GITHUB_TOKEN = originalGitHubToken;
	}

	if (originalZaiCodingCnApiKey === undefined) {
		delete process.env.ZAI_CODING_CN_API_KEY;
	} else {
		process.env.ZAI_CODING_CN_API_KEY = originalZaiCodingCnApiKey;
	}

	if (originalAnthropicAuthToken === undefined) {
		delete process.env.ANTHROPIC_AUTH_TOKEN;
	} else {
		process.env.ANTHROPIC_AUTH_TOKEN = originalAnthropicAuthToken;
	}

	if (originalAnthropicApiKey === undefined) {
		delete process.env.ANTHROPIC_API_KEY;
	} else {
		process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
	}
});

describe("environment API keys", () => {
	it("ignores ambient host env keys by default unless PIGNULL_ALLOW_AMBIENT_AUTH is truthy", () => {
		delete process.env.PIGNULL_ALLOW_AMBIENT_AUTH;
		process.env.COPILOT_GITHUB_TOKEN = "copilot-token";
		process.env.ANTHROPIC_API_KEY = "api-key";
		process.env.ZAI_CODING_CN_API_KEY = "zai-coding-cn-token";

		expect(findEnvKeys("github-copilot")).toBeUndefined();
		expect(getEnvApiKey("github-copilot")).toBeUndefined();
		expect(findEnvKeys("anthropic")).toBeUndefined();
		expect(getEnvApiKey("anthropic")).toBeUndefined();
		expect(getEnvApiKey("zai-coding-cn")).toBeUndefined();
	});

	it("does not treat generic GitHub tokens as GitHub Copilot credentials", () => {
		process.env.PIGNULL_ALLOW_AMBIENT_AUTH = "1";
		delete process.env.COPILOT_GITHUB_TOKEN;
		process.env.GH_TOKEN = "gh-token";
		process.env.GITHUB_TOKEN = "github-token";

		expect(findEnvKeys("github-copilot")).toBeUndefined();
		expect(getEnvApiKey("github-copilot")).toBeUndefined();
	});

	it("resolves GitHub Copilot credentials from COPILOT_GITHUB_TOKEN when ambient auth is enabled", () => {
		process.env.PIGNULL_ALLOW_AMBIENT_AUTH = "1";
		process.env.COPILOT_GITHUB_TOKEN = "copilot-token";
		process.env.GH_TOKEN = "gh-token";
		process.env.GITHUB_TOKEN = "github-token";

		expect(findEnvKeys("github-copilot")).toEqual(["COPILOT_GITHUB_TOKEN"]);
		expect(getEnvApiKey("github-copilot")).toBe("copilot-token");
	});

	it("resolves ZAI China Coding Plan credentials from ZAI_CODING_CN_API_KEY when ambient auth is enabled", () => {
		process.env.PIGNULL_ALLOW_AMBIENT_AUTH = "true";
		process.env.ZAI_CODING_CN_API_KEY = "zai-coding-cn-token";

		expect(findEnvKeys("zai-coding-cn")).toEqual(["ZAI_CODING_CN_API_KEY"]);
		expect(getEnvApiKey("zai-coding-cn")).toBe("zai-coding-cn-token");
	});

	it("reports direct API credentials only when ambient auth is enabled", () => {
		process.env.PIGNULL_ALLOW_AMBIENT_AUTH = "yes";
		process.env.ANTHROPIC_AUTH_TOKEN = "auth-token";
		process.env.ANTHROPIC_API_KEY = "api-key";

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]);
		expect(getEnvApiKey("anthropic")).toBe("api-key");
	});

	it("does not return ANTHROPIC_AUTH_TOKEN as an API key", () => {
		process.env.PIGNULL_ALLOW_AMBIENT_AUTH = "on";
		process.env.ANTHROPIC_AUTH_TOKEN = "auth-token";
		delete process.env.ANTHROPIC_API_KEY;

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
		expect(getEnvApiKey("anthropic")).toBeUndefined();
	});

	it("ignores subscription variables and misfiled CLI credentials", () => {
		const env = {
			PIGNULL_ALLOW_AMBIENT_AUTH: "1",
			ANTHROPIC_OAUTH_TOKEN: "synthetic",
			ANTHROPIC_API_KEY: "sk-ant-oat-test",
			ANTHROPIC_AUTH_TOKEN: "sk-ant-oat-test",
		};
		expect(findEnvKeys("anthropic", env)).toBeUndefined();
		expect(getEnvApiKey("anthropic", env)).toBeUndefined();
	});

	it("falls back to ANTHROPIC_API_KEY for API key lookup when ambient auth is enabled", () => {
		process.env.PIGNULL_ALLOW_AMBIENT_AUTH = "1";
		delete process.env.ANTHROPIC_AUTH_TOKEN;
		process.env.ANTHROPIC_API_KEY = "api-key";

		expect(getEnvApiKey("anthropic")).toBe("api-key");
	});
});
