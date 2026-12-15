import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  inspectRepository,
  localPath,
  validateFiles,
  validateMetadata,
  validateRecipes,
  validateWorkflow,
} from "./audit-repository.mjs";

test("the checkout and public recipes match the manifests", () => { inspectRepository(); });

const metadata = ["gnull-contract", "strip-manifest", "fork-stubs-manifest"].map((name) =>
  JSON.parse(readFileSync(new URL("../" + name + ".json", import.meta.url), "utf8")),
);

test("manifests agree on the upstream and declare complete rules", () => {
  validateMetadata(...metadata);
  for (const change of [
    ([contract]) => { contract.baselineCommit = "a".repeat(12); },
    ([contract]) => { contract.commands.check = "just build"; },
    ([contract]) => { contract.refPolicy.allowSha = "true"; },
    ([contract]) => { contract.other = true; },
    ([contract]) => { delete contract.securityModules; },
    ([contract]) => { contract.historyMode = "invalid"; },
    ([contract, strip]) => { contract.historyMode = "scrubbed-baseline"; strip.historyMode = "upstream-ancestry"; },
    ([, strip]) => { strip.$schema = "https://json-schema.org/draft/2020-12/schema"; },
    ([, strip]) => { strip.upstreamBaselineTag += "-old"; },
    ([, strip]) => { strip.bannedDependencies.js = []; },
    ([, strip]) => { delete strip.bannedDomains; },
    ([, strip]) => { delete strip.requiredDistNotices; },
    ([, strip]) => { strip.requiredDistNotices.push("packages/other/dist/LICENSE"); },
    ([, strip]) => { strip.bannedDependencies.extra = []; },
    ([, strip]) => { strip.extra = true; },
    ([, strip]) => { strip.pinnedBinaryDigests = { "bin.wasm": "not-a-sha" }; },
    ([, strip]) => { strip.deletePaths = strip.deletePaths.filter((p) => p !== ".vscode"); },
    ([, , stubs]) => { stubs.protectedStubs = stubs.protectedStubs.filter((p) => p !== "AGENTS.md"); },
    ([, , stubs]) => { stubs.protectedStubs = stubs.protectedStubs.filter((p) => p !== "NOTICE"); },
    ([, , stubs]) => { stubs.themeOverrides[0].reason = "  "; },
    ([, , stubs]) => { delete stubs.themeOverrides[0].scope; },
    ([, , stubs]) => { stubs.themeOverrides = []; },
  ]) {
    const inputs = structuredClone(metadata);
    change(inputs);
    assert.throws(() => validateMetadata(...inputs), /Repository audit/);
  }
});

test("paths are relative to the source root", () => {
  assert.equal(localPath("packages/ui/"), "packages/ui");
  for (const file of ["", "/", "/tmp/other", "../other", "x/y/../../other", "D:\\tmp\\other", "x//file", ".git/config"]) {
    assert.throws(() => localPath(file), /Repository audit/);
  }
});

test("detects unlisted workflows, hidden editor config and nested instructions", () => {
  const valid = ["AGENTS.md", ".github/workflows/ci.yml"];
  validateFiles(valid, metadata[1]);
  for (const file of [".github/workflows/other.yaml", "src/.vscode/settings.json", "deep/path/AGENTS.md", "UPSTREAM_NOTES.md"]) {
    assert.throws(() => validateFiles([...valid, file], metadata[1]), /Repository audit/);
  }
});

const checkout = [
  "      - name: Checkout",
  "        uses: actions/checkout@" + "a".repeat(40),
  "        with:",
  "          persist-credentials: false",
];
const workflow = [
  "jobs:",
  "  verify:",
  "    runs-on: ${{ matrix.os }}",
  "    strategy:",
  "      matrix:",
  "        os: [ubuntu-24.04, macos-15]",
  "    steps:",
  ...checkout,
].join("\n");

test("checks each job, action pin and checkout separately", () => {
  validateWorkflow(workflow, "ci.yml");
  for (const input of [
    workflow.replace("ubuntu-24.04", "ubuntu-latest"),
    workflow.replace("a".repeat(40), "main"),
    workflow.replace("false", "true"),
    workflow + "\n" + checkout.slice(0, 2).join("\n"),
    workflow + "\n      - uses: actions/setup-node@v4",
    workflow + "\n  additional:\n    runs-on: macos-latest",
  ]) {
    assert.throws(() => validateWorkflow(input, "ci.yml"), /Repository audit/);
  }
});

test("check must run the full build and both verification recipes", () => {
  const recipes = Object.fromEntries(
    Object.values(metadata[0].commands).map((cmd) => [cmd.split(" ")[1], { parameters: [] }]),
  );
  recipes["sync-upstream"].parameters = [{ name: "ref", default: null }];
  recipes.check.dependencies = ["build", "audit-privacy", "test-egress"].map((recipe) => ({ recipe }));
  const dump = { recipes, aliases: {}, modules: {} };
  validateRecipes(dump);
  assert.throws(() => validateRecipes({ ...dump, aliases: { quick: {} } }), /Repository audit/);
  recipes.check.dependencies.pop();
  assert.throws(() => validateRecipes(dump), /Repository audit/);
});

import {
  checkBannedCredentialsAndSourcemaps,
  checkDependencies,
  checkDistNotices,
  distributionRoots,
  checkLock,
  checkOAuthClientIds,
  checkPalette,
  checkRootLicense,
  checkRootNotice,
  checkStyles,
  checkThirdPartyLicenses,
  classifySpdxLicense,
  colors,
  defaultStyles,
  discoverVendorDirs,
  domainPattern,
  requiredOutputs,
} from "./audit-privacy.mjs";

test("requires populated npm workspace records and checks aliases and installed packages", () => {
  const name = "@example/tracker";
  const banned = new Set([name]);
  const check = (lock) => checkLock(lock, banned, "package-lock.json", ["app"]);
  const lock = { lockfileVersion: 3, packages: { "": {}, "packages/app": {} } };
  assert.deepEqual(check(lock), []);
  assert.throws(() => check({ ...lock, packages: {} }));
  assert.throws(() => check({ ...lock, packages: { "": {}, "packages/other": {} } }));
  lock.packages["node_modules/alias"] = { name };
  assert.ok(check(lock).length);
  assert.ok(checkDependencies({ dependencies: { alias: "npm:" + name + "@2" } }, banned, "nested").length);
});

test("each workspace and the CLI bundle require exact copies of the three root notices", () => {
  const packages = ["agent", "ai", "codemode", "coding-agent", "mcp", "schema", "telemetry", "tui"];
  const roots = [...packages.map((name) => "packages/" + name + "/dist"), "packages/coding-agent/dist/bundle"];
  const read = (file) => Buffer.from(file.split("/").at(-1));
  assert.deepEqual(checkDistNotices(read), []);
  for (const root of roots) {
    for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
      const file = root + "/" + name;
      const inputs = structuredClone(metadata);
      inputs[1].requiredDistNotices = inputs[1].requiredDistNotices.filter((entry) => entry !== file);
      assert.throws(() => validateMetadata(...inputs), /missing required distribution notice/);
      for (const replacement of [undefined, Buffer.alloc(0), Buffer.from("modified")]) {
        const issues = checkDistNotices((path) => path === file ? replacement : read(path));
        assert.equal(issues.length, 1);
        assert.ok(issues[0].endsWith(file));
      }
    }
  }
});

test("CLI chunks, declaration files and platform helpers are build products", () => {
  const outputs = requiredOutputs("linux", "arm64");
  for (const suffix of ["bundle/cli.js", "chunks/codemode-worker.js", "tui/dist/index.d.ts", "linux-arm64/linux-platform-x11.node"]) {
    assert.ok(outputs.some((file) => file.endsWith(suffix)));
  }
  const rule = domainPattern(["metrics.example.invalid"]);
  assert.ok(rule.test("https://sub.metrics.example.invalid/path"));
  assert.ok(!rule.test("https://notmetrics.example.invalid/path"));
});

test("only selectors exclusive to alternate themes can use color or borders", () => {
  const alt = "html:not([data-monochrome]) button";
  const body = "{ color:#f00; border: 1px solid; }";
  assert.deepEqual(colors(defaultStyles(alt + body)).violations, []);
  const mixed = defaultStyles(alt + ", button " + body);
  assert.ok(colors(mixed).violations.length);
  assert.ok(checkStyles(mixed).length);
  assert.deepEqual(colors("rgb(24 24 24) #ffff &#039;").violations, []);
  assert.ok(colors("rgb(24 24 25)").violations.length);
  const palette = JSON.parse(readFileSync(new URL("../packages/coding-agent/src/modes/interactive/theme/mono-dark.json", import.meta.url)));
  assert.deepEqual(checkPalette(palette, "dark"), []);
  palette.vars.text = "#ff0000";
  assert.ok(checkPalette(palette, "dark").length);
});

test("enforces canonical SPDX MIT root LICENSE, BSD-3-Clause notices, and banned credential/sourcemap gates", () => {
  const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf8");
  assert.deepEqual(checkRootLicense(license), []);
  assert.ok(checkRootLicense(license + "\nAdditional custom restriction.\n").length > 0);
  assert.ok(checkRootLicense("Custom restriction before license.\n\n" + license).length > 0);
  assert.ok(
    checkRootLicense(license.replace("Permission is hereby granted", "Custom clause: no OAuth reuse.\n\nPermission is hereby granted")).length > 0,
  );
  assert.ok(checkRootLicense("MIT License\n\nPermission is hereby granted").length > 0);

  const thirdParty = readFileSync(new URL("../THIRD_PARTY_LICENSES.txt", import.meta.url), "utf8");
  assert.deepEqual(checkThirdPartyLicenses(thirdParty), []);
  assert.ok(checkThirdPartyLicenses("Short notice only").length > 0);

  assert.deepEqual(checkBannedCredentialsAndSourcemaps('const clientId = process.env.PIGNULL_GITHUB_COPILOT_CLIENT_ID;', "a.ts"), []);
  assert.ok(checkBannedCredentialsAndSourcemaps('const id = "Iv1.b507a08c87ecfe98";', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('const b64 = "SXYxLmI1MDdhMDhjODdlY2ZlOTg=";', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('const ua = "GitHubCopilotChat/0.35.0";', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('const h = { "Editor-Plugin-Version": "copilot-chat/0.35.0" };', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('const h = { "Copilot-Integration-Id": "vscode-chat" };', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('const h = { "Editor-Version": "vscode/1.107.0" };', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('const OAUTH_CLIENT_ID = "pi-gateway";', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('const id = "pi-gateway";', "a.ts").length > 0);
  assert.deepEqual(checkBannedCredentialsAndSourcemaps('headers["x-pi-gateway-upstream-provider"]', "a.ts"), []);
  assert.ok(checkBannedCredentialsAndSourcemaps('const url = "https://anthropic.slack.com/archives/C123";', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('process.env.CLAUDE_CODE_SCROLL_SPEED', "a.ts").length > 0);
  assert.ok(checkBannedCredentialsAndSourcemaps('// ported from free-code/src/foo.ts', "a.ts").length > 0);
  assert.ok(
    checkBannedCredentialsAndSourcemaps(
      'const CLIENT_ID = "da4edff2e6ebd2bc3208611e2768bc1c1dd7be791dc5ff26ca34ca9ee44f7d4b";',
      "a.ts",
    ).length > 0,
  );
  assert.ok(
    checkBannedCredentialsAndSourcemaps("//# sourceMappingURL=data:application/json;base64,e30=", "a.js").length > 0,
  );

  const notice = readFileSync(new URL("../NOTICE", import.meta.url), "utf8");
  assert.deepEqual(checkRootNotice(notice), []);
  assert.ok(checkRootNotice("too short").length > 0);
});

test("enforces SPDX license tiers, devOnlyLockfileAllowlist, vendor discovery, and OAuth allowlist", () => {
  assert.equal(classifySpdxLicense("MIT"), "TIER1");
  assert.equal(classifySpdxLicense("BSL-1.0"), "TIER1");
  assert.equal(classifySpdxLicense("(MIT OR WTFPL)"), "TIER1");
  assert.equal(classifySpdxLicense("MPL-2.0"), "TIER2");
  assert.equal(classifySpdxLicense("Apache-2.0 WITH Commons-Clause"), "TIER3");
  assert.equal(classifySpdxLicense("MIT AND BSL-1.1"), "TIER3");
  assert.equal(classifySpdxLicense("(MIT OR Apache-2.0)\nAND GPL-3.0-only"), "TIER3");
  assert.equal(classifySpdxLicense("Limited Use Only"), "UNKNOWN");

  const lock = {
    lockfileVersion: 3,
    packages: {
      "": {},
      "packages/app": {},
      "node_modules/lightningcss-darwin-arm64": { version: "1.33.0", dev: true, license: "MPL-2.0" },
    },
  };
  assert.deepEqual(
    checkLock(lock, new Set(), "package-lock.json", ["app"], { devOnlyLockfileAllowlist: ["lightningcss-*"] }),
    [],
  );
  assert.ok(checkLock(lock, new Set(), "package-lock.json", ["app"], { devOnlyLockfileAllowlist: [] }).length > 0);
  const prodMpl = structuredClone(lock);
  prodMpl.packages["node_modules/lightningcss-darwin-arm64"].dev = false;
  assert.ok(
    checkLock(prodMpl, new Set(), "package-lock.json", ["app"], { devOnlyLockfileAllowlist: ["lightningcss-*"] }).length > 0,
  );
  const gplLock = structuredClone(lock);
  gplLock.packages["node_modules/bad-pkg"] = { version: "1.0.0", dev: true, license: "GPL-3.0-only" };
  assert.ok(
    checkLock(gplLock, new Set(), "package-lock.json", ["app"], { devOnlyLockfileAllowlist: ["*"] }).length > 0,
  );
  const missingLicenseLock = structuredClone(lock);
  missingLicenseLock.packages["node_modules/unlicensed-pkg"] = { version: "1.0.0", dev: true };
  assert.ok(
    checkLock(missingLicenseLock, new Set(), "package-lock.json", ["app"], { devOnlyLockfileAllowlist: ["lightningcss-*"] }).length > 0,
  );
  const gitSpecLock = structuredClone(lock);
  gitSpecLock.packages["node_modules/git-pkg"] = {
    version: "git+https://example.invalid/repo.git",
    resolved: "https://example.invalid/repo.tgz",
    dev: true,
    license: "MIT",
  };
  assert.ok(
    checkLock(gitSpecLock, new Set(), "package-lock.json", ["app"], { devOnlyLockfileAllowlist: ["lightningcss-*"] }).length > 0,
  );

  assert.deepEqual(
    discoverVendorDirs(["packages/a/src/vendor/foo.js", "third_party/bar/baz.ts", "src/index.ts"]),
    ["packages/a/src/vendor", "third_party"],
  );

  const oauthFiles = [
    { rel: "packages/ai/src/auth/oauth/demo.ts", text: 'const DEFAULT_CLIENT_ID = "demo-id"; getProviderEnvValue("PIGNULL_DEMO_ID");' },
  ];
  assert.deepEqual(
    checkOAuthClientIds(
      oauthFiles,
      [{ provider: "demo", clientId: "demo-id", envOverride: "PIGNULL_DEMO_ID" }],
      "demo-id PIGNULL_DEMO_ID",
    ),
    [],
  );
  assert.ok(checkOAuthClientIds(oauthFiles, [], "").length > 0);
  assert.ok(
    checkOAuthClientIds(
      oauthFiles,
      [{ provider: "demo", clientId: "demo-id", envOverride: "PIGNULL_WRONG_ENV" }],
      "demo-id PIGNULL_WRONG_ENV",
    ).length > 0,
  );
});

test("only an entirely unbuilt checkout can use the source-only audit", () => {
  const absent = () => undefined;
  const directory = () => ({ isDirectory: () => true });
  assert.throws(() => distributionRoots(false, absent), /Missing distribution/);
  assert.deepEqual(distributionRoots(true, absent), []);
  const all = distributionRoots(false, directory);
  assert.ok(all.length > 1);
  assert.deepEqual(distributionRoots(true, directory), all);
  for (const root of all) {
    assert.throws(() => distributionRoots(true, (path) => path === root ? directory() : undefined), /Missing distribution/);
    assert.throws(() => distributionRoots(true, (path) => ({ isDirectory: () => path !== root })), /regular distribution/);
  }
});
