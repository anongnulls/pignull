#!/usr/bin/env node
/** Static checks on the workspace and the distribution built by npm run build. */
import { distNoticeSources, inspectRepository, WORKSPACES } from "./audit-repository.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const THEME = "packages/coding-agent/src/modes/interactive/theme/";
const EXPORT = "packages/coding-agent/src/core/export-html/";
const BUNDLE = "packages/coding-agent/dist/bundle/";
const SOURCE = /\.(?:[cm]?[jt]sx?|jsonc?|css|html?|svg|c|h|m|mm|cpp|sh|py|map)$/i;
const TRACKED_BINARY_EXTS = /\.(?:wasm|node|so|dylib|dll|exe|pdf|woff2?|ttf|otf|mp3|wav|mp4|png|jpe?g|gif|ico|icns|sqlite|db)$/i;
const FONT_EXTS = /\.(?:woff2?|ttf|otf)$/i;
const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u{E0000}-\u{E007F}]/u;
const PERSONAL = /(?:\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)/;
const SPDX_MIT_BODY = [
	'Permission is hereby granted, free of charge, to any person obtaining a copy',
	'of this software and associated documentation files (the "Software"), to deal',
	'in the Software without restriction, including without limitation the rights',
	'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
	'copies of the Software, and to permit persons to whom the Software is',
	'furnished to do so, subject to the following conditions:',
	'The above copyright notice and this permission notice shall be included in all',
	'copies or substantial portions of the Software.',
	'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
	'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
	'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
	'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
	'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
	'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
	'SOFTWARE.',
].join(" ");
const INLINE_SOURCEMAP_RE = /sourceMappingURL=data:application\/json;[^ \t\r\n]*base64,/;
const BANNED_ARTIFACT_PATH_RE = /(?:^|\/)(?:doom-overlay(?:\/|$)|doom\.wasm$|anomaly-w9\.pdf$)/i;
const BANNED_CREDENTIAL_RULES = [
	{ label: "hardcoded Copilot client ID (base64)", pattern: /SXYxLmI1MDdhMDhjODdlY2ZlOTg=/ },
	{ label: "hardcoded Copilot client ID", pattern: /Iv1\.b507a08c87ecfe98/ },
	{ label: "spoofed Copilot User-Agent", pattern: /GitHubCopilotChat\// },
	{ label: "spoofed Copilot plugin header", pattern: /copilot-chat\// },
	{ label: "spoofed Copilot integration header", pattern: /\bvscode-chat\b/ },
	{ label: "spoofed VS Code editor version header", pattern: /Editor-Version["']?\s*:\s*["']vscode\//i },
	{ label: "hardcoded Radius gateway client ID", pattern: /["']pi-gateway["']/ },
	{
		label: "hardcoded GitLab Duo client ID",
		pattern: /da4edff2e6ebd2bc3208611e2768bc1c1dd7be791dc5ff26ca34ca9ee44f7d4b/,
	},
	{ label: "hardcoded consumer Anthropic OAuth client ID", pattern: /9d1c250a-e61b-44d9-88ed-5944d1962f5e/ },
	{
		label: "hardcoded upstream Google OAuth client ID",
		pattern: /680186431664-n77kagmc2shlutibutg718vdv027dpl1\.apps\.googleusercontent\.com/,
	},
	{ label: "hardcoded upstream Copilot OAuth client ID", pattern: /Ov23li8tweQw6odWQebz/ },
	{ label: "hardcoded upstream Poe OAuth client ID", pattern: /client_728290227fc048cc9262091a1ea197ea/ },
	{
		label: "hardcoded upstream DigitalOcean OAuth client ID",
		pattern: /b1a6c5158156caac821fd1b30253ca8acb52454a48fa744420e41889cb589f82/,
	},
	{
		label: "hardcoded upstream GitLab OAuth client ID",
		pattern: /fd180700a8f9c5d5557aca231632dd0611a1135a3bb510a741d5a988a3394fa7/,
	},
	{
		label: "hardcoded upstream GitLab legacy OAuth client ID",
		pattern: /1d89f9fdb23ee96d4e603201f6861dab6e143c5c3c00469a018a2d94bdc03d4e/,
	},
];
const PROVENANCE_LEAK_RULES = [
	{ label: "internal Anthropic Slack URL", pattern: /https?:\/\/anthropic\.slack\.com\//i },
	{
		label: "internal Slack archive URL",
		pattern: /https?:\/\/(?!acme\.|example\.|test\.|workspace\.|myteam\.|team\.)[a-z0-9-]+\.slack\.com\/archives\//i,
		skipTests: true,
	},
	{
		label: "leaked third-party internal env flag",
		pattern: /\b(?:CLAUDE_CODE_DISABLE_MOUSE|CLAUDE_CODE_ACCESSIBILITY|CLAUDE_CODE_SCROLL_SPEED)\b/,
	},
	{ label: "leaked mirror reference", pattern: /(?:ported from|See)\s+free-code(?:\/|\s)/i },
];
const AUDIT_SELF_FILES = new Set(["scripts/audit-privacy.mjs", "scripts/audit-repository.test.mjs"]);
const PROTECTED_PACKAGE_SCOPES = ["@earendil-works/", "@mariozechner/"];
const TIER3_BANNED_PACKAGE_RE = /^(?:gsap|@gsap\/.*|gsap-.*|libsignal|@photon-ai\/(?:slack|whatsapp-business)|nvidia-.*|cudart-.*|piper-tts|pilk|@anthropic-ai\/claude-agent-sdk)$/i;

const TIER1_SPDX = new Set([
	"mit",
	"mit-0",
	"apache-2.0",
	"bsd-1-clause",
	"bsd-2-clause",
	"bsd-3-clause",
	"isc",
	"zlib",
	"0bsd",
	"unlicense",
	"cc0-1.0",
	"blueoak-1.0.0",
	"unicode-3.0",
	"cdla-permissive-2.0",
	"python-2.0",
	"psf-2.0",
	"bsl-1.0",
	"ncsa",
	"artistic-2.0",
	"hpnd",
	"wtfpl",
	"postgresql",
	"bzip2-1.0.6",
	"libpng-2.0",
]);
const TIER2_SPDX = new Set([
	"mpl-2.0",
	"lgpl-2.1-only",
	"lgpl-2.1-or-later",
	"lgpl-2.1",
	"lgpl-2.1+",
	"lgpl-3.0-only",
	"lgpl-3.0-or-later",
	"lgpl-3.0",
	"lgpl-3.0+",
	"ofl-1.1",
	"cc-by-3.0",
	"cc-by-4.0",
	"cc-by-sa-4.0",
	"epl-2.0",
]);
const TIER3_SPDX = new Set([
	"gpl-1.0-only",
	"gpl-1.0-or-later",
	"gpl-2.0-only",
	"gpl-2.0-or-later",
	"gpl-3.0-only",
	"gpl-3.0-or-later",
	"gpl-1.0",
	"gpl-2.0",
	"gpl-3.0",
	"gpl-1.0+",
	"gpl-2.0+",
	"gpl-3.0+",
	"gplv2",
	"gplv3",
	"agpl-1.0-only",
	"agpl-1.0-or-later",
	"agpl-3.0-only",
	"agpl-3.0-or-later",
	"agpl-3.0",
	"agpl-3.0+",
	"agplv3",
	"sspl-1.0",
	"busl-1.1",
	"bsl-1.1",
	"elastic-2.0",
	"elv2",
	"fsl-1.0-mit",
	"fsl-1.0-apache-2.0",
	"fsl-1.1-mit",
	"fsl-1.1-apache-2.0",
	"fsl-1.1-al2",
	"polyform-noncommercial-1.0.0",
	"polyform-strict-1.0.0",
	"polyform-small-business-1.0.0",
	"polyform-internal-use-1.0.0",
	"polyform-shield-1.0.0",
	"polyform-perimeter-1.0.0",
	"cc-by-nc-1.0",
	"cc-by-nc-2.0",
	"cc-by-nc-3.0",
	"cc-by-nc-4.0",
	"cc-by-nc-sa-1.0",
	"cc-by-nc-sa-2.0",
	"cc-by-nc-sa-3.0",
	"cc-by-nc-sa-4.0",
	"cc-by-nc-nd-1.0",
	"cc-by-nc-nd-2.0",
	"cc-by-nc-nd-3.0",
	"cc-by-nc-nd-4.0",
	"unlicensed",
	"proprietary",
	"noassertion",
	"none",
	"commercial",
]);
const TIER3_PREFIXES = ["gpl-", "agpl-", "sspl-", "busl-", "bsl-1.1", "bsl-1.2", "fsl-", "elastic-", "polyform-", "cc-by-nc"];
const ALLOWED_PERMISSIVE_EXCEPTIONS = new Set([
	"llvm-exception",
	"gcc-exception-3.1",
	"font-exception-2.0",
	"classpath-exception-2.0",
	"universal-foss-exception-1.0",
]);
const TIER3_EXCEPTIONS = new Set(["commons-clause", "commons-clause-1.0", "commons-clause-license-condition-v1.0"]);
const TIER_RANK = { TIER1: 1, TIER2: 2, UNKNOWN: 3, TIER3: 4 };

function classifySpdxAtom(atom) {
	const low = atom.toLowerCase();
	if (TIER1_SPDX.has(low)) return "TIER1";
	if (TIER2_SPDX.has(low)) return "TIER2";
	if (TIER3_SPDX.has(low) || TIER3_PREFIXES.some((prefix) => low.startsWith(prefix))) return "TIER3";
	return "UNKNOWN";
}

export function classifySpdxLicense(expr) {
	if (typeof expr !== "string" || !expr.trim()) return "UNKNOWN";
	const normalized = expr
		.trim()
		.replace(/(?<![A-Za-z0-9._+-])BSD 3-Clause(?![A-Za-z0-9._+-])/g, "BSD-3-Clause")
		.replace(/(?<![A-Za-z0-9._+-])BSD 2-Clause(?![A-Za-z0-9._+-])/g, "BSD-2-Clause")
		.replace(/(?<![A-Za-z0-9._+-])Apache 2\.0(?![A-Za-z0-9._+-])/g, "Apache-2.0")
		.replace(/(?<![A-Za-z0-9._+-])SIL Open Font License 1\.1(?![A-Za-z0-9._+-])/gi, "OFL-1.1");
	const tokens = [];
	let i = 0;
	while (i < normalized.length) {
		const ch = normalized[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "(" || ch === ")") {
			tokens.push({ type: ch, value: ch });
			i++;
			continue;
		}
		const match = /^[A-Za-z0-9._+-]+/.exec(normalized.slice(i));
		if (!match) return /gpl|agpl|sspl|busl|bsl-1\.1|fsl-|polyform|commons[- ]clause|cc-by-nc|unlicensed|proprietary|noassertion/i.test(normalized) ? "TIER3" : "UNKNOWN";
		const word = match[0];
		const upper = word.toUpperCase();
		if (upper === "AND" || upper === "OR" || upper === "WITH") {
			tokens.push({ type: upper, value: upper });
		} else {
			tokens.push({ type: "ID", value: word });
		}
		i += word.length;
	}
	if (!tokens.length) return "UNKNOWN";
	let pos = 0;
	const peek = () => tokens[pos];
	const consume = () => tokens[pos++];

	function parseOr() {
		let left = parseAnd();
		if (!left) return null;
		while (peek()?.type === "OR") {
			consume();
			const right = parseAnd();
			if (!right) return null;
			left = TIER_RANK[left] <= TIER_RANK[right] ? left : right;
		}
		return left;
	}

	function parseAnd() {
		let left = parsePrimary();
		if (!left) return null;
		while (peek()?.type === "AND") {
			consume();
			const right = parsePrimary();
			if (!right) return null;
			left = TIER_RANK[left] >= TIER_RANK[right] ? left : right;
		}
		return left;
	}

	function parsePrimary() {
		const tok = peek();
		if (!tok) return null;
		if (tok.type === "(") {
			consume();
			const inner = parseOr();
			if (!inner || peek()?.type !== ")") return null;
			consume();
			return inner;
		}
		if (tok.type !== "ID") return null;
		consume();
		const baseTier = classifySpdxAtom(tok.value);
		if (peek()?.type === "WITH") {
			consume();
			const exc = consume();
			if (!exc || exc.type !== "ID") return null;
			const excLow = exc.value.toLowerCase();
			if (TIER3_EXCEPTIONS.has(excLow)) return "TIER3";
			if (!ALLOWED_PERMISSIVE_EXCEPTIONS.has(excLow)) return "UNKNOWN";
		}
		return baseTier;
	}

	const result = parseOr();
	if (!result || pos !== tokens.length) {
		return /gpl|agpl|sspl|busl|bsl-1\.1|fsl-|polyform|commons[- ]clause|cc-by-nc|unlicensed|proprietary|noassertion/i.test(normalized) ? "TIER3" : "UNKNOWN";
	}
	return result;
}

function matchesAllowPattern(pkgName, patterns) {
	for (const pattern of patterns) {
		if (pattern.endsWith("*")) {
			if (pkgName.startsWith(pattern.slice(0, -1))) return true;
		} else if (pkgName === pattern) {
			return true;
		}
	}
	return false;
}

function isTestPath(rel) {
	return /(?:^|\/)(?:test|tests|__tests__|examples)(?:\/|$)|\.(?:test|spec)\.[mc]?[jt]sx?$/.test(rel);
}

function readText(rel) {
	return new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(ROOT, rel)));
}

function readJson(rel) {
	return JSON.parse(readText(rel));
}

function regularFile(rel) {
	const stat = fs.lstatSync(path.join(ROOT, rel), { throwIfNoEntry: false });
	return stat?.isFile() && stat.size > 0;
}

function readNotice(rel) {
	return regularFile(rel) ? fs.readFileSync(path.join(ROOT, rel)) : undefined;
}

export function checkDistNotices(read = readNotice) {
	const errors = [];
	for (const [file, canonical] of distNoticeSources) {
		const bytes = read(file);
		const expected = read(canonical);
		if (!bytes?.length) errors.push("Missing or empty required distribution notice: " + file);
		else if (!expected?.length || !bytes.equals(expected)) {
			errors.push(`Distribution notice out of sync with ${canonical}: ${file}`);
		}
	}
	return errors;
}

function* walk(rel) {
	for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const file = path.posix.join(rel, entry.name);
		if (entry.isDirectory()) yield* walk(file);
		else if (entry.isFile()) yield file;
		else throw new Error(`Expected regular file or directory: ${file}`);
	}
}

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function checkDependencies(record, banned, label, transitive = false) {
	const errors = [];
	for (const section of SECTIONS) {
		const deps = record[section];
		if (deps === undefined) continue;
		if (!isObject(deps)) throw new Error(`Invalid dependency map: ${label}:${section}`);
		for (const [name, version] of Object.entries(deps)) {
			// A third-party optional peer declares compatibility. Its installation
			// would have a separate lock record, checked independently below.
			if (transitive && section === "peerDependencies" && record.peerDependenciesMeta?.[name]?.optional === true) {
				continue;
			}
			const alias = /^npm:((?:@[^/]+\/)?[^@]+)(?:@|$)/.exec(version)?.[1];
			if (banned.has(name) || banned.has(alias)) errors.push(`${label}:${section}:${name}`);
			if (TIER3_BANNED_PACKAGE_RE.test(name) || (alias && TIER3_BANNED_PACKAGE_RE.test(alias))) {
				errors.push(`Tier-3 banned package in ${label}:${section}:${name}`);
			}
		}
	}
	return errors;
}

export function checkLock(lock, banned, label, workspaces = [], policy = {}) {
	const { packages } = lock;
	if (lock.lockfileVersion !== 3 || !isObject(packages) || !isObject(packages[""]) || Object.keys(packages).length < 2) {
		throw new Error(`Missing or incomplete npm v3 lock records in ${label}`);
	}
	for (const name of workspaces) {
		if (!isObject(packages[`packages/${name}`])) throw new Error(`Missing workspace ${name} in ${label}`);
	}
	const devAllow = policy.devOnlyLockfileAllowlist ?? [];
	const weakAllow = (policy.allowedWeakCopyleft ?? []).map((entry) => (typeof entry === "string" ? entry : entry.package));
	const errors = [];
	for (const [key, pkg] of Object.entries(packages)) {
		if (!isObject(pkg)) throw new Error(`Invalid lock record: ${label}:${key}`);
		const installed = key.replace(/^.*node_modules\//, "");
		const pkgName = typeof pkg.name === "string" && pkg.name ? pkg.name : installed;
		if (banned.has(installed) || banned.has(pkg.name)) errors.push(`${label}:${key}`);
		if (key.includes("node_modules/") && !pkg.link) {
			if (TIER3_BANNED_PACKAGE_RE.test(pkgName)) {
				errors.push(`Tier-3 banned lockfile package ${label}:${key}`);
			}
			if (typeof pkg.version === "string" && /^(?:git\+|github:|file:|https?:)/i.test(pkg.version)) {
				errors.push(`Non-registry dependency spec (${pkg.version}) in ${label}:${key}`);
			}
			if (typeof pkg.resolved === "string" && !pkg.resolved.startsWith("https://registry.npmjs.org/")) {
				errors.push(`Non-registry resolved tarball (${pkg.resolved}) in ${label}:${key}`);
			}
			if (typeof pkg.license !== "string" || !pkg.license.trim()) {
				errors.push(`Missing license in ${label}:${key}`);
			} else {
				const tier = classifySpdxLicense(pkg.license);
				if (tier === "TIER3") {
					errors.push(`Tier-3 license (${pkg.license}) in ${label}:${key}`);
				} else if (tier === "TIER2") {
					const allowedAsDev = pkg.dev === true && matchesAllowPattern(pkgName, devAllow);
					const allowedAsWeak = matchesAllowPattern(pkgName, weakAllow);
					if (!allowedAsDev && !allowedAsWeak) {
						errors.push(`Unregistered Tier-2 license (${pkg.license}) in ${label}:${key} (dev=${Boolean(pkg.dev)})`);
					}
				} else if (tier === "UNKNOWN") {
					errors.push(`Unclassified license (${pkg.license}) in ${label}:${key}`);
				}
			}
		}
		errors.push(...checkDependencies(pkg, banned, `${label}:${key}`, key.includes("node_modules/")));
	}
	return errors;
}

export function requiredOutputs(platform = process.platform, arch = process.arch) {
	const targets = WORKSPACES.flatMap((name) => [`packages/${name}/dist/index.js`, `packages/${name}/dist/index.d.ts`]);
	for (const name of ["cli.js", "cli-runtime.js", "rpc-entry.js", "index.js", "chunks/codemode-worker.js", "chunks/image-resize-worker.js"]) {
		targets.push(BUNDLE + name);
	}
	if (["darwin", "linux", "win32"].includes(platform) && ["x64", "arm64"].includes(arch)) {
		const filename = platform === "linux" ? "linux-platform-x11" : `${platform}-platform`;
		targets.push(`packages/tui/dist/native/${platform}-${arch}/${filename}.node`);
	}
	return targets;
}

export function domainPattern(domains) {
	if (!Array.isArray(domains) || !domains.length) throw new Error("No banned domain rules");
	const escaped = domains.map((domain) => domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`(?<![a-z0-9_-])(?:${escaped.join("|")})(?![a-z0-9_-])`, "i");
}

// A selector list applies to the default export unless every member is
// explicitly scoped to an alternate palette. Nested style blocks stay in scope.
export function defaultStyles(css) {
	return css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/([^{}]+)\{([^{}]*)\}/g, (rule, selectors) => {
		const alternate = selectors.split(",").every((s) => /^html:not\(\[data-monochrome\]\)(?=\s|[.#:>+~[]|$)/.test(s.trim()));
		return alternate ? "" : rule;
	});
}

export function colors(text) {
	const violations = new Set();
	let count = 0;
	for (const [hex] of text.matchAll(/(?<!&)#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})\b/gi)) {
		const width = hex.length > 5 ? 2 : 1;
		const rgb = hex.toLowerCase().slice(1, 1 + width * 3);
		if (rgb !== rgb.slice(0, width).repeat(3)) violations.add(hex);
		count++;
	}
	for (const [token, r, g, b] of text.matchAll(/\brgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)/gi)) {
		if (r !== g || r !== b) violations.add(token);
		count++;
	}
	return { count, violations: [...violations] };
}

export function checkPalette(data, mode) {
	const ground = mode === "dark" ? "#000000" : "#ffffff";
	const fgStrong = mode === "dark" ? "#ffffff" : "#000000";
	const errors = [];
	if (data.appearance !== mode || !isObject(data.vars) || !isObject(data.colors)) throw new Error(`Invalid ${mode} palette`);
	const token = (name) => data.vars[data.colors[name]] ?? data.colors[name];
	for (const name of Object.keys(data.colors)) {
		if (!/^#([0-9a-f]{2})\1\1$/i.test(token(name))) errors.push(`Invalid monochrome color for ${name}`);
	}
	for (const [key, value] of Object.entries({
		userMessageBg: ground, searchMatchBg: fgStrong, searchMatchText: ground, selectedBg: fgStrong,
		text: mode === "dark" ? "#ebebeb" : "#141414",
	})) {
		if (token(key)?.toLowerCase() !== value) errors.push(`Expected ${key} to be ${value}`);
	}
	return errors;
}

const MONOCHROME_TARGETS = [
	"packages/ai/src/utils/oauth-page.ts",
	THEME + "mono-dark.json",
	THEME + "mono-light.json",
	THEME + "system-theme.ts",
	THEME + "theme.ts",
	THEME + "theme-controller.ts",
	THEME + "apple-terminal-chrome.ts",
	"packages/coding-agent/src/modes/interactive/components/pi-logo.ts",
	"packages/coding-agent/src/modes/interactive/components/provider-brand.ts",
	EXPORT + "index.ts",
	EXPORT + "template.css",
	EXPORT + "template.html",
	EXPORT + "template.js",
	EXPORT + "ansi-to-html.ts",
];

export function checkStyles(raw) {
	const errors = [];
	if (/\b(?:okhsl|hsl|hsla|oklch|lch|lab|oklab)\(/i.test(raw)) errors.push("non-RGB color function");
	if (/\bbox-shadow\s*:\s*(?!none\b)\S/i.test(raw)) errors.push("box shadow");
	if (/\b(?:border(?:-(?:top|right|bottom|left|block|inline))?(?:-width)?|outline(?:-width)?)\s*:[^;{}\n]*?(?:[1-9]\d*(?:\.\d+)?|\d*\.\d*[1-9]\d*)(?:px|em|rem)\b/i.test(raw)) {
		errors.push("nonzero CSS border or outline");
	}
	return errors;
}

const UPSTREAM_BRAND_CHECKS = [
	{ file: "packages/coding-agent/src/core/system-prompt.ts", forbidden: [/\brunning inside pi\b/, "Pi documentation", /\breading pi docs\b/] },
	{ file: "packages/coding-agent/src/config.ts", forbidden: ["earendil-works/pi/releases"] },
	{ file: "packages/ai/src/cli.ts", forbidden: ["npx @earendil-works/pi-ai"] },
	{ file: "packages/ai/src/auth/oauth/openai-chatgpt.ts", forbidden: [/\banother pi session\b/] },
	{ file: "packages/coding-agent/src/migrations.ts", forbidden: ["github.com/earendil-works/pi"] },
	{ file: "packages/coding-agent/src/core/resource-loader.ts", forbidden: ["`pi config`"] },
	{ file: "packages/coding-agent/src/core/package-manager.ts", forbidden: [/\bwhile pi runs\b/, "`pi install"] },
	{ file: "packages/coding-agent/src/core/settings-schema.ts", forbidden: ["`pi update`", /\bupdate Pi itself\b/] },
	{ file: "packages/coding-agent/src/core/mcp-config-schema.ts", forbidden: ["Pi MCP Servers"] },
	{ file: "packages/coding-agent/src/modes/interactive/theme/theme-schema.ts", forbidden: ["Pi Coding Agent Theme"] },
	{ file: "packages/coding-agent/src/modes/interactive/components/first-time-setup.ts", forbidden: [/\bwithin Pi\b/] },
	{ file: "packages/coding-agent/src/modes/interactive/interactive-mode.ts", forbidden: ["crafted for Pi", "Earendil Works"] },
	{ file: "packages/coding-agent/src/modes/interactive/bug-report.ts", forbidden: ["Pi developers", "Earendil", "pi version"] },
	{ file: "packages/coding-agent/src/core/tools/bash.ts", forbidden: ["PI_* environment variables"] },
	{ file: "packages/coding-agent/src/core/tools/powershell.ts", forbidden: ["PI_* environment variables"] },
	{ file: "packages/coding-agent/src/core/export-html/template.js", forbidden: ["pi-url-params", "pi-share-base-url", "pi-share:v1"] },
	{ file: "packages/coding-agent/CHANGELOG.md", forbidden: [/\bRadius\b/i, /\bEarendil\b/i, /pi\.dev/i, /\bpi\s+(?:update|auth|--session)\b/i] },
];

export function checkRootLicense(raw) {
	const errors = [];
	const lines = raw.split(/\r?\n/);
	const bodyIndex = lines.findIndex((line) => line.trim().startsWith("Permission is hereby granted"));
	if (bodyIndex < 0) {
		errors.push("Root LICENSE missing MIT permission text");
		return errors;
	}
	let hasCopyright = false;
	for (const headerLine of lines.slice(0, bodyIndex)) {
		const trimmed = headerLine.trim();
		if (trimmed === "" || trimmed === "MIT License" || trimmed === "The MIT License (MIT)") continue;
		if (trimmed.startsWith("Copyright ")) {
			hasCopyright = true;
			continue;
		}
		errors.push(`Root LICENSE contains unexpected text before MIT body: ${trimmed}`);
	}
	if (!hasCopyright) errors.push("Root LICENSE missing Copyright notice");
	const normalized = lines.slice(bodyIndex).join(" ").trim().replace(/\s+/g, " ");
	if (normalized !== SPDX_MIT_BODY) {
		errors.push("Root LICENSE deviates from canonical SPDX MIT license text");
	}
	return errors;
}

export function checkRootNotice(raw) {
	const errors = [];
	if (!raw || raw.trim().length < 50) {
		errors.push("Root NOTICE is missing or incomplete");
		return errors;
	}
	for (const required of ["Earendil Inc.", "earendil-works/pi", "THIRD_PARTY_LICENSES.txt"]) {
		if (!raw.includes(required)) {
			errors.push(`Root NOTICE missing required attribution fragment: ${required}`);
		}
	}
	return errors;
}

export function checkThirdPartyLicenses(raw) {
	const errors = [];
	if (!raw || raw.trim().length < 100) {
		errors.push("THIRD_PARTY_LICENSES.txt is missing or incomplete");
		return errors;
	}
	for (const required of [
		"highlight.min.js",
		"BSD 3-Clause License",
		"Ivan Sagalaev",
		"Redistribution and use in source and binary forms, with or without",
		"THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS",
		"Vercel AI SDK",
		"Apache-2.0 Section 4(b)",
		"packages/ai/THIRD_PARTY_NOTICES/APACHE-2.0.txt",
		"partial-json-parser-js",
		"packages/schema/src/coerce.ts",
		"lightningcss",
		"MPL-2.0",
		"https://github.com/parcel-bundler/lightningcss",
	]) {
		if (!raw.includes(required)) {
			errors.push(`THIRD_PARTY_LICENSES.txt missing required notice fragment: ${required}`);
		}
	}
	return errors;
}

export function checkBannedCredentialsAndSourcemaps(text, rel) {
	const errors = [];
	if (INLINE_SOURCEMAP_RE.test(text)) {
		errors.push("Inline base64 sourcemap: " + rel);
	}
	for (const { label, pattern } of BANNED_CREDENTIAL_RULES) {
		if (pattern.test(text)) {
			errors.push(`Banned credential or spoofed header (${label}): ${rel}`);
		}
	}
	const testFile = isTestPath(rel);
	for (const { label, pattern, skipTests } of PROVENANCE_LEAK_RULES) {
		if (skipTests && testFile) continue;
		if (pattern.test(text)) {
			errors.push(`Leaked provenance or internal marker (${label}): ${rel}`);
		}
	}
	return errors;
}

export function discoverVendorDirs(files) {
	const dirs = new Set();
	for (const rel of files) {
		const parts = rel.split("/");
		for (let i = 0; i < parts.length - 1; i++) {
			if (parts[i] === "vendor" || parts[i] === "third_party") {
				dirs.add(parts.slice(0, i + 1).join("/"));
			}
		}
	}
	return [...dirs].sort();
}

export function checkOAuthClientIds(oauthFiles, allowedEntries, thirdPartyText) {
	const errors = [];
	const allowedById = new Map();
	for (const entry of allowedEntries ?? []) {
		if (typeof entry === "string") {
			allowedById.set(entry, { clientId: entry, envOverride: null });
		} else {
			allowedById.set(entry.clientId, entry);
		}
	}
	const combinedSource = oauthFiles.map((file) => file.text).join("\n");
	for (const { rel, text } of oauthFiles) {
		// Match constant assignments like `const DEFAULT_CLIENT_ID = "..."` (skip `*_ENV = "PIGNULL_..."`)
		for (const match of text.matchAll(/\b(?:DEFAULT_|DYNAMIC_|OAUTH_)?[A-Z0-9_]*CLIENT_ID\b(?!_ENV)\s*=\s*["']([^"']+)["']/g)) {
			const literal = match[1];
			if (!allowedById.has(literal)) {
				errors.push(`Unregistered OAuth client ID literal "${literal}" in ${rel}`);
			}
		}
		// Match literal `client_id: "..."` or `clientId: "..."`
		for (const match of text.matchAll(/\b(?:client_id|clientId)\s*:\s*["']([^"']+)["']/g)) {
			const literal = match[1];
			if (!allowedById.has(literal)) {
				errors.push(`Unregistered inline OAuth client_id literal "${literal}" in ${rel}`);
			}
		}
	}
	for (const [clientId, entry] of allowedById.entries()) {
		if (!combinedSource.includes(clientId)) {
			errors.push(`Stale allowedOAuthClientIds entry not found in OAuth sources: ${clientId}`);
		}
		if (entry.envOverride && !combinedSource.includes(entry.envOverride)) {
			errors.push(`OAuth envOverride "${entry.envOverride}" not wired in OAuth sources for ${clientId}`);
		}
		if (thirdPartyText) {
			if (!thirdPartyText.includes(clientId)) {
				errors.push(`allowedOAuthClientIds entry "${clientId}" missing from THIRD_PARTY_LICENSES.txt`);
			}
			if (entry.envOverride && !thirdPartyText.includes(entry.envOverride)) {
				errors.push(`OAuth envOverride "${entry.envOverride}" missing from THIRD_PARTY_LICENSES.txt`);
			}
		}
	}
	return errors;
}

// Source-only checkouts contain no distribution directories. Once any exists,
// require every workspace output and run the complete distribution audit.
export function distributionRoots(allowMissing, inspect = (rel) =>
	fs.lstatSync(path.join(ROOT, rel), { throwIfNoEntry: false }),
) {
	const roots = WORKSPACES.map((name) => "packages/" + name + "/dist");
	const present = roots.filter((root) => {
		const stat = inspect(root);
		if (!stat) return false;
		if (!stat.isDirectory()) throw new Error("Expected a regular distribution directory: " + root);
		return true;
	});
	if (allowMissing && present.length === 0) return [];
	if (present.length !== roots.length) throw new Error("Missing distribution directories. Run the build first.");
	return roots;
}

export function auditWorkspace({ allowMissingDist = false } = {}) {
	const { strip, stubs, files } = inspectRepository();
	const banned = new Set(strip.bannedDependencies.js);
	const domains = domainPattern(strip.bannedDomains);
	const errors = [];
	if (!regularFile("LICENSE")) {
		errors.push("Missing root LICENSE");
	} else {
		errors.push(...checkRootLicense(readText("LICENSE")));
	}
	if (!regularFile("NOTICE")) {
		errors.push("Missing root NOTICE");
	} else {
		errors.push(...checkRootNotice(readText("NOTICE")));
	}
	let thirdPartyText = "";
	if (!regularFile("THIRD_PARTY_LICENSES.txt")) {
		errors.push("Missing root THIRD_PARTY_LICENSES.txt");
	} else {
		thirdPartyText = readText("THIRD_PARTY_LICENSES.txt");
		errors.push(...checkThirdPartyLicenses(thirdPartyText));
	}
	if (!regularFile("packages/ai/THIRD_PARTY_NOTICES/APACHE-2.0.txt")) {
		errors.push("Missing tracked Apache-2.0 license text: packages/ai/THIRD_PARTY_NOTICES/APACHE-2.0.txt");
	} else {
		const apacheText = readText("packages/ai/THIRD_PARTY_NOTICES/APACHE-2.0.txt");
		if (!apacheText.includes("Apache License") || !apacheText.includes("Version 2.0, January 2004")) {
			errors.push("Tracked packages/ai/THIRD_PARTY_NOTICES/APACHE-2.0.txt is not canonical Apache-2.0 text");
		}
	}

	// Auto-discover ALL vendor/ and third_party/ directories and require registration + LICENSE*
	const allowedVendorSet = new Set(strip.allowedVendorDirs ?? []);
	const discoveredVendors = discoverVendorDirs(files);
	for (const vdir of discoveredVendors) {
		if (!allowedVendorSet.has(vdir)) {
			errors.push("Unregistered vendored directory (add to allowedVendorDirs): " + vdir);
		}
	}
	for (const vendorDir of new Set([...allowedVendorSet, ...discoveredVendors])) {
		const absDir = path.join(ROOT, vendorDir);
		const stat = fs.lstatSync(absDir, { throwIfNoEntry: false });
		if (!stat?.isDirectory()) {
			errors.push("Missing allowed vendor directory: " + vendorDir);
			continue;
		}
		const hasLicense = fs.readdirSync(absDir).some((entry) => /^(?:LICENSE|COPYING)/i.test(entry) && regularFile(path.posix.join(vendorDir, entry)));
		if (!hasLicense) errors.push("Vendored directory missing LICENSE/COPYING file: " + vendorDir);
	}

	const targets = new Set([...MONOCHROME_TARGETS, ...stubs.themeOverrides.map((entry) => entry.path)]);
	const packageFiles = files.filter((rel) => path.basename(rel) === "package.json");
	const workspaceManifests = new Set(WORKSPACES.map((name) => "packages/" + name + "/package.json"));
	for (const rel of ["package.json", ...workspaceManifests]) {
		if (!packageFiles.includes(rel)) errors.push("Missing workspace manifest: " + rel);
	}
	for (const rel of packageFiles) {
		const pkg = readJson(rel);
		errors.push(...checkDependencies(pkg, banned, rel));
		const pkgName = typeof pkg.name === "string" ? pkg.name : "";
		if (rel === "package.json" && pkg.license !== "MIT") {
			errors.push(`Root package.json must declare "license": "MIT" (found ${JSON.stringify(pkg.license)})`);
		}
		if (typeof pkg.license === "string" && pkg.license.trim() && classifySpdxLicense(pkg.license) === "TIER3") {
			errors.push(`Tier-3 license (${pkg.license}) declared in ${rel}`);
		}
		if (
			(workspaceManifests.has(rel) || PROTECTED_PACKAGE_SCOPES.some((scope) => pkgName.startsWith(scope))) &&
			pkg.private !== true
		) {
			errors.push(`Workspace or scoped manifest missing "private": true: ${rel}`);
		}
	}
	const lockPolicy = {
		devOnlyLockfileAllowlist: strip.devOnlyLockfileAllowlist ?? [],
		allowedWeakCopyleft: strip.allowedWeakCopyleft ?? [],
	};
	for (const rel of new Set(["package-lock.json", ...files.filter((f) => f.endsWith("/package-lock.json"))])) {
		errors.push(...checkLock(readJson(rel), banned, rel, rel === "package-lock.json" ? WORKSPACES : [], lockPolicy));
	}

	const roots = distributionRoots(allowMissingDist);
	const dependenciesAbsent = !roots.length && !fs.lstatSync(path.join(ROOT, "node_modules"), { throwIfNoEntry: false });
	const pinnedDigests = strip.pinnedBinaryDigests ?? {};
	const trackedSet = new Set(files);
	// Verify all pinned digests (tracked binaries must exist; node_modules entries verified when installed)
	for (const [rel, expected] of Object.entries(pinnedDigests)) {
		if (dependenciesAbsent && rel.startsWith("node_modules/") && !trackedSet.has(rel)) continue;
		const absPath = path.join(ROOT, rel);
		if (!fs.existsSync(absPath)) {
			errors.push("Missing pinned binary: " + rel);
			continue;
		}
		const actual = crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
		if (actual !== expected) errors.push("Digest mismatch: " + rel);
	}

	let sourceCount = 0;
	let binaryCount = 0;
	const oauthFiles = [];
	for (const rel of files) {
		if (BANNED_ARTIFACT_PATH_RE.test(rel)) errors.push("Banned binary or extension path: " + rel);
		const bytes = fs.readFileSync(path.join(ROOT, rel));
		const isBinary = TRACKED_BINARY_EXTS.test(rel) || (bytes.includes(0) && !SOURCE.test(rel));
		if (isBinary) {
			binaryCount++;
			if (!Object.hasOwn(pinnedDigests, rel)) {
				errors.push("Unpinned tracked binary/font/media file (add to pinnedBinaryDigests): " + rel);
			}
			if (FONT_EXTS.test(rel)) {
				const parentDir = path.dirname(path.join(ROOT, rel));
				const searchDirs = [parentDir];
				if (parentDir !== ROOT && path.dirname(parentDir).startsWith(ROOT)) {
					searchDirs.push(path.dirname(parentDir));
				}
				const hasFontLicense = searchDirs.some((dir) =>
					fs.readdirSync(dir).some((entry) => /(?:OFL\.txt$|^LICENSE)/i.test(entry) && fs.statSync(path.join(dir, entry)).isFile()),
				);
				if (!hasFontLicense) errors.push("Checked-in font missing adjacent *-OFL.txt / LICENSE: " + rel);
			}
			continue;
		}
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		sourceCount++;
		if (/^packages\/[^/]+\/(?:src|examples)\/.*\.[cm]?[jt]sx?$/.test(rel)) {
			oauthFiles.push({ rel, text });
		}
		if (BIDI.test(text)) errors.push("Unexpected Unicode control: " + rel);
		if (SOURCE.test(rel) && !AUDIT_SELF_FILES.has(rel)) {
			errors.push(...checkBannedCredentialsAndSourcemaps(text, rel));
		}
		// Fixture transcripts, test cases and examples contain sample paths and network requests.
		if (/\/(?:test|examples)\/|\.(?:test|spec)\.[mc]?[jt]sx?$/.test(rel)) continue;
		const docSample = rel === "packages/coding-agent/docs/rpc-commands.md"
			? text.replace(/\/(?:Users\/foo|home\/(?:me2|example))\//g, "/home-example/")
			: text;
		if (/(?:\/Users\/|\/home\/|\\Users\\)/i.test(docSample) && PERSONAL.test(docSample)) errors.push("Personal path: " + rel);
		if (!SOURCE.test(rel) || ["strip-manifest.json", "scripts/test-egress.mjs"].includes(rel)) continue;
		const code = /\.[cm]?[jt]sx?$/.test(rel) ? text.replace(/^\s*(?:\/\/|\*).*$/gm, "") : text;
		if (domains.test(code) || (/https?:\/\//i.test(text) && text.split("\n").some((line) => /https?:\/\//i.test(line) && domains.test(line)))) errors.push("Banned domain: " + rel);
		if (rel.startsWith("packages/coding-agent/src/") && /\bchalk\.(red|yellow|green|cyan|blue|magenta|rgb|hex)\b/.test(text)) {
			errors.push("Chromatic Chalk color call: " + rel);
		}
		if (rel.includes("/src/") && /\bPi (?:Coding Agent|documentation|developers|MCP Servers)|\b(?:running inside|another) pi\b|\bEarendil Works\b/.test(code)) {
			errors.push("Upstream product name: " + rel);
		}
	}
	errors.push(...checkOAuthClientIds(oauthFiles, strip.allowedOAuthClientIds, thirdPartyText));

	for (const { file, forbidden } of UPSTREAM_BRAND_CHECKS) {
		const text = readText(file);
		if (forbidden.some((item) => (typeof item === "string" ? text.includes(item) : item.test(text)))) {
			errors.push("Upstream branding: " + file);
		}
	}
	for (const rel of targets) {
		const raw = readText(rel);
		const active = rel.endsWith(".css") ? defaultStyles(raw) : raw.replace(/^\s*(?:\/\/|\*).*$/gm, "");
		if (colors(active).violations.length) errors.push("Chromatic color: " + rel);
		if (rel.endsWith("oauth-page.ts") && /<svg\b/i.test(raw)) errors.push("Unexpected OAuth logo: " + rel);
		if (/\.(css|html|json)$|(?:oauth-page|system-theme)\.ts$/.test(rel)) {
			for (const issue of checkStyles(active)) errors.push(issue + ": " + rel);
		}
	}
	for (const mode of ["dark", "light"]) errors.push(...checkPalette(readJson(THEME + "mono-" + mode + ".json"), mode));

	if (!roots.length) console.log("Source-only audit. No distribution directories present.");
	if (dependenciesAbsent) console.log("Dependencies not installed. Installed binaries were not checked.");
	for (const rel of roots.length ? requiredOutputs() : []) {
		if (!regularFile(rel)) errors.push("Missing or empty build output: " + rel);
	}
	if (roots.length) errors.push(...checkDistNotices());
	const distDeletedRules = strip.deletePaths.flatMap((entry) => {
		const clean = entry.replace(/\/$/, "");
		const rules = [clean];
		if (/^packages\/[^/]+\/src\//.test(clean)) {
			const mapped = clean.replace(/^(packages\/[^/]+)\/src\//, "$1/dist/");
			rules.push(mapped);
			if (mapped.endsWith(".ts")) {
				rules.push(mapped.slice(0, -3) + ".js", mapped.slice(0, -3) + ".d.ts");
			}
		}
		return rules;
	});
	const pinnedDigestValues = new Set(Object.values(pinnedDigests));
	let distCount = 0;
	for (const root of roots) {
		for (const rel of walk(root)) {
			if (BANNED_ARTIFACT_PATH_RE.test(rel)) errors.push("Banned binary or extension in distribution: " + rel);
			if (distDeletedRules.some((rule) => rel === rule || rel.startsWith(rule + "/"))) {
				errors.push("Deleted path present in distribution: " + rel);
			}
			const bytes = fs.readFileSync(path.join(ROOT, rel));
			if (TRACKED_BINARY_EXTS.test(rel)) {
				const isBuiltNativeAddon = /^packages\/tui\/dist\/native\/(?:darwin|linux|win32)-(?:arm64|x64)\/(?:darwin-platform|linux-platform-x11|win32-platform)\.node$/.test(rel);
				const digest = crypto.createHash("sha256").update(bytes).digest("hex");
				if (!isBuiltNativeAddon && !pinnedDigestValues.has(digest)) {
					errors.push(`Unpinned binary asset in distribution: ${rel} (sha256=${digest})`);
				}
			}
			const content = SOURCE.test(rel) ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : bytes.toString("latin1");
			if (domains.test(content)) errors.push("Banned domain in distribution: " + rel);
			if (SOURCE.test(rel)) errors.push(...checkBannedCredentialsAndSourcemaps(content, rel));
			distCount++;
		}
	}
	console.log(`Scanned ${sourceCount} text files, ${packageFiles.length} manifests, ${targets.size} theme files and ${distCount} build files. ${binaryCount} tracked binary assets verified (${Object.keys(pinnedDigests).length} pinned, ${trackedSet.size} tracked paths).`);
	if (errors.length) throw new Error(`Static audit failed (${errors.length}):\n${errors.slice(0, 60).join("\n")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
	auditWorkspace({ allowMissingDist: process.argv.includes("--allow-missing-dist") });
}
