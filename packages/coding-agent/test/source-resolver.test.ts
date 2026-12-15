import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("treats a source alias wildcard as literal filename text", () => {
	const root = mkdtempSync(join(tmpdir(), "source-alias-"));
	try {
		const resolver = join(root, "packages/coding-agent/src/experimental/source-resolver.ts");
		mkdirSync(dirname(resolver), { recursive: true });
		copyFileSync(join(import.meta.dirname, "../src/experimental/source-resolver.ts"), resolver);
		writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
		const paths = { "@earendil-works/fixture/*": ["./*.ts"] };
		writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths } }));
		writeFileSync(join(root, "price$&tax.ts"), 'export default "resolved";');
		const entry = join(root, "entry.mjs");
		writeFileSync(entry, 'import value from "@earendil-works/fixture/price$&tax"; console.log(value);');
		const output = execFileSync(process.execPath, ["--import", pathToFileURL(resolver).href, entry], {
			cwd: root,
			encoding: "utf8",
			stdio: "pipe",
		});
		expect(output.trim()).toBe("resolved");
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
