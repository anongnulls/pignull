import type { AnyModel, ModelType, Provider, RefreshModelsContext } from "@earendil-works/pi-ai";

/**
 * pignull zero-egress boundary stub: remote model catalog overlays and personalized
 * OpenRouter catalog refreshes are permanently disabled. Bundled static model data
 * and user-configured models.json are used exclusively.
 */
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const REMOTE_CATALOG_MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

export type PersonalizeCatalog = (
	catalog: readonly AnyModel[],
	context: RefreshModelsContext,
) => Promise<readonly AnyModel[]>;

export function withRemoteCatalog(
	provider: Provider,
	_catalogBaseUrl?: string,
	_localGeneratedAt?: number,
): Provider {
	return {
		...provider,
		refreshModels: undefined,
	};
}

export function withPersonalizedCatalog(
	provider: Provider,
	_personalize: PersonalizeCatalog,
	_catalogBaseUrl?: string,
	_localGeneratedAt?: number,
): Provider {
	return {
		...provider,
		refreshModels: undefined,
	};
}
