# Stage for Mirador

A [Mirador](https://github.com/getmirador/mirador) plugin combining a **live streaming local browser**, **full DevTools inspection**, **DOM-aware Point-and-Ask**, **network mocking**, and **before/after visual regression suites** right beside your coding agent.

## What it does

- **Live streaming Interact mode:** Open any local URL (`localhost:5173`, Storybook, static HTML) and watch HMR updates, animations, and loading spinners live over CDP `Page.startScreencast`. Click, double-click, right-click, drag-and-drop, scroll, use keyboard shortcuts (`⌘/Ctrl+A/C/V/X/Z/K`, `Shift+Tab`), switch custom `WxH` viewports or rotate portrait/landscape, and handle `target="_blank"` popups across a multi-tab bar.
- **A page per conversation:** Each conversation drives a live page of its own, with its own tabs, logs, emulation, snapshots and pins, so two agents in one workspace never navigate each other away. Logins, recent routes, baselines and saved flows stay shared by the workspace.
- **Isolated per-workspace auth & visible Chrome login:** Every workspace gets its own isolated Chrome profile (plus named auth sessions like `default`, `admin`, `guest`) so `localhost:3000` projects never overwrite each other's cookies. Click **Auth → Log in with Chrome** to launch visible Chrome on the exact workspace profile for OAuth, SSO, passkeys, or 2FA, then reconnect headless Stage with all cookies intact.
- **DevTools-style Pin & Ask + QA overlays:** Hover any element in **Pin & Ask** mode to preview Chrome-DevTools-style margin/padding/content box-model highlights and React/Vue/Svelte component hints before clicking. Inspect the visual CSS box-model diagram, jump straight to component source files in your editor, overlay a Figma/PNG reference mockup with opacity & difference blending, highlight accessibility issues directly on the screenshot, or copy/save PNGs in one click.
- **Full Diagnostics drawer:** Inspect all console levels (`log`/`info`/`warn`/`error`), full XHR/fetch network waterfall with expandable request & response JSON bodies, accessibility issues, and Cookies/`localStorage` — with one-click **Ask agent** handoff on every error, request, or a11y finding.
- **Emulation, mocking & `.stage.json` suites:** Throttle network (`Fast 3G`, `Slow 3G`, `Offline`), toggle `prefers-reduced-motion`, mock or block API endpoints via CDP `Fetch`, and replay saved multi-step flows or a workspace `.stage.json` regression suite in one click.
- **Secrets in what Stage saves:** Page addresses and extra headers are saved as they are, on this computer, so Stage can reopen a page and send the headers again after a restart. Untick **Save secrets in page addresses and extra headers** under **Auth** and Stage masks the tokens and passwords in those addresses and leaves out the headers that hold one; it then remembers them only until Mirador restarts.
- **9 Agent MCP tools (on-demand via `plugin_load`):**
  - `stage_tree`: Compact semantic / ARIA tree with stable selectors.
  - `stage_act`: Multi-step browser automation (`click`, `dblclick`, `rightclick`, `drag`, `fill`, `select`, `check`, `upload`, `press` chords, `wait`, `assert`, `eval`, tabs).
  - `stage_eval`: Evaluate JS / async expressions in the live page.
  - `stage_logs`: Query console logs and network request/response bodies. Cookies, sign-ins, passwords, tokens and keys are masked before Stage keeps a request.
  - `stage_emulate`: Throttling, reduced motion, custom headers, and API mocks.
  - `stage_snap` (also `/stage:stage_snap`), `stage_diff`, `stage_inspect`, and `stage_suite`.

## Requirements

- A locally installed Chromium-based browser (Chrome, Chromium, Brave, Edge, or Playwright's cached Chromium). Set `STAGE_CHROME_PATH` to override.
- Mirador with plugin API 41 or newer.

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
