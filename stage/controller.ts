import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { CanvasPluginStorage } from "../mirador/api.ts";
import { StageBrowser } from "./browser.ts";
import { CdpBrowserPool, discoverBrowser, launchVisibleChrome } from "./cdp.ts";
import { diffPngs } from "./diff.ts";
import {
  baselineKey,
  DEFAULT_VIEWPORT_IDS,
  defaultEmulationConfig,
  formatPinsPrompt,
  matchesUrlPattern,
  normalizeUrl,
  parseViewport,
  routeLabelOf,
  sanitizeProfileName,
  themesOf,
  type ActStep,
  type AriaTreeNode,
  type ConsoleEntry,
  type ConsoleLevel,
  type EmulationConfig,
  type HoverInspection,
  type LiveSessionInfo,
  type MockRouteRule,
  type NetworkEntry,
  type Rect,
  type ShotDiff,
  type StageCanvasItemData,
  type StageFlow,
  type StagePin,
  type StageRoute,
  type StageShot,
  type StageSuiteResult,
  type StageTabState,
  type StorageSnapshot,
  type ThemeMode,
  type ThemeScheme,
  type VisibleChromeStatus,
} from "./model.ts";
import { pngToDataUrl } from "./png.ts";
import { maskAddresses, maskUrl, withoutSecretHeaders } from "./secrets.ts";
import { LivePageSession, type LiveFramePollResult, type LiveSnapResult } from "./session.ts";
import { loadStageSuiteConfig } from "./suite.ts";

const STATE_KEY = "stage:workspace-state:v1";
const MAX_ROUTES = 12;
const MAX_FLOWS = 24;
const MAX_CACHE_FILES = 80;
const MAX_PUBLISHED_FILES = 400;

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
  activeProfile: string;
  profiles: string[];
  emulation: EmulationConfig;
  keepsSecrets: boolean;
  flows: StageFlow[];
}

export interface CaptureRequest {
  url?: string;
  viewports?: string[];
  themeMode?: ThemeMode;
  saveAsBaseline?: boolean;
  fullPage?: boolean;
  useLiveSession?: boolean;
  profile?: string;
}

export interface CompareRequest {
  url?: string;
  baselineUrl?: string;
  viewports?: string[];
  themeMode?: ThemeMode;
  profile?: string;
}

export interface InspectRequest {
  url?: string;
  viewport?: string;
  theme?: ThemeScheme;
  selector?: string;
  point?: { x: number; y: number };
  box?: Rect;
  useLiveSession?: boolean;
  profile?: string;
}

export interface ActRequest {
  url?: string;
  viewport?: string;
  theme?: ThemeScheme;
  steps: ActStep[];
  saveAsBaseline?: boolean;
  diffAgainstBaseline?: boolean;
  profile?: string;
}

export interface EvalRequest {
  expression: string;
  url?: string;
  viewport?: string;
  theme?: ThemeScheme;
  useLiveSession?: boolean;
  profile?: string;
}

export interface AriaTreeRequest {
  url?: string;
  viewport?: string;
  theme?: ThemeScheme;
  rootSelector?: string;
  interactiveOnly?: boolean;
  maxNodes?: number;
  useLiveSession?: boolean;
  profile?: string;
}

export interface LogsQuery {
  kind?: "console" | "network" | "both";
  level?: ConsoleLevel | "all";
  urlContains?: string;
  failedOnly?: boolean;
  includeBodies?: boolean;
  limit?: number;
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
    activeProfile: "default",
    profiles: ["default"],
    emulation: defaultEmulationConfig(),
    keepsSecrets: true,
    flows: [],
  };
}

function withRoute(kept: StageRoute[], url: string): StageRoute[] {
  const routes = withFullAddress(kept, url);
  if (routes.some((r) => r.url === url)) return routes;
  return [{ id: `route-${Date.now()}`, url, label: routeLabelOf(url) }, ...routes].slice(0, MAX_ROUTES);
}

/** The routes, where one that was saved without this address's secrets has the whole address again. */
const withFullAddress = (routes: StageRoute[], url: string) => routes.map((route) => (route.url === maskUrl(url) ? { ...route, url } : route));

/** Keeps a baseline in place of the one its address had, saved with its secrets or without. */
function keepBaseline(baselines: Record<string, StageShot>, key: string, shot: StageShot) {
  delete baselines[maskedBaselineKey(key)];
  baselines[key] = shot;
}

function stripShotData(shot: StageShot): StageShot {
  const { imageDataUrl: _ignored, ...rest } = shot;
  // Trim oversized response bodies in persisted tab state; full bodies stay on live session.
  const trimmedNet = rest.networkEntries?.slice(-80).map((n) => ({
    ...n,
    ...(n.requestBody ? { requestBody: n.requestBody.slice(0, 2000) } : {}),
    ...(n.responseBody ? { responseBody: n.responseBody.slice(0, 4000) } : {}),
  }));
  return {
    ...rest,
    ...(trimmedNet ? { networkEntries: trimmedNet } : {}),
  };
}

function stripDiffData(diff: ShotDiff): ShotDiff {
  const { beforeImageDataUrl: _b, afterImageDataUrl: _a, diffImageDataUrl: _d, ...rest } = diff;
  return rest;
}

const maskedBaselineKey = (key: string) =>
  key.startsWith("flow:") ? key : key.replace(/^(.*)(\|[^|]*\|[^|]*)$/s, (_, url: string, viewportAndTheme: string) => maskUrl(url) + viewportAndTheme);

/** What is saved while secrets aren't kept: addresses with theirs masked, and none of the extra headers that hold one. */
function withoutSecrets(state: PersistedWorkspaceState): PersistedWorkspaceState {
  const masked = maskAddresses(state);
  return {
    ...masked,
    routes: masked.routes.filter(({ url }, index, routes) => routes.findIndex((route) => route.url === url) === index),
    baselines: Object.fromEntries(Object.entries(masked.baselines).map(([key, shot]) => [maskedBaselineKey(key), shot])),
    emulation: { ...masked.emulation, extraHeaders: withoutSecretHeaders(state.emulation.extraHeaders) },
  };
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

interface VisibleChromeHandle {
  profile: string;
  url: string;
  close: () => Promise<void>;
}

/** Manages per-workspace Stage state, isolated browser profiles, persistent live sessions, captures, visual diffs, flows, and turn watching. */
export class StageController {
  private readonly pools = new Map<string, CdpBrowserPool>();
  private readonly sessions = new Map<string, LivePageSession>();
  private readonly visibleChromes = new Map<string, VisibleChromeHandle>();
  private readonly browser: StageBrowser;
  private readonly capturingWorkspaces = new Set<string>();
  private readonly lastErrors = new Map<string, string | null>();
  private readonly conversationWorkspaces = new Map<string, string>();
  private readonly turnLocks = new Map<string, Promise<void>>();
  private readonly turnBaselines = new Map<string, Record<string, StageShot>>();
  /** The whole state of each workspace that doesn't save secrets, so its pages and headers work until Stage restarts. */
  private readonly unsavedSecrets = new Map<string, PersistedWorkspaceState>();

  constructor(
    browser?: StageBrowser,
    private readonly explicitCacheRoot?: string,
  ) {
    this.browser = browser ?? new StageBrowser();
  }

  private get cacheRoot(): string {
    return this.explicitCacheRoot || process.env.STAGE_CACHE_DIR || join(homedir(), ".mirador", "stage-cache");
  }

  async close(): Promise<void> {
    for (const handle of this.visibleChromes.values()) {
      await handle.close().catch(() => {});
    }
    this.visibleChromes.clear();
    for (const session of this.sessions.values()) {
      await session.close().catch(() => {});
    }
    this.sessions.clear();
    for (const pool of this.pools.values()) {
      await pool.close().catch(() => {});
    }
    this.pools.clear();
    await this.browser.close().catch(() => {});
  }

  cacheDirFor(workspaceId: string): string {
    const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const dir = join(this.cacheRoot, safe);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  publishedDirFor(workspaceId: string): string {
    const dir = join(this.cacheDirFor(workspaceId), "published");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  profileDirFor(workspaceId: string, profileName = "default"): string {
    const safeProfile = sanitizeProfileName(profileName);
    const dir = join(this.cacheDirFor(workspaceId), "profiles", safeProfile);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private poolKey(workspaceId: string, profileName: string): string {
    return `${workspaceId}::${sanitizeProfileName(profileName)}`;
  }

  private poolFor(workspaceId: string, profileName = "default"): CdpBrowserPool {
    const profile = sanitizeProfileName(profileName);
    const visible = this.visibleChromes.get(workspaceId);
    if (visible && visible.profile === profile) {
      throw new Error(
        `Visible Chrome is currently open on profile "${profile}". Close Chrome or click "Reconnect Stage" to resume headless control.`,
      );
    }
    const key = this.poolKey(workspaceId, profile);
    let pool = this.pools.get(key);
    if (!pool) {
      pool = new CdpBrowserPool(this.profileDirFor(workspaceId, profile));
      this.pools.set(key, pool);
    }
    return pool;
  }

  private sessionFor(workspaceId: string, profileName = "default"): LivePageSession {
    const profile = sanitizeProfileName(profileName);
    const key = this.poolKey(workspaceId, profile);
    let session = this.sessions.get(key);
    if (!session) {
      session = new LivePageSession(this.poolFor(workspaceId, profile), this.cacheDirFor(workspaceId), profile);
      this.sessions.set(key, session);
    }
    return session;
  }

  private activeSessionFor(workspaceId: string, storage: CanvasPluginStorage, overrideProfile?: string): LivePageSession | undefined {
    const profile = sanitizeProfileName(overrideProfile ?? this.readPersisted(workspaceId, storage).activeProfile);
    return this.sessions.get(this.poolKey(workspaceId, profile));
  }

  /** What names a page in the title of what Stage publishes of it. */
  titleLabelOf(workspaceId: string, storage: CanvasPluginStorage, url: string): string {
    const label = routeLabelOf(url);
    return this.readPersisted(workspaceId, storage).keepsSecrets ? label : maskUrl(label);
  }

  /** Copies referenced PNGs into a durable published/ folder so rolling workspace cache pruning never breaks canvas items. */
  preserveItemMedia(workspaceId: string, storage: CanvasPluginStorage, shown: StageCanvasItemData): StageCanvasItemData {
    const data = this.readPersisted(workspaceId, storage).keepsSecrets ? shown : maskAddresses(shown);
    const pubDir = this.publishedDirFor(workspaceId);
    const copyToPublished = (srcPath: string | null | undefined, prefix: string): string | undefined => {
      if (!srcPath || !existsSync(srcPath)) return srcPath ?? undefined;
      if (srcPath.startsWith(pubDir)) return srcPath;
      const base = basename(srcPath);
      const targetName = base.startsWith("live-current") ? `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png` : base;
      const dest = join(pubDir, targetName);
      if (!existsSync(dest)) {
        try {
          copyFileSync(srcPath, dest);
        } catch {
          return srcPath;
        }
      }
      return dest;
    };

    const nextShots = data.shots.map((shot) => ({
      ...shot,
      imagePath: copyToPublished(shot.imagePath, "pub-shot") ?? shot.imagePath,
    }));
    const nextPins = data.pins.map((pin) => ({
      ...pin,
      cropPath: pin.cropPath ? (copyToPublished(pin.cropPath, "pub-pin") ?? pin.cropPath) : null,
    }));

    this.prunePublishedCache(pubDir);

    if (data.kind === "diff") {
      const nextDiffs = data.diffs.map((diff) => ({
        ...diff,
        beforeImagePath: copyToPublished(diff.beforeImagePath, "pub-before") ?? diff.beforeImagePath,
        afterImagePath: copyToPublished(diff.afterImagePath, "pub-after") ?? diff.afterImagePath,
        diffImagePath: copyToPublished(diff.diffImagePath, "pub-diff") ?? diff.diffImagePath,
      }));
      return hydrateItemData({ ...data, shots: nextShots, diffs: nextDiffs, pins: nextPins });
    }
    return hydrateItemData({ ...data, shots: nextShots, pins: nextPins });
  }

  linkConversation(conversationId: string, workspaceId: string) {
    this.conversationWorkspaces.set(conversationId, workspaceId);
  }

  readPersisted(workspaceId: string, storage: CanvasPluginStorage): PersistedWorkspaceState {
    const raw = structuredClone(this.unsavedSecrets.get(workspaceId)) ?? storage.get(STATE_KEY);
    if (!raw || typeof raw !== "object") return emptyState();
    const s = raw as Partial<PersistedWorkspaceState>;
    const rawEm = s.emulation && typeof s.emulation === "object" ? (s.emulation as Partial<EmulationConfig>) : {};
    const activeProfile = typeof s.activeProfile === "string" && s.activeProfile.trim() ? sanitizeProfileName(s.activeProfile) : "default";
    const profilesSet = new Set<string>(["default", activeProfile]);
    if (Array.isArray(s.profiles)) {
      for (const p of s.profiles) {
        if (typeof p === "string" && p.trim()) profilesSet.add(sanitizeProfileName(p));
      }
    }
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
      activeProfile,
      profiles: Array.from(profilesSet),
      emulation: {
        throttle:
          rawEm.throttle === "fast-3g" || rawEm.throttle === "slow-3g" || rawEm.throttle === "offline"
            ? rawEm.throttle
            : "online",
        reducedMotion: Boolean(rawEm.reducedMotion),
        extraHeaders: rawEm.extraHeaders && typeof rawEm.extraHeaders === "object" ? { ...rawEm.extraHeaders } : {},
        mocks: Array.isArray(rawEm.mocks) ? rawEm.mocks : [],
      },
      keepsSecrets: s.keepsSecrets !== false,
      flows: Array.isArray(s.flows) ? s.flows : [],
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
    if (clean.keepsSecrets) this.unsavedSecrets.delete(workspaceId);
    else this.unsavedSecrets.set(workspaceId, structuredClone(clean));
    storage.set(STATE_KEY, clean.keepsSecrets ? clean : withoutSecrets(clean));
    this.pruneCache(workspaceId, clean);
  }

  listFlows(workspaceId: string, workspaceFolder: string | undefined, storage: CanvasPluginStorage): { flows: StageFlow[]; hasSuiteConfig: boolean } {
    const state = this.readPersisted(workspaceId, storage);
    let configFlows: StageFlow[] = [];
    let hasSuiteConfig = false;
    try {
      const cfg = loadStageSuiteConfig(workspaceFolder);
      if (cfg) {
        hasSuiteConfig = true;
        configFlows = cfg.flows;
      }
    } catch {
      // Surface invalid .stage.json on explicit suite run rather than breaking tab render.
      hasSuiteConfig = existsSync(join(workspaceFolder ?? "", ".stage.json"));
    }
    const saved = state.flows.map((f) => ({ ...f, source: "saved" as const }));
    return { flows: [...configFlows, ...saved], hasSuiteConfig };
  }

  tabState(workspaceId: string, workspaceName: string, storage: CanvasPluginStorage, workspaceFolder?: string): StageTabState {
    const state = this.readPersisted(workspaceId, storage);
    const live = this.sessions.get(this.poolKey(workspaceId, state.activeProfile))?.info ?? null;
    const visible = this.visibleChromes.get(workspaceId);
    const visibleChrome: VisibleChromeStatus | null = visible
      ? { open: true, profile: visible.profile, url: visible.url }
      : null;
    const { flows, hasSuiteConfig } = this.listFlows(workspaceId, workspaceFolder, storage);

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
      activeProfile: state.activeProfile,
      profiles: state.profiles,
      visibleChrome,
      emulation: state.emulation,
      keepsSecrets: state.keepsSecrets,
      flows,
      hasSuiteConfig,
    };
  }

  setConfig(
    workspaceId: string,
    storage: CanvasPluginStorage,
    patch: Partial<Pick<PersistedWorkspaceState, "url" | "selectedViewports" | "themeMode" | "watchTurns" | "keepsSecrets">>,
  ): PersistedWorkspaceState {
    const state = this.readPersisted(workspaceId, storage);
    if (patch.url !== undefined) state.url = patch.url;
    if (patch.selectedViewports !== undefined && patch.selectedViewports.length > 0) state.selectedViewports = patch.selectedViewports;
    if (patch.themeMode !== undefined) state.themeMode = patch.themeMode;
    if (patch.watchTurns !== undefined) state.watchTurns = patch.watchTurns;
    if (patch.keepsSecrets !== undefined) state.keepsSecrets = patch.keepsSecrets;
    this.writePersisted(workspaceId, storage, state);
    return state;
  }

  async setEmulation(workspaceId: string, storage: CanvasPluginStorage, patch: Partial<EmulationConfig>): Promise<EmulationConfig> {
    const state = this.readPersisted(workspaceId, storage);
    const next: EmulationConfig = {
      throttle: patch.throttle ?? state.emulation.throttle,
      reducedMotion: patch.reducedMotion !== undefined ? patch.reducedMotion : state.emulation.reducedMotion,
      extraHeaders: patch.extraHeaders !== undefined ? { ...patch.extraHeaders } : state.emulation.extraHeaders,
      mocks: patch.mocks !== undefined ? patch.mocks : state.emulation.mocks,
    };
    state.emulation = next;
    this.writePersisted(workspaceId, storage, state);

    const session = this.activeSessionFor(workspaceId, storage);
    if (session?.isOpen) {
      const updated = await session.setEmulation(next);
      if (updated) this.commitLiveResult(workspaceId, storage, updated);
    }
    return next;
  }

  async addMockRule(workspaceId: string, storage: CanvasPluginStorage, rule: Omit<MockRouteRule, "id"> & { id?: string }): Promise<MockRouteRule> {
    const state = this.readPersisted(workspaceId, storage);
    const created: MockRouteRule = {
      id: rule.id?.trim() || `mock-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      urlPattern: rule.urlPattern.trim(),
      ...(rule.method?.trim() ? { method: rule.method.trim().toUpperCase() } : {}),
      ...(rule.block ? { block: true } : {}),
      status: rule.status ?? 200,
      contentType: rule.contentType || "application/json; charset=utf-8",
      body: rule.body ?? "",
      ...(rule.headers ? { headers: rule.headers } : {}),
      enabled: rule.enabled !== false,
    };
    if (!created.urlPattern) throw new Error("Mock rule requires a urlPattern (e.g. */api/users*).");
    const mocks = [created, ...state.emulation.mocks.filter((m) => m.id !== created.id)].slice(0, 30);
    await this.setEmulation(workspaceId, storage, { mocks });
    return created;
  }

  async removeMockRule(workspaceId: string, storage: CanvasPluginStorage, mockId: string): Promise<void> {
    const state = this.readPersisted(workspaceId, storage);
    const mocks = state.emulation.mocks.filter((m) => m.id !== mockId);
    await this.setEmulation(workspaceId, storage, { mocks });
  }

  async toggleMockRule(workspaceId: string, storage: CanvasPluginStorage, mockId: string): Promise<void> {
    const state = this.readPersisted(workspaceId, storage);
    const mocks = state.emulation.mocks.map((m) => (m.id === mockId ? { ...m, enabled: m.enabled === false } : m));
    await this.setEmulation(workspaceId, storage, { mocks });
  }

  async switchProfile(workspaceId: string, storage: CanvasPluginStorage, rawName: string): Promise<{ profile: string; profiles: string[] }> {
    const profile = sanitizeProfileName(rawName);
    const state = this.readPersisted(workspaceId, storage);
    state.activeProfile = profile;
    if (!state.profiles.includes(profile)) state.profiles = [...state.profiles, profile];
    this.writePersisted(workspaceId, storage, state);
    return { profile, profiles: state.profiles };
  }

  async deleteProfile(workspaceId: string, storage: CanvasPluginStorage, rawName: string): Promise<void> {
    const profile = sanitizeProfileName(rawName);
    if (profile === "default") throw new Error('The "default" profile cannot be deleted; use Clear session instead.');
    const key = this.poolKey(workspaceId, profile);
    const session = this.sessions.get(key);
    if (session) {
      await session.close().catch(() => {});
      this.sessions.delete(key);
    }
    const pool = this.pools.get(key);
    if (pool) {
      await pool.close().catch(() => {});
      this.pools.delete(key);
    }
    const dir = this.profileDirFor(workspaceId, profile);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort profile folder cleanup.
    }
    const state = this.readPersisted(workspaceId, storage);
    state.profiles = state.profiles.filter((p) => p !== profile);
    if (state.activeProfile === profile) state.activeProfile = "default";
    this.writePersisted(workspaceId, storage, state);
  }

  async openVisibleChromeForLogin(
    workspaceId: string,
    storage: CanvasPluginStorage,
    rawUrl?: string,
    onExited?: () => void,
  ): Promise<VisibleChromeStatus> {
    const state = this.readPersisted(workspaceId, storage);
    const profile = state.activeProfile;
    const existing = this.visibleChromes.get(workspaceId);
    if (existing) {
      return { open: true, profile: existing.profile, url: existing.url };
    }

    const url = rawUrl?.trim() ? normalizeUrl(rawUrl) : state.url ? normalizeUrl(state.url) : "about:blank";
    const key = this.poolKey(workspaceId, profile);

    // Gracefully stop the headless Chromium for this profile so SingletonLock is released cleanly.
    const session = this.sessions.get(key);
    if (session) {
      await session.close().catch(() => {});
      this.sessions.delete(key);
    }
    const pool = this.pools.get(key);
    if (pool) {
      await pool.close().catch(() => {});
      this.pools.delete(key);
    }

    const profileDir = this.profileDirFor(workspaceId, profile);
    const launched = launchVisibleChrome(profileDir, url);
    const handle: VisibleChromeHandle = { profile, url, close: launched.close };
    this.visibleChromes.set(workspaceId, handle);

    void launched.proc.exited.then(() => {
      if (this.visibleChromes.get(workspaceId) === handle) {
        this.visibleChromes.delete(workspaceId);
        onExited?.();
      }
    });

    return { open: true, profile, url };
  }

  async reconnectFromVisibleChrome(workspaceId: string, storage: CanvasPluginStorage): Promise<LiveSnapResult | null> {
    const handle = this.visibleChromes.get(workspaceId);
    if (handle) {
      this.visibleChromes.delete(workspaceId);
      await handle.close().catch(() => {});
    }
    const state = this.readPersisted(workspaceId, storage);
    const targetUrl = handle?.url && handle.url !== "about:blank" ? handle.url : state.url;
    if (!targetUrl) return null;
    const res = await this.liveOpen(workspaceId, storage, targetUrl);
    return res;
  }

  addRoute(workspaceId: string, storage: CanvasPluginStorage, rawUrl: string, label?: string): StageRoute {
    const url = normalizeUrl(rawUrl);
    const state = this.readPersisted(workspaceId, storage);
    state.routes = withFullAddress(state.routes, url);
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
    const state = this.readPersisted(workspaceId, storage);
    state.routes = state.routes.filter((r) => r.id !== routeId);
    this.writePersisted(workspaceId, storage, state);
  }

  saveFlow(
    workspaceId: string,
    storage: CanvasPluginStorage,
    flow: { id?: string; name: string; url?: string; steps: ActStep[]; viewports?: string[]; theme?: ThemeMode },
  ): StageFlow {
    const name = flow.name.trim();
    if (!name) throw new Error("Flow name cannot be empty.");
    const state = this.readPersisted(workspaceId, storage);
    const entry: StageFlow = {
      id: flow.id?.trim() || `flow-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      url: flow.url?.trim() ? normalizeUrl(flow.url) : state.url || undefined,
      steps: flow.steps,
      viewports: flow.viewports,
      theme: flow.theme,
      source: "saved",
    };
    state.flows = [entry, ...state.flows.filter((f) => f.id !== entry.id)].slice(0, MAX_FLOWS);
    this.writePersisted(workspaceId, storage, state);
    return entry;
  }

  removeFlow(workspaceId: string, storage: CanvasPluginStorage, flowId: string) {
    const state = this.readPersisted(workspaceId, storage);
    state.flows = state.flows.filter((f) => f.id !== flowId);
    this.writePersisted(workspaceId, storage, state);
  }

  /** Applies a live interaction result back into workspace state (replacing/prepending the live shot and recomputing diffs). */
  private commitLiveResult(
    workspaceId: string,
    storage: CanvasPluginStorage,
    result: LiveSnapResult,
    options: { saveAsBaseline?: boolean; flowId?: string; openedUrl?: string } = {},
  ): { shot: StageShot; live: LiveSessionInfo; diffs: ShotDiff[] } {
    const next = this.readPersisted(workspaceId, storage);
    next.url = result.shot.url;
    if (options.openedUrl) next.routes = withRoute(next.routes, normalizeUrl(options.openedUrl));
    const others = next.shots.filter(
      (s) => !(s.viewport.id === result.shot.viewport.id && s.theme === result.shot.theme),
    );
    next.shots = [result.shot, ...others];

    if (options.saveAsBaseline) {
      keepBaseline(next.baselines, baselineKey(result.shot.url, result.shot.viewport.id, result.shot.theme, options.flowId), result.shot);
      next.diffs = [];
    } else {
      next.diffs = this.computeDiffs(workspaceId, next.shots, next.baselines, options.flowId);
    }
    this.writePersisted(workspaceId, storage, next);
    return { shot: result.shot, live: result.live, diffs: next.diffs.map(hydrateDiff) };
  }

  private async runLiveAction(
    workspaceId: string,
    storage: CanvasPluginStorage,
    fn: (session: LivePageSession, state: PersistedWorkspaceState) => Promise<LiveSnapResult>,
    options: { saveAsBaseline?: boolean; profile?: string; flowId?: string; openedUrl?: string } = {},
  ) {
    this.capturingWorkspaces.add(workspaceId);
    this.lastErrors.set(workspaceId, null);
    try {
      const state = this.readPersisted(workspaceId, storage);
      const profile = sanitizeProfileName(options.profile ?? state.activeProfile);
      const session = this.sessionFor(workspaceId, profile);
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
    const openedUrl = rawUrl?.trim() || undefined;
    return this.runLiveAction(
      workspaceId,
      storage,
      async (session, state) => {
        const vp = parseViewport(viewportId ?? state.selectedViewports[0] ?? "desktop");
        const th: ThemeScheme = theme ?? (state.themeMode === "dark" ? "dark" : "light");
        return session.openUrl(openedUrl ?? state.url, vp, th, { durable: false, emulation: state.emulation });
      },
      { openedUrl },
    );
  }

  async liveClick(
    workspaceId: string,
    storage: CanvasPluginStorage,
    x: number,
    y: number,
    options?: { button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: string[] },
  ) {
    return this.runLiveAction(workspaceId, storage, (session) => session.clickAt(x, y, options));
  }

  async liveDrag(workspaceId: string, storage: CanvasPluginStorage, fromX: number, fromY: number, toX: number, toY: number) {
    return this.runLiveAction(workspaceId, storage, (session) => session.dragBetween(fromX, fromY, toX, toY));
  }

  async liveHover(workspaceId: string, storage: CanvasPluginStorage, x: number, y: number) {
    return this.runLiveAction(workspaceId, storage, (session) => session.hoverAt(x, y));
  }

  async liveMovePointerSilent(workspaceId: string, storage: CanvasPluginStorage, x: number, y: number): Promise<void> {
    const session = this.activeSessionFor(workspaceId, storage);
    if (session?.isOpen) await session.movePointerSilent(x, y);
  }

  async liveType(workspaceId: string, storage: CanvasPluginStorage, text: string) {
    return this.runLiveAction(workspaceId, storage, (session) => session.typeText(text));
  }

  async livePress(workspaceId: string, storage: CanvasPluginStorage, key: string, modifiers?: string[]) {
    return this.runLiveAction(workspaceId, storage, (session) => session.pressKey(key, modifiers));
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

  async liveNewTab(workspaceId: string, storage: CanvasPluginStorage, url?: string) {
    return this.runLiveAction(workspaceId, storage, (session) => session.newTab(url), { openedUrl: url?.trim() || undefined });
  }

  async liveSwitchTab(workspaceId: string, storage: CanvasPluginStorage, selector: { targetId?: string; index?: number; urlContains?: string }) {
    return this.runLiveAction(workspaceId, storage, (session) => session.switchTab(selector));
  }

  async liveCloseTab(workspaceId: string, storage: CanvasPluginStorage, targetId?: string) {
    const session = this.activeSessionFor(workspaceId, storage);
    if (!session) return { ok: true };
    const res = await session.closeTab(targetId);
    if (res) {
      const committed = this.commitLiveResult(workspaceId, storage, res);
      return { shotId: committed.shot.id, url: committed.shot.url };
    }
    return { ok: true };
  }

  async pollLiveFrame(workspaceId: string, storage: CanvasPluginStorage, sinceSeq: number): Promise<LiveFramePollResult> {
    const session = this.activeSessionFor(workspaceId, storage);
    if (!session) {
      return {
        active: false,
        changed: false,
        seq: 0,
        live: null,
        consoleCount: 0,
        errorCount: 0,
        networkCount: 0,
        failedNetworkCount: 0,
      };
    }
    return session.pollLiveFrame(sinceSeq);
  }

  async stopLiveScreencast(workspaceId: string, storage: CanvasPluginStorage): Promise<void> {
    const session = this.activeSessionFor(workspaceId, storage);
    if (session) await session.stopScreencast();
  }

  async hoverInspect(workspaceId: string, storage: CanvasPluginStorage, x: number, y: number): Promise<HoverInspection | null> {
    const session = this.activeSessionFor(workspaceId, storage);
    if (!session?.isOpen) return null;
    return session.hoverInspect(x, y);
  }

  async liveClearSession(workspaceId: string, storage: CanvasPluginStorage) {
    const session = this.activeSessionFor(workspaceId, storage);
    if (session) await session.clearSession();
    const state = this.readPersisted(workspaceId, storage);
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
          durable: true,
          emulation: state.emulation,
        });
      },
      { saveAsBaseline: req.saveAsBaseline, profile: req.profile, openedUrl: req.url?.trim() || undefined },
    );
  }

  async capture(workspaceId: string, storage: CanvasPluginStorage, req: CaptureRequest = {}): Promise<{ shots: StageShot[]; diffs: ShotDiff[] }> {
    const state = this.readPersisted(workspaceId, storage);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    if (req.useLiveSession && this.sessions.get(this.poolKey(workspaceId, profile))?.isOpen) {
      const res = await this.runLiveAction(
        workspaceId,
        storage,
        (session) => session.snapshotCurrent({ fullPage: req.fullPage, durable: true }),
        { saveAsBaseline: req.saveAsBaseline, profile },
      );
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
      const pool = this.poolFor(workspaceId, profile);
      const shots: StageShot[] = [];

      // First viewport/theme opens in the live persistent session (respecting fullPage!) so Interact mode stays warm immediately.
      const firstVp = viewportSpecs[0]!;
      const firstTheme = themes[0]!;
      const session = this.sessionFor(workspaceId, profile);
      const liveFirst = await session.openUrl(url, firstVp, firstTheme, {
        fullPage: req.fullPage,
        durable: true,
        emulation: state.emulation,
      });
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
            emulation: state.emulation,
            pool,
          });
          shots.push(shot);
        }
      }

      const next = this.readPersisted(workspaceId, storage);
      next.url = url;
      next.selectedViewports = viewportSpecs.map((v) => v.id);
      next.themeMode = themeMode;
      if (req.url?.trim()) next.routes = withRoute(next.routes, url);
      next.shots = shots;
      if (req.saveAsBaseline) {
        for (const shot of shots) {
          keepBaseline(next.baselines, baselineKey(url, shot.viewport.id, shot.theme), shot);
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
    const state = this.readPersisted(workspaceId, storage);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const url = normalizeUrl(req.url ?? state.url);
    const viewportSpecs = (req.viewports && req.viewports.length > 0 ? req.viewports : state.selectedViewports).map(parseViewport);
    const themeMode = req.themeMode ?? state.themeMode;
    const themes = themesOf(themeMode);

    this.capturingWorkspaces.add(workspaceId);
    this.lastErrors.set(workspaceId, null);

    try {
      const cacheDir = this.cacheDirFor(workspaceId);
      const pool = this.poolFor(workspaceId, profile);
      const baselines: Record<string, StageShot> = { ...state.baselines };
      let baselineUrl = url;

      if (req.baselineUrl) {
        baselineUrl = normalizeUrl(req.baselineUrl);
        for (const viewport of viewportSpecs) {
          for (const theme of themes) {
            const baseShot = await this.browser.captureShot({
              url: baselineUrl,
              viewport,
              theme,
              cacheDir,
              persistent: true,
              emulation: state.emulation,
              pool,
            });
            baselines[baselineKey(url, viewport.id, theme)] = baseShot;
          }
        }
      }

      const shots: StageShot[] = [];
      for (const viewport of viewportSpecs) {
        for (const theme of themes) {
          shots.push(
            await this.browser.captureShot({
              url,
              viewport,
              theme,
              cacheDir,
              persistent: true,
              emulation: state.emulation,
              pool,
            }),
          );
        }
      }

      const diffs = this.computeDiffs(workspaceId, shots, baselines);
      if (diffs.length === 0) {
        throw new Error(
          `No saved baseline found for ${url}. Call stage_snap with saveAsBaseline: true first, pass baselineUrl, or click "Set baseline" in the Stage tab.`,
        );
      }

      const next = this.readPersisted(workspaceId, storage);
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

  async evalInWorkspace(workspaceId: string, storage: CanvasPluginStorage, req: EvalRequest): Promise<{ value: unknown; url: string }> {
    const state = this.readPersisted(workspaceId, storage);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const session = this.sessions.get(this.poolKey(workspaceId, profile));
    if ((req.useLiveSession !== false || !req.url) && session?.isOpen && (!req.url || req.useLiveSession)) {
      return session.evaluateExpression(req.expression);
    }
    const targetUrl = req.url ?? state.url;
    if (!targetUrl) throw new Error("Provide a url or open a live page first before running stage_eval.");
    const url = normalizeUrl(targetUrl);
    const viewport = parseViewport(req.viewport ?? state.selectedViewports[0] ?? "desktop");
    const theme: ThemeScheme = req.theme ?? (state.themeMode === "dark" ? "dark" : "light");
    const { value } = await this.browser.evaluateOnUrl({
      url,
      expression: req.expression,
      viewport,
      theme,
      emulation: state.emulation,
      persistent: true,
      pool: this.poolFor(workspaceId, profile),
    });
    return { value, url };
  }

  async ariaTreeInWorkspace(
    workspaceId: string,
    storage: CanvasPluginStorage,
    req: AriaTreeRequest = {},
  ): Promise<{ url: string; title: string; nodes: AriaTreeNode[] }> {
    const state = this.readPersisted(workspaceId, storage);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const session = this.sessions.get(this.poolKey(workspaceId, profile));
    if ((req.useLiveSession !== false || !req.url) && session?.isOpen && (!req.url || req.useLiveSession)) {
      return session.getAriaTree({
        rootSelector: req.rootSelector,
        interactiveOnly: req.interactiveOnly,
        maxNodes: req.maxNodes,
      });
    }
    const targetUrl = req.url ?? state.url;
    if (!targetUrl) throw new Error("Provide a url or open a live page first before reading the accessibility tree.");
    const url = normalizeUrl(targetUrl);
    const viewport = parseViewport(req.viewport ?? state.selectedViewports[0] ?? "desktop");
    const theme: ThemeScheme = req.theme ?? (state.themeMode === "dark" ? "dark" : "light");
    return this.browser.ariaTreeOnUrl({
      url,
      viewport,
      theme,
      rootSelector: req.rootSelector,
      interactiveOnly: req.interactiveOnly,
      maxNodes: req.maxNodes,
      emulation: state.emulation,
      persistent: true,
      pool: this.poolFor(workspaceId, profile),
    });
  }

  async queryLogs(
    workspaceId: string,
    storage: CanvasPluginStorage,
    query: LogsQuery = {},
  ): Promise<{ url: string; consoleLogs: ConsoleEntry[]; networkEntries: NetworkEntry[] }> {
    const state = this.readPersisted(workspaceId, storage);
    const session = this.activeSessionFor(workspaceId, storage);
    const liveShot = state.shots[0];
    const url = session?.info?.url || liveShot?.url || state.url || "";

    const rawConsole = session?.isOpen ? session.consoleLogs : (liveShot?.consoleLogs ?? liveShot?.consoleErrors ?? []);
    const rawNetwork = session?.isOpen ? session.networkEntries : (liveShot?.networkEntries ?? []);
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));

    let consoleLogs = rawConsole;
    if (query.level && query.level !== "all") {
      consoleLogs = consoleLogs.filter((c) => c.level === query.level);
    }
    consoleLogs = consoleLogs.slice(-limit);

    let networkEntries = rawNetwork;
    if (query.urlContains) {
      const needle = query.urlContains.toLowerCase();
      networkEntries = networkEntries.filter((n) => n.url.toLowerCase().includes(needle));
    }
    if (query.failedOnly) {
      networkEntries = networkEntries.filter((n) => n.failed || (n.status !== null && n.status >= 400));
    }
    networkEntries = networkEntries.slice(-limit);

    if (query.includeBodies && session?.isOpen) {
      networkEntries = await Promise.all(
        networkEntries.map(async (entry) => {
          if (entry.responseBody !== undefined) return entry;
          const body = await session.getResponseBody(entry.id);
          return body !== undefined ? { ...entry, responseBody: body } : entry;
        }),
      );
    } else if (!query.includeBodies) {
      networkEntries = networkEntries.map(({ responseBody: _r, requestBody: _q, ...rest }) => rest);
    }

    return {
      url,
      consoleLogs: query.kind === "network" ? [] : consoleLogs,
      networkEntries: query.kind === "console" ? [] : networkEntries,
    };
  }

  async getNetworkResponseBody(workspaceId: string, storage: CanvasPluginStorage, requestId: string): Promise<string | undefined> {
    const session = this.activeSessionFor(workspaceId, storage);
    if (session?.isOpen) {
      const liveBody = await session.getResponseBody(requestId);
      if (liveBody !== undefined) return liveBody;
    }
    const state = this.readPersisted(workspaceId, storage);
    for (const shot of state.shots) {
      const found = shot.networkEntries?.find((n) => n.id === requestId);
      if (found?.responseBody !== undefined) return found.responseBody;
    }
    return undefined;
  }

  async getStorage(workspaceId: string, storage: CanvasPluginStorage): Promise<StorageSnapshot | null> {
    const session = this.activeSessionFor(workspaceId, storage);
    if (!session?.isOpen) return null;
    return session.getStorageSnapshot();
  }

  clearDiagnostics(workspaceId: string, storage: CanvasPluginStorage) {
    const session = this.activeSessionFor(workspaceId, storage);
    session?.clearDiagnostics();
  }

  async runFlow(
    workspaceId: string,
    workspaceFolder: string | undefined,
    storage: CanvasPluginStorage,
    flowId: string,
    options: { saveAsBaseline?: boolean } = {},
  ): Promise<StageSuiteResult> {
    const { flows } = this.listFlows(workspaceId, workspaceFolder, storage);
    const flow = flows.find((f) => f.id === flowId || f.name === flowId);
    if (!flow) throw new Error(`Flow "${flowId}" not found.`);
    const [result] = await this.runSuite(workspaceId, workspaceFolder, storage, {
      flowIds: [flow.id],
      saveAsBaseline: options.saveAsBaseline,
    });
    return result!;
  }

  async runSuite(
    workspaceId: string,
    workspaceFolder: string | undefined,
    storage: CanvasPluginStorage,
    options: { flowIds?: string[]; saveAsBaseline?: boolean } = {},
  ): Promise<StageSuiteResult[]> {
    const cfg = loadStageSuiteConfig(workspaceFolder);
    const state = this.readPersisted(workspaceId, storage);
    const allFlows = [...(cfg?.flows ?? []), ...state.flows.map((f) => ({ ...f, source: "saved" as const }))];
    const selected =
      options.flowIds && options.flowIds.length > 0
        ? allFlows.filter((f) => options.flowIds!.includes(f.id) || options.flowIds!.includes(f.name))
        : allFlows;
    if (selected.length === 0) {
      throw new Error("No flows configured. Add a .stage.json file in the workspace or save a flow in the Stage tab.");
    }

    const results: StageSuiteResult[] = [];
    for (const flow of selected) {
      const targetUrl = flow.url ?? cfg?.baseUrl ?? state.url;
      const viewports = flow.viewports && flow.viewports.length > 0 ? flow.viewports : state.selectedViewports;
      const themeMode = flow.theme ?? state.themeMode;
      const themes = themesOf(themeMode);

      const flowShots: StageShot[] = [];
      const flowDiffs: ShotDiff[] = [];
      let stepLog: string[] = [];
      let ok = true;
      let errorMsg: string | undefined;

      try {
        if (flow.steps.length === 0) {
          const cap = await this.capture(workspaceId, storage, {
            url: targetUrl,
            viewports,
            themeMode,
            saveAsBaseline: options.saveAsBaseline,
          });
          flowShots.push(...cap.shots);
          flowDiffs.push(...cap.diffs);
          stepLog = [`snap ${targetUrl}`];
        } else {
          for (const vp of viewports) {
            for (const theme of themes) {
              const res = await this.runLiveAction(
                workspaceId,
                storage,
                async (session, st) =>
                  session.runSteps({
                    url: targetUrl,
                    viewport: parseViewport(vp),
                    theme,
                    steps: flow.steps,
                    durable: true,
                    emulation: st.emulation,
                  }),
                { saveAsBaseline: options.saveAsBaseline, flowId: flow.id, openedUrl: targetUrl },
              );
              flowShots.push(res.shot);
              flowDiffs.push(...res.diffs.filter((d) => d.shotId === res.shot.id));
              stepLog = res.stepLog;
            }
          }
        }
      } catch (err) {
        ok = false;
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      results.push({
        flowId: flow.id,
        flowName: flow.name,
        ok,
        error: errorMsg,
        url: flowShots[0]?.url ?? targetUrl ?? "",
        shots: flowShots,
        diffs: flowDiffs,
        stepLog,
      });
    }

    return results;
  }

  setBaselineFromCurrent(workspaceId: string, storage: CanvasPluginStorage): number {
    const state = this.readPersisted(workspaceId, storage);
    if (state.shots.length === 0) throw new Error("Snap a URL first before setting a baseline.");
    const cacheDir = this.cacheDirFor(workspaceId);
    for (const shot of state.shots) {
      let persistedShot = shot;
      // Copy live-current-*.png into a durable baseline PNG so future live clicks never overwrite the baseline!
      if (basename(shot.imagePath).startsWith("live-current") && existsSync(shot.imagePath)) {
        const durablePath = join(cacheDir, `base-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
        copyFileSync(shot.imagePath, durablePath);
        persistedShot = { ...shot, imagePath: durablePath };
      }
      keepBaseline(state.baselines, baselineKey(persistedShot.url, persistedShot.viewport.id, persistedShot.theme), persistedShot);
    }
    state.diffs = [];
    this.writePersisted(workspaceId, storage, state);
    return state.shots.length;
  }

  clearBaselines(workspaceId: string, storage: CanvasPluginStorage) {
    const state = this.readPersisted(workspaceId, storage);
    state.baselines = {};
    state.diffs = [];
    this.writePersisted(workspaceId, storage, state);
  }

  async inspectStandalone(workspaceId: string, req: InspectRequest, storage?: CanvasPluginStorage) {
    const target = req.selector
      ? ({ kind: "selector", selector: req.selector } as const)
      : req.box
        ? ({ kind: "box", box: req.box } as const)
        : req.point
          ? ({ kind: "point", x: req.point.x, y: req.point.y } as const)
          : (() => {
              throw new Error("Provide a CSS selector, point { x, y }, or box { x, y, width, height } to inspect.");
            })();

    const state = storage ? this.readPersisted(workspaceId, storage) : emptyState();
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const session = this.sessions.get(this.poolKey(workspaceId, profile));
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
      emulation: state.emulation,
      pool: this.poolFor(workspaceId, profile),
    });
  }

  async createPinForShot(
    workspaceId: string,
    shot: StageShot,
    existingPins: StagePin[],
    target: { mode: "point"; x: number; y: number } | { mode: "box"; box: Rect },
    note = "",
    storage?: CanvasPluginStorage,
  ): Promise<StagePin> {
    const existingPngBytes = existsSync(shot.imagePath) ? new Uint8Array(readFileSync(shot.imagePath)) : undefined;
    const inspectTarget = target.mode === "point" ? ({ kind: "point", x: target.x, y: target.y } as const) : ({ kind: "box", box: target.box } as const);

    const state = storage ? this.readPersisted(workspaceId, storage) : emptyState();
    const profile = state.activeProfile;
    const session = this.sessions.get(this.poolKey(workspaceId, profile));
    const liveMatches =
      session?.isOpen &&
      session.info &&
      [session.info.url, maskUrl(session.info.url)].includes(shot.url) &&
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
          emulation: state.emulation,
          pool: this.poolFor(workspaceId, profile),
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
    const state = this.readPersisted(workspaceId, storage);
    const shot = state.shots.find((s) => s.id === shotId);
    if (!shot) throw new Error("Shot not found; snap the page again first.");
    const pin = await this.createPinForShot(workspaceId, shot, state.pins, target, note, storage);
    const next = this.readPersisted(workspaceId, storage);
    next.pins = [...next.pins, pin];
    this.writePersisted(workspaceId, storage, next);
    return pin;
  }

  updatePinNote(workspaceId: string, storage: CanvasPluginStorage, pinId: string, note: string) {
    const state = this.readPersisted(workspaceId, storage);
    state.pins = state.pins.map((p) => (p.id === pinId ? { ...p, note } : p));
    this.writePersisted(workspaceId, storage, state);
  }

  removePin(workspaceId: string, storage: CanvasPluginStorage, pinId: string) {
    const state = this.readPersisted(workspaceId, storage);
    state.pins = state.pins.filter((p) => p.id !== pinId).map((p, idx) => ({ ...p, index: idx + 1 }));
    this.writePersisted(workspaceId, storage, state);
  }

  clearPins(workspaceId: string, storage: CanvasPluginStorage) {
    const state = this.readPersisted(workspaceId, storage);
    state.pins = [];
    this.writePersisted(workspaceId, storage, state);
  }

  formatWorkspacePins(workspaceId: string, storage: CanvasPluginStorage, pinIds?: string[], extraNote?: string): string {
    const state = this.readPersisted(workspaceId, storage);
    const selected = pinIds && pinIds.length > 0 ? state.pins.filter((p) => pinIds.includes(p.id)) : state.pins;
    return formatPinsPrompt(selected, extraNote);
  }

  /** Handles Mirador turn start/end activity when Watch turns is enabled — preserves live SPA state when active. */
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
        const state = this.readPersisted(workspaceId, handle.storage);
        if (!state.watchTurns || !state.url) return;

        const prevLock = this.turnLocks.get(workspaceId) ?? Promise.resolve();
        const run = prevLock
          .catch(() => {})
          .then(async () => {
            const fresh = this.readPersisted(workspaceId, handle.storage);
            if (!fresh.watchTurns || !fresh.url) return;
            const liveSession = this.sessions.get(this.poolKey(workspaceId, fresh.activeProfile));

            // If the user has a live SPA session open, capture/diff THAT exact live page (keeping modals, auth, route)!
            if (liveSession?.isOpen) {
              if (kind === "turn-started") {
                const snap = await liveSession.snapshotCurrent({ durable: true });
                this.turnBaselines.set(workspaceId, {
                  [baselineKey(snap.shot.url, snap.shot.viewport.id, snap.shot.theme)]: snap.shot,
                });
                return;
              }
              const beforeMap = this.turnBaselines.get(workspaceId) ?? fresh.baselines;
              const afterSnap = await liveSession.snapshotCurrent({ durable: true });
              const diffs = this.computeDiffs(workspaceId, [afterSnap.shot], beforeMap);
              const updated = this.readPersisted(workspaceId, handle.storage);
              const others = updated.shots.filter(
                (s) => !(s.viewport.id === afterSnap.shot.viewport.id && s.theme === afterSnap.shot.theme),
              );
              updated.shots = [afterSnap.shot, ...others];
              updated.diffs = diffs;
              updated.lastTurnAutoDiffAt = Date.now();
              this.writePersisted(workspaceId, handle.storage, updated);
              handle.changed();
              return;
            }

            const url = normalizeUrl(fresh.url);
            const viewports = fresh.selectedViewports.map(parseViewport);
            const themes = themesOf(fresh.themeMode);
            const cacheDir = this.cacheDirFor(workspaceId);
            const pool = this.poolFor(workspaceId, fresh.activeProfile);

            if (kind === "turn-started") {
              const map: Record<string, StageShot> = {};
              for (const viewport of viewports) {
                for (const theme of themes) {
                  const shot = await this.browser.captureShot({
                    url,
                    viewport,
                    theme,
                    cacheDir,
                    persistent: true,
                    emulation: fresh.emulation,
                    pool,
                  });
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
                afterShots.push(
                  await this.browser.captureShot({
                    url,
                    viewport,
                    theme,
                    cacheDir,
                    persistent: true,
                    emulation: fresh.emulation,
                    pool,
                  }),
                );
              }
            }
            const diffs = this.computeDiffs(workspaceId, afterShots, beforeMap);
            const updated = this.readPersisted(workspaceId, handle.storage);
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

  private computeDiffs(workspaceId: string, afterShots: StageShot[], baselines: Record<string, StageShot>, flowId?: string): ShotDiff[] {
    const cacheDir = this.cacheDirFor(workspaceId);
    const diffs: ShotDiff[] = [];

    for (const after of afterShots) {
      const base =
        (flowId ? baselines[baselineKey(after.url, after.viewport.id, after.theme, flowId)] : undefined) ??
        baselines[baselineKey(after.url, after.viewport.id, after.theme)] ??
        baselines[maskedBaselineKey(baselineKey(after.url, after.viewport.id, after.theme))];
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
        .filter((f) => f.endsWith(".png") && !f.startsWith("live-current-") && !keep.has(f))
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

  private prunePublishedCache(pubDir: string) {
    try {
      const files = readdirSync(pubDir)
        .filter((f) => f.endsWith(".png"))
        .map((name) => {
          const full = join(pubDir, name);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const stale of files.slice(MAX_PUBLISHED_FILES)) {
        try {
          unlinkSync(stale.full);
        } catch {
          // Best-effort cleanup.
        }
      }
    } catch {
      // Ignore missing dir.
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
