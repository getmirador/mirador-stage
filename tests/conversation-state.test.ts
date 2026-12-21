import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginBackgroundContext, WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import { StageController } from "../stage/controller.ts";
import { memoryStorage, scopeIn } from "./stage-scope.ts";

let cacheDir: string;
let controller: StageController;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "stage-state-"));
  controller = new StageController(undefined, cacheDir);
});
afterEach(() => rmSync(cacheDir, { recursive: true, force: true }));

const URL_A = "http://localhost:3000/a";
const URL_B = "http://localhost:3000/b";

describe("what a conversation keeps in Stage", () => {
  test("is its page and how it looks at it, while the workspace shares routes, flows and Watch turns", async () => {
    const storage = memoryStorage();
    const [first, second] = [scopeIn("w", storage, "conv-1"), scopeIn("w", storage, "conv-2")];
    controller.setConfig(first, { url: URL_A, themeMode: "dark", selectedViewports: ["mobile"], watchTurns: true });
    await controller.setEmulation(first, { throttle: "offline" });
    controller.addRoute(second, URL_B);
    controller.saveFlow(first, { name: "Checkout", steps: [] });

    const [a, b] = [controller.tabState(first, "W"), controller.tabState(second, "W")];
    expect([a.url, a.themeMode, a.selectedViewports, a.emulation.throttle]).toEqual([URL_A, "dark", ["mobile"], "offline"]);
    expect([b.url, b.themeMode, b.emulation.throttle]).toEqual([URL_B, "both", "online"]);
    expect([a.watchTurns, b.watchTurns]).toEqual([true, true]);
    expect(a.routes).toEqual(b.routes);
    expect([a.flows, b.flows].map((flows) => flows.map(({ name }) => name))).toEqual([["Checkout"], ["Checkout"]]);
  });

  test("starts from how the workspace last looked at pages, without the page kept before conversations had their own", () => {
    const storage = memoryStorage();
    controller.setConfig(scopeIn("w", storage, null), { url: URL_A, themeMode: "light" });
    const fresh = controller.tabState(scopeIn("w", storage, "conv-1"), "W");
    expect([fresh.url, fresh.themeMode]).toEqual(["", "light"]);
    expect(controller.tabState(scopeIn("w", storage, null), "W").url).toBe(URL_A);
  });

  test("falls back to the default login once another conversation deleted the one it used", async () => {
    const storage = memoryStorage();
    const [workspace, first, second] = [null, "conv-1", "conv-2"].map((id) => scopeIn("w", storage, id)) as [ReturnType<typeof scopeIn>, ReturnType<typeof scopeIn>, ReturnType<typeof scopeIn>];
    for (const scope of [workspace, first, second]) await controller.switchProfile(scope, "admin");
    await controller.deleteProfile(first, "admin");
    for (const scope of [workspace, first, second]) {
      const { activeProfile, profiles } = controller.tabState(scope, "W");
      expect({ activeProfile, profiles }).toEqual({ activeProfile: "default", profiles: ["default"] });
    }
  });

  test("goes for the conversation used longest ago once thirty newer ones have a page", () => {
    const storage = memoryStorage();
    const ids = Array.from({ length: 31 }, (_, index) => `conv-${index}`);
    ids.forEach((id) => controller.setConfig(scopeIn("w", storage, id), { url: URL_A }));
    const urls = ids.map((id) => controller.tabState(scopeIn("w", storage, id), "W").url);
    expect(urls).toEqual(["", ...Array.from({ length: 30 }, () => URL_A)]);
    expect(storage.get("stage:conversation-state:v1:conv-0")).toBeUndefined();
  });

  test("keeps its images while other conversations fill the cache", () => {
    const storage = memoryStorage();
    const [first, second] = [scopeIn("w", storage, "conv-1"), scopeIn("w", storage, "conv-2")];
    const dir = controller.cacheDirFor("w");
    const image = (name: string, ageMinutes: number) => {
      const path = join(dir, name);
      writeFileSync(path, "png");
      const at = new Date(Date.now() - ageMinutes * 60_000);
      utimesSync(path, at, at);
      return path;
    };
    const shown = image("shown-in-first.png", 900);
    const forgotten = image("shown-nowhere.png", 800);
    const crop = { cropPath: shown } as unknown as Parameters<typeof storage.set>[1];
    controller.setConfig(first, { url: URL_A });
    storage.set("stage:conversation-state:v1:conv-1", { ...(storage.get("stage:conversation-state:v1:conv-1") as object), pins: [crop] });
    controller.setConfig(first, { url: URL_B });
    Array.from({ length: 80 }, (_, index) => image(`newer-${index}.png`, index));
    controller.setConfig(second, { url: URL_A });
    expect([existsSync(shown), existsSync(forgotten)]).toEqual([true, false]);
  });
});

describe("a Chrome opened to log in", () => {
  type Handle = { openedIn: string | null; profile: string; url: string; close: () => Promise<void> };
  const loginChromes = () => (controller as unknown as { visibleChromes: Map<string, Handle> }).visibleChromes;

  test("shows, and is reconnected from, only where its login is the one in use, and takes no other conversation to its page", async () => {
    const storage = memoryStorage();
    const [admin, colleague, guest] = ["conv-1", "conv-2", "conv-3"].map((id) => scopeIn("w", storage, id)) as [ReturnType<typeof scopeIn>, ReturnType<typeof scopeIn>, ReturnType<typeof scopeIn>];
    for (const scope of [admin, colleague]) await controller.switchProfile(scope, "admin");
    await controller.switchProfile(guest, "default");
    controller.setConfig(colleague, { url: URL_B });
    const opened: string[] = [];
    controller.liveOpen = async (_scope, url) => void opened.push(url!) as never;
    const logIn = () => loginChromes().set("w::admin", { openedIn: "conv-1", profile: "admin", url: URL_A, close: async () => {} });

    logIn();
    const shown = [admin, colleague, guest].map((scope) => controller.tabState(scope, "W").visibleChrome?.profile ?? null);
    expect(shown).toEqual(["admin", "admin", null]);
    await controller.reconnectFromVisibleChrome(guest);
    expect(loginChromes().size).toBe(1);
    await controller.reconnectFromVisibleChrome(colleague);
    logIn();
    await controller.reconnectFromVisibleChrome(admin);
    expect(opened).toEqual([URL_B, URL_A]);
  });
});

describe("a turn in a conversation that never used Stage", () => {
  test("captures nothing in any workspace, though Watch turns is on in all of them", async () => {
    const stores = { w1: memoryStorage(), w2: memoryStorage() };
    const watched = { url: URL_A, watchTurns: true, selectedViewports: ["desktop"], themeMode: "light", shots: [] };
    for (const storage of Object.values(stores)) storage.set("stage:workspace-state:v1", watched);
    stores.w1.set("stage:conversation-state:v1:in-stage", watched);
    const kept = () => [stores.w1.get("stage:workspace-state:v1"), stores.w2.get("stage:workspace-state:v1"), stores.w1.get("stage:conversation-state:v1:in-stage")];
    const changed: string[] = [];
    const inWorkspace = (id: string) => ({ workspace: { id, name: id, folder: cacheDir }, conversationId: null, storage: stores[id as keyof typeof stores], sharedStorage: memoryStorage(), changed: () => void changed.push(id) }) satisfies WorkspaceTabContext;
    await host.background!({ workspaces: () => Object.keys(stores).map((id) => ({ id, name: id, folder: cacheDir })), inWorkspace, storage: memoryStorage() } as PluginBackgroundContext);
    for (const kind of ["turn-started", "turn-ended"] as const) {
      await host.activity!({ kind, conversationId: "elsewhere", conversationTitle: "t", workspaceId: "w1", sessionId: null, at: 1, ended: "finished" }, { storage: memoryStorage(), windowChanged: () => {} });
    }
    expect(kept()).toEqual([watched, watched, watched]);
    expect(changed).toEqual([]);
  });

  test("clears a captured turn baseline when a turn stops without finishing", async () => {
    const storage = memoryStorage();
    const scope = scopeIn("w", storage, "conv-1");
    const shotPath = join(cacheDir, "turn-base.png");
    writeFileSync(shotPath, "png");
    const baselines = () => (controller as unknown as { turnBaselines: Map<string, Record<string, unknown>> }).turnBaselines;
    baselines().set("w::conv-1", { "http://localhost:3000/a|desktop|light": { imagePath: shotPath } });

    await controller.handleTurnActivity("turn-ended", scope, "stopped", () => {});
    expect(baselines().has("w::conv-1")).toBe(false);
  });
});
