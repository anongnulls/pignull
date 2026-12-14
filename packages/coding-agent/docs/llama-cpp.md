# Local models with llama.cpp

Use the `llama.cpp` provider in `pignull` to run a GGUF chat model on your machine. The router runs as a separate process and can load or unload several models. If you already have model files, you can use them without searching a remote catalog.

## Install llama.cpp

Build and install `pignull` from the [source checkout](../../../README.md). Install [llama.cpp](https://llama.app/docs/installation) separately. Choose a build with router support and check the available options.

```bash
llama --version
llama serve --help
```

For a worked example with a GPU and a preset file, see [NVIDIA RTX and llama.cpp](nvidia-rtx-llama-cpp.md).

## Start the router

If the desktop app already runs a router, check its [model list](http://127.0.0.1:9931/models) before starting a second instance. Otherwise, run the following in a separate terminal. Replace `~/models` with the directory containing your GGUF files.

```bash
llama serve --host 127.0.0.1 --port 9931 --models-dir ~/models
```

Keep the loopback address for local use. Passing `--model`, `-m`, or `-hf` selects single-model mode. For router mode, choose a models directory, a preset file with `--models-preset`, or the router's Hugging Face cache.

The following options depend on your [router build](https://llama.app/docs/serve#serving-multiple-models-router-mode).

| Option | When to use it |
|---|---|
| `--no-models-autoload` | Load models manually with `/llama`. Otherwise the router can load them on demand. |
| `-ngl all` | Offload all layers to the GPU if you have enough memory. |
| `-c 32768` | Limit the context size in tokens. Parallel slots share that space. The full model context (`-c 0`) may need more memory. |
| `--models-max 1` | Limit the router to one loaded model at a time. |

If using the cache, omit `--models-dir`. A typical layout includes model snapshots and any companion files, such as a multimodal projector.

```text
~/.cache/huggingface/hub/
├── models--google--gemma-4-E2B-it-qat-q4_0-gguf/
│   └── snapshots/<rev>/
│       ├── gemma-4-E2B_q4_0-it.gguf
│       └── gemma-4-E2B-it-mmproj.gguf
└── models--ggml-org--Inkling-2-Mini-GGUF/
    └── snapshots/<rev>/Inkling-2-Mini-IQ4_NL.gguf
```

## Configure the provider

Start `pignull` in another terminal. Enter the following command at the interactive prompt.

```text
/login llama.cpp
```

Enter the router URL and optional API key. The prompt defaults to `LLAMA_BASE_URL` if set, otherwise `http://127.0.0.1:9931`. Login checks the router's model list before saving the connection.

To configure a session through the environment, launch the CLI from your shell.

```bash
LLAMA_BASE_URL=http://127.0.0.1:9931 pignull
```

If the router requires authentication, supply `LLAMA_API_KEY` through your environment. A saved URL or key takes precedence over its corresponding environment variable.

Startup uses the cached catalog, even for a loopback router. Open `/llama` to query the router and load a model if you disabled autoload. Then choose a chat model with `/model`. The selector shows loaded and sleeping chat models, plus eligible unloaded models when the router reports autoload support. The next request wakes a sleeping model.

Login, model management and inference contact the configured server. Choose a server you trust with your prompts and any attached files. The explicit `/llama` and `/login llama.cpp` actions can query the configured server directly. For a catalog refresh from the shell, run `PIGNULL_ALLOW_MODEL_NETWORK=1 pignull update --models`. That command needs the opt-in even for a loopback router and can contact other configured providers with dynamic catalogs.

## Manage models

Run `/llama` in an interactive session to see the router's current model list.

- Select an unloaded model to load it. If other models are loaded, choose whether to unload them first or keep them in memory.
- Select a loaded model to unload it. This frees memory and leaves the files on disk. Unloading can interrupt other clients of the same router.
- Press Escape during a load or download to confirm cancellation.
- If the router disconnects, choose **Retry** to refresh the model list or **Close** to exit. Retry leaves the interrupted action for you to start again.

### Download a model

Choose the Hugging Face download option to start a live GGUF search. Once you enter at least two characters and pause for half a second, the client sends uncached searches to `huggingface.co`. Select a repository to request its details and choose a quantization. You can also enter `owner/repository[:quant]`. The router downloads the selected files separately.

Search can work anonymously. For authenticated searches, the client checks `HF_TOKEN` first, then the file specified by `HF_TOKEN_PATH`, then `$HF_HOME/token` if you set `HF_HOME`. For gated models, follow the repository access link in the prompt. The router process needs its own access to `HF_TOKEN` to download gated files.

### Identify model sources

Both selectors show loaded and sleeping models first. Within each group, look for presets and `models-dir` entries first, then `hf cache` downloads, extra cache entries for presets and finally draft models. The selectors sort by ID within each category.

A preset using `hf-repo` or `hf-repo-draft` may also appear through its cached files. Choose the `preset` entry to apply its settings. Entries labeled `same repo as <preset>` skip those settings, and `draft for <preset>` identifies a companion model used for speculative decoding. On routers that support it, set `dedup-cache-models = true` in the preset file's `[*]` section to hide duplicate cache entries.

## Thinking levels

The provider reads the chat template and capabilities from the router's `/props` endpoint.

- When the template reports distinct effort levels, `/thinking` offers the recognized levels. Selecting one sets `enable_thinking` to `true` and sends `reasoning_effort` in `chat_template_kwargs`, even when the preset sets `reasoning = off`. Turning thinking off sets `enable_thinking` to `false` and sends `reasoning_effort: "none"` only if the template reports that level.
- If the router reports no recognized levels and the template uses `enable_thinking`, choose `off` or `medium` to disable or enable thinking.

Loaded and sleeping models report their templates without waking a sleeping model. An unloaded model keeps its last known settings. Load a new model and refresh the catalog to discover its thinking levels.

## Classification

Use [decision models](models.md#use-decision-models) for typed `choice`, `bool` and `score` questions about JSON state. Call `models.classify()` from a [codemode script](cli.md#enable-codemode) or `ctx.modelRegistry.classify()` from an extension.

The `classifier` model type includes two kinds of llama.cpp models.

- **Decision models** use the `typesafe-system-one` API and the router's `/v1/systemone` endpoint. They appear only as classifiers. The provider recognizes them when `architecture.output_modalities` in the router's model list includes `decisions`. If an older router omits this metadata, the provider treats them as chat models.
- **Chat models** appear as classifiers under the same ID with the `llama-cpp-classify` API. This path accepts text and uses next-token probabilities.

### Chat models as classifiers

Each question gets a prompt containing the state, an overview of all questions, the state again and the current question with single-token answer labels. Allow enough context for both copies of the state. Questions run sequentially so the server can reuse the common prefix in its prompt cache.

| Question | Labels | Result |
|---|---|---|
| `choice` | Letters and digits for up to 62 options | Highest-probability option, all option probabilities and confidence |
| `bool` | `Yes` and `No` | Probability of `true` |
| `score` | Digits for up to 10 levels | Expected zero-based level and confidence |

The classifier divides label log probabilities by the request's `temperature` before normalizing them. Values above 1 soften the distribution and can change probabilities and scores. For `n` labels and a largest probability of `peak`, confidence is `(n * peak - 1) / (n - 1)`, clamped to the range 0 to 1.

A model may follow instructions embedded in the state. Validate the output before acting on it. If a hybrid model reprocesses the entire prefix for each question, check whether your router supports context checkpoints and try `--ctx-checkpoints 32 --checkpoint-min-step 0`.

## Troubleshooting

Run these checks against a local router that accepts unauthenticated requests.

```bash
curl http://127.0.0.1:9931/health
curl http://127.0.0.1:9931/models
```

- **No connection.** Check the URL, port and any required key. Confirm the server started in router mode.
- **Empty list in `/llama`.** Check the models directory, preset file or cache layout on the router host, then restart the router.
- **Chat model missing from `/model`.** With `--no-models-autoload`, load it with `/llama` first.
- **Load fails or uses too much memory.** Lower `-c` or unload another model.

To disable the provider and `/llama`, turn off `llama.cpp` under **Built-in** in `pignull config`, or add `"-builtin:llama.cpp"` to the `extensions` array in [settings](settings.md#resources).
