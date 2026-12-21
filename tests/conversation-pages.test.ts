import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpBrowserPool, discoverBrowser } from "../stage/cdp.ts";
import { StageController, type StageScope } from "../stage/controller.ts";
import { LivePageSession } from "../stage/session.ts";
import { memoryStorage, scopeIn } from "./stage-scope.ts";

const TIMEOUT_MS = 60_000;

const page = (title: string, body: string) => new Response(`<!doctype html><title>${title}</title><body style="font:32px sans-serif">${body}</body>`, { headers: { "Content-Type": "text/html" } });

describe.skipIf(!discoverBrowser().available)("two conversations of one workspace", () => {
  let cacheDir: string;
  let controller: StageController;
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  const colors = { first: "white", second: "white" };

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "stage-conversations-"));
    controller = new StageController(undefined, cacheDir);
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/login") {
          const loggedIn = page("Logged in", "Signed in");
          loggedIn.headers.set("Set-Cookie", "member=yes; Path=/");
          return loggedIn;
        }
        if (pathname === "/secret") return page("Secret", request.headers.get("cookie")?.includes("member=yes") ? "WELCOME" : "LOCKED");
        if (pathname === "/links") return page("Links", `<a id="popup" href="/popup" target="_blank">Open a popup</a>`);
        if (pathname === "/first" || pathname === "/second") return page(pathname, `<div style="height:300px;background:${colors[pathname.slice(1) as keyof typeof colors]}">${pathname}</div>`);
        if (pathname === "/ticking") return page("Ticking", `<p id="now"></p><script>setInterval(() => (document.getElementById("now").textContent = Date.now()), 40)</script>`);
        return page(pathname, pathname);
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await controller.close();
    server.stop(true);
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const twoConversations = (workspaceId: string): [StageScope, StageScope] => {
    const storage = memoryStorage();
    return [scopeIn(workspaceId, storage, "conv-1"), scopeIn(workspaceId, storage, "conv-2")];
  };
  const pathShownIn = async (scope: StageScope) => (await controller.evalInWorkspace(scope, { expression: "location.pathname" })).value;
  const tabsOf = (scope: StageScope) => controller.tabState(scope, "Fixture").live?.tabs?.map(({ url }) => new URL(url).pathname) ?? [];

  test(
    "share the login and each keep the page they opened, with tabs and logs of their own",
    async () => {
      const [first, second] = twoConversations("ws-pages");
      await controller.liveOpen(first, `${baseUrl}/login`, "desktop", "light");
      await controller.liveOpen(second, `${baseUrl}/secret`, "desktop", "light");
      expect((await controller.evalInWorkspace(second, { expression: "document.body.innerText" })).value).toBe("WELCOME");
      expect(await pathShownIn(first)).toBe("/login");

      await controller.act(first, { url: `${baseUrl}/links`, steps: [{ action: "click", selector: "#popup" }, { action: "wait", ms: 400 }, { action: "switchTab", urlContains: "/popup" }] });
      expect(tabsOf(first).sort()).toEqual(["/links", "/popup"]);
      expect(await pathShownIn(first)).toBe("/popup");
      await controller.liveReload(second);
      expect(tabsOf(second)).toEqual(["/secret"]);

      const popup = controller.tabState(first, "Fixture").live!.tabs!.find(({ url }) => url.endsWith("/popup"))!;
      await expect(controller.liveCloseTab(second, popup.targetId)).rejects.toThrow("No matching tab found.");
      const requested = async (scope: StageScope) => (await controller.queryLogs(scope, { kind: "network" })).networkEntries.map(({ url }) => new URL(url).pathname);
      expect(await requested(second)).not.toContain("/popup");

      await controller.liveCloseTab(first, popup.targetId);
      expect(await pathShownIn(first)).toBe("/links");
      expect(await pathShownIn(second)).toBe("/secret");
    },
    TIMEOUT_MS,
  );

  test(
    "diff their own page over their own turn, and one without a page is left alone",
    async () => {
      const [first, second] = twoConversations("ws-turns");
      const neverUsedStage = scopeIn("ws-turns", first.storage, "conv-3");
      controller.setConfig(first, { watchTurns: true });
      await controller.liveOpen(first, `${baseUrl}/first`, "desktop", "light");
      await controller.liveOpen(second, `${baseUrl}/second`, "desktop", "light");

      const told: string[] = [];
      const turn = (kind: "turn-started" | "turn-ended", scope: StageScope) => controller.handleTurnActivity(kind, scope, "finished", () => void told.push(scope.conversationId!));
      await turn("turn-started", first);
      await turn("turn-started", second);
      await turn("turn-started", neverUsedStage);
      colors.first = "black";
      await controller.liveReload(first);
      await turn("turn-ended", second);
      await turn("turn-ended", first);
      await turn("turn-ended", neverUsedStage);

      const changed = (scope: StageScope) => controller.tabState(scope, "Fixture").diffs.map(({ url, changedPercent }) => ({ path: new URL(url).pathname, changed: changedPercent > 0 }));
      expect(changed(first)).toEqual([{ path: "/first", changed: true }]);
      expect(changed(second)).toEqual([{ path: "/second", changed: false }]);
      expect(controller.tabState(neverUsedStage, "Fixture").shots).toEqual([]);
      expect(told).toEqual(["conv-2", "conv-1"]);
    },
    TIMEOUT_MS,
  );

  test(
    "a conversation's page closes once thirty newer ones have a page of their own",
    async () => {
      const [first, second] = twoConversations("ws-many");
      await controller.liveOpen(first, `${baseUrl}/first`, "desktop", "light");
      await controller.liveOpen(second, `${baseUrl}/second`, "desktop", "light");
      Array.from({ length: 29 }, (_, index) => scopeIn("ws-many", first.storage, `newer-${index}`)).forEach((scope) => controller.setConfig(scope, { url: baseUrl }));
      expect(controller.tabState(first, "Fixture").live).toBeNull();
      expect(await pathShownIn(second)).toBe("/second");
    },
    TIMEOUT_MS,
  );

  test(
    "both see their page move live, and closing one page with its tabs leaves the other's open",
    async () => {
      const pool = new CdpBrowserPool(join(cacheDir, "profile"));
      const [left, staying] = [new LivePageSession(pool, cacheDir), new LivePageSession(pool, cacheDir)];
      try {
        await left.openUrl(`${baseUrl}/ticking`);
        await staying.openUrl(`${baseUrl}/ticking`);
        const framesAfter = async (session: LivePageSession, seq: number) => {
          for (let tries = 0; tries < 40; tries++) {
            const polled = await session.pollLiveFrame(seq);
            if (polled.seq >= seq + 3) return polled.seq - seq;
            await Bun.sleep(100);
          }
          return 0;
        };
        const seqOf = async (session: LivePageSession) => (await session.pollLiveFrame(0)).seq;
        const [leftSeq, stayingSeq] = [await seqOf(left), await seqOf(staying)];
        const frames = await Promise.all([framesAfter(left, leftSeq), framesAfter(staying, stayingSeq)]);
        expect(Math.min(...frames)).toBeGreaterThanOrEqual(3);

        await left.newTab(`${baseUrl}/links`);
        await left.runSteps({ steps: [{ action: "click", selector: "#popup" }, { action: "wait", ms: 400 }, { action: "switchTab", urlContains: "/popup" }], viewport: left.info!.viewport, theme: "light" });
        await left.close();
        await Bun.sleep(200);
        const open = (await pool.listPageTargets()).map(({ url }) => url).filter((url) => url !== "about:blank");
        expect(open).toEqual([`${baseUrl}/ticking`]);
        expect((await staying.evaluateExpression("document.title")).value).toBe("Ticking");
      } finally {
        await staying.close();
        await pool.close();
      }
    },
    TIMEOUT_MS,
  );
});
