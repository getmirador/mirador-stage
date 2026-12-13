# Stage plugin guide

Stage captures and inspects running local web applications via local Chrome/Chromium over the Chrome DevTools Protocol (CDP), and publishes visual snapshots and before/after diffs to the Mirador canvas.

## Tools

- **`stage_snap`**: Capture one URL across one or more viewports (`desktop`, `tablet`, `mobile`, or `WxH`) and themes (`light`, `dark`, or `both`). Returns saved PNG file paths, layout overflow info, console errors, failed network requests, and accessibility findings, and publishes an interactive snapshot card to the canvas where the user can click or drag Point-and-Ask pins.
- **`stage_diff`**: Capture the current state of a URL and compare it against either the workspace's saved baseline or another URL (`baselineUrl`). Computes exact pixel-change percentage, changed bounding boxes, and regressions in console/network/a11y diagnostics, and publishes an interactive before/after split slider and diff highlight overlay to the canvas.
- **`stage_inspect`**: Inspect a specific DOM element on a URL by CSS `selector` or viewport coordinates (`x`, `y`, or box `x, y, width, height`). Returns the resolved selector, tag, role, accessible name, bounding box, key computed CSS properties, React/Vue/Svelte component and source location hints (when present), and a cropped PNG file path.

## Recommended workflow for UI changes

1. Before editing UI code, call `stage_snap` with `saveAsBaseline: true` (or use the baseline the user already saved in the Stage workspace tab).
2. Make your code changes.
3. Call `stage_diff` on the same URL, viewport(s), and theme(s).
4. Read the returned diff summary and inspect any cropped/full PNG paths if visual verification helps.
5. Check console errors, failed network requests, horizontal overflow, and accessibility findings before finishing.
6. When the user sends Point-and-Ask pins from Stage, each pin includes a cropped PNG path, selector, bounding box, computed CSS, and source hint — inspect the PNG path if needed and fix every pin cleanly.
