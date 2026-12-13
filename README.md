# Stage for Mirador

A [Mirador](https://github.com/sodre90/mirador) plugin for visual UI review, DOM-aware Point-and-Ask, and before/after pixel diffs on your running local web app.

## What it does

- **Viewport & theme matrix:** Capture any local URL (`localhost`, Storybook, static HTML) across Desktop (`1440×900`), Tablet (`768×1024`), and Mobile (`390×844`) in Light, Dark, or Both side-by-side.
- **DOM-aware Point-and-Ask:** Click any element or drag a box on a snapshot. Stage resolves the exact CSS selector, bounding box, computed styles, accessibility attributes, framework component/source location (React, Vue, Svelte), and saves a cropped PNG — ready to send to your agent in one click.
- **Before / after visual diffs:** Pin a baseline (or toggle **Watch turns** to auto-diff across agent turns) and inspect changes with an interactive split slider, pixel-diff highlight overlay, or side-by-side view.
- **Built-in diagnostics:** Every snap reports console errors, uncaught page exceptions, failed network requests (`4xx`/`5xx`), horizontal overflow, and core accessibility issues (missing `alt`, unlabeled controls, low contrast, heading jumps, small mobile tap targets).
- **On-demand agent tools:** Agents load Stage on request and call `stage_snap`, `stage_diff`, and `stage_inspect` (or you can run `/stage:stage_snap`).

## Requirements

- A locally installed Chromium-based browser (Chrome, Chromium, Brave, Edge, or Playwright's cached Chromium). Set `STAGE_CHROME_PATH` to point to a custom binary.
- Mirador with plugin API 32 or newer.

## Developing

```bash
bun install
bun run typecheck
bun run test
bun run build
```

Symlink into `~/.mirador/plugins/stage` and restart Mirador (`⌘⇧R`):

```bash
ln -s "$(pwd)" ~/.mirador/plugins/stage
```
