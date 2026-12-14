import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import radiusCatalogDefinition from "../catalog/providers/radius.ts";
import { fetchRadiusCatalog } from "../catalog/sources/index.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels } from "../src/models.ts";
import { InMemoryModelsStore } from "../src/models-store.ts";
import { radiusProvider } from "../src/providers/radius.ts";
import {
	getRadiusAllModelsFromConfig,
	getRadiusCredentialConfig,
	getRadiusModelsFromConfig,
	type RadiusGatewayConfig,
} from "../src/providers/radius-config.ts";

function radiusConfig(): RadiusGatewayConfig {
	return {
		baseUrl: "https://radius.example/v1",
		models: [
			{
				id: "balanced",
				name: "Fresh Balanced",
				reasoning: true,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
				contextWindow: 424242,
				maxTokens: 32000,
			},
			{
				id: "organization-only",
				name: "Organization Only",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 16000,
			},
		],
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Radius provider catalogs", () => {
	it("ships a static public catalog for the default gateway", () => {
		const provider = radiusProvider();
		expect(provider.getModels().length).toBeGreaterThan(0);
		expect(provider.getModels()).toContainEqual(
			expect.objectContaining({ id: "deepseek-v4.1-flash", provider: "radius", api: "pi-messages" }),
		);
	});

	it("does not apply the public Radius catalog to custom gateways", () => {
		const provider = radiusProvider({ id: "radius-dev", gateway: "http://localhost:8788" });
		expect(provider.getModels()).toEqual([]);
	});

	it("fails closed when refreshing from the Radius cloud gateway without network calls", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch");
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("radius", async () => ({ type: "api_key", key: "radius-key" }));
		const models = createModels({ credentials });
		models.setProvider(radiusProvider());

		const result = await models.refresh({ providers: ["radius"] });

		expect(result.errors.get("radius")?.message).toContain("permanently disabled in pignull");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("exposes classifier models from cached config without listing them in getModels()", async () => {
		const config: RadiusGatewayConfig = {
			...radiusConfig(),
			decision: [
				{
					id: "jev-latest",
					name: "TypeSafe: Jev Latest",
					input: ["text"],
					cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 262144,
				},
			],
		};
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url === "https://radius.example/v1/decision") {
				return new Response(
					JSON.stringify({
						answers: { approved: { type: "bool", probability: 0.91 } },
						usage: {
							input: 50,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 51,
							cost: { input: 0.00001, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.00001 },
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`Unexpected fetch: ${url}`);
		});

		const store = new InMemoryModelsStore();
		await store.write("radius", {
			models: getRadiusAllModelsFromConfig("radius", config),
			checkedAt: Date.now(),
		});
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("radius", async () => ({ type: "api_key", key: "radius-key" }));
		const models = createModels({ credentials, modelsStore: store });
		models.setProvider(radiusProvider());

		await models.refresh({ providers: ["radius"], allowNetwork: false });

		expect(models.getModels("radius").map((model) => model.id)).toEqual(["balanced", "organization-only"]);
		const classifier = models.getModelOfType("classifier", "radius", "jev-latest");
		expect(classifier).toMatchObject({
			type: "classifier",
			api: "pi-decision",
			provider: "radius",
			baseUrl: "https://radius.example/v1",
			contextWindow: 262144,
		});

		const classified = await models.classify(classifier!, {
			state: { ok: true },
			questions: {
				approved: { type: "bool", instructions: "Approved?", criteria: { true: "yes", false: "no" } },
			},
		});
		expect(classified.stopReason).toBe("stop");
		expect(classified.answers.approved).toEqual({ type: "bool", probability: 0.91 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("exposes image models from cached config without listing them in getModels()", async () => {
		const config: RadiusGatewayConfig = {
			...radiusConfig(),
			images: [
				{
					id: "nano-banana",
					name: "Nano Banana",
					input: ["text", "image"],
					output: ["image", "text"],
					cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 },
				},
			],
		};
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url === "https://radius.example/v1/image") {
				return new Response(
					JSON.stringify({
						output: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
						usage: {
							input: 12,
							output: 1290,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 1302,
							cost: {
								input: 0.000004,
								output: 0.003225,
								cacheRead: 0,
								cacheWrite: 0,
								total: 0.003229,
								totalFromProvider: true,
							},
						},
						responseId: "gen-img-radius-1",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`Unexpected fetch: ${url}`);
		});

		const store = new InMemoryModelsStore();
		await store.write("radius", {
			models: getRadiusAllModelsFromConfig("radius", config),
			checkedAt: Date.now(),
		});
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("radius", async () => ({ type: "api_key", key: "radius-key" }));
		const models = createModels({ credentials, modelsStore: store });
		models.setProvider(radiusProvider());

		await models.refresh({ providers: ["radius"], allowNetwork: false });

		expect(models.getModels("radius").map((model) => model.id)).toEqual(["balanced", "organization-only"]);
		const imageModel = models.getModelOfType("image", "radius", "nano-banana");
		expect(imageModel).toMatchObject({
			type: "image",
			api: "pi-image",
			provider: "radius",
			baseUrl: "https://radius.example/v1",
			input: ["text", "image"],
			output: ["image", "text"],
		});

		const generated = await models.generateImages(imageModel!, {
			input: [{ type: "text", text: "A fox" }],
		});
		expect(generated.stopReason).toBe("stop");
		expect(generated.output).toEqual([{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }]);
		expect(generated.responseId).toBe("gen-img-radius-1");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("skips image models whose output omits image and filters unknown modalities", () => {
		const sanitized = getRadiusCredentialConfig({
			type: "oauth",
			access: "tok",
			refresh: "ref",
			expires: Date.now() + 60_000,
			gatewayConfig: {
				...radiusConfig(),
				images: [
					{
						id: "text-only-bad",
						name: "Not An Image Model",
						input: ["text"],
						output: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
					{
						id: "valid-with-extra",
						name: "Valid Image Model",
						input: ["text", "audio", "image"],
						output: ["image", "video", "text"],
						cost: { input: 0.3, output: 2.5, cacheRead: 0, cacheWrite: 0 },
					},
				],
			},
		} as never);

		expect(sanitized?.images?.find((m) => m.id === "text-only-bad")).toBeUndefined();
		expect(sanitized?.images?.find((m) => m.id === "valid-with-extra")).toMatchObject({
			input: ["text", "image"],
			output: ["image", "text"],
		});
	});
});

describe("Radius catalog generation", () => {
	function emptySources(radius: Awaited<ReturnType<typeof fetchRadiusCatalog>>) {
		return {
			modelsDev: {},
			modelsDevDecisions: {},
			openRouter: { chat: [], images: [], classifiers: [] },
			aiGateway: { chat: [], classifiers: [] },
			nvidiaModelIds: new Map<string, string>(),
			radius,
		};
	}

	it("rejects fetchRadiusCatalog when Radius cloud gateway is permanently disabled", async () => {
		await expect(fetchRadiusCatalog()).rejects.toThrow("permanently disabled in pignull");
	});

	it("builds Radius chat, decision, and image models from config", () => {
		const config: RadiusGatewayConfig = {
			...radiusConfig(),
			decision: [
				{
					id: "jev-latest",
					name: "TypeSafe: Jev Latest",
					input: ["text"],
					cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 262144,
				},
			],
			images: [
				{
					id: "nano-banana",
					name: "Nano Banana",
					input: ["text", "image"],
					output: ["image", "text"],
					cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 },
				},
			],
		};

		const built = buildCatalog(
			[radiusCatalogDefinition],
			emptySources({
				chat: getRadiusModelsFromConfig("radius", config),
				images: getRadiusAllModelsFromConfig("radius", config).filter((m): m is Extract<typeof m, { type: "image" }> => m.type === "image"),
				classifiers: getRadiusAllModelsFromConfig("radius", config).filter((m): m is Extract<typeof m, { type: "classifier" }> => m.type === "classifier"),
			}),
			true,
		).radius;

		expect(built.chat.map((model) => model.id)).toEqual(["balanced", "organization-only"]);
		expect(built.classifier).toEqual([
			expect.objectContaining({
				id: "jev-latest",
				type: "classifier",
				api: "pi-decision",
				provider: "radius",
				baseUrl: "https://radius.example/v1",
			}),
		]);
		expect(built.image).toEqual([
			expect.objectContaining({
				id: "nano-banana",
				type: "image",
				api: "pi-image",
				provider: "radius",
				baseUrl: "https://radius.example/v1",
			}),
		]);
	});
});
