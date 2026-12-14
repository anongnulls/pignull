export const PIGNULL_ALLOW_AMBIENT_AUTH_ENV = "PIGNULL_ALLOW_AMBIENT_AUTH";

const TRUTHY_ENV_FLAG_RE = /^(?:1|true|yes|on)$/i;

function getGlobalProcessEnv(): Record<string, string | undefined> | undefined {
	const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
	return proc?.env;
}

/** Return true iff `value` is a truthy POSIX flag (`1`, `true`, `yes`, `on`, case-insensitive). */
export function isTruthyEnvFlag(value: string | undefined): boolean {
	return typeof value === "string" && TRUTHY_ENV_FLAG_RE.test(value.trim());
}

/**
 * Return true iff ambient host authentication (process.env provider keys, cloud SDK
 * credential chains, and host Hugging Face token files) is explicitly enabled via
 * `PIGNULL_ALLOW_AMBIENT_AUTH`. Defaults to `false`.
 */
export function isAmbientAuthAllowed(env?: Readonly<Record<string, string | undefined>>): boolean {
	const source = env ?? getGlobalProcessEnv();
	return isTruthyEnvFlag(source?.[PIGNULL_ALLOW_AMBIENT_AUTH_ENV]);
}

/**
 * Variant for APIs that accept a partial overlay `env` on top of `process.env`.
 * If `overlay` explicitly defines `PIGNULL_ALLOW_AMBIENT_AUTH`, its value wins;
 * otherwise `process.env.PIGNULL_ALLOW_AMBIENT_AUTH` is checked.
 */
export function isAmbientAuthAllowedWithOverlay(overlay?: Readonly<Record<string, string | undefined>>): boolean {
	if (overlay !== undefined && Object.hasOwn(overlay, PIGNULL_ALLOW_AMBIENT_AUTH_ENV)) {
		return isTruthyEnvFlag(overlay[PIGNULL_ALLOW_AMBIENT_AUTH_ENV]);
	}
	return isTruthyEnvFlag(getGlobalProcessEnv()?.[PIGNULL_ALLOW_AMBIENT_AUTH_ENV]);
}

/** Check `PIGNULL_ALLOW_AMBIENT_AUTH` through an `AuthContext`. */
export async function isAmbientAuthAllowedInContext(ctx: {
	env(name: string): Promise<string | undefined>;
}): Promise<boolean> {
	return isTruthyEnvFlag(await ctx.env(PIGNULL_ALLOW_AMBIENT_AUTH_ENV));
}
