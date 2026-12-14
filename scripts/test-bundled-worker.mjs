// Run in a fresh process. Loading the unbundled firewall first masks packaging errors.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import "../packages/coding-agent/dist/bundle/index.js";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";

const bytes = readFileSync(new URL("../packages/coding-agent/dist/bundle/chunks/codemode-worker.js", import.meta.url));
const workerUrl = new URL(`data:text/javascript;base64,${bytes.toString("base64")}`);
const sandbox = new CodemodeSandbox({ workerUrl });
try {
	const result = await sandbox.execute("return 6 * 7");
	assert.equal(result.ok, true, "The packaged codemode worker must start under the firewall");
	assert.equal(result.value, 42);
} finally {
	await sandbox.close();
}

// Only the pinned entry with the expected options can use the dedicated preload.
const blocked = { code: "ERR_PIGNULL_EGRESS_BLOCKED", target: "<worker>" };
const other = new URL("data:text/javascript;base64," + Buffer.from("void 0").toString("base64"));
assert.throws(() => new Worker(other, { workerData: {} }), blocked);
assert.throws(() => new Worker(workerUrl, { workerData: {}, execArgv: [] }), blocked);
