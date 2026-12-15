import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ci = ".github/workflows/ci.yml";
const report = "SYNC_AUDIT_DIFF.md";
const script = "scripts/sync-upstream.mjs";

function fixture(t, { conflict = false, rename = false } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-ort-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const remote = path.join(root, "remote");
	const local = path.join(root, "local");
	const env = {
		PATH: process.env.PATH,
		HOME: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "file",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
	};
	function git(cwd, ...args) {
		return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	}
	function gitStatus(cwd, ...args) {
		return spawnSync("git", args, { cwd, env, encoding: "utf8" }).status;
	}
	function write(cwd, file, value) {
		const target = path.join(cwd, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value));
	}
	function commit(cwd) {
		git(cwd, "add", ".");
		git(cwd, "commit", "-qm", "update");
		return git(cwd, "rev-parse", "HEAD");
	}

	// Upstream repository (completely separate history from scrubbed-baseline local fork).
	const baseLines = Array.from({ length: 12 }, (_, idx) => `line${idx + 1}`).join("\n") + "\n";
	git(root, "init", "-q", "-b", "main", remote);
	write(remote, ci, "upstream-ci");
	write(remote, "style.css", "upstream-style");
	write(remote, "shared.txt", baseLines);
	write(remote, "obsolete/doom.wasm", "fake-gpl-binary-payload");
	const baseline = commit(remote);
	git(remote, "tag", "v1.0.0", baseline);

	// Local scrubbed-baseline fork: independent Commit 1 with zero raw upstream ancestry.
	git(root, "init", "-q", "-b", "main", local);
	git(local, "remote", "add", "upstream", remote);
	git(local, "remote", "set-url", "--push", "upstream", "no_push");
	write(local, script, fs.readFileSync(new URL("./sync-upstream.mjs", import.meta.url), "utf8"));
	for (const name of [
		ci,
		"AGENTS.md",
		"LICENSE",
		"NOTICE",
		"THIRD_PARTY_LICENSES.txt",
		"README.md",
		"SECURITY.md",
		"CONTRIBUTING.md",
		"Justfile",
		"PRIVACY_AUDIT.md",
		"style.css",
	]) {
		write(local, name, "local");
	}
	write(local, "shared.txt", rename ? baseLines.replace("line2\n", "line2-fork-edit\n") : "local-shared\n");
	const refPolicy = { allowSha: true, tagRegex: "^v[0-9]+[.][0-9]+[.][0-9]+$", shaRegex: "^[0-9a-fA-F]{40}$" };
	write(local, "gnull-contract.json", {
		schemaVersion: 2,
		baselineCommit: baseline,
		baselineTag: "v1.0.0",
		historyMode: "scrubbed-baseline",
		refPolicy,
		securityModules: [script],
	});
	write(local, "strip-manifest.json", {
		version: 2,
		upstreamBaselineCommit: baseline,
		upstreamBaselineTag: "v1.0.0",
		historyMode: "scrubbed-baseline",
		deletePaths: ["obsolete"],
		preserveWorkflows: [ci],
		bannedDomains: ["example.invalid"],
		bannedDependencies: { js: ["example-package"] },
	});
	write(local, "fork-stubs-manifest.json", {
		version: 1,
		protectedStubs: ["AGENTS.md", "LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt", "README.md", "SECURITY.md", "CONTRIBUTING.md"],
		themeOverrides: [{ path: "style.css", reason: "test", scope: "tui-theme" }],
	});
	const head = commit(local);

	// New upstream commit with additions, disallowed dotfiles, license/OAuth/vendor/binary/gitmodules signals.
	for (const name of [
		ci,
		"style.css",
		"obsolete/doom.wasm",
		".vscode/extensions.json",
		".github/workflows/new.yml",
		"nested/AGENTS.md",
		"nested/.vscode/settings.json",
	]) {
		write(remote, name, "upstream-updated");
	}
	write(remote, "new.js", "fetch('sample-action'); const client_id = 'abc'; // ported from other");
	write(remote, "vendor/dep/lib.js", "// GPL-3.0-only");
	write(remote, "assets/sample.woff2", "font-bytes");
	write(remote, "nested/.gitmodules", "[submodule \"nested\"]\n");
	write(remote, ".gitmodules", "[submodule \"x\"]\n");
	write(remote, "notes<1>.txt", "notes");
	if (rename) {
		fs.unlinkSync(path.join(remote, "shared.txt"));
		write(remote, "shared-renamed.txt", baseLines + "line13-upstream\n");
	} else if (conflict) {
		write(remote, "shared.txt", "remote-conflict\n");
	}
	const target = commit(remote);
	git(remote, "tag", "v2.0.0", target);

	return {
		run: (...args) => spawnSync(process.execPath, [script, ...args], { cwd: local, env, encoding: "utf8" }),
		git: (...args) => git(local, ...args),
		gitStatus: (...args) => gitStatus(local, ...args),
		read: (name) => fs.readFileSync(path.join(local, name), "utf8"),
		exists: (name) => fs.existsSync(path.join(local, name)),
		head,
		baseline,
		target,
		upstreamStyle: git(remote, "rev-parse", target + ":style.css"),
	};
}

test("ephemeral ORT sync labels changes and keeps raw objects out of the fork", (t) => {
	const f = fixture(t);
	const recoverable = f.git("hash-object", "-w", "--", "AGENTS.md");
	const recoverableCommit = f.git("commit-tree", "HEAD^{tree}", "-m", "unreferenced local draft");
	const r = f.run("v2.0.0");
	assert.equal(f.gitStatus("cat-file", "-e", recoverable), 0);
	assert.equal(f.gitStatus("cat-file", "-e", recoverableCommit), 0);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(f.git("rev-parse", "HEAD"), f.head);
	assert.equal(f.git("config", "--get", "remote.upstream.tagOpt"), "--no-tags");
	// No MERGE_HEAD or CHERRY_PICK_HEAD (single-parent linear history preserved).
	assert.notEqual(f.gitStatus("rev-parse", "--verify", "MERGE_HEAD"), 0);
	assert.notEqual(f.gitStatus("rev-parse", "--verify", "CHERRY_PICK_HEAD"), 0);
	// Raw commits and protected upstream blobs stay in the temporary repository.
	assert.notEqual(f.gitStatus("cat-file", "-e", f.baseline), 0);
	assert.notEqual(f.gitStatus("cat-file", "-e", f.target), 0);
	assert.notEqual(f.gitStatus("cat-file", "-e", f.upstreamStyle), 0);
	// Zero upstream tags imported.
	assert.equal(f.git("tag", "-l"), "");
	assert.equal(f.git("ls-files", "-u"), "");
	for (const name of [ci, "style.css", "AGENTS.md", "NOTICE"]) assert.equal(f.read(name), "local");
	assert.equal(f.exists("obsolete/doom.wasm"), false);
	assert.equal(f.exists(".vscode/extensions.json"), false);
	assert.equal(f.exists("nested/AGENTS.md"), false);
	assert.equal(f.exists(".gitmodules"), false);
	assert.equal(f.exists("nested/.gitmodules"), false);
	assert.equal(f.git("show", ":new.js"), f.read("new.js"));
	assert.equal(f.gitStatus("write-tree"), 0);

	const output = f.read(report);
	assert.match(output, /style\.css.*theme/);
	assert.match(output, /new\.js.*network/);
	assert.match(output, /new\.js.*oauth/);
	assert.match(output, /new\.js.*provenance/);
	assert.match(output, /vendor\/dep\/lib\.js.*vendor/);
	assert.match(output, /vendor\/dep\/lib\.js.*license/);
	assert.match(output, /assets\/sample\.woff2.*binary/);
	assert.match(output, /\.gitmodules.*gitmodules/);
	assert.match(output, /nested\/AGENTS\.md.*agent-instructions/);
	assert.ok(output.includes(ci));
	assert.ok(!output.includes("sample-action") && !output.includes("<1>"));
});

test("ORT rename detection preserves fork edits across upstream file renames", (t) => {
	const f = fixture(t, { rename: true });
	const r = f.run("--sha", f.target);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(f.exists("shared.txt"), false);
	const merged = f.read("shared-renamed.txt");
	assert.ok(merged.includes("line2-fork-edit\n"));
	assert.ok(merged.includes("line13-upstream\n"));
	assert.notEqual(f.gitStatus("cat-file", "-e", f.target), 0);
});

test("manual conflicts preserve staged blobs and protected stubs without importing raw commits", (t) => {
	const f = fixture(t, { conflict: true });
	const r = f.run("--sha", f.target);
	assert.equal(r.status, 1);
	assert.notEqual(f.gitStatus("rev-parse", "--verify", "MERGE_HEAD"), 0);
	assert.notEqual(f.gitStatus("cat-file", "-e", f.target), 0);
	assert.equal(f.git("diff", "--name-only", "--diff-filter=U"), "shared.txt");
	assert.equal(f.git("show", ":3:shared.txt"), "remote-conflict");
	assert.equal(f.read(ci), "local");
	assert.match(f.read(report), /Unresolved paths[\s\S]*shared\.txt/);
});

test("invalid inputs, missing tags and baseline-equal commits stop without changing the checkout", (t) => {
	const f = fixture(t);
	for (const args of [
		[],
		["main"],
		["v2.0.0", "extra"],
		["--sha", "v2.0.0"],
		["v1.0.2"],
		["--sha", f.baseline],
	]) {
		const result = f.run(...args);
		assert.notEqual(result.status, 0);
		assert.doesNotMatch(result.stderr, /fatal:|refs\/tags|sync-ort-/);
		assert.equal(f.git("status", "--porcelain"), "");
		assert.equal(f.git("rev-parse", "HEAD"), f.head);
	}
	// Even when sync aborts after fetching, upstream objects stay outside the fork.
	assert.notEqual(f.gitStatus("cat-file", "-e", f.baseline), 0);
});
