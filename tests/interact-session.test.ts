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

const interactiveAppHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Interactive App</title>
<style>
  body { margin: 0; padding: 24px; font-family: -apple-system, sans-serif; background: #fff; color: #111; }
  button { padding: 10px 16px; border: 0; border-radius: 6px; background: #4f46e5; color: #fff; font-size: 14px; cursor: pointer; }
  input { padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 14px; width: 220px; }
  .row { display: flex; gap: 12px; align-items: center; margin-bottom: 16px; }
  #modal {
    display: none;
    position: fixed;
    top: 120px;
    left: 120px;
    width: 340px;
    padding: 20px;
    background: #111827;
    color: #f9fafb;
    border-radius: 10px;
    box-shadow: 0 12px 30px rgba(0,0,0,0.4);
  }
  #modal.open { display: block; }
</style>
</head>
<body>
  <div class="row">
    <button id="inc-btn" type="button">Count: <span id="count">0</span></button>
    <a id="next-link" href="/page2">Go to Page 2</a>
  </div>
  <div class="row">
    <input id="name-input" type="text" placeholder="Your name">
    <button id="open-modal-btn" type="button">Open greeting modal</button>
  </div>
  <div id="modal" role="dialog" aria-label="Greeting dialog">
    <h2 id="modal-heading">Hello!</h2>
    <button id="modal-confirm" data-testid="modal-confirm-btn" type="button">Looks good</button>
  </div>
  <script>
    let count = 0;
    document.getElementById("inc-btn").addEventListener("click", () => {
      count++;
      document.getElementById("count").textContent = String(count);
      document.title = "Interactive App (" + count + ")";
    });
    document.getElementById("open-modal-btn").addEventListener("click", () => {
      const val = document.getElementById("name-input").value || "Guest";
      document.getElementById("modal-heading").textContent = "Hello, " + val + "!";
      document.getElementById("modal").classList.add("open");
    });
  </script>
</body>
</html>`;

const page2Html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Page Two</title></head>
<body style="padding:24px;font-family:sans-serif"><h1>Page Two</h1><p>Arrived via link click.</p></body></html>`;

const browserInfo = discoverBrowser();

describe.skipIf(!browserInfo.available)("Stage v2 live interactive session and stage_act", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let cacheDir: string;
  let restoreCacheEnv: () => void;
  let controller: StageController;

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "mirador-stage-v2-test-"));
    restoreCacheEnv = pointStageCacheAt(cacheDir);
    controller = new StageController(undefined, cacheDir);
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/") return new Response(interactiveAppHtml, { headers: { "Content-Type": "text/html" } });
        if (url.pathname === "/page2") return new Response(page2Html, { headers: { "Content-Type": "text/html" } });
        if (url.pathname === "/login") {
          return new Response("<html><head><title>Logged In</title></head><body><h1>Signed in</h1></body></html>", {
            headers: {
              "Content-Type": "text/html",
              "Set-Cookie": "stage_auth=yes; Path=/",
            },
          });
        }
        if (url.pathname === "/secret") {
          const cookie = req.headers.get("cookie") ?? "";
          const authed = cookie.includes("stage_auth=yes");
          return new Response(
            `<html><head><title>${authed ? "Secret OK" : "Login Required"}</title></head><body><h1 id="status">${authed ? "WELCOME_MEMBER" : "LOCKED"}</h1></body></html>`,
            { headers: { "Content-Type": "text/html" } },
          );
        }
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
    "clicks live UI, opens modal via fill+click, pins live modal DOM, navigates history, and persists/clears cookies",
    async () => {
      const storage = memoryStorage();
      const ws = "ws-live";

      // 1. Open interactive app
      const opened = await controller.liveOpen(scopeIn(ws, storage), `${baseUrl}/`, "desktop", "light");
      expect(opened.shot.title).toBe("Interactive App");

      // 2. Locate and click the counter button via real coordinates
      const incEl = await controller.inspectStandalone(scopeIn(ws, storage), { useLiveSession: true, selector: "#inc-btn" });
      expect(incEl.inspection).not.toBeNull();
      const bx = incEl.inspection!.rect.x + incEl.inspection!.rect.width / 2;
      const by = incEl.inspection!.rect.y + incEl.inspection!.rect.height / 2;

      const clicked = await controller.liveClick(scopeIn(ws, storage), bx, by);
      expect(clicked.shot.title).toBe("Interactive App (1)");
      const clickDiff = diffPngs(await Bun.file(opened.shot.imagePath).bytes(), await Bun.file(clicked.shot.imagePath).bytes());
      expect(clickDiff.changedPixels).toBeGreaterThan(0);

      // 3. Drive form fill + modal open with act(), then Pin inside the LIVE open modal without re-navigating!
      const modalOpened = await controller.act(scopeIn(ws, storage), {
        steps: [
          { action: "fill", selector: "#name-input", value: "Mirador" },
          { action: "click", text: "Open greeting modal" },
          { action: "wait", selector: "#modal.open" },
        ],
      });
      expect(modalOpened.stepLog.length).toBe(3);

      const modalHeading = await controller.inspectStandalone(scopeIn(ws, storage), { useLiveSession: true, selector: "#modal-heading" });
      expect(modalHeading.inspection?.textPreview).toBe("Hello, Mirador!");

      const modalBtn = await controller.inspectStandalone(scopeIn(ws, storage), { useLiveSession: true, selector: '[data-testid="modal-confirm-btn"]' });
      expect(modalBtn.inspection).not.toBeNull();
      const mx = modalBtn.inspection!.rect.x + modalBtn.inspection!.rect.width / 2;
      const my = modalBtn.inspection!.rect.y + modalBtn.inspection!.rect.height / 2;

      const pin = await controller.pinInWorkspace(scopeIn(ws, storage), modalOpened.shot.id, { mode: "point", x: mx, y: my }, "Style confirm button");
      expect(pin.inspection?.selector).toBe('[data-testid="modal-confirm-btn"]');
      expect(pin.cropPath && existsSync(pin.cropPath)).toBe(true);

      // 4. Navigate to /page2 via click, verify Back & Forward history
      const page2 = await controller.act(scopeIn(ws, storage), { steps: [{ action: "click", selector: "#next-link" }] });
      expect(page2.shot.url).toBe(`${baseUrl}/page2`);
      expect(page2.live.canGoBack).toBe(true);

      const back = await controller.liveBack(scopeIn(ws, storage));
      expect(back.shot.url).toBe(`${baseUrl}/`);
      expect(back.live.canGoForward).toBe(true);

      const fwd = await controller.liveForward(scopeIn(ws, storage));
      expect(fwd.shot.url).toBe(`${baseUrl}/page2`);

      // 5. Cookie persistence across navigation and Clear session
      await controller.liveOpen(scopeIn(ws, storage), `${baseUrl}/login`);
      const secretAuthed = await controller.liveOpen(scopeIn(ws, storage), `${baseUrl}/secret`);
      expect(secretAuthed.shot.title).toBe("Secret OK");

      await controller.liveClearSession(scopeIn(ws, storage));
      const secretCleared = await controller.liveOpen(scopeIn(ws, storage), `${baseUrl}/secret`);
      expect(secretCleared.shot.title).toBe("Login Required");
    },
    30_000,
  );

  test(
    "remembers routes only for pages opened by URL, not pages reached by clicks or history",
    async () => {
      const storage = memoryStorage();
      const ws = "ws-routes";
      const routeUrls = () => controller.tabState(scopeIn(ws, storage), "Fixture").routes.map((r) => r.url);

      await controller.liveOpen(scopeIn(ws, storage), `${baseUrl}/`, "desktop", "light");
      await controller.act(scopeIn(ws, storage), { steps: [{ action: "click", selector: "#next-link" }] });
      await controller.capture(scopeIn(ws, storage), {});
      await controller.liveBack(scopeIn(ws, storage));
      await controller.liveReload(scopeIn(ws, storage));
      await controller.liveOpen(scopeIn(ws, storage));
      expect(routeUrls()).toEqual([`${baseUrl}/`]);

      await controller.act(scopeIn(ws, storage), { url: `${baseUrl}/login`, steps: [{ action: "wait", text: "Signed in" }] });
      expect(routeUrls()).toEqual([`${baseUrl}/login`, `${baseUrl}/`]);
    },
    30_000,
  );

  test(
    "runs host stage_act and live stage_inspect tools end-to-end",
    async () => {
      const storage = memoryStorage();
      const published: PluginItem<StageCanvasItemData>[] = [];
      const ctx: CanvasToolContext<StageCanvasItemData> = {
        conversationId: "conv-act",
        workspace: { id: "ws-act-tool", name: "Fixture", folder: cacheDir },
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

      const actOut = await host.tools.stage_act!.run(
        {
          url: `${baseUrl}/`,
          viewport: "desktop",
          theme: "light",
          steps: [
            { action: "fill", selector: "#name-input", value: "Peter" },
            { action: "click", selector: "#open-modal-btn" },
            { action: "wait", selector: "#modal.open" },
          ],
        },
        ctx,
      );
      expect(actOut).toContain("Executed 4 step(s)");
      expect(published.length).toBe(1);
      expect(published[0]!.data.shots[0]!.imagePath.startsWith(cacheDir)).toBe(true);
      expect(published[0]!.data.shots[0]!.imageDataUrl?.startsWith("data:image/png;base64,")).toBe(true);

      const liveInspect = await host.tools.stage_inspect!.run(
        { useLiveSession: true, selector: "#modal-heading" },
        ctx,
      );
      expect(liveInspect).toContain("#modal-heading");
      expect(liveInspect).toContain("Cropped screenshot:");

      const snapshot = published[0]!;
      expect(snapshot.title).toBe(`Snapshot · ${new URL(baseUrl).host}`);
      await host.tools.stage_act!.run({ url: `${baseUrl}/page2`, steps: [{ action: "wait", text: "Page Two" }] }, ctx);
      const reopened = await host.action!(
        snapshot,
        { type: "open-in-stage", shotId: snapshot.data.shots[0]!.id },
        { ...ctx, openInEditor: () => {} },
      );
      expect(reopened).toEqual({ url: `${baseUrl}/` });
    },
    30_000,
  );
});
