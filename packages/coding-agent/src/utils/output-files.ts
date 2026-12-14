/**
 * Keep complete tool output, binary resources and generated images with the active profile.
 * Resolve the profile on each write so a directory selected at startup applies to every tool.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getAgentDir } from "../config.ts";

/** Output can carry private data, so only the user may read the files. */
const OUTPUT_FILE_MODE = 0o600;

/** A new, unused path: `<dir>/<prefix>-<random hex><extension>`. `extension` includes the dot. */
function createOutputFilePath(prefix: string, extension: string): string {
	if (/[\\/]/.test(prefix) || /[\\/]/.test(extension)) {
		throw new Error("Output file names cannot contain directory separators");
	}
	const directory = resolve(getAgentDir(), "output");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	return join(directory, `${prefix}-${randomBytes(8).toString("hex")}${extension}`);
}

/** Write `data` to a new output file and return its path. */
export async function writeOutputFile(prefix: string, extension: string, data: string | Uint8Array): Promise<string> {
	const path = createOutputFilePath(prefix, extension);
	// `wx` never follows a link someone else placed at the path.
	await writeFile(path, data, { mode: OUTPUT_FILE_MODE, flag: "wx" });
	return path;
}

/** Where streamed output ended up: a complete file, or why it could not be saved. */
export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

/**
 * An output file written while output streams in. Directory, open and write failures never throw.
 * The first failure drops the file and `close()` reports why.
 */
export interface OutputFileStream {
	/** `saved` while writing has not failed; the file is complete only once `close()` resolves. */
	readonly result: OutputFileResult;
	write(data: string | Uint8Array): void;
	/** Flush and close the file. Never rejects. */
	close(): Promise<OutputFileResult>;
}

/** Open a new output file for streamed output. */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
	let path: string;
	let stream: WriteStream;
	try {
		path = createOutputFilePath(prefix, extension);
		stream = createWriteStream(path, { mode: OUTPUT_FILE_MODE, flags: "wx" });
	} catch (cause) {
		const result: OutputFileResult = {
			kind: "failed",
			error: cause instanceof Error ? cause.message : String(cause),
		};
		return { result, write: () => {}, close: async () => result };
	}
	let result: OutputFileResult = { kind: "saved", path };
	let opened = false;
	let removed: Promise<void> | undefined;
	stream.once("open", () => {
		opened = true;
	});
	stream.on("error", (cause) => {
		if (result.kind === "saved") result = { kind: "failed", error: cause.message };
		// A partial file would pass for the full output. A failed open (`wx` found a file) leaves
		// the path alone: whatever is there is not ours.
		if (opened) removed ??= rm(path, { force: true }).catch(() => {});
	});
	// `close`, not `finish`: closing the descriptor can still fail (delayed ENOSPC or EDQUOT on quota,
	// NFS or FUSE file systems), and that error comes after `finish`. It always comes before `close`.
	const closed = new Promise<void>((resolve) => stream.once("close", resolve));
	return {
		get result() {
			return result;
		},
		write(data) {
			// Not after a failure, and not after `close()`: a write after `end()` would fail the file.
			if (result.kind === "saved" && stream.writable) stream.write(data);
		},
		async close() {
			// A stream destroyed by an error is already closing; `end()` would do nothing.
			if (!stream.destroyed) stream.end();
			await closed;
			await removed;
			return result;
		},
	};
}
