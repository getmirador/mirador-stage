import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanvasPluginStorage, CanvasToolContext, PluginItem } from "../mirador/api.ts";
import host, { closeStageBrowsers } from "../host.ts";
import { discoverBrowser } from "../stage/cdp.ts";
import { StageController } from "../stage/controller.ts";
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

const richAppHtml = (variant: "a" | "b") => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Rich Stage App (${variant})</title>
<style>
  body { margin: 0; padding: 24px; font-family: -apple-system, sans-serif; background: ${variant === "a" ? "#ffffff" : "#eef2ff"}; color: #111; }
  .box { margin: 12px; padding: 14px 18px; border: 2px solid #4f46e5; display: inline-block; background: #fff; }
  .tall-spacer { height: 1400px; background: linear-gradient(#f8fafc, #e2e8f0); margin-top: 20px; }
  #drag-zone { width: 180px; height: 60px; border: 1px dashed #64748b; display: flex; align-items: center; justify-content: center; margin-top: 10px; }
</style>
</head>
<body>
  <main>
    <h1>Stage v3 Fixture</h1>
    <div id="hero" class="box" data-testid="hero-box">Hero Box</div>
    <div>
      <label for="plan-select">Plan</label>
      <select id="plan-select">
        <option value="free">Free</option>
        <option value="pro">Pro Plan</option>
      </select>
      <label><input id="agree-chk" type="checkbox"> Agree terms</label>
      <input id="note-input" type="text" value="initial text" aria-label="Note input">
      <input id="file-input" type="file" aria-label="Upload file">
      <button id="dbl-btn" type="button">Double Target</button>
      <button id="ctx-btn" type="button">Context Target</button>
      <a id="popup-link" href="/popup" target="_blank">Open Popup</a>
      <button id="fetch-btn" type="button">Fetch Items</button>
    </div>
    <div id="drag-zone">Drag here</div>
    <div id="status-out">ready</div>
    <div id="api-out">idle</div>
    <div class="tall-spacer">Bottom marker</div>
  </main>
  <script>
    localStorage.setItem("stage_key", "stage_val");
    console.log("stage-v3-info-log", 42);
    console.warn("stage-v3-warn-log");
    document.getElementById("plan-select").addEventListener("change", (e) => {
      document.getElementById("status-out").textContent = "plan:" + e.target.value;
    });
    document.getElementById("dbl-btn").addEventListener("dblclick", () => {
      document.getElementById("status-out").textContent = "dblclicked";
    });
    document.getElementById("ctx-btn").addEventListener("contextmenu", (e) => {
      e.preventDefault();
      document.getElementById("status-out").textContent = "rightclicked";
    });
    document.getElementById("file-input").addEventListener("change", (e) => {
      const names = Array.from(e.target.files || []).map((f) => f.name).join(",");
      document.getElementById("status-out").textContent = "uploaded:" + names;
    });
    let dragStart = null;
    document.getElementById("drag-zone").addEventListener("mousedown", (e) => { dragStart = e.clientX; });
    window.addEventListener("mouseup", (e) => {
      if (dragStart !== null && Math.abs(e.clientX - dragStart) > 20) {
        document.getElementById("status-out").textContent = "dragged:" + Math.round(e.clientX - dragStart);
      }
      dragStart = null;
    });
    document.getElementById("fetch-btn").addEventListener("click", async () => {
      try {
        const res = await fetch("/api/items", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: "all" }) });
        const txt = await res.text();
        document.getElementById("api-out").textContent = res.status + ":" + txt;
      } catch (err) {
        document.getElementById("api-out").textContent = "blocked:" + String(err);
      }
    });
    fetch("/api/boot").then((r) => r.json()).then(() => {});
  </script>
</body>
</html>`;

const browserInfo = discoverBrowser();

describe.skipIf(!browserInfo.available)("Stage v0.3.0 full capability integration", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let cacheDir: string;
  let restoreCacheEnv: () => void;
  let workspaceDir: string;
  let controller: StageController;
  let variant: "a" | "b" = "a";
  let seenExtraHeader = "";

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "mirador-stage-v3-cache-"));
    restoreCacheEnv = pointStageCacheAt(cacheDir);
    workspaceDir = mkdtempSync(join(tmpdir(), "mirador-stage-v3-ws-"));
    controller = new StageController(undefined, cacheDir);

    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const custom = req.headers.get("x-stage-test");
        if (custom) seenExtraHeader = custom;

        if (url.pathname === "/") {
          return new Response(richAppHtml(variant), { headers: { "Content-Type": "text/html" } });
        }
        if (url.pathname === "/popup") {
          return new Response("<html><head><title>Popup Tab</title></head><body><h1>Popup Opened</h1></body></html>", {
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.pathname === "/api/boot") {
          return Response.json({ ok: true, items: ["alpha", "beta"] });
        }
        if (url.pathname === "/api/items") {
          return Response.json({ items: ["real-item"] });
        }
        if (url.pathname === "/set-role") {
          const role = url.searchParams.get("role") ?? "guest";
          return new Response(`<html><head><title>Set ${role}</title></head><body>${role}</body></html>`, {
            headers: { "Content-Type": "text/html", "Set-Cookie": `stage_role=${role}; Path=/` },
          });
        }
        if (url.pathname === "/whoami") {
          const cookie = req.headers.get("cookie") ?? "";
          const m = /stage_role=([^;]+)/.exec(cookie);
          const role = m?.[1] ?? "anon";
          return new Response(`<html><head><title>Role:${role}</title></head><body><h1 id="role">${role}</h1></body></html>`, {
            headers: { "Content-Type": "text/html" },
          });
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
    rmSync(workspaceDir, { recursive: true, force: true });
    restoreCacheEnv();
  });

  test(
    "isolates cookies per workspace & named auth profiles, captures fullPage on 1st viewport, and preserves published canvas media",
    async () => {
      const storageA = memoryStorage();
      const storageB = memoryStorage();

      // Workspace A sets role=alice on default profile
      await controller.liveOpen(scopeIn("ws-iso-a", storageA), `${baseUrl}/set-role?role=alice`);
      const whoA = await controller.liveOpen(scopeIn("ws-iso-a", storageA), `${baseUrl}/whoami`);
      expect(whoA.shot.title).toBe("Role:alice");

      // Workspace B on the EXACT same host/port must NOT see Workspace A's cookie!
      const whoB = await controller.liveOpen(scopeIn("ws-iso-b", storageB), `${baseUrl}/whoami`);
      expect(whoB.shot.title).toBe("Role:anon");

      // Named auth profile "admin" inside Workspace A is also isolated from "default"
      await controller.switchProfile(scopeIn("ws-iso-a", storageA), "admin");
      const whoAdminInitial = await controller.liveOpen(scopeIn("ws-iso-a", storageA), `${baseUrl}/whoami`);
      expect(whoAdminInitial.shot.title).toBe("Role:anon");
      await controller.liveOpen(scopeIn("ws-iso-a", storageA), `${baseUrl}/set-role?role=superadmin`);
      const whoAdmin = await controller.liveOpen(scopeIn("ws-iso-a", storageA), `${baseUrl}/whoami`);
      expect(whoAdmin.shot.title).toBe("Role:superadmin");

      // Switch back to default -> still alice!
      await controller.switchProfile(scopeIn("ws-iso-a", storageA), "default");
      const whoAStill = await controller.liveOpen(scopeIn("ws-iso-a", storageA), `${baseUrl}/whoami`);
      expect(whoAStill.shot.title).toBe("Role:alice");

      // Delete "admin" profile cleanly
      await controller.deleteProfile(scopeIn("ws-iso-a", storageA), "admin");

      // fullPage: true must work on the FIRST viewport (tall page > 900px)
      const fullCap = await controller.capture(scopeIn("ws-iso-a", storageA), {
        url: `${baseUrl}/`,
        viewports: ["desktop"],
        themeMode: "light",
        fullPage: true,
      });
      expect(fullCap.shots[0]!.height).toBeGreaterThan(1200);

      // Published media preservation places PNGs under published/ safe from rolling cache pruning
      const preserved = controller.preserveItemMedia(scopeIn("ws-iso-a", storageA), {
        kind: "snap",
        url: `${baseUrl}/`,
        capturedAt: Date.now(),
        shots: fullCap.shots,
        pins: [],
      });
      expect(preserved.shots[0]!.imagePath).toContain("/published/");
      expect(existsSync(preserved.shots[0]!.imagePath)).toBe(true);
    },
    45_000,
  );

  test(
    "provides DevTools console/network bodies, storage, stage_eval, ARIA tree, boxModel hover inspect, and live screencast",
    async () => {
      const storage = memoryStorage();
      const ws = "ws-devtools";

      await controller.liveOpen(scopeIn(ws, storage), `${baseUrl}/`, "desktop", "light");
      // Brief pause for /api/boot response body fetch to complete
      await new Promise((r) => setTimeout(r, 250));

      // Full console logs (including console.log & console.warn) + full network with response body
      const logs = await controller.queryLogs(scopeIn(ws, storage), { kind: "both", includeBodies: true });
      expect(logs.consoleLogs.some((c) => c.level === "log" && c.text.includes("stage-v3-info-log"))).toBe(true);
      expect(logs.consoleLogs.some((c) => c.level === "warning" && c.text.includes("stage-v3-warn-log"))).toBe(true);
      const bootReq = logs.networkEntries.find((n) => n.url.includes("/api/boot"));
      expect(bootReq?.status).toBe(200);
      expect(bootReq?.responseBody).toContain("alpha");

      // Storage snapshot includes localStorage
      const store = await controller.getStorage(scopeIn(ws, storage));
      expect(store?.localStorage.stage_key).toBe("stage_val");

      // stage_eval
      const evalRes = await controller.evalInWorkspace(scopeIn(ws, storage), { expression: "document.querySelectorAll('button').length" });
      expect(evalRes.value).toBe(3);

      // ARIA accessibility tree
      const tree = await controller.ariaTreeInWorkspace(scopeIn(ws, storage), { interactiveOnly: true });
      expect(tree.nodes.some((n) => n.role === "combobox" && n.selector === "#plan-select")).toBe(true);
      expect(tree.nodes.some((n) => n.role === "checkbox" && n.selector === "#agree-chk")).toBe(true);
      expect(tree.nodes.some((n) => n.role === "link" && n.selector === "#popup-link")).toBe(true);

      // Box-model in hoverInspect & inspectStandalone
      const hero = await controller.inspectStandalone(scopeIn(ws, storage), { useLiveSession: true, selector: '[data-testid="hero-box"]' });
      expect(hero.inspection?.boxModel?.margin.top).toBe(12);
      expect(hero.inspection?.boxModel?.padding.top).toBe(14);
      expect(hero.inspection?.boxModel?.border.top).toBe(2);

      const cx = hero.inspection!.rect.x + hero.inspection!.rect.width / 2;
      const cy = hero.inspection!.rect.y + hero.inspection!.rect.height / 2;
      const hovered = await controller.hoverInspect(scopeIn(ws, storage), cx, cy);
      expect(hovered?.selector).toBe('[data-testid="hero-box"]');
      expect(hovered?.boxModel?.padding.left).toBe(18);

      // Live CDP screencast delivers a JPEG frame on live DOM repaint
      const firstPoll = await controller.pollLiveFrame(scopeIn(ws, storage), 0);
      expect(firstPoll.active).toBe(true);
      await controller.evalInWorkspace(scopeIn(ws, storage), { expression: "document.body.style.background = '#fef08a'; 'painted'" });
      let gotJpeg = false;
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 120));
        const polled = await controller.pollLiveFrame(scopeIn(ws, storage), firstPoll.seq);
        if (polled.changed && polled.frameDataUrl?.startsWith("data:image/jpeg;base64,")) {
          gotJpeg = true;
          break;
        }
      }
      expect(gotJpeg).toBe(true);
      await controller.stopLiveScreencast(scopeIn(ws, storage));
    },
    45_000,
  );

  test(
    "executes rich stage_act interactions (select, check, upload, dblclick, rightclick, drag, chord, assert, popups) and Fetch request mocking",
    async () => {
      const storage = memoryStorage();
      const ws = "ws-rich-act";

      const sampleUpload = join(workspaceDir, "demo-upload.txt");
      writeFileSync(sampleUpload, "hello stage upload");

      // Configure emulation: reducedMotion + extra header + mock /api/items to return 500 JSON
      seenExtraHeader = "";
      await controller.setEmulation(scopeIn(ws, storage), {
        reducedMotion: true,
        extraHeaders: { "X-Stage-Test": "mirador-v3" },
        mocks: [
          {
            id: "m-items",
            urlPattern: "*/api/items*",
            status: 500,
            body: JSON.stringify({ error: "mocked-boom" }),
            enabled: true,
          },
        ],
      });

      const res = await controller.act(scopeIn(ws, storage), {
        url: `${baseUrl}/`,
        viewport: "desktop",
        theme: "light",
        steps: [
          { action: "select", selector: "#plan-select", value: "pro" },
          { action: "assert", selector: "#status-out", text: "plan:pro" },
          { action: "check", selector: "#agree-chk", checked: true },
          { action: "upload", selector: "#file-input", files: [sampleUpload] },
          { action: "assert", selector: "#status-out", text: "uploaded:demo-upload.txt" },
          { action: "dblclick", selector: "#dbl-btn" },
          { action: "assert", selector: "#status-out", text: "dblclicked" },
          { action: "rightclick", selector: "#ctx-btn" },
          { action: "assert", selector: "#status-out", text: "rightclicked" },
          { action: "drag", fromSelector: "#drag-zone", toX: 260, toY: 160 },
          { action: "click", selector: "#fetch-btn" },
          { action: "wait", text: "mocked-boom" },
          { action: "assert", selector: "#api-out", text: "500:" },
        ],
      });
      expect(res.stepLog.length).toBeGreaterThanOrEqual(13);
      expect(seenExtraHeader).toBe("mirador-v3");

      // Verify reducedMotion emulated media is active
      const reduced = await controller.evalInWorkspace(scopeIn(ws, storage), {
        expression: "window.matchMedia('(prefers-reduced-motion: reduce)').matches",
      });
      expect(reduced.value).toBe(true);

      // Verify keyboard chord (Meta+a / Control+a + Backspace) clears #note-input
      const accel = process.platform === "darwin" ? "Meta+a" : "Control+a";
      await controller.act(scopeIn(ws, storage), {
        steps: [
          { action: "click", selector: "#note-input" },
          { action: "press", key: accel },
          { action: "press", key: "Backspace" },
          { action: "type", text: "replaced" },
        ],
      });
      const val = await controller.evalInWorkspace(scopeIn(ws, storage), { expression: "document.getElementById('note-input').value" });
      expect(val.value).toBe("replaced");

      // Verify multi-tab popup tracking (target="_blank") + switchTab + closeTab
      const popupRun = await controller.act(scopeIn(ws, storage), {
        steps: [
          { action: "click", selector: "#popup-link" },
          { action: "wait", ms: 400 },
          { action: "switchTab", urlContains: "/popup" },
          { action: "assert", text: "Popup Opened" },
          { action: "closeTab" },
        ],
      });
      expect(popupRun.shot.url).toBe(`${baseUrl}/`);
    },
    45_000,
  );

  test(
    "loads .stage.json suite, runs flows to save baselines and detect visual diffs via host tools",
    async () => {
      const storage = memoryStorage();
      const published: PluginItem<StageCanvasItemData>[] = [];

      try {
        writeFileSync(
          join(workspaceDir, ".stage.json"),
          JSON.stringify(
            {
              baseUrl,
              viewports: ["desktop"],
              theme: "light",
              flows: [
                {
                  id: "pro-plan",
                  name: "Select Pro Plan",
                  url: "/",
                  steps: [
                    { action: "select", selector: "#plan-select", value: "pro" },
                    { action: "assert", selector: "#status-out", text: "plan:pro" },
                  ],
                },
              ],
            },
            null,
            2,
          ),
        );

        const ctx: CanvasToolContext<StageCanvasItemData> = {
          conversationId: "conv-v3",
          workspace: { id: "ws-suite", name: "SuiteWS", folder: workspaceDir },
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

        // 1. Run suite as baseline on variant "a"
        variant = "a";
        const baseOut = await host.tools.stage_suite!.run({ saveAsBaseline: true }, ctx);
        expect(baseOut).toContain("✓ Select Pro Plan");
        expect(published[0]!.data.shots[0]!.imagePath.startsWith(cacheDir)).toBe(true);

        // 2. Switch app to variant "b" (different background color) and re-run suite -> detects pixel diff!
        variant = "b";
        const diffOut = await host.tools.stage_suite!.run({}, ctx);
        expect(diffOut).toContain("✓ Select Pro Plan");
        expect(diffOut).not.toContain("no baseline");
        expect(published.at(-1)?.type).toBe("diff");

        // 3. Also exercise host tools stage_eval, stage_tree, stage_logs, stage_emulate
        const evalText = await host.tools.stage_eval!.run({ expression: "document.title" }, ctx);
        expect(evalText).toContain("Rich Stage App (b)");

        const treeText = await host.tools.stage_tree!.run({ interactiveOnly: true }, ctx);
        expect(treeText).toContain("#plan-select");

        const logsText = await host.tools.stage_logs!.run({ kind: "console", level: "log" }, ctx);
        expect(logsText).toContain("stage-v3-info-log");

        const emuText = await host.tools.stage_emulate!.run({ throttle: "slow-3g", reducedMotion: true }, ctx);
        expect(emuText).toContain("throttle=slow-3g");
        await host.tools.stage_emulate!.run({ reset: true }, ctx);
      } finally {
        variant = "a";
      }
    },
    45_000,
  );
});
