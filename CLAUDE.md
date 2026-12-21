# Stage for Mirador

Live web UI visual review, DevTools console/network/eval, DOM-aware Point-and-Ask, and before/after diffing for Mirador (plugin API 41: `workspaceTab` with a state per conversation, canvas items, on-demand MCP tools, `guide.md`, and `activity` turn watcher).

- Bun and strict TypeScript everywhere; imports carry `.ts` / `.tsx` extensions. React 19 for `view/`, bundled into `dist/view.js` by `scripts/build-view.ts`.
- Zero npm runtime dependencies on the host: direct Chrome DevTools Protocol over Bun's native WebSocket (`stage/cdp.ts`) and pure TypeScript PNG decode/encode/crop/diff over `node:zlib` (`stage/png.ts`, `stage/diff.ts`).
- Run `bun run typecheck`, `bun run test`, and `bun run build` before every commit.
- Mirador's sandboxed iframe has no `allow-forms`: never rely on `<form onSubmit>`; handle clicks and `Enter`/`Escape` explicitly.
- `view/` renders with Mirador's `--mirador-*` CSS custom properties and supports both `place === "tab"` (workspace tab) and `place === "canvas"` (published `snap` and `diff` items).
- `STAGE_CHROME_PATH` overrides browser discovery and `STAGE_CACHE_DIR` overrides screenshot cache location for tests.
- Commits: authored by the owner only, with no AI attribution or trailers. One plain sentence saying what the user gets.
