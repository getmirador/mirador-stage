import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CdpBrowserPool, ManagedPage } from "./cdp.ts";
import { buildInspectExpression, buildPageAuditExpression, isElementInspection, isPageAuditResult, type InspectTarget } from "./inspect.ts";
import type {
  ActStep,
  ConsoleEntry,
  ElementInspection,
  LiveSessionInfo,
  NetworkFailure,
  Rect,
  StageShot,
  ThemeScheme,
  ViewportSpec,
} from "./model.ts";
import { normalizeUrl, parseViewport } from "./model.ts";
import { cropImage, decodePng, encodePng, pngToDataUrl } from "./png.ts";

const NAV_TIMEOUT_MS = 20_000;
const INTERACT_SETTLE_MS = 180;
const SESSION_IDLE_MS = 10 * 60 * 1000;

interface SpecialKeyDef {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

const SPECIAL_KEYS: Record<string, SpecialKeyDef> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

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

/**
 * Stateful, persistent CDP browser page for one workspace: keeps cookies, localStorage, open modals,
 * scroll position, and navigation history alive across user clicks, typing, scrolling, Pin-and-Ask,
 * and agent stage_act steps.
 */
export class LivePageSession {
  private page: ManagedPage | null = null;
  private viewport: ViewportSpec = parseViewport("desktop");
  private theme: ThemeScheme = "light";
  private url = "";
  private consoleErrors: ConsoleEntry[] = [];
  private networkFailures: NetworkFailure[] = [];
  private requests = new Map<string, { url: string; method: string }>();
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPngBytes: Uint8Array | null = null;
  private lastLiveInfo: LiveSessionInfo | null = null;

  constructor(
    private readonly pool: CdpBrowserPool,
    private readonly cacheDir: string,
  ) {}

  get info(): LiveSessionInfo | null {
    return this.lastLiveInfo;
  }

  get isOpen(): boolean {
    return this.page !== null;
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
    const page = this.page;
    this.page = null;
    this.lastPngBytes = null;
    if (this.lastLiveInfo) this.lastLiveInfo = { ...this.lastLiveInfo, active: false };
    if (page) await page.close().catch(() => {});
  }

  async clearSession(): Promise<void> {
    return this.runSerialized(async () => {
      if (this.page) {
        await this.page.send("Network.clearBrowserCookies").catch(() => {});
        await this.page.send("Network.clearBrowserCache").catch(() => {});
        if (this.url && this.url.startsWith("http")) {
          try {
            const origin = new URL(this.url).origin;
            await this.page.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" }).catch(() => {});
          } catch {
            // Ignore malformed URL.
          }
        }
        await this.page.close().catch(() => {});
        this.page = null;
      }
      this.consoleErrors = [];
      this.networkFailures = [];
      this.requests.clear();
      this.lastPngBytes = null;
      this.lastLiveInfo = null;
    });
  }

  async openUrl(rawUrl: string, viewport?: ViewportSpec, theme?: ThemeScheme): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const url = normalizeUrl(rawUrl);
      if (viewport) this.viewport = viewport;
      if (theme) this.theme = theme;
      const page = await this.ensurePage();
      await this.applyEmulation(page);
      await this.navigateOn(page, url);
      return this.snapshotOn(page, [`Opened ${url}`]);
    });
  }

  async configure(viewport?: ViewportSpec, theme?: ThemeScheme): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      if (viewport) this.viewport = viewport;
      if (theme) this.theme = theme;
      const page = await this.ensurePage();
      await this.applyEmulation(page);
      if (!this.url) throw new Error("Open a URL first.");
      await waitPaintSettle(page, 120);
      return this.snapshotOn(page, [`Set ${this.viewport.label} · ${this.theme}`]);
    });
  }

  async clickAt(x: number, y: number): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await dispatchClick(page, x, y);
      await waitPaintSettle(page, INTERACT_SETTLE_MS);
      return this.snapshotOn(page, [`Clicked (${Math.round(x)}, ${Math.round(y)})`]);
    });
  }

  async hoverAt(x: number, y: number): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await waitPaintSettle(page, 100);
      return this.snapshotOn(page, [`Hovered (${Math.round(x)}, ${Math.round(y)})`]);
    });
  }

  async typeText(text: string): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await page.send("Input.insertText", { text });
      await waitPaintSettle(page, 120);
      return this.snapshotOn(page, [`Typed ${JSON.stringify(text.slice(0, 40))}`]);
    });
  }

  async pressKey(key: string): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await dispatchKey(page, key);
      await waitPaintSettle(page, INTERACT_SETTLE_MS);
      return this.snapshotOn(page, [`Pressed ${key}`]);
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
      await waitPaintSettle(page, 120);
      return this.snapshotOn(page, [`Scrolled (${Math.round(deltaX)}, ${Math.round(deltaY)})`]);
    });
  }

  async goBack(): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const hist = await page.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory");
      if (hist.currentIndex <= 0) return this.snapshotOn(page, ["Already at start of history"]);
      const entry = hist.entries[hist.currentIndex - 1]!;
      await this.navigateHistoryOn(page, entry.id);
      return this.snapshotOn(page, [`Back to ${entry.url}`]);
    });
  }

  async goForward(): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      const hist = await page.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory");
      if (hist.currentIndex >= hist.entries.length - 1) return this.snapshotOn(page, ["Already at latest history entry"]);
      const entry = hist.entries[hist.currentIndex + 1]!;
      await this.navigateHistoryOn(page, entry.id);
      return this.snapshotOn(page, [`Forward to ${entry.url}`]);
    });
  }

  async reload(): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      this.consoleErrors = [];
      this.networkFailures = [];
      await this.waitForLoadAround(page, () => page.send("Page.reload", {}));
      await waitPaintSettle(page, INTERACT_SETTLE_MS);
      return this.snapshotOn(page, ["Reloaded"]);
    });
  }

  async snapshotCurrent(): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      const page = await this.requireOpenPage();
      await waitPaintSettle(page, 80);
      return this.snapshotOn(page, ["Snapped live state"]);
    });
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

  /** Executes a multi-step agent interaction script (click, fill, type, press, hover, scroll, wait, navigate) on the live session. */
  async runSteps(options: { url?: string; viewport?: ViewportSpec; theme?: ThemeScheme; steps: ActStep[] }): Promise<LiveSnapResult> {
    return this.runSerialized(async () => {
      if (options.viewport) this.viewport = options.viewport;
      if (options.theme) this.theme = options.theme;

      const page = await this.ensurePage();
      await this.applyEmulation(page);

      const stepLog: string[] = [];
      if (options.url) {
        const url = normalizeUrl(options.url);
        await this.navigateOn(page, url);
        stepLog.push(`navigate → ${url}`);
      } else if (!this.url) {
        const firstNav = options.steps[0]?.action === "navigate";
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
            await dispatchClick(page, pt.x, pt.y);
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push(`click → ${pt.label}`);
            break;
          }
          case "hover": {
            const pt = await resolveTargetPoint(page, step);
            await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
            await waitPaintSettle(page, 120);
            stepLog.push(`hover → ${pt.label}`);
            break;
          }
          case "fill": {
            if (step.selector) {
              const pt = await resolveTargetPoint(page, { selector: step.selector });
              await dispatchClick(page, pt.x, pt.y);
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
            await dispatchKey(page, step.key);
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push(`press ${step.key}`);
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
            if (step.selector) {
              await waitForSelector(page, step.selector, step.ms ?? 5000);
              stepLog.push(`wait selector ${step.selector}`);
            } else {
              await new Promise((r) => setTimeout(r, Math.min(10_000, Math.max(0, step.ms ?? 300))));
              stepLog.push(`wait ${step.ms ?? 300}ms`);
            }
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
            this.consoleErrors = [];
            this.networkFailures = [];
            await this.waitForLoadAround(page, () => page.send("Page.reload", {}));
            await waitPaintSettle(page, INTERACT_SETTLE_MS);
            stepLog.push("reload");
            break;
          }
        }
      }

      return this.snapshotOn(page, stepLog);
    });
  }

  private async requireOpenPage(): Promise<ManagedPage> {
    if (this.page) return this.page;
    if (this.url) {
      const page = await this.ensurePage();
      await this.applyEmulation(page);
      await this.navigateOn(page, this.url);
      return page;
    }
    throw new Error("No live browser page is open yet. Enter a URL and click Snap or Open first.");
  }

  private async ensurePage(): Promise<ManagedPage> {
    if (this.page) {
      // Quick liveness check in case the browser closed while idle.
      const alive = await this.page.send("Runtime.evaluate", { expression: "1" }, 2000).then(() => true, () => false);
      if (alive) return this.page;
      await this.page.close().catch(() => {});
      this.page = null;
    }

    const page = await this.pool.openPage({ persistent: true });
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");

    page.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params.type ?? "");
      if (type !== "error" && type !== "warning") return;
      if (this.consoleErrors.length >= 60) this.consoleErrors.shift();
      const args = Array.isArray(params.args) ? (params.args as { value?: unknown; description?: string }[]) : [];
      const text = args
        .map((a) => (typeof a.value === "string" ? a.value : a.description ?? JSON.stringify(a.value)))
        .filter(Boolean)
        .join(" ")
        .slice(0, 400);
      const frames = (params.stackTrace as { callFrames?: { url?: string; lineNumber?: number }[] } | undefined)?.callFrames;
      this.consoleErrors.push({
        level: type === "error" ? "error" : "warning",
        text: text || `console.${type}`,
        url: frames?.[0]?.url || undefined,
        line: typeof frames?.[0]?.lineNumber === "number" ? frames[0].lineNumber + 1 : undefined,
      });
    });

    page.on("Runtime.exceptionThrown", (params) => {
      if (this.consoleErrors.length >= 60) this.consoleErrors.shift();
      const details = params.exceptionDetails as { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } } | undefined;
      const text = (details?.exception?.description || details?.text || "Uncaught exception").slice(0, 400);
      this.consoleErrors.push({
        level: "error",
        text,
        url: details?.url || undefined,
        line: typeof details?.lineNumber === "number" ? details.lineNumber + 1 : undefined,
      });
    });

    page.on("Network.requestWillBeSent", (params) => {
      const reqId = String(params.requestId ?? "");
      const req = params.request as { url?: string; method?: string } | undefined;
      if (reqId && req?.url) this.requests.set(reqId, { url: req.url, method: req.method ?? "GET" });
    });

    page.on("Network.responseReceived", (params) => {
      const reqId = String(params.requestId ?? "");
      const res = params.response as { url?: string; status?: number; statusText?: string } | undefined;
      if (res && typeof res.status === "number" && res.status >= 400) {
        if (this.networkFailures.length >= 60) this.networkFailures.shift();
        const meta = this.requests.get(reqId);
        this.networkFailures.push({
          url: res.url ?? meta?.url ?? "",
          method: meta?.method ?? "GET",
          status: res.status,
          reason: res.statusText || `HTTP ${res.status}`,
        });
      }
    });

    page.on("Network.loadingFailed", (params) => {
      if (params.canceled) return;
      const reqId = String(params.requestId ?? "");
      const meta = this.requests.get(reqId);
      if (!meta) return;
      if (this.networkFailures.length >= 60) this.networkFailures.shift();
      this.networkFailures.push({
        url: meta.url,
        method: meta.method,
        status: null,
        reason: String(params.errorText ?? "Network error"),
      });
    });

    this.page = page;
    return page;
  }

  private async applyEmulation(page: ManagedPage) {
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: this.viewport.dpr,
      mobile: this.viewport.width <= 500,
    });
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: this.theme }],
    });
  }

  private async navigateOn(page: ManagedPage, url: string) {
    this.consoleErrors = [];
    this.networkFailures = [];
    this.requests.clear();
    await this.waitForLoadAround(page, async () => {
      const nav = await page.send<{ errorText?: string }>("Page.navigate", { url });
      if (nav.errorText) throw new Error(`Could not open ${url}: ${nav.errorText}`);
    });
    this.url = url;
    await waitPaintSettle(page, INTERACT_SETTLE_MS);
  }

  private async navigateHistoryOn(page: ManagedPage, entryId: number) {
    this.consoleErrors = [];
    this.networkFailures = [];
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

  private async snapshotOn(page: ManagedPage, stepLog: string[]): Promise<LiveSnapResult> {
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

    const hist = await page
      .send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory")
      .catch(() => ({ currentIndex: 0, entries: [] }));

    // Entry 0 may be initial about:blank; only count real previous URLs for Back.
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
    });
    const pngBytes = new Uint8Array(Buffer.from(base64, "base64"));
    this.lastPngBytes = pngBytes;
    const decoded = decodePng(pngBytes);

    const id = `live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    mkdirSync(this.cacheDir, { recursive: true });
    const imagePath = join(this.cacheDir, `${id}.png`);
    writeFileSync(imagePath, pngBytes);

    const shot: StageShot = {
      id,
      url: this.url,
      title: audit.title || this.url,
      viewport: { ...this.viewport },
      theme: this.theme,
      capturedAt: Date.now(),
      imagePath,
      imageDataUrl: pngToDataUrl(pngBytes),
      width: decoded.width,
      height: decoded.height,
      dpr: this.viewport.dpr,
      scrollWidth: audit.scrollWidth,
      scrollHeight: audit.scrollHeight,
      horizontalOverflow: audit.horizontalOverflow,
      consoleErrors: [...this.consoleErrors],
      networkFailures: [...this.networkFailures],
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
    };
    this.lastLiveInfo = live;

    return { shot, live, stepLog };
  }
}

async function dispatchClick(page: ManagedPage, x: number, y: number) {
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function dispatchKey(page: ManagedPage, rawKey: string) {
  const def = SPECIAL_KEYS[rawKey];
  if (def) {
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.windowsVirtualKeyCode,
      ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.windowsVirtualKeyCode,
    });
    return;
  }
  if (rawKey.length === 1) {
    await page.send("Input.insertText", { text: rawKey });
    return;
  }
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: rawKey });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: rawKey });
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

async function waitPaintSettle(page: ManagedPage, settleMs: number) {
  await evaluateValue(
    page,
    `new Promise((resolve) => {
      const done = () => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, ${Math.max(0, settleMs)})));
      if (document.fonts && document.fonts.ready) {
        Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1200))]).then(done, done);
      } else {
        done();
      }
    })`,
  ).catch(() => {});
}

async function evaluateValue(page: ManagedPage, expression: string): Promise<unknown> {
  const res = await page.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text ?? "Page evaluation failed.");
  }
  return res.result?.value;
}
