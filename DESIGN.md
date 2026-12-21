# Stage v0.3 Architecture

## Goal

Give Mirador the same tight visual feedback loop for **real running web apps** that Mirador already has for synthetic canvas mockups (**Point-and-Ask**), code diffs (**Review**), and video/photo frames (**Media**).

## Architecture

```
Target Web App (localhost / file://)
        │
        ▼
  Direct CDP Driver (stage/cdp.ts, stage/cdp-helpers.ts, stage/browser.ts, stage/session.ts)
  - Auto-discovers Chrome / Chromium / Brave / Edge / Playwright Chromium
  - Per-workspace, per-profile isolated Chrome user-data-dir (profiles/<name>/)
  - One Chrome per workspace and profile, shared by its conversations; each conversation's page has a window of its own,
    as Chrome stops answering for a page behind another in the same window
  - A conversation's tabs are the page it opened and the popups that name it as their opener
  - Visible Chrome login handoff releasing SingletonLock for OAuth / SSO / 2FA
  - Live CDP Page.startScreencast JPEG frames (memory-only, auto-stops when hidden)
  - Multi-tab & popup target discovery (Target.setDiscoverTargets)
  - Emulation: viewport, DPR, touch, light/dark, reduced-motion, throttling, extra headers, Fetch mocks
  - Full Console logs, full Network waterfall + response bodies, Cookies/Storage, JS eval, ARIA tree
  - DOM selector, CSS box-model, computed styles & React/Vue/Svelte source hint
        │
        ▼
  Pure TS PNG, Diff & Suite Engine (stage/png.ts, stage/diff.ts, stage/suite.ts, stage/steps.ts)
  - Zero-dependency PNG decoder/encoder (8-bit RGB/RGBA, all 5 filters) via node:zlib
  - Smart padded region cropper for Point-and-Ask pin attachments
  - Pixel-level visual diff: changed %, changed bounding clusters, highlighted diff PNG
  - Durable published/ media folder so rolling workspace cache never evicts canvas item shots
  - Workspace .stage.json visual regression suite loader & runner
        │
        ▼
  Stage Controller & Host Wiring (stage/controller.ts, host.ts)
  - Per conversation: live page, tabs, logs, emulation, viewports, theme, active profile, shots, diffs, pins, turn baseline
  - Per workspace: cookies, routes, baselines, flows, Watch turns; also the whole state for a client that names no
    conversation, such as the phone
  - workspaceTab (perConversation): URL bar, multi-tab bar, custom WxH/rotate, auth profiles, emulation/mocks, flows, Watch turns
  - items: "snap" & "diff" canvas pages with preserved media
  - 9 MCP tools: stage_snap, stage_act, stage_diff, stage_inspect, stage_eval, stage_tree, stage_logs, stage_emulate, stage_suite
  - activity hook: Watch turns diffs the page of the conversation whose turn ended, live SPA state when active, falling
    back to fresh navigation
        │
        ▼
  React 19 Canvas View (view/)
  - Works in both workspaceTab (place="tab") and canvas items (place="canvas")
  - Live screencast Interact mode + DevTools box-model hover inspect + Pin & Ask
  - Figma/PNG reference mockup overlay (opacity + difference blend), zoom, Copy/Save PNG
  - Split slider, magenta diff overlay, and side-by-side before/after modes
  - Full Console / Network (+ JSON payload) / A11y (+ on-canvas highlights) / Storage drawer with Ask-agent handoff
```
