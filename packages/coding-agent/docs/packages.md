# Packages

Packages distribute extensions, skills, prompt templates, and themes as one unit. Use a package when a customization should be shared through npm or git, or when several resources belong together.

A package is an ordinary directory or npm package. It can expose conventional resource directories, declare explicit paths under the `pi` key in `package.json`, and carry its own runtime dependencies.

## Install and manage packages

Start with a local directory you trust. Packages can run extension code and supply instructions to the model. Inspect their contents and dependencies first.

```bash
pignull install ./local-package
pignull list
pignull remove ./local-package
```

Personal installs update `<agent-dir>/settings.json`, normally `~/.pignull/agent/settings.json`. Use `--local` or `-l` for `.pignull/settings.json` in the working directory. Review project packages before granting [project trust](security.md#understand-project-trust).

Remote installs and updates require `PIGNULL_ALLOW_PACKAGE_NETWORK=1`. Set it only for the command that needs access. Replace the examples below with a package or repository you reviewed.

```bash
PIGNULL_ALLOW_PACKAGE_NETWORK=1 pignull install npm:@example/tools@1.0.0
PIGNULL_ALLOW_PACKAGE_NETWORK=1 pignull install git:github.com/example/tools@v1
PIGNULL_ALLOW_PACKAGE_NETWORK=1 pignull update --extensions
```

The agent can use installed packages offline. Adding a remote source to settings alone does not download it. If resources are missing or out of date, run the corresponding install command, then `/reload`. See [Command Line](cli.md#package-commands) for command options.

To try an extension for one invocation without saving the source in settings, pass `--extension` or `-e`.

```bash
pignull -e ./local-package
PIGNULL_ALLOW_PACKAGE_NETWORK=1 pignull -e npm:@example/tools@1.0.0
```

Temporary remote sources use `<agent-dir>/tmp/extensions/`. With package networking enabled, loading an unpinned temporary source can check for updates, including on `/reload`. Offline mode uses an existing compatible copy and skips missing sources.

## Choose a source

| Source | Example | Behavior |
|---|---|---|
| npm | `npm:@example/tools@1.0.0` | Installed under the managed npm directory |
| git | `git:github.com/example/tools@v1` | Cloned and reconciled to the selected ref |
| URL | `https://github.com/example/tools` | Treated as a git source |
| Local | `./tools` | Loaded from the resolved path without copying |

An exact npm version is pinned. A version range can resolve to a newer matching version. Git updates reconcile the checkout with the configured ref. Pin a commit hash when you need an immutable revision.

Relative local paths resolve from the settings file that contains them. A file path loads one extension. A directory follows normal package discovery rules.

## Create a package

The simplest package uses conventional directories:

```text
my-tools/
├── package.json
├── extensions/
├── skills/
├── prompts/
└── themes/
```

Without a `pi` manifest, pignull discovers TypeScript and JavaScript extensions, skill directories, Markdown prompts, and JSON themes from those directories.

Use an explicit manifest when resources live elsewhere or need filtering:

```json
{
  "name": "my-tools",
  "pi": {
    "extensions": ["./src/extension.ts"],
    "skills": ["./resources/skills"],
    "prompts": ["./resources/prompts/*.md"],
    "themes": ["./resources/themes/*.json"]
  }
}
```

Paths are relative to the package root. Arrays accept glob patterns and exclusions. List dot-prefixed or symlinked resource roots directly when traversal through a glob would not discover them.

## Show a changelog

When an extension package’s version increases, the next fresh session can show entries newer than the last seen version under **Extension Updates**. On first load, the agent records the version silently.

This applies to packages that load at least one extension. Packages that only provide skills, prompt templates, or themes do not show a changelog.

By default pignull reads `CHANGELOG.md` from the package root. Point `pi.changelogPath` at another file inside the package, or set it to `""` to disable the changelog:

```json
{
  "name": "my-tools",
  "version": "1.2.0",
  "pi": {
    "changelogPath": "./docs/CHANGELOG.md"
  }
}
```

Use version headings such as `## [1.2.0]` or `## 1.2.0 - 2026-01-01`. The agent matches entries against `version` in `package.json`, so a Git package needs a version change too. Set `collapseChangelog` to see one line per package. Read the package’s changelog file for details.

## Declare dependencies

Put runtime packages imported by extensions in `dependencies`. pignull installs package dependencies when it installs an npm or git source.

The extension loader supplies the following module identifiers for compatibility.

- `@earendil-works/pi-ai`
- `@earendil-works/pi-agent-core`
- `@earendil-works/pi-coding-agent`
- `@earendil-works/pi-tui`
- `typebox`

Declare the host-provided packages listed above in `peerDependencies` with a `"*"` range and do not bundle them. pignull suppresses automatic peer installation for managed npm packages and git packages installed with npm, pnpm, or Bun. Local packages are not installed or modified, so their dependency tree remains the package author's responsibility.

Do not list host-provided packages in `dependencies`. A physical copy can bypass pignull's extension module mapping in compiled ESM and create duplicate classes, registries, and initialization work. pignull reports an extension warning when it detects this manifest configuration. Other resource packages used as dependencies must be included in the published tarball and referenced through their `node_modules` resource paths.

Installed packages load with separate module roots. Do not rely on two packages sharing one dependency instance or one package resolving another package’s undeclared dependency.

## Select package resources

The object form in settings narrows which resources load from a package:

```json
{
  "packages": [
    {
      "source": "npm:@example/tools",
      "extensions": ["extensions/*.ts", "!extensions/legacy.ts"],
      "skills": [],
      "prompts": ["prompts/review.md"]
    }
  ]
}
```

For each resource type:

- Omit the property to load everything allowed by the package.
- Use `[]` to load none of that type.
- Use `!pattern` to exclude glob matches.
- Use `+path` to include one exact allowed path.
- Use `-path` to exclude one exact path.

Filters narrow the package manifest. They do not expose resources that the package itself did not declare.

Run `pignull config` to enable or disable discovered resources and built-in extensions. It starts with personal configuration. Press Tab to switch scope, or run `pignull config --local` to start with project overrides.

## Understand scope and identity

The same package can appear in personal and project settings. A project entry normally replaces the personal entry. With `autoload: false`, the project entry instead acts as a filtering delta over the personal package.

pignull identifies npm packages by package name, git packages by repository URL without the ref, and local packages by resolved absolute path. This prevents the same package from loading twice through equivalent declarations.

Use [Extensions](extensions.md), [Skills](skills.md), [Prompt Templates](prompt-templates.md), and [Themes](themes.md) to design each resource before packaging it.
