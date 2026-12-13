# Stage v1 Design Specification

## Goal

Give Mirador the same tight visual feedback loop for **real running web apps** that Mirador already has for synthetic canvas mockups (**Point-and-Ask**), code diffs (**Review**), and video/photo frames (**Media**).

## Architecture

```
Target Web App (localhost / file://)
        │
        ▼
  Direct CDP Driver (stage/cdp.ts, stage/browser.ts)
  - Auto-discovers Chrome / Chromium / Brave / Edge / Playwright Chromium
  - Launches headless browser on ephemeral port with idle shutdown
  - Emulates viewport, DPR, prefers-color-scheme (light / dark)
  - Collects console errors, failed network requests, layout overflow, a11y checks
  - Resolves click / box coordinates to DOM selector, computed CSS & React/Vue/Svelte source hint
        │
        ▼
  Pure TS PNG & Pixel Diff Engine (stage/png.ts, stage/diff.ts)
  - Zero-dependency PNG decoder/encoder (8-bit RGB/RGBA, all 5 filters) via node:zlib
  - Smart padded region cropper for Point-and-Ask pin attachments
  - Pixel-level visual diff: changed %, changed bounding clusters, highlighted diff PNG
        │
        ▼
  Stage Controller & Host Wiring (stage/controller.ts, host.ts)
  - workspaceTab: URL bar, saved routes, viewport × theme matrix, pins, baseline, Watch turns
  - items: "snap" & "diff" canvas pages published by tools
  - tools (on-demand via plugin_load + guide.md): stage_snap, stage_diff, stage_inspect
  - activity hook: auto-baseline on turn-started and auto-diff on turn-ended for watched workspaces
        │
        ▼
  React 19 Canvas View (view/)
  - Works in both workspaceTab (place="tab") and canvas items (place="canvas")
  - Click or drag-box Point-and-Ask pins over snapshots
  - Split slider, magenta diff overlay, and side-by-side before/after modes
  - Expandable console / network / a11y diagnostics drawer
```

## Key Engineering Choices

1. **Direct CDP over Bun WebSocket**: No Playwright or Sharp installation overhead; instant plugin build and zero native binary portability issues across macOS, Linux, and Windows.
2. **Canvas Plugin (`workspaceTab` + `items` + `tools`)**: Requires zero repo configuration files; saves full and cropped PNGs into a host-managed cache directory (`~/.mirador/stage-cache/<workspaceId>/`) and passes exact file paths + structured DOM/CSS/source details into `mirador.prompt` / `mirador.addToComposer`.
3. **Scoped Turn Watching**: `PluginActivityEvent` carries `conversationId` without `workspaceId`. Stage links `conversationId -> workspaceId` whenever a conversation uses a Stage tool or receives pins from the Stage tab, ensuring *Watch turns* only snaps when a UI conversation is active.
4. **Safety**: Only `http:`, `https:`, and `file:` URLs are accepted; browser navigation timeouts and image byte caps guard host memory; all browser child processes are cleaned up on idle timeout and process exit.

## Planned V2 Extensions

- `stage_act` scripted interactions (click, fill, hover, wait) before capture
- Persistent per-workspace browser profile + "Open Chrome to log in" button for auth-gated local apps
- Optional `.stage.json` route suite file in the repository for team-shared visual regression checks
