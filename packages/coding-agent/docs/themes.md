# Themes

Themes control interactive colors and HTML exports. Run `/settings` and choose **Theme** to change the saved selection.

| Theme | Appearance |
|---|---|
| `system` (default) | Monochrome on a black or white background. Follows the reported light or dark appearance. |
| `mono-dark`, `mono-light` | Fixed monochrome appearance. |
| `dark`, `light` | Fixed color palettes. |
| `terminal` | Colors derived from your terminal’s palette. |

## Use your terminal's colors

Choose `terminal` to use the terminal’s own hues. The agent requests foreground, background and palette colors, then adjusts contrast for text and panels. If the terminal supplies only a background, the theme supplies its own hues. Without a background report, the theme can use terminal defaults and indexed colors. Late replies can update the palette.

Monochrome themes use 24-bit colors even if the terminal advertises fewer colors. They render colored command output in grayscale. In fullscreen mode the agent also requests temporary background, foreground and cursor colors. In regular mode it paints the rows it draws. Switching to a color theme stops the monochrome overrides. See [Terminal setup](terminal-setup.md#override-detected-capabilities) if colors look wrong.

<a id="selecting-a-theme"></a>

## Choose a theme

Open `/settings` and select **Theme**. You can use one theme for every terminal appearance or choose separate themes for light and dark terminals.

The selection is saved as the `theme` [setting](settings.md#terminal-and-display):

```json
{
  "theme": "dark"
}
```

Without a `theme` setting, pignull uses `system`.

Automatic mode stores the light theme first and the dark theme second:

```json
{
  "theme": "light/dark"
}
```

Automatic selection follows light or dark appearance reports from the terminal (mode 2031). If those are unavailable, the agent can watch local macOS or Linux desktop appearance outside SSH. Otherwise it uses the reported terminal background and falls back to dark. The same choice drives `system` and theme pairs. The `/` separator is reserved for pairs.

Use `--use-theme` to choose the initial theme for one invocation without changing the saved setting:

```bash
pignull --use-theme terminal
pignull --use-theme light/dark
pignull --use-theme system
```

See [CLI resources](cli.md#resources) for the command-line option.

## Create a custom theme

Start with a [built-in color theme](../src/modes/interactive/theme/dark.json) or create a JSON file using the [local schema](../schemas/theme.schema.json).

1. Save the file as `<agent-dir>/themes/my-theme.json`. The agent directory defaults to `~/.pignull/agent`.
2. Set its `name` to `my-theme`.
3. Change values in `vars` and `colors`.
4. Select `my-theme` through `/settings`.

Use the theme name as the filename. pignull hot-reloads the active user theme only from `<agent-dir>/themes/<name>.json`. Run `/reload` after adding or changing a theme from any other source.

## Understand the theme file

| Property | Required | Responsibility |
|---|---|---|
| `$schema` | No | Points your editor to a JSON schema for validation and completion. |
| `name` | Yes | Identifies the theme in selectors and settings. Choose a unique name without `/`. Avoid built-in names, including `system` and `terminal`. |
| `appearance` | No | `"dark"` or `"light"`: the background the theme is designed for. pignull detects it from the theme colors when omitted. |
| `vars` | No | Defines reusable color values. Variables can reference other variables. |
| `colors` | Yes | Assigns colors to terminal UI roles. The schema identifies required and optional roles. |
| `export` | No | Overrides page and panel backgrounds in HTML exports. |

Theme objects are strict: only documented top-level fields and color tokens are accepted. Define reusable custom colors under `vars`; custom keys under `colors` or `export` and additional top-level metadata are rejected.

A color can be written in six forms:

| Form | Example | Meaning |
|---|---|---|
| RGB hexadecimal | `"#0af"` or `"#00aaff"` | A three- or six-digit sRGB color. |
| OKLCH | `"oklch(62% 0.1 200)"` | Perceptual lightness, chroma, and hue. |
| OKHSL | `"okhsl(250 60% 55%)"` | Hue, saturation, and lightness. Saturation is relative to the most the sRGB gamut allows at that hue and lightness, so every value is in gamut and equal saturation looks equally colorful. |
| 256-color index | `39` | An ANSI palette index from `0` through `255`. |
| Variable reference | `"primary"` | The value of an entry in `vars`. |
| Terminal default | `""` | The terminal's default foreground or background color. |

Terminal default colors render as the terminal's own colors. Where pignull needs a concrete value, such as HTML export or extension color math, it uses the default colors the terminal reports, or a black or white guess based on the theme's appearance.

pignull resolves chained variable references. A missing variable or circular reference makes the theme invalid. pignull uses truecolor when available, gamut-maps OKLCH to sRGB, and approximates colors for 256-color terminals. HTML exports convert OKHSL values to hexadecimal because CSS does not support them. If colors differ from their source values, check your terminal's truecolor detection and contrast settings. See [Configure Your Terminal](terminal-setup.md#override-detected-capabilities).

Use the [theme JSON schema](../schemas/theme.schema.json) for the exact properties, required colors, and accepted value types.

pignull reports invalid theme files during startup and `/reload`.

## Find the color to change

Theme colors describe interface roles rather than individual components. Use these groups to find the relevant part of the schema:

| Area | Color names |
|---|---|
| General interface | `accent`, `border*`, `text`, `muted`, `dim`, `success`, `error`, `warning` |
| Selection and fullscreen | `selectedBg`, `searchMatch*`, `scrollbar*` |
| Messages | `userMessage*`, `customMessage*`, `thinkingText` |
| Tool execution | `toolPendingBg`, `toolSuccessBg`, `toolErrorBg`, `toolTitle`, `toolOutput` |
| Markdown | `md*` |
| Tool diffs | `toolDiff*` |
| Syntax highlighting | `syntax*` |
| Editor modes | `thinking*`, `bashMode` |
| HTML export | `export.pageBg`, `export.cardBg`, `export.infoBg` |

The schema is the format reference. The built-in themes provide complete values that you can copy and adjust.

Five colors are optional and inherit another color when omitted:

| Optional color | Fallback |
|---|---|
| `scrollbarTrack` | `muted` |
| `scrollbarThumb` | `text` |
| `searchMatchBg` | `selectedBg` |
| `searchMatchText` | `text` |
| `thinkingMax` | `thinkingXhigh` |

If `export` colors are omitted, pignull derives HTML page and panel backgrounds from `userMessageBg`.

## Load a theme from a project or package

Place a project theme in `.pignull/themes/`. Project themes load only after [project trust](security.md#understand-project-trust) is granted.

You can also load theme files and directories through the `themes` setting or distribute them in a resource package. See [Configuration](configuration.md), [Settings](settings.md#resources), and [Packages](packages.md).

Each loaded theme must have a unique name. pignull reports duplicate names as resource collisions.
