import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanvasPluginStorage } from "../mirador/api.ts";
import type { CaptureOptions, StageBrowser } from "../stage/browser.ts";
import { StageController } from "../stage/controller.ts";
import type { StageShot } from "../stage/model.ts";
import { encodePng } from "../stage/png.ts";

const WORKSPACE = "ws-secrets";
const ADDRESS = "http://localhost:3000/invite?token=t0ps3cret&step=2";
const MASKED_ADDRESS = "http://localhost:3000/invite?token=•••&step=2";
const HEADERS = { Authorization: "Bearer h1dden", "X-Tenant": "acme" };

let cacheDir: string;
let saved: Map<string, unknown>;
let storage: CanvasPluginStorage;
let captured: CaptureOptions[];
let inspecting: Promise<void>;

const browser = {
  async captureShot(options: CaptureOptions): Promise<StageShot> {
    captured.push(options);
    const id = `shot-${captured.length}`;
    const imagePath = join(options.cacheDir, `${id}.png`);
    writeFileSync(imagePath, encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) }));
    return {
      id, url: options.url, title: options.url, viewport: options.viewport, theme: options.theme, capturedAt: captured.length, imagePath, width: 2, height: 2, dpr: 1, scrollWidth: 2, scrollHeight: 2,
      consoleErrors: [], networkFailures: [], a11yIssues: [], horizontalOverflow: false,
    };
  },
  async inspectTarget() {
    await inspecting;
    return { inspection: null, box: { x: 0, y: 0, width: 1, height: 1 }, cropPath: null, cropDataUrl: null };
  },
  async close() {},
} as unknown as StageBrowser;

const startStage = () => new StageController(browser, cacheDir);
const savedText = () => JSON.stringify([...saved.values()]);
const compare = (stage: StageController) => stage.compare(WORKSPACE, storage, { url: ADDRESS, baselineUrl: ADDRESS, viewports: ["desktop"], themeMode: "light" });

/** A workspace with an address and headers that hold secrets, a route, a comparison and a baseline. */
async function usedStage() {
  const stage = startStage();
  stage.addRoute(WORKSPACE, storage, ADDRESS);
  await stage.setEmulation(WORKSPACE, storage, { extraHeaders: HEADERS });
  await compare(stage);
  stage.setBaselineFromCurrent(WORKSPACE, storage);
  return stage;
}

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "mirador-stage-secrets-"));
  saved = new Map();
  storage = { get: (key) => structuredClone(saved.get(key)), set: (key, value) => void saved.set(key, structuredClone(value)) };
  captured = [];
  inspecting = Promise.resolve();
});

afterEach(() => rmSync(cacheDir, { recursive: true, force: true }));

describe("secrets in page addresses and extra headers", () => {
  test("are saved unless the user turns it off, so a restart brings the page and its headers back", async () => {
    await usedStage();
    const { url, emulation, keepsSecrets } = startStage().tabState(WORKSPACE, "App", storage);
    expect({ url, headers: emulation.extraHeaders, keepsSecrets }).toEqual({ url: ADDRESS, headers: HEADERS, keepsSecrets: true });
  });

  test("leave what was saved once it is turned off, and work until a restart", async () => {
    const stage = await usedStage();
    stage.setConfig(WORKSPACE, storage, { keepsSecrets: false });
    expect(savedText()).not.toMatch(/t0ps3cret|h1dden/);

    captured = [];
    await compare(stage);
    expect(captured.map(({ url, emulation }) => ({ url, headers: emulation?.extraHeaders }))).toContainEqual({ url: ADDRESS, headers: HEADERS });
    expect(savedText()).not.toMatch(/t0ps3cret|h1dden/);

    const restarted = startStage().tabState(WORKSPACE, "App", storage);
    expect(restarted).toMatchObject({ url: MASKED_ADDRESS, keepsSecrets: false, emulation: { extraHeaders: { "X-Tenant": "acme" } } });
    expect(restarted.routes[0]).toMatchObject({ url: MASKED_ADDRESS, label: "localhost:3000/invite?token=•••&step=2" });
  });

  test("a baseline saved without them is found again by the page's full address", async () => {
    const stage = await usedStage();
    stage.setConfig(WORKSPACE, storage, { keepsSecrets: false });
    const { diffs } = await startStage().compare(WORKSPACE, storage, { url: ADDRESS, viewports: ["desktop"], themeMode: "light" });
    expect(diffs).toHaveLength(1);
  });

  test("a page opened again by its full address after a restart takes its own route and baseline back, in place of a second one", async () => {
    const first = await usedStage();
    first.setConfig(WORKSPACE, storage, { keepsSecrets: false });
    const stage = startStage();
    stage.addRoute(WORKSPACE, storage, ADDRESS);
    await stage.compare(WORKSPACE, storage, { url: ADDRESS, viewports: ["desktop"], themeMode: "light" });
    stage.setBaselineFromCurrent(WORKSPACE, storage);
    const { routes, baselineCount } = stage.tabState(WORKSPACE, "App", storage);
    expect({ urls: routes.map(({ url }) => url), baselineCount }).toEqual({ urls: [ADDRESS], baselineCount: 1 });

    stage.addRoute(WORKSPACE, storage, ADDRESS.replace("t0ps3cret", "n3xts3cret"));
    expect(startStage().tabState(WORKSPACE, "App", storage).routes.map(({ url }) => url)).toEqual([MASKED_ADDRESS]);
  });

  test("a pin still being placed doesn't bring them back when they are turned off meanwhile", async () => {
    const stage = await usedStage();
    const { promise, resolve } = Promise.withResolvers<void>();
    inspecting = promise;
    const pinned = stage.pinInWorkspace(WORKSPACE, storage, stage.tabState(WORKSPACE, "App", storage).shots[0]!.id, { mode: "point", x: 1, y: 1 });
    stage.setConfig(WORKSPACE, storage, { keepsSecrets: false });
    resolve();
    await pinned;
    expect(savedText()).not.toMatch(/t0ps3cret|h1dden/);
    expect(stage.tabState(WORKSPACE, "App", storage)).toMatchObject({ keepsSecrets: false, pins: [{ url: ADDRESS }] });
  });

  test("are saved again from the moment it is turned back on", async () => {
    const stage = await usedStage();
    stage.setConfig(WORKSPACE, storage, { keepsSecrets: false });
    stage.setConfig(WORKSPACE, storage, { keepsSecrets: true });
    expect(startStage().tabState(WORKSPACE, "App", storage)).toMatchObject({ url: ADDRESS, emulation: { extraHeaders: HEADERS } });
  });

  test("stay out of what Stage publishes on the canvas while it is off", async () => {
    const stage = await usedStage();
    const { shots } = stage.tabState(WORKSPACE, "App", storage);
    const published = () => [stage.preserveItemMedia(WORKSPACE, storage, { kind: "snap", url: ADDRESS, capturedAt: 1, shots, pins: [] }), stage.titleLabelOf(WORKSPACE, storage, ADDRESS)];
    expect(JSON.stringify(published())).toContain("t0ps3cret");
    stage.setConfig(WORKSPACE, storage, { keepsSecrets: false });
    expect(JSON.stringify(published())).not.toContain("t0ps3cret");
  });
});
