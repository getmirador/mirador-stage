import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { CanvasPluginStorage } from "../mirador/api.ts";
import { StageBrowser } from "./browser.ts";
import { CdpBrowserPool, discoverBrowser } from "./cdp.ts";
import { diffPngs } from "./diff.ts";
import {
  baselineKey,
  DEFAULT_VIEWPORT_IDS,
  formatPinsPrompt,
  normalizeUrl,
  parseViewport,
  routeLabelOf,
  themesOf,
  type ActStep,
  type LiveSessionInfo,
  type Rect,
  type ShotDiff,
  type StageCanvasItemData,
  type StagePin,
  type StageRoute,
  type StageShot,
  type StageTabState,
  type ThemeMode,
  type ThemeScheme,
} from "./model.ts";
import { pngToDataUrl } from "./png.ts";
import { LivePageSession, type LiveSnapResult } from "./session.ts";

const STATE_KEY = "stage:workspace-state:v1";
const MAX_ROUTES = 12;
const MAX_CACHE_FILES = 80;

interface PersistedWorkspaceState {
  url: string;
  routes: StageRoute[];
  selectedViewports: string[];
  themeMode: ThemeMode;
  watchTurns: boolean;
  shots: StageShot[];
  baselines: Record<string, StageShot>;
  diffs: ShotDiff[];
  pins: StagePin[];
  lastTurnAutoDiffAt: number | null;
}

export interface CaptureRequest {
  url?: string;
  viewports?: string[];
  themeMode?: ThemeMode;
  saveAsBaseline?: boolean;
  fullPage?: boolean;
  useLiveSession?: boolean;
}

export interface CompareRequest {
  url?: string;
  baselineUrl?: string;
  viewports?: string[];
  themeMode?: ThemeMode;
}

export interface InspectRequest {
  url?: string;
  viewport?: string;
  theme?: ThemeScheme;
  selector?: string;
  point?: { x: number; y: number };
  box?: Rect;
  useLiveSession?: boolean;
}

export interface ActRequest {
  url?: string;
  viewport?: string;
  theme?: ThemeScheme;
  steps: ActStep[];
  saveAsBaseline?: boolean;
  diffAgainstBaseline?: boolean;
}

function emptyState(): PersistedWorkspaceState {
  return {
    url: "",
    routes: [],
    selectedViewports: [...DEFAULT_VIEWPORT_IDS],
    themeMode: "both",
    watchTurns: false,
    shots: [],
    baselines: {},
    diffs: [],
    pins: [],
    lastTurnAutoDiffAt: null,
  };
}

function stripShotData(shot: StageShot): StageShot {
  const { imageDataUrl: _ignored, ...rest } = shot;
  return rest;
}

function stripDiffData(diff: ShotDiff): ShotDiff {
  const { beforeImageDataUrl: _b, afterImageDataUrl: _a, diffImageDataUrl: _d, ...rest } = diff;
  return rest;
}

function stripPinData(pin: StagePin): StagePin {
  const { cropDataUrl: _c, ...rest } = pin;
  return rest;
}

function readDataUrl(filePath: string | null | undefined): string | undefined {
  if (!filePath || !existsSync(filePath)) return undefined;
  try {
    return pngToDataUrl(new Uint8Array(readFileSync(filePath)));
  } catch {
    return undefined;
  }
}

export function hydrateShot(shot: StageShot): StageShot {
  return { ...shot, imageDataUrl: shot.imageDataUrl ?? readDataUrl(shot.imagePath) };
}

export function hydrateDiff(diff: ShotDiff): ShotDiff {
  return {
    ...diff,
    beforeImageDataUrl: diff.beforeImageDataUrl ?? readDataUrl(diff.beforeImagePath),
    afterImageDataUrl: diff.afterImageDataUrl ?? readDataUrl(diff.afterImagePath),
    diffImageDataUrl: diff.diffImageDataUrl ?? readDataUrl(diff.diffImagePath),
  };
}

export function hydratePin(pin: StagePin): StagePin {
  return { ...pin, cropDataUrl: pin.cropDataUrl ?? readDataUrl(pin.cropPath) ?? null };
}

export function hydrateItemData(data: StageCanvasItemData): StageCanvasItemData {
  if (data.kind === "diff") {
    return {
      ...data,
      diffs: data.diffs.map(hydrateDiff),
      shots: data.shots.map(hydrateShot),
      pins: data.pins.map(hydratePin),
    };
  }
  return {
    ...data,
    shots: data.shots.map(hydrateShot),
    pins: data.pins.map(hydratePin),
  };
}

/** Manages per-workspace Stage state, persistent live sessions, captures, visual diffs, pins, and turn watching. */
export class StageController {
  private readonly pool: CdpBrowserPool;
  private readonly browser: StageBrowser;
  private readonly sessions = new Map<string, LivePageSession>();
  private readonly capturingWorkspaces = new Set<string>();
  private readonly lastErrors = new Map<string, string | null>();
  private readonly conversationWorkspaces = new Map<string, string>();
  private readonly turnLocks = new Map<string, Promise<void>>();
  private readonly turnBaselines = new Map<string, Record<string, StageShot>>();

  constructor(
    browser?: StageBrowser,
    private readonly cacheRoot = process.env.STAGE_CACHE_DIR || join(homedir(), ".mirador", "stage-cache"),
  ) {
    this.pool = new CdpBrowserPool(join(this.cacheRoot, "chrome-profile"));
    this.browser = browser ?? new StageBrowser(this.pool);
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) {
      await session.close().catch(() => {});
    }
    this.sessions.clear();
    await this.browser.close();
  }

  cacheDirFor(workspaceId: string): string {
    const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const dir = join(this.cacheRoot, safe);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private sessionFor(workspaceId: string): LivePageSession {
    let session = this.sessions.get(workspaceId);
    if (!session) {
      session = new LivePageSession(this.pool, this.cacheDirFor(workspaceId));
      this.sessions.set(workspaceId, session);
    }
    return session;
  }

  linkConversation(conversationId: string, workspaceId: string) {
    this.conversationWorkspaces.set(conversationId, workspaceId);
  }

  readPersisted(storage: CanvasPluginStorage): PersistedWorkspaceState {
    const raw = storage.get(STATE_KEY);
    if (!raw || typeof raw !== "object") return emptyState();
    const s = raw as Partial<PersistedWorkspaceState>;
    return {
      url: typeof s.url === "string" ? s.url : "",
      routes: Array.isArray(s.routes) ? s.routes : [],
      selectedViewports: Array.isArray(s.selectedViewports) && s.selectedViewports.length > 0 ? s.selectedViewports : [...DEFAULT_VIEWPORT_IDS],
      themeMode: s.themeMode === "light" || s.themeMode === "dark" || s.themeMode === "both" ? s.themeMode : "both",
      watchTurns: Boolean(s.watchTurns),
      shots: Array.isArray(s.shots) ? s.shots : [],
      baselines: s.baselines && typeof s.baselines === "object" ? s.baselines : {},
      diffs: Array.isArray(s.diffs) ? s.diffs : [],
      pins: Array.isArray(s.pins) ? s.pins : [],
      lastTurnAutoDiffAt: typeof s.lastTurnAutoDiffAt === "number" ? s.lastTurnAutoDiffAt : null,
    };
  }

  private writePersisted(workspaceId: string, storage: CanvasPluginStorage, state: PersistedWorkspaceState) {
    const clean: PersistedWorkspaceState = {
      ...state,
      shots: state.shots.map(stripShotData),
      baselines: Object.fromEntries(Object.entries(state.baselines).map(([k, shot]) => [k, stripShotData(shot)])),
      diffs: state.diffs.map(stripDiffData),
      pins: state.pins.map(stripPinData),
    };
    storage.set(STATE_KEY, clean);
    this.pruneCache(workspaceId, clean);
  }

  tabState(workspaceId: string, workspaceName: string, storage: CanvasPluginStorage): StageTabState {
    const state = this.readPersisted(storage);
    const live = this.sessions.get(workspaceId)?.info ?? null;
    return {
      workspaceName,
      browser: discoverBrowser(),
      url: live?.active && live.url ? live.url : state.url,
      routes: state.routes,
      selectedViewports: state.selectedViewports,
      themeMode: state.themeMode,
      watchTurns: state.watchTurns,
      capturing: this.capturingWorkspaces.has(workspaceId),
      lastError: this.lastErrors.get(workspaceId) ?? null,
      shots: state.shots.map(hydrateShot),
      baselineCount: Object.keys(state.baselines).length,
      diffs: state.diffs.map(hydrateDiff),
      pins: state.pins.map(hydratePin),
      lastTurnAutoDiffAt: state.lastTurnAutoDiffAt,
      live,
    };
  }

  setConfig(
    workspaceId: string,
    storage: CanvasPluginStorage,
    patch: Partial<Pick<PersistedWorkspaceState, "url" | "selectedViewports" | "themeMode" | "watchTurns">>,
  ): PersistedWorkspaceState {
    const state = this.readPersisted(storage);
    if (patch.url !== undefined) state.url = patch.url;
    if (patch.selectedViewports !== undefined && patch.selectedViewports.length > 0) state.selectedViewports = patch.selectedViewports;
    if (patch.themeMode !== undefined) state.themeMode = patch.themeMode;
    if (patch.watchTurns !== undefined) state.watchTurns = patch.watchTurns;
    this.writePersisted(workspaceId, storage, state);
    return state;
  }

  addRoute(workspaceId: string, storage: CanvasPluginStorage, rawUrl: string, label?: string): StageRoute {
    const url = normalizeUrl(rawUrl);
    const state = this.readPersisted(storage);
    const existing = state.routes.find((r) => r.url === url);
    if (existing) {
      if (label?.trim()) existing.label = label.trim();
      state.url = url;
      this.writePersisted(workspaceId, storage, state);
      return existing;
    }
    const route: StageRoute = {
      id: `route-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      url,
      label: label?.trim() || routeLabelOf(url),
    };
    state.routes = [route, ...state.routes].slice(0, MAX_ROUTES);
    state.url = url;
    this.writePersisted(workspaceId, storage, state);
    return route;
  }

  removeRoute(workspaceId: string, storage: CanvasPluginStorage, routeId: string) {
    const state = this.readPersisted(storage);
    state.routes = state.routes.filter((r) => r.id !== routeId);
    this.writePersisted(workspaceId, storage, state);
  }

  /** Applies a live interaction result back into workspace state (replacing/prepending the live shot and recomputing diffs). */
  private commitLiveResult(
    workspaceId: string,
    storage: CanvasPluginStorage,
    result: LiveSnapResult,
    options: { saveAsBaseline?: boolean } = {},
  ): { shot: StageShot; live: LiveSessionInfo; diffs: ShotDiff[] } {
    const next = this.readPersisted(storage);
    next.url = result.shot.url;
    if (!next.routes.some((r) => r.url === result.shot.url)) {
      next.routes = [{ id: `route-${Date.now()}`, url: result.shot.url, label: routeLabelOf(result.shot.url) }, ...next.routes].slice(0, MAX_ROUTES);
    }
    // Keep the live shot first; replace any previous shot with matching viewport + theme.
    const others = next.shots.filter(
      (s) => !(s.viewport.id === result.shot.viewport.id && s.theme === result.shot.theme),
    );
    next.shots = [result.shot, ...others];

    if (options.saveAsBaseline) {
      next.baselines[baselineKey(result.shot.url, result.shot.viewport.id, result.shot.theme)] = result.shot;
      next.diffs = [];
    } else {
      next.diffs = this.computeDiffs(workspaceId, next.shots, next.baselines);
    }
    this.writePersisted(workspaceId, storage, next);
    return { shot: result.shot, live: result.live, diffs: next.diffs.map(hydrateDiff) };
  }

  private async runLiveAction(
    workspaceId: string,
    storage: CanvasPluginStorage,
    fn: (session: LivePageSession, state: PersistedWorkspaceState) => Promise<LiveSnapResult>,
    options: { saveAsBaseline?: boolean } = {},
  ) {
    this.capturingWorkspaces.add(workspaceId);
    this.lastErrors.set(workspaceId, null);
    try {
      const state = this.readPersisted(storage);
      const session = this.sessionFor(workspaceId);
      const result = await fn(session, state);
      const committed = this.commitLiveResult(workspaceId, storage, result, options);
      return { ...committed, stepLog: result.stepLog };
    } catch (error) {
      this.lastErrors.set(workspaceId, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.capturingWorkspaces.delete(workspaceId);
    }
  }

  async liveOpen(workspaceId: string, storage: CanvasPluginStorage, rawUrl?: string, viewportId?: string, theme?: ThemeScheme) {
    return this.runLiveAction(workspaceId, storage, async (session, state) => {
      const url = rawUrl?.trim() ? rawUrl : state.url;
      const vp = parseViewport(viewportId ?? state.selectedViewports[0] ?? "desktop");
      const th: ThemeScheme = theme ?? (state.themeMode === "dark" ? "dark" : "light");
      return session.openUrl(url, vp, th);
    });
  }

  async liveClick(workspaceId: string, storage: CanvasPluginStorage, x: number, y: number) {
    return this.runLiveAction(workspaceId, storage, (session) => session.clickAt(x, y));
  }

  async liveHover(workspaceId: string, storage: CanvasPluginStorage, x: number, y: number) {
    return this.runLiveAction(workspaceId, storage, (session) => session.hoverAt(x, y));
  }

  async liveType(workspaceId: string, storage: CanvasPluginStorage, text: string) {
    return this.runLiveAction(workspaceId, storage, (session) => session.typeText(text));
  }

  async livePress(workspaceId: string, storage: CanvasPluginStorage, key: string) {
    return this.runLiveAction(workspaceId, storage, (session) => session.pressKey(key));
  }

  async liveScroll(workspaceId: string, storage: CanvasPluginStorage, deltaX: number, deltaY: number, x?: number, y?: number) {
    return this.runLiveAction(workspaceId, storage, (session) => session.scrollBy(deltaX, deltaY, x, y));
  }

  async liveBack(workspaceId: string, storage: CanvasPluginStorage) {
    return this.runLiveAction(workspaceId, storage, (session) => session.goBack());
  }

  async liveForward(workspaceId: string, storage: CanvasPluginStorage) {
    return this.runLiveAction(workspaceId, storage, (session) => session.goForward());
  }

  async liveReload(workspaceId: string, storage: CanvasPluginStorage) {
    return this.runLiveAction(workspaceId, storage, (session) => session.reload());
  }

  async liveConfigure(workspaceId: string, storage: CanvasPluginStorage, viewportId?: string, theme?: ThemeScheme) {
    return this.runLiveAction(workspaceId, storage, (session) =>
      session.configure(viewportId ? parseViewport(viewportId) : undefined, theme),
    );
  }

  async liveClearSession(workspaceId: string, storage: CanvasPluginStorage) {
    const session = this.sessions.get(workspaceId);
    if (session) await session.clearSession();
    const state = this.readPersisted(storage);
    state.shots = [];
    state.diffs = [];
    state.pins = [];
    this.writePersisted(workspaceId, storage, state);
  }

  async act(workspaceId: string, storage: CanvasPluginStorage, req: ActRequest) {
    return this.runLiveAction(
      workspaceId,
      storage,
      async (session, state) => {
        const viewport = req.viewport ? parseViewport(req.viewport) : session.info?.viewport ?? parseViewport(state.selectedViewports[0] ?? "desktop");
        const theme: ThemeScheme = req.theme ?? session.info?.theme ?? (state.themeMode === "dark" ? "dark" : "light");
        return session.runSteps({
          url: req.url,
          viewport,
          theme,
          steps: req.steps,
        });
      },
      { saveAsBaseline: req.saveAsBaseline },
    );
  }

  async capture(workspaceId: string, storage: CanvasPluginStorage, req: CaptureRequest = {}): Promise<{ shots: StageShot[]; diffs: ShotDiff[] }> {
    const state = this.readPersisted(storage);
    if (req.useLiveSession && this.sessions.get(workspaceId)?.isOpen) {
      const res = await this.runLiveAction(workspaceId, storage, (session) => session.snapshotCurrent(), {
        saveAsBaseline: req.saveAsBaseline,
      });
      return { shots: [res.shot], diffs: res.diffs };
    }

    const url = normalizeUrl(req.url ?? state.url);
    const viewportSpecs = (req.viewports && req.viewports.length > 0 ? req.viewports : state.selectedViewports).map(parseViewport);
    const themeMode = req.themeMode ?? state.themeMode;
    const themes = themesOf(themeMode);

    this.capturingWorkspaces.add(workspaceId);
    this.lastErrors.set(workspaceId, null);

    try {
      const cacheDir = this.cacheDirFor(workspaceId);
      const shots: StageShot[] = [];

      // First viewport/theme opens in the live persistent session so Interact mode & cookies stay warm immediately.
      const firstVp = viewportSpecs[0]!;
      const firstTheme = themes[0]!;
      const session = this.sessionFor(workspaceId);
      const liveFirst = await session.openUrl(url, firstVp, firstTheme);
      shots.push(liveFirst.shot);

      for (const viewport of viewportSpecs) {
        for (const theme of themes) {
          if (viewport.id === firstVp.id && theme === firstTheme) continue;
          const shot = await this.browser.captureShot({
            url,
            viewport,
            theme,
            cacheDir,
            fullPage: req.fullPage,
            persistent: true,
          });
          shots.push(shot);
        }
      }

      const next = this.readPersisted(storage);
      next.url = url;
      next.selectedViewports = viewportSpecs.map((v) => v.id);
      next.themeMode = themeMode;
      if (!next.routes.some((r) => r.url === url)) {
        next.routes = [{ id: `route-${Date.now()}`, url, label: routeLabelOf(url) }, ...next.routes].slice(0, MAX_ROUTES);
      }
      next.shots = shots;
      if (req.saveAsBaseline) {
        for (const shot of shots) {
          next.baselines[baselineKey(url, shot.viewport.id, shot.theme)] = shot;
        }
        next.diffs = [];
      } else {
        next.diffs = this.computeDiffs(workspaceId, shots, next.baselines);
      }
      this.writePersisted(workspaceId, storage, next);
      return { shots, diffs: next.diffs.map(hydrateDiff) };
    } catch (error) {
      this.lastErrors.set(workspaceId, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.capturingWorkspaces.delete(workspaceId);
    }
  }

  async compare(workspaceId: string, storage: CanvasPluginStorage, req: CompareRequest = {}): Promise<{ shots: StageShot[]; diffs: ShotDiff[]; baselineUrl: string }> {
    const state = this.readPersisted(storage);
    const url = normalizeUrl(req.url ?? state.url);
    const viewportSpecs = (req.viewports && req.viewports.length > 0 ? req.viewports : state.selectedViewports).map(parseViewport);
    const themeMode = req.themeMode ?? state.themeMode;
    const themes = themesOf(themeMode);

    this.capturingWorkspaces.add(workspaceId);
    this.lastErrors.set(workspaceId, null);

    try {
      const cacheDir = this.cacheDirFor(workspaceId);
      const baselines: Record<string, StageShot> = { ...state.baselines };
      let baselineUrl = url;

      if (req.baselineUrl) {
        baselineUrl = normalizeUrl(req.baselineUrl);
        for (const viewport of viewportSpecs) {
          for (const theme of themes) {
            const baseShot = await this.browser.captureShot({ url: baselineUrl, viewport, theme, cacheDir, persistent: true });
            baselines[baselineKey(url, viewport.id, theme)] = baseShot;
          }
        }
      }

      const shots: StageShot[] = [];
      for (const viewport of viewportSpecs) {
        for (const theme of themes) {
          shots.push(await this.browser.captureShot({ url, viewport, theme, cacheDir, persistent: true }));
        }
      }

      const diffs = this.computeDiffs(workspaceId, shots, baselines);
      if (diffs.length === 0) {
        throw new Error(
          `No saved baseline found for ${url}. Call stage_snap with saveAsBaseline: true first, pass baselineUrl, or click "Set baseline" in the Stage tab.`,
        );
      }

      const next = this.readPersisted(storage);
      next.url = url;
      next.shots = shots;
      next.diffs = diffs;
      this.writePersisted(workspaceId, storage, next);
      return { shots, diffs: diffs.map(hydrateDiff), baselineUrl };
    } catch (error) {
      this.lastErrors.set(workspaceId, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.capturingWorkspaces.delete(workspaceId);
    }
  }

  setBaselineFromCurrent(workspaceId: string, storage: CanvasPluginStorage): number {
    const state = this.readPersisted(storage);
    if (state.shots.length === 0) throw new Error("Snap a URL first before setting a baseline.");
    for (const shot of state.shots) {
      state.baselines[baselineKey(shot.url, shot.viewport.id, shot.theme)] = shot;
    }
    state.diffs = [];
    this.writePersisted(workspaceId, storage, state);
    return state.shots.length;
  }

  clearBaselines(workspaceId: string, storage: CanvasPluginStorage) {
    const state = this.readPersisted(storage);
    state.baselines = {};
    state.diffs = [];
    this.writePersisted(workspaceId, storage, state);
  }

  async inspectStandalone(workspaceId: string, req: InspectRequest) {
    const target = req.selector
      ? ({ kind: "selector", selector: req.selector } as const)
      : req.box
        ? ({ kind: "box", box: req.box } as const)
        : req.point
          ? ({ kind: "point", x: req.point.x, y: req.point.y } as const)
          : (() => {
              throw new Error("Provide a CSS selector, point { x, y }, or box { x, y, width, height } to inspect.");
            })();

    const session = this.sessions.get(workspaceId);
    if ((req.useLiveSession || !req.url) && session?.isOpen) {
      return session.inspectLive(target);
    }
    if (!req.url) throw new Error("Provide a url to inspect, or open a live page with stage_act / stage_snap first.");

    const url = normalizeUrl(req.url);
    const viewport = parseViewport(req.viewport ?? "desktop");
    const theme: ThemeScheme = req.theme ?? "light";
    return this.browser.inspectTarget({
      url,
      viewport,
      theme,
      target,
      cacheDir: this.cacheDirFor(workspaceId),
      persistent: true,
    });
  }

  async createPinForShot(
    workspaceId: string,
    shot: StageShot,
    existingPins: StagePin[],
    target: { mode: "point"; x: number; y: number } | { mode: "box"; box: Rect },
    note = "",
  ): Promise<StagePin> {
    const existingPngBytes = existsSync(shot.imagePath) ? new Uint8Array(readFileSync(shot.imagePath)) : undefined;
    const inspectTarget = target.mode === "point" ? ({ kind: "point", x: target.x, y: target.y } as const) : ({ kind: "box", box: target.box } as const);

    // Prefer the live session when its URL, viewport & theme match so modals, scroll & form state stay intact!
    const session = this.sessions.get(workspaceId);
    const liveMatches =
      session?.isOpen &&
      session.info &&
      session.info.url === shot.url &&
      session.info.viewport.id === shot.viewport.id &&
      session.info.theme === shot.theme;

    const inspectResult = liveMatches
      ? await session!.inspectLive(inspectTarget, existingPngBytes)
      : await this.browser.inspectTarget({
          url: shot.url,
          viewport: shot.viewport,
          theme: shot.theme,
          target: inspectTarget,
          cacheDir: this.cacheDirFor(workspaceId),
          existingPngBytes,
          persistent: true,
        });

    const nextIndex = existingPins.reduce((max, p) => Math.max(max, p.index), 0) + 1;
    return {
      id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      index: nextIndex,
      shotId: shot.id,
      url: shot.url,
      viewport: shot.viewport,
      theme: shot.theme,
      mode: target.mode,
      point: target.mode === "point" ? { x: Math.round(target.x), y: Math.round(target.y) } : undefined,
      box: inspectResult.box,
      inspection: inspectResult.inspection,
      note,
      cropPath: inspectResult.cropPath,
      cropDataUrl: inspectResult.cropDataUrl,
      createdAt: Date.now(),
    };
  }

  async pinInWorkspace(
    workspaceId: string,
    storage: CanvasPluginStorage,
    shotId: string,
    target: { mode: "point"; x: number; y: number } | { mode: "box"; box: Rect },
    note = "",
  ): Promise<StagePin> {
    const state = this.readPersisted(storage);
    const shot = state.shots.find((s) => s.id === shotId);
    if (!shot) throw new Error("Shot not found; snap the page again first.");
    const pin = await this.createPinForShot(workspaceId, shot, state.pins, target, note);
    state.pins = [...state.pins, pin];
    this.writePersisted(workspaceId, storage, state);
    return pin;
  }

  updatePinNote(workspaceId: string, storage: CanvasPluginStorage, pinId: string, note: string) {
    const state = this.readPersisted(storage);
    state.pins = state.pins.map((p) => (p.id === pinId ? { ...p, note } : p));
    this.writePersisted(workspaceId, storage, state);
  }

  removePin(workspaceId: string, storage: CanvasPluginStorage, pinId: string) {
    const state = this.readPersisted(storage);
    state.pins = state.pins.filter((p) => p.id !== pinId).map((p, idx) => ({ ...p, index: idx + 1 }));
    this.writePersisted(workspaceId, storage, state);
  }

  clearPins(workspaceId: string, storage: CanvasPluginStorage) {
    const state = this.readPersisted(storage);
    state.pins = [];
    this.writePersisted(workspaceId, storage, state);
  }

  formatWorkspacePins(storage: CanvasPluginStorage, pinIds?: string[], extraNote?: string): string {
    const state = this.readPersisted(storage);
    const selected = pinIds && pinIds.length > 0 ? state.pins.filter((p) => pinIds.includes(p.id)) : state.pins;
    return formatPinsPrompt(selected, extraNote);
  }

  /** Handles Mirador turn start/end activity when Watch turns is enabled on a linked or opted-in workspace. */
  async handleTurnActivity(
    kind: "turn-started" | "turn-ended",
    conversationId: string,
    ended: string | undefined,
    workspaceIds: string[],
    getWorkspaceStorage: (workspaceId: string) => { storage: CanvasPluginStorage; changed: () => void } | null,
  ): Promise<void> {
    if (kind === "turn-ended" && ended !== "finished") return;
    const linked = this.conversationWorkspaces.get(conversationId);
    const targets = linked ? [linked] : workspaceIds;

    await Promise.all(
      targets.map(async (workspaceId) => {
        const handle = getWorkspaceStorage(workspaceId);
        if (!handle) return;
        const state = this.readPersisted(handle.storage);
        if (!state.watchTurns || !state.url) return;

        const prevLock = this.turnLocks.get(workspaceId) ?? Promise.resolve();
        const run = prevLock
          .catch(() => {})
          .then(async () => {
            const fresh = this.readPersisted(handle.storage);
            if (!fresh.watchTurns || !fresh.url) return;
            const url = normalizeUrl(fresh.url);
            const viewports = fresh.selectedViewports.map(parseViewport);
            const themes = themesOf(fresh.themeMode);
            const cacheDir = this.cacheDirFor(workspaceId);

            if (kind === "turn-started") {
              const map: Record<string, StageShot> = {};
              for (const viewport of viewports) {
                for (const theme of themes) {
                  const shot = await this.browser.captureShot({ url, viewport, theme, cacheDir, persistent: true });
                  map[baselineKey(url, viewport.id, theme)] = shot;
                }
              }
              this.turnBaselines.set(workspaceId, map);
              return;
            }

            const beforeMap = this.turnBaselines.get(workspaceId) ?? fresh.baselines;
            const afterShots: StageShot[] = [];
            for (const viewport of viewports) {
              for (const theme of themes) {
                afterShots.push(await this.browser.captureShot({ url, viewport, theme, cacheDir, persistent: true }));
              }
            }
            const diffs = this.computeDiffs(workspaceId, afterShots, beforeMap);
            const updated = this.readPersisted(handle.storage);
            updated.shots = afterShots;
            updated.diffs = diffs;
            updated.lastTurnAutoDiffAt = Date.now();
            this.writePersisted(workspaceId, handle.storage, updated);
            handle.changed();
          })
          .catch((error) => {
            this.lastErrors.set(workspaceId, error instanceof Error ? error.message : String(error));
            handle.changed();
          });

        this.turnLocks.set(workspaceId, run);
        await run;
      }),
    );
  }

  private computeDiffs(workspaceId: string, afterShots: StageShot[], baselines: Record<string, StageShot>): ShotDiff[] {
    const cacheDir = this.cacheDirFor(workspaceId);
    const diffs: ShotDiff[] = [];

    for (const after of afterShots) {
      const base = baselines[baselineKey(after.url, after.viewport.id, after.theme)];
      if (!base || !existsSync(base.imagePath) || !existsSync(after.imagePath)) continue;

      const beforeBytes = new Uint8Array(readFileSync(base.imagePath));
      const afterBytes = new Uint8Array(readFileSync(after.imagePath));
      const result = diffPngs(beforeBytes, afterBytes);
      const id = `diff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const diffImagePath = join(cacheDir, `${id}.png`);
      writeFileSync(diffImagePath, result.diffPng);

      const baseConsole = base.consoleErrors.filter((c) => c.level === "error").length;
      const afterConsole = after.consoleErrors.filter((c) => c.level === "error").length;
      const baseNet = base.networkFailures.length;
      const afterNet = after.networkFailures.length;
      const baseA11y = base.a11yIssues.length;
      const afterA11y = after.a11yIssues.length;

      diffs.push({
        id,
        shotId: after.id,
        baselineShotId: base.id,
        url: after.url,
        baselineUrl: base.url,
        viewport: after.viewport,
        theme: after.theme,
        beforeImagePath: base.imagePath,
        afterImagePath: after.imagePath,
        diffImagePath,
        beforeImageDataUrl: pngToDataUrl(beforeBytes),
        afterImageDataUrl: pngToDataUrl(afterBytes),
        diffImageDataUrl: pngToDataUrl(result.diffPng),
        width: result.width,
        height: result.height,
        changedPixels: result.changedPixels,
        totalPixels: result.totalPixels,
        changedPercent: result.changedPercent,
        sizeChanged: result.sizeChanged,
        regions: result.regions,
        newConsoleErrors: Math.max(0, afterConsole - baseConsole),
        resolvedConsoleErrors: Math.max(0, baseConsole - afterConsole),
        newNetworkFailures: Math.max(0, afterNet - baseNet),
        resolvedNetworkFailures: Math.max(0, baseNet - afterNet),
        newA11yIssues: Math.max(0, afterA11y - baseA11y),
        resolvedA11yIssues: Math.max(0, baseA11y - afterA11y),
      });
    }

    return diffs;
  }

  private pruneCache(workspaceId: string, state: PersistedWorkspaceState) {
    const dir = this.cacheDirFor(workspaceId);
    const keep = new Set<string>();
    for (const shot of state.shots) keep.add(basename(shot.imagePath));
    for (const shot of Object.values(state.baselines)) keep.add(basename(shot.imagePath));
    for (const diff of state.diffs) {
      keep.add(basename(diff.beforeImagePath));
      keep.add(basename(diff.afterImagePath));
      keep.add(basename(diff.diffImagePath));
    }
    for (const pin of state.pins) {
      if (pin.cropPath) keep.add(basename(pin.cropPath));
    }
    const turnBase = this.turnBaselines.get(workspaceId);
    if (turnBase) {
      for (const shot of Object.values(turnBase)) keep.add(basename(shot.imagePath));
    }

    try {
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".png") && !keep.has(f))
        .map((name) => {
          const full = join(dir, name);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);

      for (const stale of files.slice(MAX_CACHE_FILES)) {
        try {
          unlinkSync(stale.full);
        } catch {
          // Best-effort cleanup.
        }
      }
    } catch {
      // Ignore missing cache folder.
    }
  }
}

export function summarizeShotsForAgent(shots: StageShot[]): string {
  const lines: string[] = [];
  for (const shot of shots) {
    const errCount = shot.consoleErrors.filter((c) => c.level === "error").length;
    const parts = [
      `${shot.viewport.label} (${shot.viewport.width}×${shot.viewport.height}, ${shot.theme})`,
      `png: ${shot.imagePath}`,
      `${errCount} console errors`,
      `${shot.networkFailures.length} failed requests`,
      `${shot.a11yIssues.length} a11y issues`,
      shot.horizontalOverflow ? `HORIZONTAL OVERFLOW (scrollWidth=${shot.scrollWidth}px)` : "no overflow",
    ];
    lines.push(`- ${parts.join(" · ")}`);
    for (const err of shot.consoleErrors.filter((c) => c.level === "error").slice(0, 5)) {
      lines.push(`  console.error: ${err.text}${err.url ? ` (${err.url}${err.line ? `:${err.line}` : ""})` : ""}`);
    }
    for (const net of shot.networkFailures.slice(0, 5)) {
      lines.push(`  network ${net.method} ${net.status ?? "ERR"}: ${net.url} (${net.reason})`);
    }
    for (const issue of shot.a11yIssues.slice(0, 6)) {
      lines.push(`  a11y [${issue.rule}]: ${issue.message} (${issue.selector})`);
    }
  }
  return lines.join("\n");
}

export function summarizeDiffsForAgent(diffs: ShotDiff[]): string {
  const lines: string[] = [];
  for (const diff of diffs) {
    const regionsText =
      diff.regions.length > 0
        ? diff.regions
            .slice(0, 5)
            .map((r) => `(${r.x},${r.y} ${r.width}×${r.height})`)
            .join(", ")
        : "none";
    const deltas = [
      diff.newConsoleErrors > 0 ? `+${diff.newConsoleErrors} console errors` : "",
      diff.resolvedConsoleErrors > 0 ? `-${diff.resolvedConsoleErrors} console errors` : "",
      diff.newNetworkFailures > 0 ? `+${diff.newNetworkFailures} network failures` : "",
      diff.newA11yIssues > 0 ? `+${diff.newA11yIssues} a11y issues` : "",
      diff.resolvedA11yIssues > 0 ? `-${diff.resolvedA11yIssues} a11y issues` : "",
    ].filter(Boolean);

    lines.push(
      `- ${diff.viewport.label} (${diff.theme}): ${diff.changedPercent.toFixed(2)}% pixels changed (${diff.changedPixels}/${diff.totalPixels})${diff.sizeChanged ? " [size changed]" : ""}${deltas.length ? ` · ${deltas.join(", ")}` : ""}`,
    );
    lines.push(`  changed regions: ${regionsText}`);
    lines.push(`  before: ${diff.beforeImagePath}`);
    lines.push(`  after:  ${diff.afterImagePath}`);
    lines.push(`  diff:   ${diff.diffImagePath}`);
  }
  return lines.join("\n");
}

export function outcomeOfSnap(shots: StageShot[]): string | undefined {
  if (shots.length === 0) return undefined;
  const errors = shots.reduce((n, s) => n + s.consoleErrors.filter((c) => c.level === "error").length + s.networkFailures.length, 0);
  const a11y = shots.reduce((n, s) => n + s.a11yIssues.length, 0);
  const overflow = shots.some((s) => s.horizontalOverflow);
  const parts = [`${shots.length} ${shots.length === 1 ? "shot" : "shots"}`];
  if (errors > 0) parts.push(`${errors} err`);
  if (overflow) parts.push("overflow");
  if (a11y > 0) parts.push(`${a11y} a11y`);
  return parts.join(" · ");
}

export function outcomeOfDiff(diffs: ShotDiff[]): string | undefined {
  if (diffs.length === 0) return undefined;
  const maxPct = Math.max(...diffs.map((d) => d.changedPercent));
  const newErr = diffs.reduce((n, d) => n + d.newConsoleErrors + d.newNetworkFailures, 0);
  const pctLabel = maxPct === 0 ? "0% diff" : `${maxPct.toFixed(1)}% diff`;
  return newErr > 0 ? `${pctLabel} · +${newErr} err` : pctLabel;
}
