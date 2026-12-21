import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanvasPluginStorage } from "../mirador/api.ts";
import type { CaptureOptions, StageBrowser } from "../stage/browser.ts";
import { StageController, type StageScope } from "../stage/controller.ts";
import type { StageShot } from "../stage/model.ts";
import { encodePng } from "../stage/png.ts";
import { scopeIn } from "./stage-scope.ts";

const WORKSPACE = "ws-secrets";
const ADDRESS = "http://localhost:3000/invite?token=t0ps3cret&step=2";
const MASKED_ADDRESS = "http://localhost:3000/invite?token=•••&step=2";
const OTHER_ADDRESS = "http://localhost:3000/billing?api_key=s3condk3y";
const HEADERS = { Authorization: "Bearer h1dden", "X-Tenant": "acme" };
const OTHER_HEADERS = { Authorization: "Bearer c0nv2tok", "X-Tenant": "beta" };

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
const scopeOf = (conversationId: string | null = "conv-1"): StageScope => scopeIn(WORKSPACE, storage, conversationId);
const savedText = () => JSON.stringify([...saved.values()]);
const compare = (stage: StageController, scope = scopeOf(), url = ADDRESS) =>
  stage.compare(scope, { url, baselineUrl: url, viewports: ["desktop"], themeMode: "light" });

/** A conversation with an address and headers that hold secrets, a route, a comparison and a baseline. */
async function usedStage(scope = scopeOf()) {
  const stage = startStage();
  stage.addRoute(scope, ADDRESS);
  await stage.setEmulation(scope, { extraHeaders: HEADERS });
  await compare(stage, scope);
  stage.setBaselineFromCurrent(scope);
  return stage;
}

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "mirador-stage-secrets-"));
  saved = new Map();
  storage = { get: (key) => structuredClone(saved.get(key)), set: (key, value) => void (value === undefined ? saved.delete(key) : saved.set(key, structuredClone(value))) };
  captured = [];
  inspecting = Promise.resolve();
});

afterEach(() => rmSync(cacheDir, { recursive: true, force: true }));

describe("secrets in page addresses and extra headers", () => {
  test("are saved unless the user turns it off, so a restart brings the page and its headers back", async () => {
    await usedStage();
    const { url, emulation, keepsSecrets } = startStage().tabState(scopeOf(), "App");
    expect({ url, headers: emulation.extraHeaders, keepsSecrets }).toEqual({ url: ADDRESS, headers: HEADERS, keepsSecrets: true });
  });

  test("leave what was saved once it is turned off, and work until a restart", async () => {
    const stage = await usedStage();
    stage.setConfig(scopeOf(), { keepsSecrets: false });
    expect(savedText()).not.toMatch(/t0ps3cret|h1dden/);

    captured = [];
    await compare(stage);
    expect(captured.map(({ url, emulation }) => ({ url, headers: emulation?.extraHeaders }))).toContainEqual({ url: ADDRESS, headers: HEADERS });
    expect(savedText()).not.toMatch(/t0ps3cret|h1dden/);

    const restarted = startStage().tabState(scopeOf(), "App");
    expect(restarted).toMatchObject({ url: MASKED_ADDRESS, keepsSecrets: false, emulation: { extraHeaders: { "X-Tenant": "acme" } } });
    expect(restarted.routes[0]).toMatchObject({ url: MASKED_ADDRESS, label: "localhost:3000/invite?token=•••&step=2" });
  });

  test("a baseline saved without them is found again by the page's full address", async () => {
    const stage = await usedStage();
    stage.setConfig(scopeOf(), { keepsSecrets: false });
    const { diffs } = await startStage().compare(scopeOf(), { url: ADDRESS, viewports: ["desktop"], themeMode: "light" });
    expect(diffs).toHaveLength(1);
  });

  test("a page opened again by its full address after a restart takes its own route and baseline back, in place of a second one", async () => {
    const first = await usedStage();
    first.setConfig(scopeOf(), { keepsSecrets: false });
    const stage = startStage();
    stage.addRoute(scopeOf(), ADDRESS);
    await stage.compare(scopeOf(), { url: ADDRESS, viewports: ["desktop"], themeMode: "light" });
    stage.setBaselineFromCurrent(scopeOf());
    const { routes, baselineCount } = stage.tabState(scopeOf(), "App");
    expect({ urls: routes.map(({ url }) => url), baselineCount }).toEqual({ urls: [ADDRESS], baselineCount: 1 });

    stage.addRoute(scopeOf(), ADDRESS.replace("t0ps3cret", "n3xts3cret"));
    expect(startStage().tabState(scopeOf(), "App").routes.map(({ url }) => url)).toEqual([MASKED_ADDRESS]);
  });

  test("a pin still being placed doesn't bring them back when they are turned off meanwhile", async () => {
    const stage = await usedStage();
    const { promise, resolve } = Promise.withResolvers<void>();
    inspecting = promise;
    const pinned = stage.pinInWorkspace(scopeOf(), stage.tabState(scopeOf(), "App").shots[0]!.id, { mode: "point", x: 1, y: 1 });
    stage.setConfig(scopeOf(), { keepsSecrets: false });
    resolve();
    await pinned;
    expect(savedText()).not.toMatch(/t0ps3cret|h1dden/);
    expect(stage.tabState(scopeOf(), "App")).toMatchObject({ keepsSecrets: false, pins: [{ url: ADDRESS }] });
  });

  test("are saved again from the moment it is turned back on", async () => {
    const stage = await usedStage();
    stage.setConfig(scopeOf(), { keepsSecrets: false });
    stage.setConfig(scopeOf(), { keepsSecrets: true });
    expect(startStage().tabState(scopeOf(), "App")).toMatchObject({ url: ADDRESS, emulation: { extraHeaders: HEADERS } });
  });

  test("stay out of what Stage publishes on the canvas while it is off", async () => {
    const stage = await usedStage();
    const { shots } = stage.tabState(scopeOf(), "App");
    const published = (scope = scopeOf()) => [stage.preserveItemMedia(scope, { kind: "snap", url: ADDRESS, capturedAt: 1, shots, pins: [] }), stage.titleLabelOf(scope, ADDRESS)];
    expect(JSON.stringify(published())).toContain("t0ps3cret");
    stage.setConfig(scopeOf("conv-1"), { keepsSecrets: false });
    expect(JSON.stringify(published(scopeOf("conv-1")))).not.toContain("t0ps3cret");
    expect(JSON.stringify(published(scopeOf("conv-2")))).not.toContain("t0ps3cret");
  });

  test("turning it off in one conversation scrubs every other conversation in the workspace, and turning it back on restores them", async () => {
    const [ws, conv1, conv2] = [scopeOf(null), scopeOf("conv-1"), scopeOf("conv-2")];
    const stage = await usedStage(conv1);
    stage.addRoute(ws, ADDRESS);
    stage.addRoute(conv2, OTHER_ADDRESS);
    await stage.setEmulation(conv2, { extraHeaders: OTHER_HEADERS });
    await compare(stage, conv2, OTHER_ADDRESS);

    stage.setConfig(conv1, { keepsSecrets: false });
    expect(savedText()).not.toMatch(/t0ps3cret|h1dden|s3condk3y|c0nv2tok/);
    expect(stage.tabState(conv1, "App")).toMatchObject({ url: ADDRESS, keepsSecrets: false, emulation: { extraHeaders: HEADERS } });
    expect(stage.tabState(conv2, "App")).toMatchObject({ url: OTHER_ADDRESS, keepsSecrets: false, emulation: { extraHeaders: OTHER_HEADERS } });

    stage.setConfig(conv1, { keepsSecrets: true });
    expect(startStage().tabState(conv1, "App")).toMatchObject({ url: ADDRESS, emulation: { extraHeaders: HEADERS } });
    expect(startStage().tabState(conv2, "App")).toMatchObject({ url: OTHER_ADDRESS, emulation: { extraHeaders: OTHER_HEADERS } });
  });

  test("evicting the oldest conversation drops its in-memory secrets too", () => {
    const stage = startStage();
    stage.setConfig(scopeOf("conv-0"), { url: ADDRESS, keepsSecrets: false });
    for (let index = 1; index <= 30; index += 1) {
      stage.setConfig(scopeOf(`conv-${index}`), { url: "http://localhost:3000/plain" });
    }
    expect(stage.tabState(scopeOf("conv-0"), "App").url).toBe("");
    expect(savedText()).not.toContain("t0ps3cret");
  });
});
