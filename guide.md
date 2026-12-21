# Stage plugin guide

Stage runs a Chromium browser over the Chrome DevTools Protocol (CDP) beside your conversation, combining live screencast browsing, full DevTools inspection, DOM Point-and-Ask, network mocking, `.stage.json` visual suites, and before/after pixel diffs.

Your conversation has a live page of its own, with its tabs, logs, emulation, viewports, theme, active auth profile, snapshots, diffs and pins, so other conversations of the workspace never navigate it away. What the workspace's conversations share: cookies and logins of each auth profile, recent routes, saved baselines, saved flows, and whether Watch turns is on. Clearing a session or deleting an auth profile therefore signs the others out too.

## Tools

- **`stage_tree`**: Read a compact semantic / accessibility (ARIA) tree of the live page (or a URL) with stable CSS selectors, roles, accessible names, values, and states. Call this before `stage_act` so you target exact selectors instead of guessing.
- **`stage_act`**: Drive your conversation's persistent live browser session through an ordered sequence of steps (`navigate`, `click`, `dblclick`, `rightclick`, `drag`, `hover`, `fill`, `type`, `press` with chords like `Meta+a` or `Shift+Tab`, `select`, `check`, `upload`, `scroll`, `wait` for selector/text/`networkIdle`, `assert`, `eval`, `back`, `forward`, `reload`, `newTab`, `switchTab`, `closeTab`). Cookies, localStorage, open modals, and SPA state stay alive between calls. Pass `saveAsBaseline: true` or `diffAgainstBaseline: true` to integrate with visual diffs.
- **`stage_eval`**: Evaluate a JavaScript expression (including async Promises) inside the live page and return serialized JSON — ideal for checking app state, `localStorage`, DOM counts, or invariants.
- **`stage_logs`**: Query captured console logs across all levels (`log`, `info`, `debug`, `warning`, `error`) and the full network waterfall (status, timing, resource type, request payloads, and response bodies when `includeBodies: true`) with optional `urlContains` and `failedOnly` filters.
- **`stage_emulate`**: Configure network throttling (`online`, `fast-3g`, `slow-3g`, `offline`), `prefers-reduced-motion`, extra HTTP headers, and CDP `Fetch` request mocking/blocking rules to test loading, error (`500`), and empty states without changing backend code. Pass `reset: true` to clear.
- **`stage_snap`**: Capture a URL (or the active live page with `useLiveSession: true`) across viewports (`desktop`, `tablet`, `mobile`, or `WxH`) and themes (`light`, `dark`, or `both`), optionally with `fullPage: true` or a named `profile`.
- **`stage_diff`**: Compare a URL against its saved baseline or a `baselineUrl`, publishing an interactive split slider and magenta pixel-diff overlay plus console/network/a11y regressions.
- **`stage_inspect`**: Inspect a DOM element by CSS `selector`, point `(x, y)`, or box `(x, y, width, height)` (with `useLiveSession: true` for live modals/SPA states). Returns selector, bounding box, CSS box model (margin/border/padding/content), computed styles, accessibility info, React/Vue/Svelte component/source hints, and a cropped PNG path.
- **`stage_suite`**: Replay one or all multi-step visual flows defined in the workspace's `.stage.json` file or saved in the Stage tab, updating baselines or publishing visual diffs.

## Recommended web-dev workflow

1. Call `stage_tree` on the live page to discover reliable selectors, then capture a baseline (`stage_snap` with `saveAsBaseline: true`, `stage_act` to open a specific modal/state, or `stage_suite`).
2. Edit your frontend code.
3. Replay interactions with `stage_act` (and `stage_emulate` to simulate error or slow-3G states), verify API payloads and console output with `stage_logs` / `stage_eval`, and run `stage_diff` to catch visual, layout, or accessibility regressions.
4. When the user sends Point-and-Ask pins or diagnostic findings from Stage, each message carries the exact selector, cropped PNG path, computed CSS, component source location, or network response body — fix every item cleanly and re-verify on Stage.
