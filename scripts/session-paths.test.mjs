import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { temporaryProfile } from "./test-profile.mjs";

const scripts = import.meta.dirname;
const migration = resolve(scripts, "../packages/coding-agent/scripts/migrate-sessions.sh");

function fixture(t) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "session-reports-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const project = join(home, "demo: project");
	const folder = `--${project.slice(1).replace(/[/:]/g, "-")}--`;
	const legacy = join(home, ".pi", "agent");
	const agent = join(home, "selected profile", "agent");
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: home,
		PI_AGENT_DIR: legacy,
		PI_CODING_AGENT_DIR: legacy,
		PIGNULL_CODING_AGENT_DIR: join(home, "other agent"),
		PIGNULL_HOME: "~/selected profile",
	};
	const options = { cwd: home, env, encoding: "utf8" };
	const run = (file, ...args) => execFileSync(process.execPath, [join(scripts, file), ...args], options);
	const header = JSON.stringify({ type: "session", cwd: project });
	const filename = new Date().toISOString().replaceAll(/[:.]/g, "-") + "_sample.jsonl";
	function session(base, provider) {
		const dir = join(base, folder);
		mkdirSync(dir, { recursive: true });
		const message = { role: "assistant", provider, model: "small", content: "Local example", usage: { totalTokens: 10, cost: { total: 0.125 } } };
		const entry = JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message });
		writeFileSync(join(dir, filename), `${header}\n${entry}\n`);
	}
	mkdirSync(project);
	session(join(legacy, "sessions"), "wrong-profile");
	return { home, agent, project, folder, legacy, env, options, run, header, session };
}

test("reports follow the selected profile, including model and extension paths", (t) => {
	const { home, agent, run, session } = fixture(t);
	const sessions = join(agent, "sessions");
	session(sessions, "local");
	const models = join(agent, "models.json");
	writeFileSync(models, JSON.stringify({ providers: { local: { models: [{ id: "small", contextWindow: 100 }] } } }));
	const edit = join(agent, "extensions", "edit.ts");
	mkdirSync(join(agent, "extensions"));
	writeFileSync(edit, "");
	const override = join(home, "separate");
	mkdirSync(override);
	for (const file of ["session-context-stats.mjs", "edit-tool-stats.mjs", "read-tool-stats.mjs"]) {
		const read = (...args) => {
			const data = JSON.parse(run(file, "--json", ...args));
			return (data.summary ?? data).scan;
		};
		const scan = read();
		assert.equal(scan.sessionsDir, sessions);
		if (file === "session-context-stats.mjs") assert.ok(scan.contextWindowSources.includes(models));
		if (file === "edit-tool-stats.mjs") assert.ok(scan.since.source.endsWith(edit));
		assert.equal(read("--sessions-dir", override).sessionsDir, override);
	}
});

test("cost, usage, and transcript export agree on the encoded project directory", (t) => {
	const { home, agent, project, folder, run, session } = fixture(t);
	session(join(agent, "sessions"), "chosen");
	assert.match(run("cost.ts", "--dir", project, "--days", "1"), /chosen +\$ *0\.1250/);
	assert.match(run("stats.ts", "--cwd", project), /chosen +messages:/);
	const alternate = join(home, "alternate");
	session(alternate, "alternate");
	assert.match(run("stats.ts", "--dir", project, "--sessions-base", alternate), /alternate +messages:/);
	run("session-transcripts.ts", project);
	const file = "session-transcripts-000.txt";
	assert.match(readFileSync(join(agent, "session-transcripts", folder, file), "utf8"), /Local example/);
	assert.ok(!existsSync(join(home, "session-transcripts")));
	run("session-transcripts.ts", "--output", alternate, project);
	assert.match(readFileSync(join(alternate, file), "utf8"), /Local example/);
});

test("agent directory override and default stay independent of old environment variables", (t) => {
	const { home, project, env, run, session } = fixture(t);
	delete env.PIGNULL_HOME;
	session(join(env.PIGNULL_CODING_AGENT_DIR, "sessions"), "selected-agent");
	assert.match(run("stats.ts", "--cwd", project), /selected-agent +messages:/);
	delete env.PIGNULL_CODING_AGENT_DIR;
	session(join(home, ".pignull", "agent", "sessions"), "default-agent");
	assert.match(run("stats.ts", "--cwd", project), /default-agent +messages:/);
});

test("migration moves only misplaced logs and skips collisions without stopping", (t) => {
	const { agent, folder, legacy, header, options, env } = fixture(t);
	const target = join(agent, "sessions", folder);
	mkdirSync(target, { recursive: true });
	writeFileSync(join(target, "a.jsonl"), "original");
	for (const file of ["a", "b", "c"]) writeFileSync(join(agent, file + ".jsonl"), header);
	writeFileSync(join(agent, "d.jsonl"), "malformed");
	writeFileSync(join(legacy, "old.jsonl"), header);
	const migrate = (...args) => execFileSync("bash", [migration, ...args], options);
	assert.notEqual(spawnSync("bash", [migration, "--unknown"], options).status, 0);
	assert.ok(migrate("--dry-run").includes(target));
	assert.ok(!existsSync(join(target, "b.jsonl")));
	assert.match(migrate(), /Migrated: 2\s+Skipped: +2/);
	for (const file of ["b", "c"]) assert.equal(readFileSync(join(target, file + ".jsonl"), "utf8"), header);
	assert.equal(readFileSync(join(target, "a.jsonl"), "utf8"), "original");
	assert.equal(readFileSync(join(agent, "a.jsonl"), "utf8"), header);
	assert.equal(readFileSync(join(legacy, "old.jsonl"), "utf8"), header);
	delete env.PIGNULL_HOME;
	mkdirSync(env.PIGNULL_CODING_AGENT_DIR);
	writeFileSync(join(env.PIGNULL_CODING_AGENT_DIR, "example.jsonl"), header);
	symlinkSync(legacy, join(env.PIGNULL_CODING_AGENT_DIR, "sessions"));
	assert.notEqual(spawnSync("bash", [migration], options).status, 0);
	assert.ok(!existsSync(join(legacy, folder, "example.jsonl")));
});

test("temporary benchmark and package profiles use their own home", (t) => {
	const { home } = fixture(t);
	const env = temporaryProfile(home);
	assert.equal(env.HOME, home);
	assert.equal(env.PIGNULL_HOME, home);
	assert.equal(env.PIGNULL_CODING_AGENT_DIR, join(home, "agent"));
	assert.equal(env.PIGNULL_CODING_AGENT_SESSION_DIR, undefined);
});
