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

/** What the workspace's conversations share, and the live state of clients that name no conversation, such as the phone. */
const WORKSPACE_STATE_KEY = "stage:workspace-state:v1";
const CONVERSATIONS_KEY = "stage:conversations:v1";
const conversationStateKey = (conversationId: string) => `stage:conversation-state:v1:${conversationId}`;
const MAX_CONVERSATION_STATES = 30;
const MAX_ROUTES = 12;
const MAX_FLOWS = 24;
const MAX_CACHE_FILES = 80;
const MAX_PUBLISHED_FILES = 400;

/** Whose live page and state an operation works on: the conversation's own, or the workspace's for a client that names none. */
export interface StageScope {
  workspaceId: string;
  conversationId: string | null;
  storage: CanvasPluginStorage;
}

interface SharedState {
  routes: StageRoute[];
  watchTurns: boolean;
  baselines: Record<string, StageShot>;
  profiles: string[];
  keepsSecrets: boolean;
  flows: StageFlow[];
}

interface LiveState {
  url: string;
  selectedViewports: string[];
  themeMode: ThemeMode;
  shots: StageShot[];
  diffs: ShotDiff[];
  pins: StagePin[];
  lastTurnAutoDiffAt: number | null;
  activeProfile: string;
  emulation: EmulationConfig;
}

type PersistedState = SharedState & LiveState;

/** A conversation with a live state of its own, and the images that state shows, which pruning the cache keeps. */
interface KeptConversation {
  conversationId: string;
  images: string[];
}

const keyOf = ({ workspaceId, conversationId }: Pick<StageScope, "workspaceId" | "conversationId">) => `${workspaceId}::${conversationId ?? ""}`;

const imagesShownIn = ({ shots, diffs, pins }: Pick<LiveState, "shots" | "diffs" | "pins">): string[] =>
  [
    ...shots.map(({ imagePath }) => imagePath),
    ...diffs.flatMap(({ beforeImagePath, afterImagePath, diffImagePath }) => [beforeImagePath, afterImagePath, diffImagePath]),
    ...pins.flatMap(({ cropPath }) => (cropPath ? [cropPath] : [])),
  ].map((path) => basename(path));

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

const keptConversations = (storage: CanvasPluginStorage) => (storage.get(CONVERSATIONS_KEY) as KeptConversation[] | undefined) ?? [];

function readState(raw: unknown): PersistedState {
  if (!raw || typeof raw !== "object") return emptyState();
  const s = raw as Partial<PersistedState>;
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
      throttle: rawEm.throttle === "fast-3g" || rawEm.throttle === "slow-3g" || rawEm.throttle === "offline" ? rawEm.throttle : "online",
      reducedMotion: Boolean(rawEm.reducedMotion),
      extraHeaders: rawEm.extraHeaders && typeof rawEm.extraHeaders === "object" ? { ...rawEm.extraHeaders } : {},
      mocks: Array.isArray(rawEm.mocks) ? rawEm.mocks : [],
    },
    keepsSecrets: s.keepsSecrets !== false,
    flows: Array.isArray(s.flows) ? s.flows : [],
  };
}

function emptyState(): PersistedState {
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

const maskedBaselineKey = (key: string) =>
  key.startsWith("flow:") ? key : key.replace(/^(.*)(\|[^|]*\|[^|]*)$/s, (_, url: string, viewportAndTheme: string) => maskUrl(url) + viewportAndTheme);

function withoutSecretsShared(shared: SharedState): SharedState {
  const masked = maskAddresses(shared);
  return {
    ...masked,
    routes: masked.routes.filter(({ url }, index, routes) => routes.findIndex((route) => route.url === url) === index),
    baselines: Object.fromEntries(Object.entries(masked.baselines).map(([key, shot]) => [maskedBaselineKey(key), shot])),
  };
}

function withoutSecretsLive(live: LiveState): LiveState {
  const masked = maskAddresses(live);
  return {
    ...masked,
    emulation: { ...masked.emulation, extraHeaders: withoutSecretHeaders(live.emulation.extraHeaders) },
  };
}

function splitPersisted(state: PersistedState): { shared: SharedState; live: LiveState } {
  const { routes, watchTurns, baselines, profiles, keepsSecrets, flows, ...live } = state;
  return {
    shared: {
      routes,
      watchTurns,
      profiles,
      keepsSecrets,
      flows,
      baselines: Object.fromEntries(Object.entries(baselines).map(([k, shot]) => [k, stripShotData(shot)])),
    },
    live: {
      ...live,
      shots: live.shots.map(stripShotData),
      diffs: live.diffs.map(stripDiffData),
      pins: live.pins.map(stripPinData),
    },
  };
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
  openedIn: string | null;
  profile: string;
  url: string;
  close: () => Promise<void>;
}

/** Manages each conversation's live page, captures, visual diffs and turn watching, on the browser profiles, baselines and flows its workspace shares. */
export class StageController {
  private readonly pools = new Map<string, CdpBrowserPool>();
  private readonly sessions = new Map<string, LivePageSession>();
  private readonly visibleChromes = new Map<string, VisibleChromeHandle>();
  private readonly browser: StageBrowser;
  private readonly capturing = new Set<string>();
  private readonly lastErrors = new Map<string, string | null>();
  private readonly turnLocks = new Map<string, Promise<void>>();
  private readonly turnBaselines = new Map<string, Record<string, StageShot>>();
  /** Full workspace state (shared fields + no-conversation live state) while keepsSecrets is off. */
  private readonly unsavedWorkspace = new Map<string, PersistedState>();
  /** Full per-conversation live state while keepsSecrets is off, keyed by workspaceId::conversationId. */
  private readonly unsavedLive = new Map<string, LiveState>();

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
    const key = this.poolKey(workspaceId, profile);
    if (this.visibleChromes.has(key)) {
      throw new Error(
        `Visible Chrome is currently open on profile "${profile}". Close Chrome or click "Reconnect Stage" to resume headless control.`,
      );
    }
    let pool = this.pools.get(key);
    if (!pool) {
      pool = new CdpBrowserPool(this.profileDirFor(workspaceId, profile));
      this.pools.set(key, pool);
    }
    return pool;
  }

  private sessionKey({ workspaceId, conversationId }: StageScope, profileName: string): string {
    return `${this.poolKey(workspaceId, profileName)}::${conversationId ?? ""}`;
  }

  private sessionFor(scope: StageScope, profileName = "default"): LivePageSession {
    const profile = sanitizeProfileName(profileName);
    const key = this.sessionKey(scope, profile);
    let session = this.sessions.get(key);
    if (!session) {
      session = new LivePageSession(this.poolFor(scope.workspaceId, profile), this.cacheDirFor(scope.workspaceId), profile);
      this.sessions.set(key, session);
    }
    return session;
  }

  private activeSessionFor(scope: StageScope, overrideProfile?: string): LivePageSession | undefined {
    const profile = sanitizeProfileName(overrideProfile ?? this.readPersisted(scope).activeProfile);
    return this.sessions.get(this.sessionKey(scope, profile));
  }

  /** Stops the profile's Chrome, and with it the live pages of every conversation of the workspace that are open in it. */
  private async closeBrowserOf(workspaceId: string, profile: string): Promise<void> {
    const key = this.poolKey(workspaceId, profile);
    const open = [...this.sessions].filter(([sessionKey]) => sessionKey.startsWith(`${key}::`));
    for (const [sessionKey] of open) this.sessions.delete(sessionKey);
    const pool = this.pools.get(key);
    if (pool) this.pools.delete(key);
    for (const [, session] of open) {
      await session.close().catch(() => {});
    }
    if (pool) {
      await pool.close().catch(() => {});
    }
  }

  /** What names a page in the title of what Stage publishes of it. */
  titleLabelOf(scope: StageScope, url: string): string {
    const label = routeLabelOf(url);
    return this.readPersisted(scope).keepsSecrets ? label : maskUrl(label);
  }

  /** Copies referenced PNGs into a durable published/ folder so rolling workspace cache pruning never breaks canvas items. */
  preserveItemMedia(scope: StageScope, shown: StageCanvasItemData): StageCanvasItemData {
    const data = this.readPersisted(scope).keepsSecrets ? shown : maskAddresses(shown);
    const pubDir = this.publishedDirFor(scope.workspaceId);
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

  readPersisted(scope: StageScope): PersistedState {
    const { workspaceId, conversationId, storage } = scope;
    const workspace = readState(structuredClone(this.unsavedWorkspace.get(workspaceId)) ?? storage.get(WORKSPACE_STATE_KEY));
    if (conversationId === null) return workspace;
    const saved = structuredClone(this.unsavedLive.get(keyOf(scope))) ?? storage.get(conversationStateKey(conversationId));
    const { routes, watchTurns, baselines, profiles, keepsSecrets, flows } = workspace;
    const own = saved ? readState(saved) : { ...emptyState(), selectedViewports: workspace.selectedViewports, themeMode: workspace.themeMode, activeProfile: workspace.activeProfile };
    const activeProfile = profiles.includes(own.activeProfile) ? own.activeProfile : "default";
    return { ...own, activeProfile, routes, watchTurns, baselines, profiles, keepsSecrets, flows };
  }

  private writePersisted(scope: StageScope, state: PersistedState) {
    const { workspaceId, conversationId, storage } = scope;
    const prevWorkspaceRaw = structuredClone(this.unsavedWorkspace.get(workspaceId)) ?? storage.get(WORKSPACE_STATE_KEY);
    const prevWorkspace = readState(prevWorkspaceRaw);
    const wasKeepingSecrets = prevWorkspace.keepsSecrets;
    const { shared, live } = splitPersisted(state);
    const fullWorkspace: PersistedState =
      conversationId === null
        ? { ...live, ...shared }
        : {
            ...prevWorkspace,
            activeProfile: shared.profiles.includes(prevWorkspace.activeProfile) ? prevWorkspace.activeProfile : "default",
            ...shared,
          };

    if (shared.keepsSecrets) {
      this.unsavedWorkspace.delete(workspaceId);
      storage.set(WORKSPACE_STATE_KEY, fullWorkspace);
      if (conversationId !== null) {
        this.unsavedLive.delete(keyOf(scope));
        storage.set(conversationStateKey(conversationId), live);
        this.keepConversation(scope, { conversationId, images: imagesShownIn(live) });
      }
      if (!wasKeepingSecrets) {
        const prefix = `${workspaceId}::`;
        const keptIds = new Set(keptConversations(storage).map((k) => k.conversationId));
        for (const [entryKey, savedLive] of [...this.unsavedLive]) {
          if (!entryKey.startsWith(prefix)) continue;
          const otherId = entryKey.slice(prefix.length);
          this.unsavedLive.delete(entryKey);
          if (!otherId || otherId === conversationId || !keptIds.has(otherId)) continue;
          storage.set(conversationStateKey(otherId), savedLive);
        }
      }
    } else {
      this.unsavedWorkspace.set(workspaceId, structuredClone(fullWorkspace));
      const { shared: wsShared, live: wsLive } = splitPersisted(fullWorkspace);
      storage.set(WORKSPACE_STATE_KEY, { ...withoutSecretsLive(wsLive), ...withoutSecretsShared(wsShared) });
      if (conversationId !== null) {
        this.unsavedLive.set(keyOf(scope), structuredClone(live));
        storage.set(conversationStateKey(conversationId), withoutSecretsLive(live));
        this.keepConversation(scope, { conversationId, images: imagesShownIn(live) });
      }
      if (wasKeepingSecrets) {
        for (const kept of keptConversations(storage)) {
          if (kept.conversationId === conversationId) continue;
          const otherKey = keyOf({ workspaceId, conversationId: kept.conversationId });
          const rawOther = this.unsavedLive.get(otherKey) ?? storage.get(conversationStateKey(kept.conversationId));
          if (!rawOther || typeof rawOther !== "object") continue;
          const otherLive = splitPersisted(readState(rawOther)).live;
          this.unsavedLive.set(otherKey, structuredClone(otherLive));
          storage.set(conversationStateKey(kept.conversationId), withoutSecretsLive(otherLive));
        }
      }
    }
    this.pruneCache(scope);
  }

  /** Mirador tells no plugin of a deleted conversation, so only the states written last are kept. */
  private keepConversation({ workspaceId, storage }: StageScope, written: KeptConversation) {
    const others = keptConversations(storage).filter(({ conversationId }) => conversationId !== written.conversationId);
    const newestFirst = [written, ...others];
    storage.set(CONVERSATIONS_KEY, newestFirst.slice(0, MAX_CONVERSATION_STATES));
    newestFirst.slice(MAX_CONVERSATION_STATES).forEach(({ conversationId }) => {
      storage.set(conversationStateKey(conversationId), undefined);
      this.closePagesOf(workspaceId, conversationId);
    });
  }

  private closePagesOf(workspaceId: string, conversationId: string) {
    const key = keyOf({ workspaceId, conversationId });
    this.turnBaselines.delete(key);
    this.lastErrors.delete(key);
    this.unsavedLive.delete(key);
    [...this.sessions]
      .filter(([sessionKey]) => sessionKey.startsWith(`${workspaceId}::`) && sessionKey.endsWith(`::${conversationId}`))
      .forEach(([sessionKey, session]) => {
        this.sessions.delete(sessionKey);
        void session.close().catch(() => {});
      });
  }

  listFlows(scope: StageScope, workspaceFolder?: string): { flows: StageFlow[]; hasSuiteConfig: boolean } {
    const state = this.readPersisted(scope);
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

  tabState(scope: StageScope, workspaceName: string, workspaceFolder?: string): StageTabState {
    const state = this.readPersisted(scope);
    const live = this.sessions.get(this.sessionKey(scope, state.activeProfile))?.info ?? null;
    const visible = this.visibleChromes.get(this.poolKey(scope.workspaceId, state.activeProfile));
    const visibleChrome: VisibleChromeStatus | null = visible
      ? { open: true, profile: visible.profile, url: visible.url }
      : null;
    const { flows, hasSuiteConfig } = this.listFlows(scope, workspaceFolder);

    return {
      workspaceName,
      browser: discoverBrowser(),
      url: live?.active && live.url ? live.url : state.url,
      routes: state.routes,
      selectedViewports: state.selectedViewports,
      themeMode: state.themeMode,
      watchTurns: state.watchTurns,
      capturing: this.capturing.has(keyOf(scope)),
      lastError: this.lastErrors.get(keyOf(scope)) ?? null,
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
    scope: StageScope,
    patch: Partial<Pick<PersistedState, "url" | "selectedViewports" | "themeMode" | "watchTurns" | "keepsSecrets">>,
  ): PersistedState {
    const state = this.readPersisted(scope);
    if (patch.url !== undefined) state.url = patch.url;
    if (patch.selectedViewports !== undefined && patch.selectedViewports.length > 0) state.selectedViewports = patch.selectedViewports;
    if (patch.themeMode !== undefined) state.themeMode = patch.themeMode;
    if (patch.watchTurns !== undefined) state.watchTurns = patch.watchTurns;
    if (patch.keepsSecrets !== undefined) state.keepsSecrets = patch.keepsSecrets;
    this.writePersisted(scope, state);
    return state;
  }

  async setEmulation(scope: StageScope, patch: Partial<EmulationConfig>): Promise<EmulationConfig> {
    const state = this.readPersisted(scope);
    const next: EmulationConfig = {
      throttle: patch.throttle ?? state.emulation.throttle,
      reducedMotion: patch.reducedMotion !== undefined ? patch.reducedMotion : state.emulation.reducedMotion,
      extraHeaders: patch.extraHeaders !== undefined ? { ...patch.extraHeaders } : state.emulation.extraHeaders,
      mocks: patch.mocks !== undefined ? patch.mocks : state.emulation.mocks,
    };
    state.emulation = next;
    this.writePersisted(scope, state);

    const session = this.activeSessionFor(scope);
    if (session?.isOpen) {
      const updated = await session.setEmulation(next);
      if (updated) this.commitLiveResult(scope, updated);
    }
    return next;
  }

  async addMockRule(scope: StageScope, rule: Omit<MockRouteRule, "id"> & { id?: string }): Promise<MockRouteRule> {
    const state = this.readPersisted(scope);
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
    await this.setEmulation(scope, { mocks });
    return created;
  }

  async removeMockRule(scope: StageScope, mockId: string): Promise<void> {
    const state = this.readPersisted(scope);
    const mocks = state.emulation.mocks.filter((m) => m.id !== mockId);
    await this.setEmulation(scope, { mocks });
  }

  async toggleMockRule(scope: StageScope, mockId: string): Promise<void> {
    const state = this.readPersisted(scope);
    const mocks = state.emulation.mocks.map((m) => (m.id === mockId ? { ...m, enabled: m.enabled === false } : m));
    await this.setEmulation(scope, { mocks });
  }

  async switchProfile(scope: StageScope, rawName: string): Promise<{ profile: string; profiles: string[] }> {
    const profile = sanitizeProfileName(rawName);
    const state = this.readPersisted(scope);
    state.activeProfile = profile;
    if (!state.profiles.includes(profile)) state.profiles = [...state.profiles, profile];
    this.writePersisted(scope, state);
    return { profile, profiles: state.profiles };
  }

  async deleteProfile(scope: StageScope, rawName: string): Promise<void> {
    const profile = sanitizeProfileName(rawName);
    if (profile === "default") throw new Error('The "default" profile cannot be deleted; use Clear session instead.');
    const key = this.poolKey(scope.workspaceId, profile);
    const visible = this.visibleChromes.get(key);
    if (visible) {
      this.visibleChromes.delete(key);
      await visible.close().catch(() => {});
    }
    await this.closeBrowserOf(scope.workspaceId, profile);
    const dir = this.profileDirFor(scope.workspaceId, profile);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort profile folder cleanup.
    }
    const state = this.readPersisted(scope);
    state.profiles = state.profiles.filter((p) => p !== profile);
    if (state.activeProfile === profile) state.activeProfile = "default";
    this.writePersisted(scope, state);
  }

  async openVisibleChromeForLogin(
    scope: StageScope,
    rawUrl?: string,
    onExited?: () => void,
  ): Promise<VisibleChromeStatus> {
    const { workspaceId, conversationId } = scope;
    const state = this.readPersisted(scope);
    const profile = state.activeProfile;
    const key = this.poolKey(workspaceId, profile);
    const existing = this.visibleChromes.get(key);
    if (existing) {
      return { open: true, profile: existing.profile, url: existing.url };
    }

    const url = rawUrl?.trim() ? normalizeUrl(rawUrl) : state.url ? normalizeUrl(state.url) : "about:blank";
    let cancelled = false;
    const placeholder: VisibleChromeHandle = {
      openedIn: conversationId,
      profile,
      url,
      close: async () => {
        cancelled = true;
      },
    };
    this.visibleChromes.set(key, placeholder);
    try {
      // The headless Chromium has to stop first: it holds the profile folder's SingletonLock.
      await this.closeBrowserOf(workspaceId, profile);
      if (cancelled || this.visibleChromes.get(key) !== placeholder) {
        return { open: false, profile, url };
      }
      const profileDir = this.profileDirFor(workspaceId, profile);
      const launched = launchVisibleChrome(profileDir, url);
      const handle: VisibleChromeHandle = { openedIn: conversationId, profile, url, close: launched.close };
      this.visibleChromes.set(key, handle);

      void launched.proc.exited.then(() => {
        if (this.visibleChromes.get(key) === handle) {
          this.visibleChromes.delete(key);
          onExited?.();
        }
      });

      return { open: true, profile, url };
    } catch (error) {
      if (this.visibleChromes.get(key) === placeholder) this.visibleChromes.delete(key);
      throw error;
    }
  }

  async reconnectFromVisibleChrome(scope: StageScope): Promise<LiveSnapResult | null> {
    const key = this.poolKey(scope.workspaceId, this.readPersisted(scope).activeProfile);
    const handle = this.visibleChromes.get(key);
    if (handle) {
      this.visibleChromes.delete(key);
      await handle.close().catch(() => {});
    }
    const loginUrl = handle?.openedIn === scope.conversationId && handle.url !== "about:blank" ? handle.url : "";
    const targetUrl = loginUrl || this.readPersisted(scope).url;
    if (!targetUrl) return null;
    const res = await this.liveOpen(scope, targetUrl);
    return res;
  }

  addRoute(scope: StageScope, rawUrl: string, label?: string): StageRoute {
    const url = normalizeUrl(rawUrl);
    const state = this.readPersisted(scope);
    state.routes = withFullAddress(state.routes, url);
    const existing = state.routes.find((r) => r.url === url);
    if (existing) {
      if (label?.trim()) existing.label = label.trim();
      state.url = url;
      this.writePersisted(scope, state);
      return existing;
    }
    const route: StageRoute = {
      id: `route-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      url,
      label: label?.trim() || routeLabelOf(url),
    };
    state.routes = [route, ...state.routes].slice(0, MAX_ROUTES);
    state.url = url;
    this.writePersisted(scope, state);
    return route;
  }

  removeRoute(scope: StageScope, routeId: string) {
    const state = this.readPersisted(scope);
    state.routes = state.routes.filter((r) => r.id !== routeId);
    this.writePersisted(scope, state);
  }

  saveFlow(
    scope: StageScope,
    flow: { id?: string; name: string; url?: string; steps: ActStep[]; viewports?: string[]; theme?: ThemeMode },
  ): StageFlow {
    const name = flow.name.trim();
    if (!name) throw new Error("Flow name cannot be empty.");
    const state = this.readPersisted(scope);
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
    this.writePersisted(scope, state);
    return entry;
  }

  removeFlow(scope: StageScope, flowId: string) {
    const state = this.readPersisted(scope);
    state.flows = state.flows.filter((f) => f.id !== flowId);
    this.writePersisted(scope, state);
  }

  /** Applies a live interaction result back into workspace state (replacing/prepending the live shot and recomputing diffs). */
  private commitLiveResult(
    scope: StageScope,
    result: LiveSnapResult,
    options: { saveAsBaseline?: boolean; flowId?: string; openedUrl?: string } = {},
  ): { shot: StageShot; live: LiveSessionInfo; diffs: ShotDiff[] } {
    const next = this.readPersisted(scope);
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
      next.diffs = this.computeDiffs(scope.workspaceId, next.shots, next.baselines, options.flowId);
    }
    this.writePersisted(scope, next);
    return { shot: result.shot, live: result.live, diffs: next.diffs.map(hydrateDiff) };
  }

  private async runLiveAction(
    scope: StageScope,
    fn: (session: LivePageSession, state: PersistedState) => Promise<LiveSnapResult>,
    options: { saveAsBaseline?: boolean; profile?: string; flowId?: string; openedUrl?: string } = {},
  ) {
    this.capturing.add(keyOf(scope));
    this.lastErrors.set(keyOf(scope), null);
    try {
      const state = this.readPersisted(scope);
      const profile = sanitizeProfileName(options.profile ?? state.activeProfile);
      const session = this.sessionFor(scope, profile);
      const result = await fn(session, state);
      const committed = this.commitLiveResult(scope, result, options);
      return { ...committed, stepLog: result.stepLog };
    } catch (error) {
      this.lastErrors.set(keyOf(scope), error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.capturing.delete(keyOf(scope));
    }
  }

  async liveOpen(scope: StageScope, rawUrl?: string, viewportId?: string, theme?: ThemeScheme) {
    const openedUrl = rawUrl?.trim() || undefined;
    return this.runLiveAction(scope,
      async (session, state) => {
        const vp = parseViewport(viewportId ?? state.selectedViewports[0] ?? "desktop");
        const th: ThemeScheme = theme ?? (state.themeMode === "dark" ? "dark" : "light");
        return session.openUrl(openedUrl ?? state.url, vp, th, { durable: false, emulation: state.emulation });
      },
      { openedUrl },
    );
  }

  async liveClick(
    scope: StageScope,
    x: number,
    y: number,
    options?: { button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: string[] },
  ) {
    return this.runLiveAction(scope, (session) => session.clickAt(x, y, options));
  }

  async liveDrag(scope: StageScope, fromX: number, fromY: number, toX: number, toY: number) {
    return this.runLiveAction(scope, (session) => session.dragBetween(fromX, fromY, toX, toY));
  }

  async liveHover(scope: StageScope, x: number, y: number) {
    return this.runLiveAction(scope, (session) => session.hoverAt(x, y));
  }

  async liveMovePointerSilent(scope: StageScope, x: number, y: number): Promise<void> {
    const session = this.activeSessionFor(scope);
    if (session?.isOpen) await session.movePointerSilent(x, y);
  }

  async liveType(scope: StageScope, text: string) {
    return this.runLiveAction(scope, (session) => session.typeText(text));
  }

  async livePress(scope: StageScope, key: string, modifiers?: string[]) {
    return this.runLiveAction(scope, (session) => session.pressKey(key, modifiers));
  }

  async liveScroll(scope: StageScope, deltaX: number, deltaY: number, x?: number, y?: number) {
    return this.runLiveAction(scope, (session) => session.scrollBy(deltaX, deltaY, x, y));
  }

  async liveBack(scope: StageScope) {
    return this.runLiveAction(scope, (session) => session.goBack());
  }

  async liveForward(scope: StageScope) {
    return this.runLiveAction(scope, (session) => session.goForward());
  }

  async liveReload(scope: StageScope) {
    return this.runLiveAction(scope, (session) => session.reload());
  }

  async liveConfigure(scope: StageScope, viewportId?: string, theme?: ThemeScheme) {
    return this.runLiveAction(scope, (session) =>
      session.configure(viewportId ? parseViewport(viewportId) : undefined, theme),
    );
  }

  async liveNewTab(scope: StageScope, url?: string) {
    return this.runLiveAction(scope, (session) => session.newTab(url), { openedUrl: url?.trim() || undefined });
  }

  async liveSwitchTab(scope: StageScope, selector: { targetId?: string; index?: number; urlContains?: string }) {
    return this.runLiveAction(scope, (session) => session.switchTab(selector));
  }

  async liveCloseTab(scope: StageScope, targetId?: string) {
    const session = this.activeSessionFor(scope);
    if (!session) return { ok: true };
    const res = await session.closeTab(targetId);
    if (res) {
      const committed = this.commitLiveResult(scope, res);
      return { shotId: committed.shot.id, url: committed.shot.url };
    }
    return { ok: true };
  }

  async pollLiveFrame(scope: StageScope, sinceSeq: number): Promise<LiveFramePollResult> {
    const session = this.activeSessionFor(scope);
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

  async stopLiveScreencast(scope: StageScope): Promise<void> {
    const session = this.activeSessionFor(scope);
    if (session) await session.stopScreencast();
  }

  async hoverInspect(scope: StageScope, x: number, y: number): Promise<HoverInspection | null> {
    const session = this.activeSessionFor(scope);
    if (!session?.isOpen) return null;
    return session.hoverInspect(x, y);
  }

  async liveClearSession(scope: StageScope) {
    const state = this.readPersisted(scope);
    const session = this.activeSessionFor(scope);
    if (session) {
      await session.clearSession();
    } else {
      const pool = this.pools.get(this.poolKey(scope.workspaceId, state.activeProfile));
      if (pool) {
        const page = await pool.openPage({ persistent: true });
        try {
          await page.send("Network.enable").catch(() => {});
          await page.send("Network.clearBrowserCookies").catch(() => {});
          if (state.url && state.url.startsWith("http")) {
            try {
              const origin = new URL(state.url).origin;
              await page.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" }).catch(() => {});
            } catch {
              // Ignore malformed URL.
            }
          }
          await page.send("Network.clearBrowserCache", {}, 1500).catch(() => {});
        } finally {
          await page.close().catch(() => {});
        }
      }
    }
    state.shots = [];
    state.diffs = [];
    state.pins = [];
    this.writePersisted(scope, state);
  }

  async act(scope: StageScope, req: ActRequest) {
    return this.runLiveAction(scope,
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

  async capture(scope: StageScope, req: CaptureRequest = {}): Promise<{ shots: StageShot[]; diffs: ShotDiff[] }> {
    const state = this.readPersisted(scope);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    if (req.useLiveSession && this.sessions.get(this.sessionKey(scope, profile))?.isOpen) {
      const res = await this.runLiveAction(scope,
        (session) => session.snapshotCurrent({ fullPage: req.fullPage, durable: true }),
        { saveAsBaseline: req.saveAsBaseline, profile },
      );
      return { shots: [res.shot], diffs: res.diffs };
    }

    const url = normalizeUrl(req.url ?? state.url);
    const viewportSpecs = (req.viewports && req.viewports.length > 0 ? req.viewports : state.selectedViewports).map(parseViewport);
    const themeMode = req.themeMode ?? state.themeMode;
    const themes = themesOf(themeMode);

    this.capturing.add(keyOf(scope));
    this.lastErrors.set(keyOf(scope), null);

    try {
      const cacheDir = this.cacheDirFor(scope.workspaceId);
      const pool = this.poolFor(scope.workspaceId, profile);
      const shots: StageShot[] = [];

      // First viewport/theme opens in the live persistent session (respecting fullPage!) so Interact mode stays warm immediately.
      const firstVp = viewportSpecs[0]!;
      const firstTheme = themes[0]!;
      const session = this.sessionFor(scope, profile);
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

      const next = this.readPersisted(scope);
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
        next.diffs = this.computeDiffs(scope.workspaceId, shots, next.baselines);
      }
      this.writePersisted(scope, next);
      return { shots, diffs: next.diffs.map(hydrateDiff) };
    } catch (error) {
      this.lastErrors.set(keyOf(scope), error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.capturing.delete(keyOf(scope));
    }
  }

  async compare(scope: StageScope, req: CompareRequest = {}): Promise<{ shots: StageShot[]; diffs: ShotDiff[]; baselineUrl: string }> {
    const state = this.readPersisted(scope);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const url = normalizeUrl(req.url ?? state.url);
    const viewportSpecs = (req.viewports && req.viewports.length > 0 ? req.viewports : state.selectedViewports).map(parseViewport);
    const themeMode = req.themeMode ?? state.themeMode;
    const themes = themesOf(themeMode);

    this.capturing.add(keyOf(scope));
    this.lastErrors.set(keyOf(scope), null);

    try {
      const cacheDir = this.cacheDirFor(scope.workspaceId);
      const pool = this.poolFor(scope.workspaceId, profile);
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

      const diffs = this.computeDiffs(scope.workspaceId, shots, baselines);
      if (diffs.length === 0) {
        throw new Error(
          `No saved baseline found for ${url}. Call stage_snap with saveAsBaseline: true first, pass baselineUrl, or click "Set baseline" in the Stage tab.`,
        );
      }

      const next = this.readPersisted(scope);
      next.url = url;
      next.shots = shots;
      next.diffs = diffs;
      this.writePersisted(scope, next);
      return { shots, diffs: diffs.map(hydrateDiff), baselineUrl };
    } catch (error) {
      this.lastErrors.set(keyOf(scope), error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.capturing.delete(keyOf(scope));
    }
  }

  async evalInWorkspace(scope: StageScope, req: EvalRequest): Promise<{ value: unknown; url: string }> {
    const state = this.readPersisted(scope);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const session = this.sessions.get(this.sessionKey(scope, profile));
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
      pool: this.poolFor(scope.workspaceId, profile),
    });
    return { value, url };
  }

  async ariaTreeInWorkspace(
    scope: StageScope,
    req: AriaTreeRequest = {},
  ): Promise<{ url: string; title: string; nodes: AriaTreeNode[] }> {
    const state = this.readPersisted(scope);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const session = this.sessions.get(this.sessionKey(scope, profile));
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
      pool: this.poolFor(scope.workspaceId, profile),
    });
  }

  async queryLogs(
    scope: StageScope,
    query: LogsQuery = {},
  ): Promise<{ url: string; consoleLogs: ConsoleEntry[]; networkEntries: NetworkEntry[] }> {
    const state = this.readPersisted(scope);
    const session = this.activeSessionFor(scope);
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

  async getNetworkResponseBody(scope: StageScope, requestId: string): Promise<string | undefined> {
    const session = this.activeSessionFor(scope);
    if (session?.isOpen) {
      const liveBody = await session.getResponseBody(requestId);
      if (liveBody !== undefined) return liveBody;
    }
    const state = this.readPersisted(scope);
    for (const shot of state.shots) {
      const found = shot.networkEntries?.find((n) => n.id === requestId);
      if (found?.responseBody !== undefined) return found.responseBody;
    }
    return undefined;
  }

  async getStorage(scope: StageScope): Promise<StorageSnapshot | null> {
    const session = this.activeSessionFor(scope);
    if (!session?.isOpen) return null;
    return session.getStorageSnapshot();
  }

  clearDiagnostics(scope: StageScope) {
    const session = this.activeSessionFor(scope);
    session?.clearDiagnostics();
  }

  async runFlow(
    scope: StageScope,
    workspaceFolder: string | undefined,
    flowId: string,
    options: { saveAsBaseline?: boolean } = {},
  ): Promise<StageSuiteResult> {
    const { flows } = this.listFlows(scope, workspaceFolder);
    const flow = flows.find((f) => f.id === flowId || f.name === flowId);
    if (!flow) throw new Error(`Flow "${flowId}" not found.`);
    const [result] = await this.runSuite(scope, workspaceFolder, {
      flowIds: [flow.id],
      saveAsBaseline: options.saveAsBaseline,
    });
    return result!;
  }

  async runSuite(
    scope: StageScope,
    workspaceFolder: string | undefined,
    options: { flowIds?: string[]; saveAsBaseline?: boolean } = {},
  ): Promise<StageSuiteResult[]> {
    const cfg = loadStageSuiteConfig(workspaceFolder);
    const state = this.readPersisted(scope);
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
          const cap = await this.capture(scope, {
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
              const res = await this.runLiveAction(scope,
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

  setBaselineFromCurrent(scope: StageScope): number {
    const state = this.readPersisted(scope);
    if (state.shots.length === 0) throw new Error("Snap a URL first before setting a baseline.");
    const cacheDir = this.cacheDirFor(scope.workspaceId);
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
    this.writePersisted(scope, state);
    return state.shots.length;
  }

  clearBaselines(scope: StageScope) {
    const state = this.readPersisted(scope);
    state.baselines = {};
    state.diffs = [];
    this.writePersisted(scope, state);
  }

  async inspectStandalone(scope: StageScope, req: InspectRequest) {
    const target = req.selector
      ? ({ kind: "selector", selector: req.selector } as const)
      : req.box
        ? ({ kind: "box", box: req.box } as const)
        : req.point
          ? ({ kind: "point", x: req.point.x, y: req.point.y } as const)
          : (() => {
              throw new Error("Provide a CSS selector, point { x, y }, or box { x, y, width, height } to inspect.");
            })();

    const state = this.readPersisted(scope);
    const profile = sanitizeProfileName(req.profile ?? state.activeProfile);
    const session = this.sessions.get(this.sessionKey(scope, profile));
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
      cacheDir: this.cacheDirFor(scope.workspaceId),
      persistent: true,
      emulation: state.emulation,
      pool: this.poolFor(scope.workspaceId, profile),
    });
  }

  async createPinForShot(
    scope: StageScope,
    shot: StageShot,
    existingPins: StagePin[],
    target: { mode: "point"; x: number; y: number } | { mode: "box"; box: Rect },
    note = "",
  ): Promise<StagePin> {
    const existingPngBytes = existsSync(shot.imagePath) ? new Uint8Array(readFileSync(shot.imagePath)) : undefined;
    const inspectTarget = target.mode === "point" ? ({ kind: "point", x: target.x, y: target.y } as const) : ({ kind: "box", box: target.box } as const);

    const state = this.readPersisted(scope);
    const profile = state.activeProfile;
    const session = this.sessions.get(this.sessionKey(scope, profile));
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
          cacheDir: this.cacheDirFor(scope.workspaceId),
          existingPngBytes,
          persistent: true,
          emulation: state.emulation,
          pool: this.poolFor(scope.workspaceId, profile),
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
    scope: StageScope,
    shotId: string,
    target: { mode: "point"; x: number; y: number } | { mode: "box"; box: Rect },
    note = "",
  ): Promise<StagePin> {
    const state = this.readPersisted(scope);
    const shot = state.shots.find((s) => s.id === shotId);
    if (!shot) throw new Error("Shot not found; snap the page again first.");
    const pin = await this.createPinForShot(scope, shot, state.pins, target, note);
    const next = this.readPersisted(scope);
    this.writePersisted(scope, { ...next, pins: [...next.pins, pin] });
    return pin;
  }

  updatePinNote(scope: StageScope, pinId: string, note: string) {
    const state = this.readPersisted(scope);
    state.pins = state.pins.map((p) => (p.id === pinId ? { ...p, note } : p));
    this.writePersisted(scope, state);
  }

  removePin(scope: StageScope, pinId: string) {
    const state = this.readPersisted(scope);
    state.pins = state.pins.filter((p) => p.id !== pinId).map((p, idx) => ({ ...p, index: idx + 1 }));
    this.writePersisted(scope, state);
  }

  clearPins(scope: StageScope) {
    const state = this.readPersisted(scope);
    state.pins = [];
    this.writePersisted(scope, state);
  }

  formatWorkspacePins(scope: StageScope, pinIds?: string[], extraNote?: string): string {
    const state = this.readPersisted(scope);
    const selected = pinIds && pinIds.length > 0 ? state.pins.filter((p) => pinIds.includes(p.id)) : state.pins;
    return formatPinsPrompt(selected, extraNote);
  }

  /** Captures the conversation's own page as its turn starts and diffs it once the turn finished, when Watch turns is on and it has a page. */
  async handleTurnActivity(kind: "turn-started" | "turn-ended", scope: StageScope, ended: string | undefined, changed: () => void): Promise<void> {
    const key = keyOf(scope);
    if (kind === "turn-ended" && ended !== "finished") {
      if (!this.turnLocks.has(key) && !this.turnBaselines.has(key)) return;
      const clear = (this.turnLocks.get(key) ?? Promise.resolve()).then(() => {
        this.turnBaselines.delete(key);
      });
      this.turnLocks.set(key, clear);
      await clear;
      if (this.turnLocks.get(key) === clear) this.turnLocks.delete(key);
      return;
    }
    const run = (this.turnLocks.get(key) ?? Promise.resolve())
      .then(async () => {
        const fresh = this.readPersisted(scope);
        if (!fresh.watchTurns || !fresh.url) return;
        const liveSession = this.sessions.get(this.sessionKey(scope, fresh.activeProfile));

        // If the user has a live SPA session open, capture/diff THAT exact live page (keeping modals, auth, route)!
        if (liveSession?.isOpen) {
          if (kind === "turn-started") {
            const snap = await liveSession.snapshotCurrent({ durable: true });
            this.turnBaselines.set(key, {
              [baselineKey(snap.shot.url, snap.shot.viewport.id, snap.shot.theme)]: snap.shot,
            });
            return;
          }
          const beforeMap = this.turnBaselines.get(key) ?? fresh.baselines;
          const afterSnap = await liveSession.snapshotCurrent({ durable: true });
          const diffs = this.computeDiffs(scope.workspaceId, [afterSnap.shot], beforeMap);
          this.turnBaselines.delete(key);
          const updated = this.readPersisted(scope);
          const others = updated.shots.filter(
            (s) => !(s.viewport.id === afterSnap.shot.viewport.id && s.theme === afterSnap.shot.theme),
          );
          updated.shots = [afterSnap.shot, ...others];
          updated.diffs = diffs;
          updated.lastTurnAutoDiffAt = Date.now();
          this.writePersisted(scope, updated);
          changed();
          return;
        }

        const url = normalizeUrl(fresh.url);
        const viewports = fresh.selectedViewports.map(parseViewport);
        const themes = themesOf(fresh.themeMode);
        const cacheDir = this.cacheDirFor(scope.workspaceId);
        const pool = this.poolFor(scope.workspaceId, fresh.activeProfile);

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
          this.turnBaselines.set(key, map);
          return;
        }

        const beforeMap = this.turnBaselines.get(key) ?? fresh.baselines;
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
        const diffs = this.computeDiffs(scope.workspaceId, afterShots, beforeMap);
        this.turnBaselines.delete(key);
        const updated = this.readPersisted(scope);
        updated.shots = afterShots;
        updated.diffs = diffs;
        updated.lastTurnAutoDiffAt = Date.now();
        this.writePersisted(scope, updated);
        changed();
      })
      .catch((error) => {
        this.lastErrors.set(key, error instanceof Error ? error.message : String(error));
        changed();
      });
    this.turnLocks.set(key, run);
    await run;
    if (this.turnLocks.get(key) === run) this.turnLocks.delete(key);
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

  private pruneCache({ workspaceId, storage }: StageScope) {
    const dir = this.cacheDirFor(workspaceId);
    const workspace = readState(storage.get(WORKSPACE_STATE_KEY));
    const turnShots = [...this.turnBaselines].filter(([key]) => key.startsWith(`${workspaceId}::`)).flatMap(([, shots]) => Object.values(shots));
    const keep = new Set([
      ...imagesShownIn(workspace),
      ...keptConversations(storage).flatMap(({ images }) => images),
      ...[...Object.values(workspace.baselines), ...turnShots].map(({ imagePath }) => basename(imagePath)),
    ]);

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
