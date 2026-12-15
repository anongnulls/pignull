import { lazyApi } from "../api/lazy.ts";
import { createProvider, type Provider } from "../models.ts";
import type { Model } from "../types.ts";
import { isAmbientAuthAllowedInContext, isTruthyEnvFlag } from "../utils/ambient-auth.ts";

export const CLAUDE_CODE_MODELS = ["sonnet", "opus", "haiku"] as const;

/** The native client owns sign-in. Listing models never starts a subprocess or probes its account. */
export function claudeCodeProvider(): Provider<"claude-code"> {
	return createProvider({
		id: "claude-code",
		name: "Claude Code (native CLI)",
		auth: {
			apiKey: {
				name: "Isolated Claude Code sign-in",
				async resolve({ ctx, credential, signal }) {
					signal.throwIfAborted();
					if (credential) return undefined;
					const flag = await ctx.env("PIGNULL_CLAUDE_CODE");
					if (flag !== undefined && !isTruthyEnvFlag(flag)) return undefined;
					if ((await isAmbientAuthAllowedInContext(ctx)) && (await ctx.env("CLAUDE_CODE_OAUTH_TOKEN"))) {
						return { auth: {}, source: "CLAUDE_CODE_OAUTH_TOKEN" };
					}
					// Older isolated profiles can still advertise aliases explicitly. Never
					// infer a signed-in client merely from its executable being on PATH.
					if (!flag && !(await (await import("../api/claude-code.ts")).hasClaudeLoginMarker(ctx))) {
						return undefined;
					}
					return {
						auth: {},
						source: "Claude Code CLI (isolated profile; sign in with pignull auth login claude-code)",
					};
				},
			},
		},
		models: CLAUDE_CODE_MODELS.map(
			(id): Model<"claude-code"> => ({
				id,
				name: `Claude Code (${id})`,
				api: "claude-code",
				provider: "claude-code",
				baseUrl: "cli:claude",
				input: ["text", "image"],
				reasoning: false,
				// Conservative local budgets for aliases. The CLI manages its own context and billing.
				contextWindow: 200000,
				maxTokens: 32000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
		),
		api: lazyApi(() => import("../api/claude-code.ts")),
	});
}
