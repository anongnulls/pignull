import { join } from "node:path";

// A throwaway profile must not inherit the caller's session location, client
// preferences, model providers or credentials. Keep platform launch settings.
export function temporaryProfile(home) {
	const env = {
		HOME: home,
		USERPROFILE: home,
		APPDATA: home,
		LOCALAPPDATA: home,
		XDG_CONFIG_HOME: home,
		XDG_CACHE_HOME: home,
		TMPDIR: home,
		TMP: home,
		TEMP: home,
		PIGNULL_HOME: home,
		PIGNULL_CODING_AGENT_DIR: join(home, "agent"),
	};
	for (const name of ["PATH", "LANG", "LC_ALL", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	return env;
}
