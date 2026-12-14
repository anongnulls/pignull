import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMocks = vi.hoisted(() => ({
	spawn: vi.fn(),
	spawnSync: vi.fn(() => ({ status: 0 })),
}));

vi.mock("node:child_process", () => childProcessMocks);

import { shareSession } from "../src/modes/interactive/session-share.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("shareSession", () => {
	beforeAll(() => initTheme("dark"));
	beforeEach(() => vi.clearAllMocks());

	it("fails closed with an explicit error and spawns zero remote upload commands", async () => {
		const errors: string[] = [];
		const statuses: string[] = [];

		await shareSession({
			session: {} as never,
			ui: { setFocus() {}, requestRender() {} } as never,
			editorContainer: { clear() {}, addChild() {} } as never,
			editor: {} as never,
			showStatus: (message: string) => statuses.push(message),
			showError: (message: string) => errors.push(message),
		});

		expect(errors).toEqual([
			"Remote session sharing is disabled. Use /export to save a local HTML file.",
		]);
		expect(statuses).toEqual([]);
		expect(childProcessMocks.spawnSync).not.toHaveBeenCalled();
		expect(childProcessMocks.spawn).not.toHaveBeenCalled();
	});
});
