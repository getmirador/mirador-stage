# Stage for Mirador

A [Mirador](https://github.com/sodre90/mirador) plugin combining a **live interactive local browser**, **DOM-aware Point-and-Ask**, and **before/after visual pixel diffs** right beside your coding agent.

## What it does

- **Interact mode (live browser):** Open any local URL (`localhost:5173`, Storybook, static HTML), click buttons and links, type into inputs, scroll, use **Back / Forward / Reload**, switch Desktop / Tablet / Mobile & Light / Dark live, and keep login cookies & SPA state across turns in a persistent local profile (with one-click **Clear session**).
- **Pin & Ask on live DOM state:** Flip from **Interact** to **Pin & Ask** anytime — even inside an open modal or authenticated screen — and click or drag a box on any element. Stage resolves its CSS selector, bounding box, computed styles, accessibility attributes, React/Vue/Svelte component/source hint, and saves a cropped PNG ready to send to your agent.
- **Before / after visual diffs:** Pin a baseline (or toggle **Watch turns** for automatic before/after diffs across agent turns) and inspect pixel changes with a **Split** slider, magenta **Diff overlay**, or **Side by side** view.
- **Built-in diagnostics:** Every snap reports console errors, uncaught page exceptions, failed network requests (`4xx`/`5xx`), horizontal overflow, and WCAG accessibility checks.
- **Agent browser tools (on-demand via `plugin_load`):**
  - `stage_act`: Drive multi-step flows (`navigate`, `click`, `fill`, `type`, `press`, `hover`, `scroll`, `wait`, `back`, `forward`, `reload`) in the workspace's live session and publish the resulting snapshot or diff.
  - `stage_snap` (also `/stage:stage_snap`): Capture URLs (or `useLiveSession: true`) across viewports & light/dark themes.
  - `stage_diff`: Compare against saved baseline or `baselineUrl`.
  - `stage_inspect`: Inspect a selector or `(x, y)` box (including `useLiveSession: true`).

## Requirements

- A locally installed Chromium-based browser (Chrome, Chromium, Brave, Edge, or Playwright's cached Chromium). Set `STAGE_CHROME_PATH` to override.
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
