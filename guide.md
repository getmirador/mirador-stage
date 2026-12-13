# Stage plugin guide

Stage runs a persistent headless Chrome browser over the Chrome DevTools Protocol (CDP) beside your conversation, combining interactive web browsing, DOM-aware Point-and-Ask, and before/after visual pixel diffs.

## Tools

- **`stage_snap`**: Capture a URL (or the currently open live page with `useLiveSession: true`) across viewports (`desktop`, `tablet`, `mobile`, or `WxH`) and themes (`light`, `dark`, or `both`). Returns PNG file paths, horizontal overflow status, console errors, failed network requests, and WCAG accessibility findings, and publishes an interactive snapshot card to the canvas.
- **`stage_act`**: Drive the persistent live browser session through an ordered sequence of steps (`navigate`, `click` by CSS selector / visible text / coordinates, `fill`, `type`, `press`, `hover`, `scroll`, `wait`, `back`, `forward`, `reload`). Cookies, localStorage, open modals, and SPA state stay alive between calls. Optionally save the post-action state as baseline (`saveAsBaseline: true`) or publish a visual diff (`diffAgainstBaseline: true`).
- **`stage_diff`**: Capture the current state of a URL and compare against the saved baseline or `baselineUrl`. Computes exact pixel-change %, changed bounding boxes, and console/network/a11y regressions, and publishes an interactive before/after slider and magenta diff overlay to the canvas.
- **`stage_inspect`**: Inspect a DOM element by CSS `selector`, point `(x, y)`, or box `(x, y, width, height)` — pass `useLiveSession: true` to inspect inside an open modal or post-interaction state without re-navigating. Returns selector, bounding box, computed CSS, accessibility info, React/Vue/Svelte component/source hints, and a cropped PNG path.

## Recommended web-dev workflow

1. Before editing UI code, capture a baseline (`stage_snap` with `saveAsBaseline: true`, or `stage_act` to navigate to the exact modal/state and save baseline).
2. Edit your frontend code.
3. Verify interactions with `stage_act` (e.g. open modal, submit form, check mobile menu) and run `stage_diff` to inspect pixel changes and catch console, network, overflow, or a11y regressions.
4. When the user sends Point-and-Ask pins from Stage, each pin carries a cropped PNG path, selector, bounding box, computed styles, and framework component hint — inspect and fix every pin cleanly.
