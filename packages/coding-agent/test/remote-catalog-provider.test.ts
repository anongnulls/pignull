import {
	createModels,
	createProvider,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Model,
	type ModelsPublication,
	type Provider,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type PersonalizeCatalog,
	REMOTE_CATALOG_MODEL_TYPES,
	withPersonalizedCatalog,
	withRemoteCatalog,
} from "../src/core/remote-catalog-provider.ts";

const neverAbortedSignal = new AbortController().signal;

function model(id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function builtinProvider(): Provider {
	return createProvider({
		id: "test-provider",
		auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
		models: [model("static")],
		api: {
			stream: () => {
				throw new Error("not used");
			},
			streamSimple: () => {
				throw new Error("not used");
			},
		},
	});
}

function testProvider(localGeneratedAt?: number) {
	return withRemoteCatalog(builtinProvider(), "https://pi.dev", localGeneratedAt);
}

async function refreshProvider(
	provider: Provider,
	store: InMemoryModelsStore,
	overrides: Partial<Pick<RefreshModelsContext, "allowNetwork" | "force" | "signal">> = {},
): Promise<void> {
	const publish = async (publication: ModelsPublication): Promise<boolean> => {
		if (publication.persist === null) await store.delete(provider.id);
		else if (publication.persist !== undefined) await store.write(provider.id, publication.persist);
		publication.update?.();
		return true;
	};
	await provider.refreshModels?.({
		credential: { type: "api_key" },
		stored: await store.read(provider.id),
		publish,
		allowNetwork: overrides.allowNetwork ?? true,
		force: overrides.force,
		signal: overrides.signal ?? neverAbortedSignal,
	});
}

afterEach(() => vi.restoreAllMocks());

describe("remote catalog provider", () => {
	it("disables remote catalog refreshes and never makes network requests", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const provider = testProvider();
		expect(provider.refreshModels).toBeUndefined();

		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);
		expect(await store.read(provider.id)).toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("disables personalized catalog refreshes while preserving provider models", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const personalize: PersonalizeCatalog = async (catalog) => [...catalog];
		const provider = withPersonalizedCatalog(builtinProvider(), personalize, "https://pi.dev");
		expect(provider.refreshModels).toBeUndefined();
		expect(REMOTE_CATALOG_MODEL_TYPES).toEqual(["chat", "image", "classifier"]);

		const models = createModels({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore() });
		models.setProvider(provider);
		await models.refresh({ providers: [provider.id] });

		expect(models.getModels(provider.id).map((entry) => entry.id)).toEqual(["static"]);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
