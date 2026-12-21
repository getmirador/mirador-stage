import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CdpBrowserPool, ManagedPage, TargetInfo } from "./cdp.ts";
import {
  applyPageEmulation,
  attachDiagnostics,
  attachFetchMocking,
  dispatchKeyChord,
  dispatchMouseClick,
  dispatchMouseDrag,
  type DiagnosticsCollector,
} from "./cdp-helpers.ts";
import {
  buildAriaTreeExpression,
  buildHoverInspectExpression,
  buildInspectExpression,
  buildPageAuditExpression,
  isAriaTreeNodes,
  isElementInspection,
  isHoverInspection,
  isPageAuditResult,
  type InspectTarget,
} from "./inspect.ts";
import {
  defaultEmulationConfig,
  normalizeUrl,
  parseViewport,
  type ActStep,
  type AriaTreeNode,
  type ConsoleEntry,
  type CookieSummary,
  type ElementInspection,
  type EmulationConfig,
  type HoverInspection,
  type LiveSessionInfo,
  type LiveTabInfo,
  type NetworkEntry,
  type Rect,
  type StageShot,
  type StorageSnapshot,
  type ThemeScheme,
  type ViewportSpec,
} from "./model.ts";
import { cropImage, decodePng, encodePng, pngToDataUrl } from "./png.ts";

const NAV_TIMEOUT_MS = 20_000;
const INTERACT_SETTLE_MS = 160;
const SESSION_IDLE_MS = 10 * 60 * 1000;
const CACHE_CLEAR_TIMEOUT_MS = 2_000;
const SCREENCAST_HEARTBEAT_MS = 4_500;

export interface LiveSnapResult {
  shot: StageShot;
  live: LiveSessionInfo;
  stepLog: string[];
}

export interface LiveInspectResult {
  inspection: ElementInspection | null;
  box: Rect;
  cropPath: string | null;
  cropDataUrl: string | null;
}

export interface LiveFramePollResult {
  active: boolean;
  changed: boolean;
  seq: number;
  frameDataUrl?: string;
  live: LiveSessionInfo | null;
  consoleCount: number;
  errorCount: number;
  networkCount: number;
  failedNetworkCount: number;
}

/** Chrome answers nothing for a page behind another in its window, where a popup puts the page that opened it. */
const bringToFront = (page: ManagedPage): Promise<unknown> => page.send("Page.bringToFront").catch(() => {});

/**
 * Stateful, persistent CDP browser session for one conversation + auth profile, in the Chrome its workspace shares:
 * keeps cookies, localStorage, open modals, scroll position, navigation history,
 * multi-tab popups, full DevTools logs, emulation/mocking rules, and live screencast frames.
 */
export class LivePageSession {
  private page: ManagedPage | null = null;
  private diag: DiagnosticsCollector | null = null;
  private offMock: (() => void) | null = null;
  private offScreencast: (() => void) | null = null;
  private offNav: (() => void)[] = [];
  private offTargetEvents: (() => void)[] = [];

  private viewport: ViewportSpec = parseViewport("desktop");
  private theme: ThemeScheme = "light";
  private emulation: EmulationConfig = defaultEmulationConfig();
  private url = "";
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPngBytes: Uint8Array | null = null;
  private lastLiveInfo: LiveSessionInfo | null = null;
  private knownTabs = new Map<string, { url: string; title: string }>();
  /** Every page this session opened, and those they opened, closed ones too: a page still names its closed opener. */
  private readonly ownTargets = new Set<string>();

  // Screencast streaming state (memory-only, zero disk churn)
  private streaming = false;
  private startingScreencast = false;
  private screencastStopTimer: ReturnType<typeof setTimeout> | null = null;
  private frameSeq = 0;
  private latestFrameDataUrl: string | null = null;

  constructor(
    private readonly pool: CdpBrowserPool,
    private readonly cacheDir: string,
    readonly profileName = "default",
  ) {}

  get info(): LiveSessionInfo | null {
    return this.lastLiveInfo;
  }

  get isOpen(): boolean {
    return this.page !== null;
  }

  get consoleLogs(): ConsoleEntry[] {
    return this.diag ? [...this.diag.consoleLogs] : [];
  }

  get networkEntries(): NetworkEntry[] {
    return this.diag ? [...this.diag.networkEntries] : [];
  }

  async getResponseBody(requestId: string): Promise<string | undefined> {
    if (!this.diag) return undefined;
    return this.diag.getResponseBody(requestId);
  }

  clearDiagnostics(): void {
    this.diag?.clear();
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(async () => {
      this.resetIdleTimer();
      return fn();
    });
    this.queue = next;
    return next;
  }

  private resetIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, SESSION_IDLE_MS);
    this.idleTimer.unref?.();
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    await this.stopScreencast();
    this.detachPageListeners();
    for (const off of this.offTargetEvents) off();
    this.offTargetEvents = [];

    this.lastPngBytes = null;
    this.latestFrameDataUrl = null;
    if (this.lastLiveInfo) this.lastLiveInfo = { ...this.lastLiveInfo, active: false, streaming: false };
    await this.closeOwnTabs();
  }

  /** The Chrome stays open for the workspace's other conversations, so what this session leaves behind would stay in it. */
  private async closeOwnTabs(): Promise<void> {
    const page = this.page;
    const others = [...this.knownTabs.keys()].filter((targetId) => targetId !== page?.targetId);
    this.page = null;
    this.knownTabs.clear();
    this.ownTargets.clear();
    if (page) {
      await page.close().catch(() => {});
      await this.pool.closeTarget(page.targetId);
    }
    await Promise.all(others.map((targetId) => this.pool.closeTarget(targetId)));
  }

  async clearSession(): Promise<void> {
    return this.runSerialized(async () => {
      await this.stopScreencast();
      const page = this.page;
      if (page) {
        await page.send("Network.clearBrowserCookies").catch(() => {});
        if (this.url && this.url.startsWith("http")) {
          try {
            const origin = new URL(this.url).origin;
            await page.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" }).catch(() => {});
          } catch {
            // Ignore malformed URL.
          }
        }
        // Chrome often never answers this on a persistent on-disk profile, which the live session always uses.
        await page.send("Network.clearBrowserCache", {}, CACHE_CLEAR_TIMEOUT_MS).catch(() => {});
        this.detachPageListeners();
      }
      for (const off of this.offTargetEvents) off();
      this.offTargetEvents = [];
      await this.closeOwnTabs();
      this.lastPngBytes = null;
      this.latestFrameDataUrl = null;
      this.lastLiveInfo = null;
    });
  }

  async setEmulation(config: EmulationConfig): Promise<LiveSnapResult | null> {
    this.emulation = {
      throttle: config.throttle,
      reducedMotion: config.reducedMotion,
      extraHeaders: { ...config.extraHeaders },
      mocks: config.mocks.map((m) => ({ ...m })),
    };
    if (!this.page) return null;
    return this.runSerialized(async () => {
      if (!this.page) return null;
      await applyPageEmulation(this.page, this.viewport, this.theme, this.emulation);
      await waitPaintSettle(this.page, 80);
      return this.snapshotOn(this.page, ["Updated emulation"], { durable: false });
    });
  }

  async openUrl(
    rawUrl: string,
    viewport?: ViewportSpec,
    theme?: ThemeScheme,
    options: { fullPage?: boolean; durable?: boolean; emulation?: EmulationConfig } = {},
  ): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const url = normalizeUrl(rawUrl);
      if (viewport) this.viewport = viewport;
      if (theme) this.theme = theme;
      if (options.emulation) this.emulation = options.emulation;
      const page = await this.ensurePage();
      await applyPageEmulation(page, this.viewport, this.theme, this.emulation);
      await this.navigateOn(page, url);
      return this.snapshotOn(page, [`Opened ${url}`], { fullPage: options.fullPage, durable: options.durable ?? false });
    });
  }

  async configure(viewport?: ViewportSpec, theme?: ThemeScheme): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      if (viewport) this.viewport = viewport;
      if (theme) this.theme = theme;
      const page = await this.ensurePage();
      await applyPageEmulation(page, this.viewport, this.theme, this.emulation);
      if (this.streaming) {
        await this.restartScreencastParams(page);
      }
      if (!this.url) throw new Error("Open a URL first.");
      await waitPaintSettle(page, 120);
      return this.snapshotOn(page, [`Set ${this.viewport.label} · ${this.theme}`], { durable: false });
    });
  }

  async clickAt(
    x: number,
    y: number,
    options: { button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: string[] } = {},
  ): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await dispatchMouseClick(page, x, y, options);
      await waitPaintSettle(page, INTERACT_SETTLE_MS);
      const label =
        options.button === "right"
          ? "Right-clicked"
          : (options.clickCount ?? 1) >= 2
            ? "Double-clicked"
            : "Clicked";
      return this.snapshotOn(page, [`${label} (${Math.round(x)}, ${Math.round(y)})`], { durable: false });
    });
  }

  async dragBetween(fromX: number, fromY: number, toX: number, toY: number): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await dispatchMouseDrag(page, fromX, fromY, toX, toY);
      await waitPaintSettle(page, INTERACT_SETTLE_MS);
      return this.snapshotOn(page, [`Dragged (${Math.round(fromX)},${Math.round(fromY)}) → (${Math.round(toX)},${Math.round(toY)})`], {
        durable: false,
      });
    });
  }

  async hoverAt(x: number, y: number): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await waitPaintSettle(page, 90);
      return this.snapshotOn(page, [`Hovered (${Math.round(x)}, ${Math.round(y)})`], { durable: false });
    });
  }

  /** Lightweight pointer move for live hover feedback while streaming (no PNG snap). */
  async movePointerSilent(x: number, y: number): Promise<void> {
    const page = this.page;
    if (!page) return;
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 1500).catch(() => {});
  }

  async typeText(text: string): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await page.send("Input.insertText", { text });
      await waitPaintSettle(page, 100);
      return this.snapshotOn(page, [`Typed ${JSON.stringify(text.slice(0, 40))}`], { durable: false });
    });
  }

  async pressKey(key: string, modifiers?: string[]): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await dispatchKeyChord(page, key, modifiers);
      await waitPaintSettle(page, INTERACT_SETTLE_MS);
      const label = modifiers && modifiers.length > 0 ? `${modifiers.join("+")}+${key}` : key;
      return this.snapshotOn(page, [`Pressed ${label}`], { durable: false });
    });
  }

  async scrollBy(deltaX: number, deltaY: number, x?: number, y?: number): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const cx = x ?? Math.round(this.viewport.width / 2);
      const cy = y ?? Math.round(this.viewport.height / 2);
      await page.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: cx,
        y: cy,
        deltaX,
        deltaY,
      });
      await waitPaintSettle(page, 100);
      return this.snapshotOn(page, [`Scrolled (${Math.round(deltaX)}, ${Math.round(deltaY)})`], { durable: false });
    });
  }

  async goBack(): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const hist = await page.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory");
      if (hist.currentIndex <= 0) return this.snapshotOn(page, ["Already at start of history"], { durable: false });
      const entry = hist.entries[hist.currentIndex - 1]!;
      await this.navigateHistoryOn(page, entry.id);
      return this.snapshotOn(page, [`Back to ${entry.url}`], { durable: false });
    });
  }

  async goForward(): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const hist = await page.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory");
      if (hist.currentIndex >= hist.entries.length - 1) return this.snapshotOn(page, ["Already at latest history entry"], { durable: false });
      const entry = hist.entries[hist.currentIndex + 1]!;
      await this.navigateHistoryOn(page, entry.id);
      return this.snapshotOn(page, [`Forward to ${entry.url}`], { durable: false });
    });
  }

  async reload(): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      this.diag?.clear();
      await this.waitForLoadAround(page, () => page.send("Page.reload", {}));
      await waitPaintSettle(page, INTERACT_SETTLE_MS);
      return this.snapshotOn(page, ["Reloaded"], { durable: false });
    });
  }

  async newTab(rawUrl?: string): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const wasStreaming = this.streaming;
      await this.stopScreencast();
      const targetUrl = rawUrl?.trim() ? normalizeUrl(rawUrl) : "about:blank";
      const nextPage = await this.pool.openPage({ persistent: true, url: "about:blank" });
      await this.switchToAttachedPage(nextPage, false);
      if (targetUrl !== "about:blank") {
        await this.navigateOn(nextPage, targetUrl);
      }
      if (wasStreaming) await this.startScreencastOn(nextPage);
      return this.snapshotOn(nextPage, [`Opened new tab${targetUrl !== "about:blank" ? ` → ${targetUrl}` : ""}`], { durable: false });
    });
  }

  async switchTab(selector: { targetId?: string; index?: number; urlContains?: string }): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      await this.refreshKnownTabs();
      const tabs = this.buildTabsList();
      if (tabs.length === 0) throw new Error("No open browser tabs.");

      let chosen: LiveTabInfo | undefined;
      if (selector.targetId) {
        chosen = tabs.find((t) => t.targetId === selector.targetId);
      } else if (typeof selector.index === "number") {
        chosen = tabs[selector.index];
      } else if (selector.urlContains) {
        const needle = selector.urlContains.toLowerCase();
        chosen = tabs.find((t) => t.url.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle));
      } else {
        chosen = tabs.find((t) => !t.active) ?? tabs[0];
      }
      if (!chosen) throw new Error("No matching tab found.");

      if (this.page && this.page.targetId === chosen.targetId) {
        return this.snapshotOn(this.page, [`Already on tab ${chosen.url}`], { durable: false });
      }

      const wasStreaming = this.streaming;
      await this.stopScreencast();
      const attached = await this.pool.attachExistingTarget(chosen.targetId);
      await this.switchToAttachedPage(attached, false);
      if (wasStreaming) await this.startScreencastOn(attached);
      await waitPaintSettle(attached, 100);
      return this.snapshotOn(attached, [`Switched to tab ${chosen.url || chosen.title}`], { durable: false });
    });
  }

  async closeTab(targetId?: string): Promise<LiveSnapResult | null> {
    return this.runSerialized(async () => {
      await this.refreshKnownTabs();
      const targetToClose = targetId ?? this.page?.targetId;
      if (!targetToClose) return null;
      if (!this.knownTabs.has(targetToClose)) throw new Error("No matching tab found.");

      const remaining = this.buildTabsList().filter((t) => t.targetId !== targetToClose);
      const closingActive = this.page?.targetId === targetToClose;

      if (closingActive) {
        await this.stopScreencast();
        const prev = this.page;
        this.detachPageListeners();
        this.page = null;
        if (prev) await prev.close().catch(() => {});
      }
      await this.pool.closeTarget(targetToClose);
      this.knownTabs.delete(targetToClose);

      if (remaining.length === 0) {
        for (const off of this.offTargetEvents) off();
        this.offTargetEvents = [];
        this.ownTargets.clear();
        this.lastLiveInfo = null;
        return null;
      }

      if (closingActive) {
        const nextTab = remaining[remaining.length - 1]!;
        const attached = await this.pool.attachExistingTarget(nextTab.targetId);
        await this.switchToAttachedPage(attached, false);
        return this.snapshotOn(attached, [`Closed tab → now on ${nextTab.url}`], { durable: false });
      }

      if (this.page) {
        return this.snapshotOn(this.page, ["Closed tab"], { durable: false });
      }
      return null;
    });
  }

  async snapshotCurrent(options: { fullPage?: boolean; durable?: boolean } = {}): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await waitPaintSettle(page, 80);
      return this.snapshotOn(page, ["Snapped live state"], { fullPage: options.fullPage, durable: options.durable ?? true });
    });
  }

  /** Fast lock-free screencast frame poller; auto-starts CDP screencast and auto-stops after idle heartbeat. */
  async pollLiveFrame(sinceSeq: number): Promise<LiveFramePollResult> {
    const page = this.page;
    if (!page) {
      return {
        active: false,
        changed: false,
        seq: this.frameSeq,
        live: this.lastLiveInfo,
        consoleCount: 0,
        errorCount: 0,
        networkCount: 0,
        failedNetworkCount: 0,
      };
    }

    this.resetIdleTimer();
    this.bumpScreencastHeartbeat();
    if (!this.streaming && !this.startingScreencast) {
      void this.startScreencastOn(page);
    }

    const changed = this.frameSeq > sinceSeq && Boolean(this.latestFrameDataUrl);
    const consoleLogs = this.diag?.consoleLogs ?? [];
    const networkEntries = this.diag?.networkEntries ?? [];
    const errorCount = consoleLogs.filter((c) => c.level === "error").length;
    const failedNetworkCount = networkEntries.filter((n) => n.failed || (n.status !== null && n.status >= 400)).length;

    return {
      active: true,
      changed,
      seq: this.frameSeq,
      ...(changed && this.latestFrameDataUrl ? { frameDataUrl: this.latestFrameDataUrl } : {}),
      live: this.lastLiveInfo
        ? { ...this.lastLiveInfo, url: this.url || this.lastLiveInfo.url, streaming: this.streaming, frameSeq: this.frameSeq, tabs: this.buildTabsList() }
        : null,
      consoleCount: consoleLogs.length,
      errorCount,
      networkCount: networkEntries.length,
      failedNetworkCount,
    };
  }

  async stopScreencast(): Promise<void> {
    if (this.screencastStopTimer) {
      clearTimeout(this.screencastStopTimer);
      this.screencastStopTimer = null;
    }
    if (this.offScreencast) {
      this.offScreencast();
      this.offScreencast = null;
    }
    const wasStreaming = this.streaming;
    this.streaming = false;
    this.startingScreencast = false;
    if (wasStreaming && this.page) {
      await this.page.send("Page.stopScreencast", {}, 2000).catch(() => {});
    }
  }

  private bumpScreencastHeartbeat() {
    if (this.screencastStopTimer) clearTimeout(this.screencastStopTimer);
    this.screencastStopTimer = setTimeout(() => {
      void this.stopScreencast();
    }, SCREENCAST_HEARTBEAT_MS);
    this.screencastStopTimer.unref?.();
  }

  private async startScreencastOn(page: ManagedPage): Promise<void> {
    if (this.streaming || this.startingScreencast || this.page !== page) return;
    this.startingScreencast = true;
    try {
      this.offScreencast = page.on("Page.screencastFrame", (params) => {
        const sessionId = typeof params.sessionId === "number" ? params.sessionId : undefined;
        const data = typeof params.data === "string" ? params.data : "";
        if (sessionId !== undefined) {
          void page.send("Page.screencastFrameAck", { sessionId }, 2000).catch(() => {});
        }
        if (data) {
          this.latestFrameDataUrl = `data:image/jpeg;base64,${data}`;
          this.frameSeq++;
        }
      });
      await page.send(
        "Page.startScreencast",
        {
          format: "jpeg",
          quality: 76,
          maxWidth: Math.min(1920, Math.round(this.viewport.width * this.viewport.dpr)),
          maxHeight: Math.min(1600, Math.round(this.viewport.height * this.viewport.dpr)),
          everyNthFrame: 1,
        },
        4000,
      );
      this.streaming = true;
      this.bumpScreencastHeartbeat();
    } catch {
      if (this.offScreencast) {
        this.offScreencast();
        this.offScreencast = null;
      }
      this.streaming = false;
    } finally {
      this.startingScreencast = false;
    }
  }

  private async restartScreencastParams(page: ManagedPage): Promise<void> {
    await this.stopScreencast();
    await this.startScreencastOn(page);
  }

  /** Fast DevTools-style hover hit test on the live DOM (no screenshot written). */
  async hoverInspect(x: number, y: number): Promise<HoverInspection | null> {
    const page = this.page;
    if (!page) return null;
    try {
      const raw = await evaluateValue(page, buildHoverInspectExpression(x, y), 1800);
      return isHoverInspection(raw) ? raw : null;
    } catch {
      return null;
    }
  }

  /** Runs a JS expression inside the live page and returns its serialized result. */
  async evaluateExpression(expression: string): Promise<{ value: unknown; url: string }> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const value = await evaluateValue(page, expression);
      return { value, url: this.url };
    });
  }

  /** Extracts a compact semantic accessibility tree with selectors from the live DOM. */
  async getAriaTree(options: { rootSelector?: string; interactiveOnly?: boolean; maxNodes?: number } = {}): Promise<{
    url: string;
    title: string;
    nodes: AriaTreeNode[];
  }> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const title = String((await evaluateValue(page, "document.title || ''").catch(() => "")) ?? "");
      const raw = await evaluateValue(page, buildAriaTreeExpression(options));
      return { url: this.url, title, nodes: isAriaTreeNodes(raw) ? raw : [] };
    });
  }

  /** Reads cookies, localStorage, and sessionStorage for the current live page origin. */
  async getStorageSnapshot(): Promise<StorageSnapshot | null> {
    const page = this.page;
    if (!page) return null;
    try {
      const cookiesRes = await page
        .send<{ cookies?: { name: string; value: string; domain: string; path: string; httpOnly?: boolean; secure?: boolean }[] }>(
          "Network.getCookies",
          this.url && this.url.startsWith("http") ? { urls: [this.url] } : {},
          3000,
        )
        .catch(() => ({ cookies: [] }));
      const cookies: CookieSummary[] = (cookiesRes.cookies ?? []).slice(0, 80).map((c) => ({
        name: c.name,
        value: c.value.slice(0, 200),
        domain: c.domain,
        path: c.path,
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
      }));

      const webStorage = (await evaluateValue(
        page,
        `(() => {
          const read = (store) => {
            const out = {};
            try {
              for (let i = 0; i < Math.min(store.length, 80); i++) {
                const k = store.key(i);
                if (k !== null) out[k] = String(store.getItem(k) ?? "").slice(0, 400);
              }
            } catch {}
            return out;
          };
          return { origin: location.origin || location.href, localStorage: read(window.localStorage), sessionStorage: read(window.sessionStorage) };
        })()`,
        2500,
      ).catch(() => null)) as { origin?: string; localStorage?: Record<string, string>; sessionStorage?: Record<string, string> } | null;

      return {
        origin: webStorage?.origin ?? this.url,
        cookies,
        localStorage: webStorage?.localStorage ?? {},
        sessionStorage: webStorage?.sessionStorage ?? {},
      };
    } catch {
      return null;
    }
  }

  /** Inspects the CURRENT live DOM state (preserving open modals, form state & scroll) without re-navigating! */
  async inspectLive(target: InspectTarget, fallbackPngBytes?: Uint8Array): Promise<LiveInspectResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const raw = await evaluateValue(page, buildInspectExpression(target));
      const inspection = isElementInspection(raw) ? raw : null;

      let pngBytes = fallbackPngBytes ?? this.lastPngBytes;
      if (!pngBytes) {
        const { data: base64 } = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", fromSurface: true });
        pngBytes = new Uint8Array(Buffer.from(base64, "base64"));
        this.lastPngBytes = pngBytes;
      }

      const fallbackBox: Rect =
        target.kind === "box"
          ? target.box
          : target.kind === "point"
            ? { x: Math.max(0, target.x - 24), y: Math.max(0, target.y - 24), width: 48, height: 48 }
            : { x: 0, y: 0, width: this.viewport.width, height: this.viewport.height };

      const box =
        target.kind === "box"
          ? target.box
          : inspection && inspection.rect.width > 0 && inspection.rect.height > 0
            ? inspection.rect
            : fallbackBox;

      const decoded = decodePng(pngBytes);
      const scale = decoded.width / Math.max(1, this.viewport.width);
      const cropped = cropImage(decoded, box, { padding: 32, highlightBox: true, scale });
      const cropBytes = encodePng(cropped);

      mkdirSync(this.cacheDir, { recursive: true });
      const cropPath = join(this.cacheDir, `pin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
      writeFileSync(cropPath, cropBytes);

      return {
        inspection,
        box,
        cropPath,
        cropDataUrl: pngToDataUrl(cropBytes),
      };
    });
  }

  /** Executes a multi-step agent interaction script on the live session. */
  async runSteps(options: {
    url?: string;
    viewport?: ViewportSpec;
    theme?: ThemeScheme;
    steps: ActStep[];
    durable?: boolean;
    emulation?: EmulationConfig;
  }): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      if (options.viewport) this.viewport = options.viewport;
      if (options.theme) this.theme = options.theme;
      if (options.emulation) this.emulation = options.emulation;

      let page = await this.ensurePage();
      await applyPageEmulation(page, this.viewport, this.theme, this.emulation);

      const stepLog: string[] = [];
      if (options.url) {
        const url = normalizeUrl(options.url);
        await this.navigateOn(page, url);
        stepLog.push(`navigate → ${url}`);
      } else if (!this.url) {
        const firstNav = options.steps[0]?.action === "navigate" || options.steps[0]?.action === "newTab";
        if (!firstNav) throw new Error("No live page is open yet. Pass a url or start steps with a navigate step.");
      }

      for (const step of options.steps) {
        switch (step.action) {
          case "navigate": {
            const url = normalizeUrl(step.url);
            await this.navigateOn(page, url);
            stepLog.push(`navigate → ${url}`);
            break;
          }
          case "click": {
            const pt = await resolveTargetPoint(page, step);
            await dispatchMouseClick(page, pt.x, pt.y, {
              button: step.button,
              clickCount: step.clickCount,
              modifiers: step.modifiers,
            });
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push(`click → ${pt.label}`);
            break;
          }
          case "dblclick": {
            const pt = await resolveTargetPoint(page, step);
            await dispatchMouseClick(page, pt.x, pt.y, { clickCount: 2 });
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push(`dblclick → ${pt.label}`);
            break;
          }
          case "rightclick": {
            const pt = await resolveTargetPoint(page, step);
            await dispatchMouseClick(page, pt.x, pt.y, { button: "right" });
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push(`rightclick → ${pt.label}`);
            break;
          }
          case "hover": {
            const pt = await resolveTargetPoint(page, step);
            await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
            await waitPaintSettle(page, 120);
            stepLog.push(`hover → ${pt.label}`);
            break;
          }
          case "drag": {
            const from = await resolveTargetPoint(page, {
              selector: step.fromSelector,
              x: step.fromX,
              y: step.fromY,
            });
            const to = await resolveTargetPoint(page, {
              selector: step.toSelector,
              x: step.toX,
              y: step.toY,
            });
            await dispatchMouseDrag(page, from.x, from.y, to.x, to.y);
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push(`drag ${from.label} → ${to.label}`);
            break;
          }
          case "fill": {
            if (step.selector) {
              const pt = await resolveTargetPoint(page, { selector: step.selector });
              await dispatchMouseClick(page, pt.x, pt.y);
            }
            if (step.clear !== false) {
              await evaluateValue(
                page,
                `(() => {
                  const el = document.activeElement;
                  if (el && ("value" in el)) {
                    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                    if (setter) setter.call(el, "");
                    else el.value = "";
                    el.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                })()`,
              ).catch(() => {});
            }
            if (step.value) await page.send("Input.insertText", { text: step.value });
            await evaluateValue(
              page,
              `(() => {
                const el = document.activeElement;
                if (el) el.dispatchEvent(new Event("change", { bubbles: true }));
              })()`,
            ).catch(() => {});
            await waitPaintSettle(page, 120);
            stepLog.push(`fill ${step.selector ?? "focused"} ← ${JSON.stringify(step.value.slice(0, 32))}`);
            break;
          }
          case "type": {
            await page.send("Input.insertText", { text: step.text });
            await waitPaintSettle(page, 120);
            stepLog.push(`type ${JSON.stringify(step.text.slice(0, 32))}`);
            break;
          }
          case "press": {
            await dispatchKeyChord(page, step.key, step.modifiers);
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push(`press ${step.modifiers?.length ? `${step.modifiers.join("+")}+` : ""}${step.key}`);
            break;
          }
          case "select": {
            const selected = await evaluateValue(
              page,
              `((sel, val, lbl) => {
                const el = document.querySelector(sel);
                if (!el || el.tagName !== "SELECT") return { ok: false, error: "No <select> matching " + sel };
                const opts = Array.from(el.options);
                let match = null;
                if (val !== undefined) match = opts.find((o) => o.value === val);
                if (!match && lbl !== undefined) {
                  const needle = lbl.trim().toLowerCase();
                  match = opts.find((o) => o.textContent.trim().toLowerCase() === needle) || opts.find((o) => o.textContent.trim().toLowerCase().includes(needle));
                }
                if (!match) return { ok: false, error: "Option not found in " + sel };
                el.value = match.value;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
                return { ok: true, value: match.value, label: match.textContent.trim() };
              })(${JSON.stringify(step.selector)}, ${JSON.stringify(step.value)}, ${JSON.stringify(step.label)})`,
            );
            const res = selected as { ok?: boolean; error?: string; value?: string; label?: string } | null;
            if (!res?.ok) throw new Error(res?.error ?? `Could not select option in ${step.selector}`);
            await waitPaintSettle(page, 120);
            stepLog.push(`select ${step.selector} = ${JSON.stringify(res.label || res.value)}`);
            break;
          }
          case "check": {
            const desired = step.checked !== false;
            const checked = await evaluateValue(
              page,
              `((sel, want) => {
                const el = document.querySelector(sel);
                if (!el) return { ok: false, error: "Element not found: " + sel };
                const isCheckable = el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio");
                if (isCheckable) {
                  if (el.checked !== want) el.click();
                  return { ok: true, checked: el.checked };
                }
                const aria = el.getAttribute("aria-checked");
                if (aria !== null) {
                  if ((aria === "true") !== want) el.click();
                  return { ok: true, checked: el.getAttribute("aria-checked") === "true" };
                }
                el.click();
                return { ok: true, checked: want };
              })(${JSON.stringify(step.selector)}, ${JSON.stringify(desired)})`,
            );
            const res = checked as { ok?: boolean; error?: string } | null;
            if (!res?.ok) throw new Error(res?.error ?? `Could not toggle ${step.selector}`);
            await waitPaintSettle(page, 120);
            stepLog.push(`${desired ? "check" : "uncheck"} ${step.selector}`);
            break;
          }
          case "upload": {
            await page.send("DOM.enable");
            const { root } = await page.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: -1 });
            const { nodeId } = await page.send<{ nodeId: number }>("DOM.querySelector", {
              nodeId: root.nodeId,
              selector: step.selector,
            });
            if (!nodeId) throw new Error(`File input not found: ${step.selector}`);
            await page.send("DOM.setFileInputFiles", { nodeId, files: step.files });
            await waitPaintSettle(page, 150);
            stepLog.push(`upload ${step.files.length} file(s) → ${step.selector}`);
            break;
          }
          case "scroll": {
            const cx = step.x ?? Math.round(this.viewport.width / 2);
            const cy = step.y ?? Math.round(this.viewport.height / 2);
            await page.send("Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x: cx,
              y: cy,
              deltaX: step.deltaX ?? 0,
              deltaY: step.deltaY ?? 400,
            });
            await waitPaintSettle(page, 120);
            stepLog.push(`scroll (${step.deltaX ?? 0}, ${step.deltaY ?? 400})`);
            break;
          }
          case "wait": {
            if (step.networkIdle) {
              await this.waitForNetworkIdle(step.ms ?? 6000);
              stepLog.push("wait networkIdle");
            } else if (step.selector) {
              await waitForSelector(page, step.selector, step.ms ?? 5000);
              stepLog.push(`wait selector ${step.selector}`);
            } else if (step.text) {
              await waitForText(page, step.text, step.ms ?? 5000);
              stepLog.push(`wait text ${JSON.stringify(step.text)}`);
            } else {
              await new Promise((r) => setTimeout(r, Math.min(10_000, Math.max(0, step.ms ?? 300))));
              stepLog.push(`wait ${step.ms ?? 300}ms`);
            }
            break;
          }
          case "assert": {
            const result = (await evaluateValue(
              page,
              `((q) => {
                if (q.urlContains) {
                  const has = location.href.includes(q.urlContains);
                  if (q.absent ? has : !has) {
                    return { ok: false, error: "URL assertion failed: expected " + JSON.stringify(location.href) + (q.absent ? " not" : "") + " to contain " + JSON.stringify(q.urlContains) };
                  }
                }
                if (q.selector) {
                  const el = document.querySelector(q.selector);
                  const visible = Boolean(el && (() => {
                    const cs = getComputedStyle(el);
                    const r = el.getBoundingClientRect();
                    return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
                  })());
                  if (q.absent ? visible : !visible) {
                    return { ok: false, error: "Selector assertion failed: expected " + q.selector + (q.absent ? " to be absent/hidden" : " to be visible") };
                  }
                  if (q.text && el) {
                    const txt = (el.textContent || "").replace(/\\s+/g, " ");
                    const has = txt.includes(q.text);
                    if (q.absent ? has : !has) {
                      return { ok: false, error: "Text assertion failed on " + q.selector + ": got " + JSON.stringify(txt.slice(0, 120)) };
                    }
                  }
                } else if (q.text) {
                  const body = (document.body?.innerText || document.body?.textContent || "").replace(/\\s+/g, " ");
                  const has = body.includes(q.text);
                  if (q.absent ? has : !has) {
                    return { ok: false, error: "Page text assertion failed: expected page" + (q.absent ? " not" : "") + " to contain " + JSON.stringify(q.text) };
                  }
                }
                return { ok: true };
              })(${JSON.stringify(step)})`,
            )) as { ok?: boolean; error?: string } | null;
            if (!result?.ok) throw new Error(result?.error ?? "Assertion failed.");
            stepLog.push(`assert ${step.selector ?? step.text ?? step.urlContains ?? "ok"}`);
            break;
          }
          case "eval": {
            const out = await evaluateValue(page, step.expression);
            const preview = typeof out === "string" ? out : JSON.stringify(out);
            stepLog.push(`eval → ${(preview ?? "undefined").slice(0, 60)}`);
            break;
          }
          case "back": {
            const hist = await page.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory");
            if (hist.currentIndex > 0) await this.navigateHistoryOn(page, hist.entries[hist.currentIndex - 1]!.id);
            stepLog.push("back");
            break;
          }
          case "forward": {
            const hist = await page.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory");
            if (hist.currentIndex < hist.entries.length - 1) await this.navigateHistoryOn(page, hist.entries[hist.currentIndex + 1]!.id);
            stepLog.push("forward");
            break;
          }
          case "reload": {
            this.diag?.clear();
            await this.waitForLoadAround(page, () => page.send("Page.reload", {}));
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push("reload");
            break;
          }
          case "newTab": {
            const nextPage = await this.pool.openPage({ persistent: true, url: "about:blank" });
            await this.switchToAttachedPage(nextPage, false);
            page = nextPage;
            if (step.url) {
              const url = normalizeUrl(step.url);
              await this.navigateOn(page, url);
              stepLog.push(`newTab → ${url}`);
            } else {
              stepLog.push("newTab");
            }
            break;
          }
          case "switchTab": {
            await this.refreshKnownTabs();
            const tabs = this.buildTabsList();
            const chosen = step.targetId
              ? tabs.find((t) => t.targetId === step.targetId)
              : typeof step.index === "number"
                ? tabs[step.index]
                : step.urlContains
                  ? tabs.find((t) => t.url.toLowerCase().includes(step.urlContains!.toLowerCase()))
                  : tabs.find((t) => !t.active) ?? tabs[0];
            if (!chosen) throw new Error("No matching browser tab found.");
            if (chosen.targetId !== page.targetId) {
              const attached = await this.pool.attachExistingTarget(chosen.targetId);
              await this.switchToAttachedPage(attached, false);
              page = attached;
              await waitPaintSettle(page, 120);
            }
            stepLog.push(`switchTab → ${chosen.url || chosen.title}`);
            break;
          }
          case "closeTab": {
            await this.refreshKnownTabs();
            const closingId = step.targetId ?? page.targetId;
            if (!this.knownTabs.has(closingId)) throw new Error("No matching browser tab found.");
            const remaining = this.buildTabsList().filter((t) => t.targetId !== closingId);
            if (closingId === page.targetId) {
              const prev = this.page;
              this.detachPageListeners();
              this.page = null;
              if (prev) await prev.close().catch(() => {});
            }
            await this.pool.closeTarget(closingId);
            this.knownTabs.delete(closingId);
            if (remaining.length > 0 && closingId === page.targetId) {
              const attached = await this.pool.attachExistingTarget(remaining[remaining.length - 1]!.targetId);
              await this.switchToAttachedPage(attached, false);
              page = attached;
            }
            stepLog.push("closeTab");
            break;
          }
        }
      }

      return this.snapshotOn(page, stepLog, { durable: options.durable ?? true });
    });
  }

  private async waitForNetworkIdle(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + Math.min(15_000, Math.max(200, timeoutMs));
    let quietSince: number | null = null;
    while (Date.now() < deadline) {
      const active = this.diag?.inFlightCount ?? 0;
      if (active === 0) {
        if (quietSince === null) quietSince = Date.now();
        if (Date.now() - quietSince >= 350) return;
      } else {
        quietSince = null;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  private async requireOpenPage(): Promise<ManagedPage> {
    if (this.page) return this.page;
    if (this.url) {
      const page = await this.ensurePage();
      await applyPageEmulation(page, this.viewport, this.theme, this.emulation);
      await this.navigateOn(page, this.url);
      return page;
    }
    throw new Error("No live browser page is open yet. Enter a URL and click Snap or Open first.");
  }

  private detachPageListeners() {
    this.diag?.detach();
    this.diag = null;
    this.offMock?.();
    this.offMock = null;
    for (const off of this.offNav) off();
    this.offNav = [];
    if (this.offScreencast) {
      this.offScreencast();
      this.offScreencast = null;
    }
    this.streaming = false;
  }

  private async switchToAttachedPage(nextPage: ManagedPage, closePrevious: boolean): Promise<void> {
    const prev = this.page;
    this.detachPageListeners();
    if (prev) {
      if (closePrevious) await prev.close().catch(() => {});
      else await prev.detach().catch(() => {});
    }
    await bringToFront(nextPage);
    await this.wirePage(nextPage);
    await applyPageEmulation(nextPage, this.viewport, this.theme, this.emulation);
  }

  private async wirePage(page: ManagedPage): Promise<void> {
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    this.offMock = attachFetchMocking(page, () => this.emulation.mocks ?? []);
    this.diag = attachDiagnostics(page);
    this.offNav = [
      page.on("Page.navigatedWithinDocument", (params) => {
        if (typeof params.url === "string" && params.url !== "about:blank") {
          this.url = params.url;
          this.knownTabs.set(page.targetId, { url: params.url, title: this.knownTabs.get(page.targetId)?.title ?? "" });
        }
      }),
      page.on("Page.frameNavigated", (params) => {
        const frame = params.frame as { parentId?: string; url?: string } | undefined;
        if (frame && !frame.parentId && frame.url && frame.url !== "about:blank") {
          this.url = frame.url;
          this.knownTabs.set(page.targetId, { url: frame.url, title: this.knownTabs.get(page.targetId)?.title ?? "" });
        }
      }),
    ];
    this.page = page;
    this.ownTargets.add(page.targetId);
    this.knownTabs.set(page.targetId, { url: this.url || "about:blank", title: "" });
    await this.ensureTargetDiscovery();
  }

  private async ensureTargetDiscovery(): Promise<void> {
    await this.pool.enableTargetDiscovery();
    for (const off of this.offTargetEvents) off();
    this.offTargetEvents = [];
    const recordTarget = (info: TargetInfo | undefined) => {
      if (!info || info.type !== "page" || !this.isOwn(info)) return;
      this.knownTabs.set(info.targetId, { url: info.url || "", title: info.title || "" });
    };
    this.offTargetEvents.push(
      this.pool.onBrowserEvent("Target.targetCreated", (p) => {
        const created = p.targetInfo as TargetInfo | undefined;
        recordTarget(created);
        if (this.page && created?.type === "page" && created.openerId === this.page.targetId) void bringToFront(this.page);
      }),
      this.pool.onBrowserEvent("Target.targetInfoChanged", (p) => recordTarget(p.targetInfo as TargetInfo | undefined)),
      this.pool.onBrowserEvent("Target.targetDestroyed", (p) => {
        if (typeof p.targetId === "string") this.knownTabs.delete(p.targetId);
      }),
    );
    await this.refreshKnownTabs();
  }

  /** The workspace's conversations share one Chrome, so a page is this session's only when it, or a page of its, opened it. */
  private isOwn({ targetId, openerId }: TargetInfo): boolean {
    if (openerId && this.ownTargets.has(openerId)) this.ownTargets.add(targetId);
    return this.ownTargets.has(targetId);
  }

  private async refreshKnownTabs(): Promise<void> {
    const targets = await this.pool.listPageTargets();
    const aliveIds = new Set<string>();
    for (const t of targets) {
      if (!this.isOwn(t)) continue;
      aliveIds.add(t.targetId);
      this.knownTabs.set(t.targetId, { url: t.url || "", title: t.title || "" });
    }
    for (const existing of [...this.knownTabs.keys()]) {
      if (!aliveIds.has(existing) && existing !== this.page?.targetId) {
        this.knownTabs.delete(existing);
      }
    }
  }

  private buildTabsList(): LiveTabInfo[] {
    const activeId = this.page?.targetId;
    return Array.from(this.knownTabs.entries()).map(([targetId, meta]) => ({
      targetId,
      url: targetId === activeId && this.url ? this.url : meta.url,
      title: meta.title,
      active: targetId === activeId,
    }));
  }

  private async ensurePage(): Promise<ManagedPage> {
    if (this.page) {
      const alive = await this.page.send("Runtime.evaluate", { expression: "1" }, 2000).then(() => true, () => false);
      if (alive) return this.page;
      const dead = this.page;
      this.detachPageListeners();
      this.page = null;
      await dead.close().catch(() => {});
    }

    const page = await this.pool.openPage({ persistent: true });
    await this.wirePage(page);
    return page;
  }

  private async navigateOn(page: ManagedPage, url: string) {
    this.diag?.clear();
    await this.waitForLoadAround(page, async () => {
      const nav = await page.send<{ errorText?: string }>("Page.navigate", { url });
      if (nav.errorText) throw new Error(`Could not open ${url}: ${nav.errorText}`);
    });
    this.url = url;
    await waitPaintSettle(page, INTERACT_SETTLE_MS);
  }

  private async navigateHistoryOn(page: ManagedPage, entryId: number) {
    this.diag?.clear();
    await this.waitForLoadAround(page, () => page.send("Page.navigateToHistoryEntry", { entryId }), 4000);
    await waitPaintSettle(page, INTERACT_SETTLE_MS);
  }

  private async waitForLoadAround(page: ManagedPage, trigger: () => Promise<unknown>, timeoutMs = NAV_TIMEOUT_MS) {
    let done!: () => void;
    const loaded = new Promise<void>((resolve) => {
      done = resolve;
    });
    const offLoad = page.on("Page.loadEventFired", () => done());
    const offStopped = page.on("Page.frameStoppedLoading", () => done());
    const timer = setTimeout(() => done(), timeoutMs);
    try {
      await trigger();
      await loaded;
    } finally {
      clearTimeout(timer);
      offLoad();
      offStopped();
    }
  }

  private async snapshotOn(
    page: ManagedPage,
    stepLog: string[],
    options: { fullPage?: boolean; durable?: boolean } = {},
  ): Promise<LiveSnapResult> {
    const meta = (await evaluateValue(
      page,
      `({
        url: location.href,
        title: document.title || "",
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
        focusedTag: document.activeElement && document.activeElement !== document.body ? document.activeElement.tagName.toLowerCase() : undefined,
      })`,
    ).catch(() => null)) as { url?: string; title?: string; scrollX?: number; scrollY?: number; focusedTag?: string } | null;

    if (meta?.url && meta.url !== "about:blank") this.url = meta.url;
    this.knownTabs.set(page.targetId, { url: this.url || "about:blank", title: meta?.title ?? "" });
    await this.refreshKnownTabs();

    const hist = await page
      .send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory")
      .catch(() => ({ currentIndex: 0, entries: [] }));

    const prevEntry = hist.currentIndex > 0 ? hist.entries[hist.currentIndex - 1] : undefined;
    const canGoBack = Boolean(prevEntry && prevEntry.url !== "about:blank");
    const canGoForward = hist.currentIndex < hist.entries.length - 1;

    const auditRaw = await evaluateValue(page, buildPageAuditExpression(this.viewport.width <= 500)).catch(() => null);
    const audit = isPageAuditResult(auditRaw)
      ? auditRaw
      : { title: meta?.title || this.url, scrollWidth: this.viewport.width, scrollHeight: this.viewport.height, horizontalOverflow: false, a11yIssues: [] };

    const { data: base64 } = await page.send<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      ...(options.fullPage ? { captureBeyondViewport: true } : {}),
    });
    const pngBytes = new Uint8Array(Buffer.from(base64, "base64"));
    this.lastPngBytes = pngBytes;
    const decoded = decodePng(pngBytes);

    const durable = options.durable === true;
    const id = durable
      ? `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      : `live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    mkdirSync(this.cacheDir, { recursive: true });
    const imagePath = join(this.cacheDir, `${id}.png`);
    writeFileSync(imagePath, pngBytes);

    const imageDataUrl = pngToDataUrl(pngBytes);
    this.latestFrameDataUrl = imageDataUrl;
    this.frameSeq++;

    const shot: StageShot = {
      id,
      url: this.url,
      title: audit.title || this.url,
      viewport: { ...this.viewport },
      theme: this.theme,
      capturedAt: Date.now(),
      imagePath,
      imageDataUrl,
      width: decoded.width,
      height: decoded.height,
      dpr: this.viewport.dpr,
      scrollWidth: audit.scrollWidth,
      scrollHeight: audit.scrollHeight,
      horizontalOverflow: audit.horizontalOverflow,
      consoleErrors: this.diag ? this.diag.consoleErrors() : [],
      consoleLogs: this.diag ? [...this.diag.consoleLogs] : [],
      networkFailures: this.diag ? this.diag.networkFailures() : [],
      networkEntries: this.diag ? [...this.diag.networkEntries] : [],
      a11yIssues: audit.a11yIssues,
    };

    const live: LiveSessionInfo = {
      active: true,
      url: this.url,
      title: shot.title,
      viewport: { ...this.viewport },
      theme: this.theme,
      canGoBack,
      canGoForward,
      scrollX: meta?.scrollX ?? 0,
      scrollY: meta?.scrollY ?? 0,
      focusedTag: meta?.focusedTag,
      profile: this.profileName,
      tabs: this.buildTabsList(),
      streaming: this.streaming,
      frameSeq: this.frameSeq,
    };
    this.lastLiveInfo = live;

    return { shot, live, stepLog };
  }
}

async function resolveTargetPoint(
  page: ManagedPage,
  target: { selector?: string; text?: string; x?: number; y?: number },
): Promise<{ x: number; y: number; label: string }> {
  if (typeof target.x === "number" && typeof target.y === "number") {
    return { x: target.x, y: target.y, label: `(${Math.round(target.x)}, ${Math.round(target.y)})` };
  }
  if (!target.selector && !target.text) {
    throw new Error("Provide selector, text, or x & y coordinates for this step.");
  }

  const found = (await evaluateValue(
    page,
    `((q) => {
      let el = null;
      if (q.selector) {
        el = document.querySelector(q.selector);
      } else if (q.text) {
        const needle = q.text.trim().toLowerCase();
        const isVisible = (n) => {
          const r = n.getBoundingClientRect();
          const cs = getComputedStyle(n);
          return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
        };
        const textOf = (n) => (n.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase();
        const interactive = Array.from(document.querySelectorAll("button, a, [role=button], [role=tab], [role=menuitem], input[type=submit], label, summary")).filter(isVisible);
        const fallback = Array.from(document.querySelectorAll("li, span, div")).filter(isVisible);
        const smallestMatch = (list, pred) =>
          list
            .filter(pred)
            .sort((a, b) => {
              const ra = a.getBoundingClientRect();
              const rb = b.getBoundingClientRect();
              return ra.width * ra.height - rb.width * rb.height;
            })[0] || null;
        el =
          smallestMatch(interactive, (n) => textOf(n) === needle) ||
          smallestMatch(interactive, (n) => textOf(n).includes(needle)) ||
          smallestMatch(fallback, (n) => textOf(n) === needle) ||
          smallestMatch(fallback, (n) => textOf(n).includes(needle));
      }
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: q.selector || q.text };
    })(${JSON.stringify({ selector: target.selector, text: target.text })})`,
  )) as { x: number; y: number; label: string } | null;

  if (!found) {
    throw new Error(`Could not find element matching ${target.selector ? `selector "${target.selector}"` : `text "${target.text}"`}.`);
  }
  return found;
}

async function waitForSelector(page: ManagedPage, selector: string, timeoutMs: number) {
  const deadline = Date.now() + Math.min(15_000, Math.max(100, timeoutMs));
  while (Date.now() < deadline) {
    const found = await evaluateValue(page, `Boolean(document.querySelector(${JSON.stringify(selector)}))`).catch(() => false);
    if (found) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for selector "${selector}".`);
}

async function waitForText(page: ManagedPage, text: string, timeoutMs: number) {
  const deadline = Date.now() + Math.min(15_000, Math.max(100, timeoutMs));
  while (Date.now() < deadline) {
    const found = await evaluateValue(
      page,
      `Boolean((document.body?.innerText || document.body?.textContent || "").includes(${JSON.stringify(text)}))`,
    ).catch(() => false);
    if (found) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for text ${JSON.stringify(text)}.`);
}

async function waitPaintSettle(page: ManagedPage, settleMs: number) {
  await evaluateValue(
    page,
    `new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      setTimeout(finish, ${Math.max(0, settleMs) + 1500});
      const done = () => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(finish, ${Math.max(0, settleMs)})));
      if (document.fonts && document.fonts.ready) {
        Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1000))]).then(done, done);
      } else {
        done();
      }
    })`,
    Math.max(3000, settleMs + 2500),
  ).catch(() => {});
}

async function evaluateValue(page: ManagedPage, expression: string, timeoutMs?: number): Promise<unknown> {
  const res = await page.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
    "Runtime.evaluate",
    {
      expression,
      awaitPromise: true,
      returnByValue: true,
    },
    timeoutMs,
  );
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Page evaluation failed.");
  }
  return res.result?.value;
}
