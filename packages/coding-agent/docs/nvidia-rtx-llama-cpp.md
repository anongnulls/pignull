# Run local models on NVIDIA RTX with llama.cpp

If your NVIDIA recipe starts a single model with `llama-server`, you can convert its options to a router preset. This lets you select the model in `pignull` and manage it with `/llama`. The examples use PowerShell on the machine hosting the router.

## Before you begin

1. Follow the [source build instructions](../../../README.md) for `pignull`. Check the [Windows notes](windows.md) if you plan to run the CLI on Windows.
2. Select your hardware, operating system, model and **llama.cpp** in the [NVIDIA recipe catalog](https://nvidia.github.io/local-ai-inference-recipes/index.html). Check the memory requirements and keep the recipe's launch command handy.
3. Install a llama.cpp build with the CUDA and model features required by the recipe. In the directory containing `llama.exe`, run `.\llama.exe serve --help`. Check that it supports `--models-preset` and each recipe option you plan to use.

## Convert the recipe to a preset

A preset lists settings for one or more models. Each model section name becomes an ID in `/model`. Save the preset in the llama.cpp folder or pass its full path when starting the router.

Use one line per option.

- Remove the leading dashes. For example, `--ctx-size 65536` becomes `ctx-size = 65536`.
- Give flags without a value the value `true`, as in `jinja = true` for `--jinja`.
- Remove quotes and PowerShell line-continuation backticks around values.
- Leave out `--host` and `--port`. They belong on the router command line.
- Add `load-on-startup = true` so the router loads the model when it starts.
- Use the following preset keys for model files.

| Recipe option | Preset key |
|---|---|
| `-hf` | `hf-repo` |
| `-hff` | `hf-file` |
| `-hfrd` | `hf-repo-draft` |
| `--spec-draft-model` | `spec-draft-model` |

The following example uses a main model and a speculative draft model. Adapt the file names, memory settings and draft options to your own recipe.

```powershell
.\llama-server.exe -hf "unsloth/Qwen3.8-27B-GGUF" `
  -hff "Qwen3.8-27B-UD-Q4_K_M.gguf" `
  -hfrd "z-lab/Qwen3.8-27B-DFlash2-GGUF" `
  --spec-draft-model "Qwen3.8-27B-DFlash2-Q4_K_M.gguf" `
  --no-mmproj `
  --host 127.0.0.1 `
  --port 9931 `
  --batch-size 4096 `
  --ubatch-size 1024 `
  --ctx-size 65536 `
  --parallel 1 `
  -ngl 999 `
  --jinja `
  --chat-template-kwargs '{"preserve_thinking":true}' `
  --spec-type draft-dflash `
  --spec-draft-n-max 7 `
  --spec-draft-backend-sampling
```

Save the corresponding preset as `qwen3.8-27b.ini`.

```ini
version = 1

[qwen3.8-27b]
load-on-startup = true
hf-repo = unsloth/Qwen3.8-27B-GGUF
hf-file = Qwen3.8-27B-UD-Q4_K_M.gguf
hf-repo-draft = z-lab/Qwen3.8-27B-DFlash2-GGUF
spec-draft-model = Qwen3.8-27B-DFlash2-Q4_K_M.gguf
no-mmproj = true
batch-size = 4096
ubatch-size = 1024
ctx-size = 65536
parallel = 1
ngl = 999
jinja = true
chat-template-kwargs = {"preserve_thinking":true}
spec-type = draft-dflash
spec-draft-n-max = 7
spec-draft-backend-sampling = true
```

## Start the router

The `hf-repo` and `hf-repo-draft` options can trigger downloads from Hugging Face when files are missing. If a repository requires access, provide `HF_TOKEN` to the router process through its environment. Keep credentials out of the preset.

Start the router from the llama.cpp folder in PowerShell.

```powershell
.\llama.exe serve --models-preset qwen3.8-27b.ini --host 127.0.0.1 --port 9931
```

Run the [router health checks](llama-cpp.md#troubleshooting) in another terminal. Use `curl.exe` in Windows PowerShell to invoke the executable directly. Look for `qwen3.8-27b` with status `loaded` in the response from `/models`.

## Select the model

From the same host, [configure the provider](llama-cpp.md#configure-the-provider) with `http://127.0.0.1:9931`. Select the preset section name in `/model`, here `qwen3.8-27b`.

If the model fails to load, check how much GPU memory is available. Use `/llama` to see which other models are loaded. Unload unused models only after checking whether other clients need them.
