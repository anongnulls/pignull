// Standalone, offline text reports use the browser's current appearance.
export function printReport(title, text) {
	const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	console.log(`<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
:root { color-scheme: light dark; --ground: #fff; --ink: #141414; --fg-strong: #000; }
@media (prefers-color-scheme: dark) {
  :root { --ground: #000; --ink: #ebebeb; --fg-strong: #fff; }
}
body { margin: 24px; background: var(--ground); color: var(--ink); }
::selection { color: var(--ground); background: var(--fg-strong); }
pre { font: 13px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
<pre>${escape(text)}</pre></html>`);
}
