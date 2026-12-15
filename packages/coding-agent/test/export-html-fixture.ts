import { readFileSync } from "node:fs";

// These tests execute the viewer in a VM. Only accept the exact scripts from the export template.
export function readExportFixture(html: string) {
	const marker = '<script id="session-data" type="application/json">';
	const start = html.indexOf(marker);
	const end = html.indexOf("</script>", start + marker.length);
	const sessionData = html.slice(start + marker.length, end);
	if (start < 0 || end < 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sessionData)) {
		throw new Error("Missing or invalid exported session data");
	}

	const files = [
		"vendor/marked.min.js",
		"vendor/marked-cjk-friendly.min.js",
		"vendor/highlight.min.js",
		"template.js",
	];
	const blocks = html.slice(end).split("<script>").slice(1);
	if (blocks.length !== files.length) throw new Error("Unexpected number of exported scripts");
	const scripts = files.map((file, index) => {
		const source = readFileSync(new URL(`../src/core/export-html/${file}`, import.meta.url), "utf8");
		const close = blocks[index].indexOf("</script>");
		if (close < 0 || blocks[index].slice(0, close).trim() !== source.trim()) {
			throw new Error(`Unexpected exported script at ${file}`);
		}
		return source;
	});
	const viewer = scripts.pop();
	if (!viewer) throw new Error("Missing exported viewer script");
	return { sessionData, scripts, viewer };
}
