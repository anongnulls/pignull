# Model catalog

The model SDK loads its built-in catalog from the repository. Run `just build` from the repository root after [installing the workspace](../README.md#installation). The build validates the local snapshot, compiles the typed wrappers and copies the data into `packages/ai/dist/providers/data/`. It does not need a catalog download.

## Checking the snapshot

Run these commands from the repository root. They inspect local files without refreshing the catalog.

```bash
node packages/ai/scripts/check-model-data.ts
git diff -- packages/ai/catalog packages/ai/src/models.generated.ts packages/ai/src/providers
```

The validator checks the manifest, file hashes, provider and model IDs, API groups and model fields. An interrupted or partial update can leave the files out of sync. Restore the matching files from the same revision or update the snapshot as a unit. Check provider defaults alongside data changes, especially when an omitted compatibility flag changes the request format.

## Layout

Paths below are relative to `packages/ai/`.

| Path | Purpose |
| --- | --- |
| `src/providers/data/<provider>.json` | Checked-in model values grouped by API. |
| `src/providers/data/.manifest.json` | Schema version, generation timestamp, structure hash and file hashes. |
| `src/providers/<provider>.models.ts` | Typed accessors for the provider's chat, image and classifier models. |
| `src/models.generated.ts` | Registration of generated provider catalogs. |
| `catalog/sources/` | Source loaders for data such as models.dev, OpenRouter, Vercel AI Gateway and NVIDIA NIM. |
| `catalog/providers/<id>.ts` | Provider definitions, including API, base URL, compatibility settings, corrections and additional models. |
| `catalog/families/` | Model-family rules shared across providers. |
| `catalog/define.ts` | `defineProvider()` and helpers for provider definitions. |
| `catalog/build.ts` | Transformation of source data into provider catalogs. |

## Building catalog data

`catalog/generate.ts` is separate from the local build. Running the generator can contact external data sources and replace checked-in files. In strict mode a failed source aborts generation. Inspect the sources and any output directory before running it. The optional `--json-output` mode replaces the specified output directory.

`buildCatalog()` applies the provider definitions in stages.

1. `models(ctx)` constructs chat models from source entries, corrections and local additions. `ctx.providerModels(id)` returns a copy of another provider's models from this stage. Azure uses this to derive models from OpenAI.
2. The first occurrence of each chat model ID wins. API defaults fill missing compatibility settings. Shared effort and model-family rules then run.
3. `finalize(model, ctx)` applies provider-specific changes to individual models. After image resize defaults, `finalizeAll(models, ctx)` handles relationships between chat models, including available fallbacks.
4. `images(ctx)` and `classifiers(ctx)` provide the other model types independently. Image models also receive resize defaults.

## Adding a provider

Create a definition in `catalog/providers/<id>.ts` and register it in `catalog/providers/index.ts`. For a tool-capable chat provider served over one API, the definition can use `modelsDevModels()`.

```ts
import { defineProvider, modelsDevModels } from "../define.ts";

export default defineProvider({
	id: "example",
	models: (ctx) =>
		modelsDevModels(ctx, "example", { api: "openai-completions", baseUrl: "https://api.example.com/v1" }),
	compat: { "openai-completions": { supportsStore: false } },
});
```

`modelsDevModels()` selects tool-capable chat models and maps names, input modalities, cost tiers and limits. Use `include` to filter entries and `map` to adapt fields. Explain any local corrections in the provider definition.

A catalog entry supplies metadata. To use it for requests, also [register the provider factory](../README.md#adding-a-new-provider) with an API implementation and authentication flow.
