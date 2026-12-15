#!/usr/bin/env node
/**
 * Reconcile a selected upstream revision into a clean scrubbed-baseline checkout
 * using an ephemeral scrubbed ORT cherry-pick without attaching upstream ancestry.
 * Leaves the staged result pending review in SYNC_AUDIT_DIFF.md.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = "SYNC_AUDIT_DIFF.md";
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const contract = read("gnull-contract.json");
const manifest = read("strip-manifest.json");
const stubs = read("fork-stubs-manifest.json");

function requireState(ok, message) {
	if (!ok) throw new Error(message);
}

// Capture Git's output. Only fixed labels and escaped metadata go into the report.
function git(args, input, allowed = [0], extraEnv = undefined) {
	const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
	const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", input, env, maxBuffer: 128 * 1024 * 1024 });
	requireState(!result.error && allowed.includes(result.status), "Git operation failed (" + args[0] + ").");
	return result.stdout;
}

function gitStatus(args, extraEnv = undefined) {
	const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
	return spawnSync("git", args, { cwd: ROOT, encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024 }).status;
}

function records(output) {
	if (!output) return [];
	requireState(output.endsWith("\0") && !output.includes("\uFFFD"), "Invalid Git path data.");
	return output.slice(0, -1).split("\0");
}

function changePaths(command, files) {
	if (files.length === 0) return;
	git(["--literal-pathspecs", ...command, "--pathspec-from-file=-", "--pathspec-file-nul"], files.join("\0") + "\0");
}

function pathRule(value) {
	requireState(typeof value === "string" && !value.includes("\0"), "Invalid manifest path.");
	const rel = value.replace(/\/$/, "");
	requireState(!rel.split("/").some((part) => ["", ".", "..", ".git"].includes(part)), "Invalid manifest path.");
	return rel;
}

const editorPaths = [
	".agents",
	".claude",
	".cursor",
	".cursorrules",
	".codex",
	".opencode",
	".gemini",
	".vscode",
	".zed",
	"CLAUDE.md",
	"skills",
	".github/copilot-instructions.md",
	"UPSTREAM_MERGE_REPORT.md",
	REPORT,
];

const deleted = [...new Set([...manifest.deletePaths, ...editorPaths].map(pathRule))];
const themes = new Set(stubs.themeOverrides.map((entry) => pathRule(entry.path)));
const protectedPaths = new Set(
	[
		...stubs.protectedStubs,
		...(stubs.preserveUntouched ?? []),
		...themes,
		...contract.securityModules,
		...manifest.preserveWorkflows,
		"AGENTS.md",
		"LICENSE",
		"NOTICE",
		"THIRD_PARTY_LICENSES.txt",
		"README.md",
		"SECURITY.md",
		"CONTRIBUTING.md",
		"PRIVACY_AUDIT.md",
		"gnull-contract.json",
		"strip-manifest.json",
		"fork-stubs-manifest.json",
		"Justfile",
		"scripts/sync-upstream.mjs",
	].map(pathRule),
);

function removeOnMerge(file) {
	if (/(^|\/)\.gitmodules$/i.test(file)) return true;
	if (/(^|\/)\.(agents|claude|cursor|cursorrules|codex|opencode|gemini|vscode|zed)(\/|$)/i.test(file)) return true;
	if (file !== "AGENTS.md" && /(^|\/)(AGENTS|CLAUDE)\.md$/i.test(file)) return true;
	if (/(^|\/)UPSTREAM_[A-Z0-9_]+\.md$/i.test(file)) return true;
	if ((file === ".github" || file.startsWith(".github/")) && !protectedPaths.has(file)) return true;
	return deleted.some((prefix) => file === prefix || file.startsWith(prefix + "/"));
}

// Identify files for passive audit without including raw source fragments or active Markdown.
const patterns = {
	license: "(GPL|AGPL|LGPL|SSPL|BSL|BUSL|FSL|MPL|OFL|CC-BY|PolyForm|Commons-Clause|UNLICENSED|NOASSERTION|SPDX-License-Identifier)|\"license\"[[:space:]]*:",
	provenance: "sourceMappingURL=data:|slack\\.com/archives|ported from|forked from",
	oauth: "client_id|clientId|OAUTH_CLIENT_ID|Copilot-Integration-Id|Editor-Plugin-Version|Editor-Version|device_code",
	network: "https?://|fetch[(]|HttpClient|WebSocket|net[.]connect|tls[.]connect|dns[.]|dgram|socket",
	domain: manifest.bannedDomains.map((domain) => domain.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&")).join("|"),
	process: "spawn|child_process|worker_threads|execFile|subprocess",
	reporting: "posthog|sentry|telemetry|statsig|analytics|autoUpdater",
	storage: "homedir|HOME|Keychain|LaunchAgents|writeFile|mkdir|userData",
	appearance: "theme|palette|color:|background:|border:|box-shadow|<button|<dialog",
	dependencies: "preinstall|postinstall|prepare|install-script|optionalDependencies",
	package: Object.values(manifest.bannedDependencies)
		.flat()
		.map((dep) => dep.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&"))
		.join("|"),
};

function escaped(name) {
	return JSON.stringify(name).replace(
		/[^\x20-\x7e]|[\x60<>&]/g,
		(c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
	);
}

function summarize(revisions, env) {
	const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", ...revisions];
	const entries = records(git([...args, "--name-status", "--"], undefined, [0], env));
	const labels = new Map();
	for (const [label, pattern] of Object.entries(patterns)) {
		if (!pattern) continue;
		const paths = records(
			git([
				...args,
				"--name-only",
				"-i",
				"-G" + pattern,
				"--",
				".",
				":(exclude)**/AGENTS.md",
				":(exclude)**/CLAUDE.md",
				":(exclude)**/SKILL.md",
			], undefined, [0], env),
		);
		for (const name of paths) {
			if (!labels.has(name)) labels.set(name, []);
			labels.get(name).push(label);
		}
	}
	const lines = [];
	for (let i = 0; i < entries.length; i += 2) {
		const name = entries[i + 1];
		const tags = new Set(labels.get(name) || []);
		if (removeOnMerge(name)) tags.add("removed");
		if (protectedPaths.has(name)) tags.add("protected");
		if (themes.has(name)) tags.add("theme");
		if (/(^|\/)(LICENSE|COPYING|NOTICE|THIRD_PARTY|CONTRIBUTING|README)/i.test(name)) tags.add("license");
		if (/\.(wasm|node|so|dylib|dll|exe|pdf|woff2?|ttf|otf|mp3|wav|mp4|png|jpe?g|gif|ico|icns|sqlite|db)$/i.test(name)) {
			tags.add("binary");
		}
		if (/(^|\/)(vendor|third_party)(\/|$)/i.test(name)) tags.add("vendor");
		if (/(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/i.test(name) || /(^|\/)\.(agents|claude|cursor|codex|opencode|gemini)(\/|$)/i.test(name)) {
			tags.add("agent-instructions");
		}
		if (/(^|\/)\.gitmodules$/i.test(name)) tags.add("gitmodules");
		if (/(^|\/)(package\.json|.*lock.*)$/i.test(name)) tags.add("dependency-file");
		if (/\.(css|html|svg)$/i.test(name)) tags.add("ui");
		lines.push([entries[i], escaped(name), ...tags].join(" "));
	}
	return lines;
}

function buildScrubbedTree(commitSha, tmpIndex, env) {
	const indexEnv = { ...env, GIT_WORK_TREE: ROOT, GIT_INDEX_FILE: tmpIndex };
	fs.rmSync(tmpIndex, { force: true });
	git(["read-tree", commitSha], undefined, [0], indexEnv);
	const entries = records(git(["ls-files", "--stage", "-z"], undefined, [0], indexEnv));
	const toDrop = entries.flatMap((entry) => {
		const file = entry.slice(entry.indexOf("\t") + 1);
		return entry.startsWith("160000 ") || protectedPaths.has(file) || removeOnMerge(file) ? [file] : [];
	});
	if (toDrop.length > 0) {
		git(["update-index", "--force-remove", "-z", "--stdin"], toDrop.join("\0") + "\0", [0], indexEnv);
	}
	return git(["write-tree"], undefined, [0], indexEnv).trim();
}

// The local index may reference blobs that only exist in the disposable
// repository. Import those blobs (including conflict stages), never commits,
// upstream tags, or content dropped during scrubbing. No local GC is needed.
function retainIndexBlobs(source, tmpDir) {
	const entries = records(git(["ls-files", "--stage", "-z"], undefined, [0], source));
	const ids = new Set(entries.filter((entry) => !entry.startsWith("160000 ")).map((entry) => entry.split(" ")[1]));
	const report = git(["cat-file", "--batch-check=%(objectname)"], [...ids].join("\n") + "\n");
	const missing = report.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]);
	if (!missing.length) return;
	// Stream binary data from disk. A fixed stdout buffer could truncate a large import.
	const prefix = path.join(tmpDir, "staged");
	const hash = git(["pack-objects", prefix], missing.join("\n") + "\n", [0], source).trim();
	requireState(/^[a-f0-9]{40,64}$/.test(hash), "Could not collect staged file data.");
	const fd = fs.openSync(prefix + "-" + hash + ".pack", "r");
	try {
		const saved = spawnSync("git", ["index-pack", "--stdin"], { cwd: ROOT, stdio: [fd, "pipe", "pipe"] });
		requireState(saved.status === 0, "Could not preserve staged file data.");
	} finally {
		fs.closeSync(fd);
	}
}

function sync(argv) {
	const explicitSha = argv[0] === "--sha";
	const ref = argv[explicitSha ? 1 : 0];
	const policy = contract.refPolicy;
	const sha = policy.allowSha && /^[a-fA-F0-9]{40}$/.test(ref) && new RegExp(policy.shaRegex).test(ref);
	requireState(
		argv.length === (explicitSha ? 2 : 1) &&
			(sha || (!explicitSha && /^v[A-Za-z0-9.-]+$/.test(ref) && new RegExp(policy.tagRegex).test(ref))),
		"Expected a release tag or full commit SHA.",
	);
	requireState(
		contract.schemaVersion === 2 &&
			manifest.version === 2 &&
			manifest.deletePaths.length &&
			contract.securityModules.length &&
			stubs.version >= 1 &&
			stubs.protectedStubs.includes("AGENTS.md") &&
			themes.size &&
			manifest.preserveWorkflows.includes(".github/workflows/ci.yml") &&
			manifest.upstreamBaselineCommit === contract.baselineCommit &&
			manifest.upstreamBaselineTag === contract.baselineTag,
		"Inconsistent manifests.",
	);
	requireState(
		git(["branch", "--show-current"]).trim() === "main" && !git(["status", "--porcelain", "--untracked-files=all"]),
		"Start from a clean main branch.",
	);
	requireState(
		git(["remote", "get-url", "--push", "--all", "upstream"]).trim() === "no_push",
		"Disable upstream push with the no_push URL.",
	);
	requireState(
		!git(["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], undefined, [0, 1]) &&
			!git(["rev-parse", "--quiet", "--verify", "CHERRY_PICK_HEAD"], undefined, [0, 1]),
		"Finish the previous sync or merge first.",
	);
	requireState(!fs.lstatSync(path.join(ROOT, REPORT), { throwIfNoEntry: false }), "Remove the previous report first.");

	// Ensure upstream remote never imports orphan upstream tags.
	git(["config", "remote.upstream.tagOpt", "--no-tags"]);

	const head = git(["rev-parse", "HEAD"]).trim();
	const baseline = contract.baselineCommit.toLowerCase();
	const tracked = new Set(records(git(["ls-files", "-z"])));
	for (const file of protectedPaths) {
		requireState(tracked.has(file) && !removeOnMerge(file), "Missing or conflicting protected path: " + escaped(file));
	}

	requireState(gitStatus(["cat-file", "-e", baseline]) !== 0, "Unexpected raw upstream baseline in local history.");
	const upstream = git(["remote", "get-url", "upstream"]).trim();
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pignull-sync-"));
	const tmpIndex = path.join(tmpDir, "index");
	const scratch = {
		GIT_DIR: path.join(tmpDir, "source.git"),
		GIT_AUTHOR_NAME: "Sync",
		GIT_AUTHOR_EMAIL: "sync@example.invalid",
		GIT_COMMITTER_NAME: "Sync",
		GIT_COMMITTER_EMAIL: "sync@example.invalid",
	};
	const source = { GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(scratch.GIT_DIR, "objects") };
	try {
		git(["init", "--bare", "--quiet", scratch.GIT_DIR]);
		const fetchCommit = (revision) => {
			git(["fetch", "--no-tags", "--no-recurse-submodules", "--", upstream, revision], undefined, [0], scratch);
			return git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], undefined, [0], scratch).trim();
		};
		const target = fetchCommit(sha ? ref.toLowerCase() : "refs/tags/" + ref);
		requireState(!sha || target === ref.toLowerCase(), "Fetched revision mismatch.");
		requireState(target !== baseline, "Requested revision matches current baselineCommit.");
		requireState(fetchCommit(baseline) === baseline, "Fetched baseline revision mismatch.");

		const incoming = summarize([baseline, target], scratch);
		const cleanOldTree = buildScrubbedTree(baseline, tmpIndex, scratch);
		const cleanNewTree = buildScrubbedTree(target, tmpIndex, scratch);
		requireState(cleanOldTree !== cleanNewTree, "No scrubbed upstream changes between baseline and target.");

		// Synthetic parents exist only in the temporary object store.
		const eOld = git(["commit-tree", cleanOldTree, "-m", "ephemeral scrubbed base"], undefined, [0], scratch).trim();
		const eNew = git(["commit-tree", cleanNewTree, "-p", eOld, "-m", "ephemeral scrubbed target"], undefined, [0], scratch).trim();
		try {
			git(["cherry-pick", "--no-commit", "-X", "find-renames=75%", eNew], undefined, [0, 1], source);
		} finally {
			retainIndexBlobs(source, tmpDir);
		}
		requireState(git(["rev-parse", "HEAD"]).trim() === head, "Expected HEAD to remain unchanged during pending sync.");

		const allPaths = [...new Set(records(git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])))];
		const removed = allPaths.filter(removeOnMerge);
		const trackedRemoved = removed.filter((p) =>
			records(git(["ls-files", "--cached", "-z", "--", p])).length > 0,
		);
		changePaths(["rm", "-rf", "--quiet", "--ignore-unmatch"], trackedRemoved);
		for (const rel of removed) {
			fs.rmSync(path.join(ROOT, rel), { recursive: true, force: true });
		}
		changePaths(["restore", "--no-overlay", "--source=" + head, "--staged", "--worktree"], [...protectedPaths]);
		requireState(
			!records(git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])).some(removeOnMerge),
			"Path removal check failed.",
		);
		git(["--literal-pathspecs", "diff", "--quiet", "--cached", head, "--", ...protectedPaths]);
		git(["--literal-pathspecs", "diff", "--quiet", "--", ...protectedPaths]);

		const conflicts = records(git(["diff", "--name-only", "--diff-filter=U", "-z"]));
		const unresolved = git(["ls-files", "-u", "-z"]);
		const staged = summarize(["--cached", head]);

		for (const obj of [eOld, eNew, target, baseline]) {
			requireState(gitStatus(["cat-file", "-e", obj]) !== 0, "Unexpected upstream object in local repository.");
		}

		const report = [
			"# Pending upstream sync audit",
			"",
			"Review all changed paths and inspect the complete git diff before committing.",
			"Update gnull-contract.json and strip-manifest.json baseline metadata and delete this file before committing.",
			"",
			"Fork " + head,
			"Baseline " + baseline,
			"Incoming " + target,
			"",
			"## Incoming paths before scrubbing and restoration",
			"",
			...incoming,
			"",
			"## Removed paths",
			"",
			...removed.map(escaped),
			"",
			"## Staged paths after restoration",
			"",
			...staged,
			"",
			"## Unresolved paths",
			"",
			...conflicts.map(escaped),
			"",
		]
			.map((line) => (line.startsWith("#") || !line ? line : "    " + line))
			.join("\n");
		fs.writeFileSync(path.join(ROOT, REPORT), report, { encoding: "utf8", flag: "wx", mode: 0o600 });
		requireState(!unresolved && !conflicts.length, "Unresolved sync conflicts. See " + REPORT + ".");
		console.log("Sync pending (no upstream parent attached). Review " + REPORT + " and remove it before committing.");
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

try {
	sync(process.argv.slice(2));
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
