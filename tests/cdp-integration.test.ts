import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanvasPluginStorage, CanvasToolContext, PluginItem } from "../mirador/api.ts";
import host, { closeStageBrowsers } from "../host.ts";
import { discoverBrowser } from "../stage/cdp.ts";
import { StageController } from "../stage/controller.ts";
import { diffPngs } from "../stage/diff.ts";
import type { StageCanvasItemData } from "../stage/model.ts";
import { scopeIn } from "./stage-scope.ts";
import { pointStageCacheAt } from "./stage-cache-env.ts";

function memoryStorage(): CanvasPluginStorage {
  const map = new Map<string, unknown>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => {
      if (v === undefined) map.delete(k);
      else map.set(k, v);
    },
  };
}

const pageHtml = (version: "v1" | "v2") => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Stage Fixture ${version}</title>
<style>
  body {
    margin: 0;
    padding: 24px;
    font-family: -apple-system, sans-serif;
    background: #ffffff;
    color: #111827;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #111216; color: #f3f4f6; }
  }
  .badge {
    display: inline-block;
    padding: 4px 8px;
    background: #f3f4f6;
    color: ${version === "v1" ? "#d1d5db" : "#1f2937"};
  }
  .actions {
    display: flex;
    gap: 12px;
    margin-top: 20px;
  }
  #save-btn {
    padding: 10px 18px;
    border-radius: 6px;
    border: 0;
    background: #4f46e5;
    color: #ffffff;
    margin-top: ${version === "v1" ? "14px" : "0px"};
  }
</style>
</head>
<body>
  <h1>Settings</h1>
  <span class="badge">Beta</span>
  ${version === "v1" ? '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="16" height="16">' : '<img alt="Status dot" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="16" height="16">'}
  <div class="actions">
    <button type="button" id="cancel-btn">Cancel</button>
    <button type="button" id="save-btn" data-testid="save-button">Save changes</button>
  </div>
  <script>
    ${version === "v1" ? 'console.error("stage-fixture-boom"); fetch("/api/missing");' : ""}
  </script>
</body>
</html>`;

const browserInfo = discoverBrowser();

describe.skipIf(!browserInfo.available)("Stage direct CDP integration", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let cacheDir: string;
  let restoreCacheEnv: () => void;
  let controller: StageController;

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "mirador-stage-test-"));
    restoreCacheEnv = pointStageCacheAt(cacheDir);
    controller = new StageController(undefined, cacheDir);
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/v1") return new Response(pageHtml("v1"), { headers: { "Content-Type": "text/html" } });
        if (path === "/v2") return new Response(pageHtml("v2"), { headers: { "Content-Type": "text/html" } });
        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await controller.close();
    await closeStageBrowsers();
    server.stop(true);
    rmSync(cacheDir, { recursive: true, force: true });
    restoreCacheEnv();
  });

  test(
    "captures light/dark themes, detects console/network/a11y issues, pins DOM elements, and diffs v1 vs v2",
    async () => {
      const storage = memoryStorage();
      const { shots } = await controller.capture(scopeIn("ws-1", storage), {
        url: `${baseUrl}/v1`,
        viewports: ["desktop"],
        themeMode: "both",
        saveAsBaseline: true,
      });

      expect(shots.length).toBe(2);
      const light = shots.find((s) => s.theme === "light")!;
      const dark = shots.find((s) => s.theme === "dark")!;
      expect(existsSync(light.imagePath)).toBe(true);
      expect(existsSync(dark.imagePath)).toBe(true);
      expect(light.width).toBe(1440);
      expect(light.height).toBe(900);

      // Light and dark themes must visually differ significantly
      const themeDiff = diffPngs(await Bun.file(light.imagePath).bytes(), await Bun.file(dark.imagePath).bytes());
      expect(themeDiff.changedPercent).toBeGreaterThan(50);

      // Diagnostics captured on v1
      expect(light.consoleErrors.some((e) => e.text.includes("stage-fixture-boom"))).toBe(true);
      expect(light.networkFailures.some((n) => n.status === 404 && n.url.includes("/api/missing"))).toBe(true);
      expect(light.a11yIssues.some((i) => i.rule === "img-alt")).toBe(true);
      expect(light.a11yIssues.some((i) => i.rule === "color-contrast")).toBe(true);

      // Inspect by selector to locate exact coordinates, then click-pin at its center
      const inspected = await controller.inspectStandalone(scopeIn("ws-1", storage), {
        url: `${baseUrl}/v1`,
        viewport: "desktop",
        theme: "light",
        selector: '[data-testid="save-button"]',
      });
      expect(inspected.inspection?.tag).toBe("button");
      expect(inspected.inspection?.accessibleName).toBe("Save changes");
      expect(inspected.cropPath && existsSync(inspected.cropPath)).toBe(true);

      const centerX = inspected.inspection!.rect.x + inspected.inspection!.rect.width / 2;
      const centerY = inspected.inspection!.rect.y + inspected.inspection!.rect.height / 2;
      const pin = await controller.pinInWorkspace(scopeIn("ws-1", storage), light.id, { mode: "point", x: centerX, y: centerY }, "Align button");
      expect(pin.inspection?.selector).toBe('[data-testid="save-button"]');
      expect(pin.cropPath && existsSync(pin.cropPath)).toBe(true);

      // Compare v2 against v1 baseline
      const compared = await controller.compare(scopeIn("ws-1", storage), {
        url: `${baseUrl}/v2`,
        baselineUrl: `${baseUrl}/v1`,
        viewports: ["desktop"],
        themeMode: "light",
      });
      expect(compared.diffs.length).toBe(1);
      const diff = compared.diffs[0]!;
      expect(diff.changedPercent).toBeGreaterThan(0);
      expect(diff.regions.length).toBeGreaterThan(0);
      expect(diff.resolvedConsoleErrors).toBeGreaterThanOrEqual(1);
      expect(diff.resolvedA11yIssues).toBeGreaterThanOrEqual(2);
      expect(existsSync(diff.diffImagePath)).toBe(true);
    },
    30_000,
  );

  test(
    "runs host tools (stage_snap and stage_diff) and publishes canvas items",
    async () => {
      const storage = memoryStorage();
      const published: PluginItem<StageCanvasItemData>[] = [];
      const ctx: CanvasToolContext<StageCanvasItemData> = {
        conversationId: "conv-1",
        workspace: { id: "ws-tool", name: "Fixture", folder: cacheDir },
        storage,
        caller: "agent",
        items: () => published,
        change: (id, change) => {
          const idx = published.findIndex((i) => i.id === id);
          const updated = { ...published[idx]!, ...(change.data ? { data: change.data } : {}), ...(change.title ? { title: change.title } : {}) };
          published[idx] = updated;
          return updated;
        },
        publish: ({ type, title, data }) => {
          const item: PluginItem<StageCanvasItemData> = {
            id: `item-${published.length + 1}`,
            type,
            title,
            data,
            createdAt: Date.now(),
            dismissed: false,
            agentEditedAt: null,
          };
          published.push(item);
          return item;
        },
        prompt: async () => {},
      };

      const snapOut = await host.tools.stage_snap!.run({ url: `${baseUrl}/v1`, viewports: ["mobile"], theme: "light", saveAsBaseline: true }, ctx);
      expect(snapOut).toContain("Captured 1 baseline snapshot");
      expect(published.length).toBe(1);
      expect(published[0]!.type).toBe("snap");
      expect(published[0]!.data.shots[0]!.imagePath.startsWith(cacheDir)).toBe(true);
      expect(published[0]!.data.shots[0]!.imageDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
      expect(host.items.snap!.outcome?.(published[0]!.data)).toContain("1 shot");

      const diffOut = await host.tools.stage_diff!.run({ url: `${baseUrl}/v2`, baselineUrl: `${baseUrl}/v1`, viewports: ["mobile"], theme: "light" }, ctx);
      expect(diffOut).toContain("Visual diff");
      expect(published.length).toBe(2);
      expect(published[1]!.type).toBe("diff");
      expect(published[1]!.data.kind).toBe("diff");
      if (published[1]!.data.kind === "diff") {
        expect(published[1]!.data.diffs[0]!.beforeImageDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
        expect(published[1]!.data.diffs[0]!.afterImageDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
        expect(published[1]!.data.diffs[0]!.diffImageDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
      }
      expect(host.items.diff!.outcome?.(published[1]!.data)).toContain("diff");
    },
    30_000,
  );
});
