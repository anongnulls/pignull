# Providers

Most hosted providers support one or both of these authentication methods:

- Sign in through a browser or device flow backed by OAuth.
- Provide an API key.

Use `/login [provider]` to see the methods supported by a provider. Amazon Bedrock and Google Vertex AI can also use ambient cloud credentials.

See [Subscriptions](subscriptions.md) for sign-in and billing caveats. Use `/login openai-codex` for [Codex](subscriptions.md#chatgpt-plan) or `/login google-ai-ultra` for [Google AI Ultra](subscriptions.md#google-ai-ultra-plan), which requires an approved Desktop OAuth client. For a [Claude subscription](subscriptions.md#claude-pro-or-max), use the `claude-code` provider with a separately signed-in native client.

## Authenticate interactively

Run `/login` and select a provider. pignull guides you through its OAuth or API-key flow and saves the resulting credential in [`auth.json`](configuration.md#agent-directory).

On a remote or headless machine, an OAuth callback may not reach the local process. When prompted, paste the final redirect URL or authorization code back into pignull.

Run `/logout` and select a provider to remove its stored credential. This does not unset environment variables, remove authentication from `models.json`, or revoke the credential at the provider.

`auth.json` can contain API keys and OAuth tokens. Keep it private and do not commit it.

## Use an API key from the environment

By default, `pignull` ignores ambient host API-key environment variables and cloud credential chains so host secrets are not adopted implicitly. To authenticate from environment variables instead of storing credentials with `/login`, set `PIGNULL_ALLOW_AMBIENT_AUTH=1` alongside the provider variable in the environment of the process that starts `pignull`. Use a secret manager or CI secret injection and keep keys out of command history. For example, after supplying `ANTHROPIC_API_KEY`, inspect the result without printing the key:

```bash
PIGNULL_ALLOW_AMBIENT_AUTH=1 pignull auth check --provider anthropic --no-refresh
PIGNULL_ALLOW_AMBIENT_AUTH=1 pignull --list-models anthropic
```

This table covers providers with a single primary API-key variable. Providers that need additional configuration or support ambient credentials are covered under [Provider Specific Config](#provider-specific-config).

| Provider | Environment variable |
|---|---|
| Anthropic | `ANTHROPIC_API_KEY` |
| Ant Ling | `ANT_LING_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| DeepSeek | `DEEPSEEK_API_KEY` |
| NVIDIA NIM | `NVIDIA_API_KEY` |
| Google Gemini | `GEMINI_API_KEY` |
| GitHub Copilot | `COPILOT_GITHUB_TOKEN` |
| Mistral | `MISTRAL_API_KEY` |
| Groq | `GROQ_API_KEY` |
| Cerebras | `CEREBRAS_API_KEY` |
| xAI | `XAI_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |
| Vercel AI Gateway | `AI_GATEWAY_API_KEY` |
| ZAI Coding Plan (Global) | `ZAI_API_KEY` |
| ZAI Coding Plan (China) | `ZAI_CODING_CN_API_KEY` |
| OpenCode Zen and Go | `OPENCODE_API_KEY` |
| TypeSafe ([decision models](models.md#use-decision-models)) | `TYPESAFE_API_KEY` |
| Hugging Face | `HF_TOKEN` |
| Fireworks | `FIREWORKS_API_KEY` |
| Together AI | `TOGETHER_API_KEY` |
| Baseten | `BASETEN_API_KEY` |
| Kimi For Coding | `KIMI_API_KEY` |
| Meta | `META_API_KEY` |
| MiniMax | `MINIMAX_API_KEY` |
| MiniMax (China) | `MINIMAX_CN_API_KEY` |
| Moonshot AI (Global and China) | `MOONSHOT_API_KEY` |
| Qwen Token Plan Team | `QWEN_TOKEN_PLAN_TEAM_API_KEY` |
| Qwen Token Plan Team (China) | `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY` |
| Qwen Token Plan Individual | `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY` |
| Qwen Token Plan Individual (China) | `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY` |
| Xiaomi MiMo | `XIAOMI_API_KEY` |
| Xiaomi MiMo Token Plan (China) | `XIAOMI_TOKEN_PLAN_CN_API_KEY` |
| Xiaomi MiMo Token Plan (Amsterdam) | `XIAOMI_TOKEN_PLAN_AMS_API_KEY` |
| Xiaomi MiMo Token Plan (Singapore) | `XIAOMI_TOKEN_PLAN_SGP_API_KEY` |

The `anthropic` provider handles direct API access. With no stored key, it checks `ANTHROPIC_AUTH_TOKEN` for bearer authentication before `ANTHROPIC_API_KEY`. For a Claude subscription, use the [native client](subscriptions.md#claude-pro-or-max) instead.

If neither is configured, the provider can use workload identity federation. Set `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID` and `ANTHROPIC_IDENTITY_TOKEN_FILE`. Keep the identity token file current for renewal. The adapter passes through `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID` when set.

## Load an API key from a command

To use a secret manager without writing the resolved key to disk, set a provider's `key` in `auth.json` to a command prefixed with `!`:

```json
{
  "anthropic": {
    "type": "api_key",
    "key": "!my-secret-reader anthropic"
  }
}
```

Replace `my-secret-reader` with your own trusted command that returns only the key. The agent runs the command when the key is first needed and caches its standard output for the process lifetime. Empty output, a timeout, or a nonzero exit leaves the key unresolved: `/login` shows the provider as `stored key did not resolve`. To retry, for example after signing in to the secret manager, enter the same `!command` again in `/login`, or restart pignull.

## Provider Specific Config

The providers below have additional setup, need additional settings, or can use credentials supplied by their platform.

A stored API-key credential can include an `env` object. Its values take priority over the process environment for that provider:

```json
{
  "cloudflare-workers-ai": {
    "type": "api_key",
    "key": "...",
    "env": {
      "CLOUDFLARE_ACCOUNT_ID": "account-id"
    }
  }
}
```

### OpenRouter

Authenticate with `/login openrouter`, or set `PIGNULL_ALLOW_AMBIENT_AUTH=1` with `OPENROUTER_API_KEY`. The CLI uses the bundled catalog without automatically querying a personalized list. A listed model may be unavailable to a key restricted by account policy, region or provider. Check the selected route before sending content.

To route requests through a regional endpoint, set the base URL in [`models.json`](models.md#configure-a-compatible-endpoint):

```json
{
  "providers": {
    "openrouter": { "baseUrl": "https://us.openrouter.ai/api/v1" }
  }
}
```

### Azure OpenAI

The provider ID is `azure` (formerly `azure-openai-responses`). Use it as the key in `auth.json`, `models.json`, and `settings.json`, and in model references such as `--model azure/gpt-5.4`.

The `azure` provider serves OpenAI models through the Responses API and Microsoft Foundry models through Chat Completions, such as `azure/deepseek-v4-pro`.

Supply `AZURE_OPENAI_API_KEY` (with `PIGNULL_ALLOW_AMBIENT_AUTH=1`, or store the key with `/login azure`) and set either `AZURE_OPENAI_BASE_URL` (for example `https://your-resource.ai.azure.com`) or `AZURE_OPENAI_RESOURCE_NAME` (for example `your-resource`).

Resource root URLs under `ai.azure.com`, `cognitiveservices.azure.com`, and `openai.azure.com` are normalized to the OpenAI API path.

pignull sends the model ID as the deployment name. If a deployment has a different name, map it with `AZURE_OPENAI_DEPLOYMENT_NAME_MAP`:

```bash
export AZURE_OPENAI_DEPLOYMENT_NAME_MAP=gpt-5.4=my-gpt-deployment,deepseek-v4-pro=my-deepseek
```

`AZURE_OPENAI_API_VERSION` overrides the API version for OpenAI models (default `v1`).

To use a Foundry model that pignull does not include, add it under `azure` in [`models.json`](models.md#configure-a-compatible-endpoint) with `api: "openai-completions"`. Custom models require a `baseUrl`; `AZURE_OPENAI_BASE_URL` and `AZURE_OPENAI_RESOURCE_NAME` take priority over it when set:

```json
{
  "providers": {
    "azure": {
      "baseUrl": "https://your-resource.services.ai.azure.com",
      "models": [
        { "id": "your-deployment", "api": "openai-completions" }
      ]
    }
  }
}
```

### Amazon Bedrock

Set `PIGNULL_ALLOW_AMBIENT_AUTH=1` to enable ambient AWS environment variables or `~/.aws` credential profiles, then select one AWS credential source.

- Select a named profile with `AWS_PROFILE`.
- Supply `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. For temporary credentials, include `AWS_SESSION_TOKEN`.
- Use a Bedrock bearer token in `AWS_BEARER_TOKEN_BEDROCK`.

Set `AWS_REGION` or `AWS_DEFAULT_REGION` if the profile or SDK does not supply a region. The adapter also supports ECS task credentials and IRSA through the standard `AWS_CONTAINER_CREDENTIALS_*` and `AWS_WEB_IDENTITY_TOKEN_FILE` variables.

### Cloudflare AI Gateway

Supply `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID` (with `PIGNULL_ALLOW_AMBIENT_AUTH=1` when using process environment variables, or store them via `/login cloudflare-ai-gateway`).

The account and gateway IDs can come from the process environment or the credential's `env` object in `auth.json`.

`CLOUDFLARE_API_KEY` authenticates pignull to the gateway. Upstream access can use Cloudflare unified billing, credentials stored in the gateway, or an `Authorization` header configured for the provider in `models.json`.

### Cloudflare Workers AI

Supply `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` (with `PIGNULL_ALLOW_AMBIENT_AUTH=1` when using process environment variables, or store them via `/login cloudflare-workers-ai`).

The account ID can also be stored in the credential's `env` object.

### Google Vertex AI

Use `/login google-vertex` or supply `GOOGLE_CLOUD_API_KEY`. For Application Default Credentials, provide `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`) and `GOOGLE_CLOUD_LOCATION` plus one credential source.

- To use an ambient `GOOGLE_APPLICATION_CREDENTIALS` variable or the default `~/.config/gcloud/application_default_credentials.json` file, set `PIGNULL_ALLOW_AMBIENT_AUTH=1`. To avoid ambient host credentials, store an API key or service account file path in `auth.json` with `/login google-vertex`.

Vertex AI, the Gemini API (`GEMINI_API_KEY`) and the [Google AI Ultra subscription](subscriptions.md#google-ai-ultra-plan) are separate authentication routes.
