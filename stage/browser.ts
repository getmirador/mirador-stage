import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConsoleEntry, ElementInspection, NetworkFailure, Rect, StageShot, ThemeScheme, ViewportSpec } from "./model.ts";
import { CdpBrowserPool, type ManagedPage } from "./cdp.ts";
import { buildInspectExpression, buildPageAuditExpression, isElementInspection, isPageAuditResult, type InspectTarget } from "./inspect.ts";
import { cropImage, decodePng, encodePng, pngToDataUrl } from "./png.ts";

export interface CaptureOptions {
  url: string;
  viewport: ViewportSpec;
  theme: ThemeScheme;
  cacheDir: string;
  /** Extra milliseconds to wait after load for fonts/layout transitions to settle. */
  settleMs?: number;
  fullPage?: boolean;
}

export interface InspectShotOptions {
  url: string;
  viewport: ViewportSpec;
  theme: ThemeScheme;
  target: InspectTarget;
  cacheDir: string;
  /** Existing PNG bytes of the shot, to crop without taking a second screenshot when inspecting from a tab. */
  existingPngBytes?: Uint8Array;
  settleMs?: number;
}

export interface InspectShotResult {
  inspection: ElementInspection | null;
  box: Rect;
  cropPath: string | null;
  cropDataUrl: string | null;
  fullImagePath?: string;
}

const DEFAULT_SETTLE_MS = 200;
const NAV_TIMEOUT_MS = 20_000;

/** High-level browser capture & DOM inspection service backed by a shared direct-CDP Chromium pool. */
export class StageBrowser {
  constructor(private readonly pool = new CdpBrowserPool()) {}

  async close(): Promise<void> {
    await this.pool.close();
  }

  async captureShot(options: CaptureOptions & { persistent?: boolean }): Promise<StageShot> {
    const page = await this.pool.openPage({ persistent: options.persistent });
    try {
      const { consoleErrors, networkFailures } = await this.prepareAndNavigate(page, options.url, options.viewport, options.theme, options.settleMs ?? DEFAULT_SETTLE_MS);

      const auditRaw = await evaluateValue(page, buildPageAuditExpression(options.viewport.width <= 500));
      const audit = isPageAuditResult(auditRaw)
        ? auditRaw
        : { title: "", scrollWidth: options.viewport.width, scrollHeight: options.viewport.height, horizontalOverflow: false, a11yIssues: [] };

      const { data: base64 } = await page.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        ...(options.fullPage ? { captureBeyondViewport: true } : {}),
      });

      const pngBytes = new Uint8Array(Buffer.from(base64, "base64"));
      const decoded = decodePng(pngBytes);
      const id = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      mkdirSync(options.cacheDir, { recursive: true });
      const imagePath = join(options.cacheDir, `${id}.png`);
      writeFileSync(imagePath, pngBytes);

      return {
        id,
        url: options.url,
        title: audit.title || options.url,
        viewport: options.viewport,
        theme: options.theme,
        capturedAt: Date.now(),
        imagePath,
        imageDataUrl: pngToDataUrl(pngBytes),
        width: decoded.width,
        height: decoded.height,
        dpr: options.viewport.dpr,
        scrollWidth: audit.scrollWidth,
        scrollHeight: audit.scrollHeight,
        horizontalOverflow: audit.horizontalOverflow,
        consoleErrors,
        networkFailures,
        a11yIssues: audit.a11yIssues,
      };
    } finally {
      await page.close();
    }
  }

  async inspectTarget(options: InspectShotOptions & { persistent?: boolean }): Promise<InspectShotResult> {
    const page = await this.pool.openPage({ persistent: options.persistent });
    try {
      await this.prepareAndNavigate(page, options.url, options.viewport, options.theme, options.settleMs ?? DEFAULT_SETTLE_MS);
      const raw = await evaluateValue(page, buildInspectExpression(options.target));
      const inspection = isElementInspection(raw) ? raw : null;

      let pngBytes = options.existingPngBytes;
      let fullImagePath: string | undefined;
      if (!pngBytes) {
        const { data: base64 } = await page.send<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          fromSurface: true,
        });
        pngBytes = new Uint8Array(Buffer.from(base64, "base64"));
        mkdirSync(options.cacheDir, { recursive: true });
        fullImagePath = join(options.cacheDir, `inspect-full-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
        writeFileSync(fullImagePath, pngBytes);
      }

      const fallbackBox: Rect =
        options.target.kind === "box"
          ? options.target.box
          : options.target.kind === "point"
            ? { x: Math.max(0, options.target.x - 24), y: Math.max(0, options.target.y - 24), width: 48, height: 48 }
            : { x: 0, y: 0, width: options.viewport.width, height: options.viewport.height };

      const box =
        options.target.kind === "box"
          ? options.target.box
          : inspection && inspection.rect.width > 0 && inspection.rect.height > 0
            ? inspection.rect
            : fallbackBox;

      const decoded = decodePng(pngBytes);
      const scale = decoded.width / Math.max(1, options.viewport.width);
      const cropped = cropImage(decoded, box, { padding: 32, highlightBox: true, scale });
      const cropBytes = encodePng(cropped);

      mkdirSync(options.cacheDir, { recursive: true });
      const cropPath = join(options.cacheDir, `pin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
      writeFileSync(cropPath, cropBytes);

      return {
        inspection,
        box,
        cropPath,
        cropDataUrl: pngToDataUrl(cropBytes),
        fullImagePath,
      };
    } finally {
      await page.close();
    }
  }

  private async prepareAndNavigate(
    page: ManagedPage,
    url: string,
    viewport: ViewportSpec,
    theme: ThemeScheme,
    settleMs: number,
  ): Promise<{ consoleErrors: ConsoleEntry[]; networkFailures: NetworkFailure[] }> {
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.dpr,
      mobile: viewport.width <= 500,
    });
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }],
    });

    const consoleErrors: ConsoleEntry[] = [];
    const networkFailures: NetworkFailure[] = [];
    const requests = new Map<string, { url: string; method: string }>();

    page.on("Runtime.consoleAPICalled", (params) => {
      const type = String(params.type ?? "");
      if (type !== "error" && type !== "warning") return;
      if (consoleErrors.length >= 40) return;
      const args = Array.isArray(params.args) ? (params.args as { value?: unknown; description?: string }[]) : [];
      const text = args
        .map((a) => (typeof a.value === "string" ? a.value : a.description ?? JSON.stringify(a.value)))
        .filter(Boolean)
        .join(" ")
        .slice(0, 400);
      const frames = (params.stackTrace as { callFrames?: { url?: string; lineNumber?: number }[] } | undefined)?.callFrames;
      consoleErrors.push({
        level: type === "error" ? "error" : "warning",
        text: text || `console.${type}`,
        url: frames?.[0]?.url || undefined,
        line: typeof frames?.[0]?.lineNumber === "number" ? frames[0].lineNumber + 1 : undefined,
      });
    });

    page.on("Runtime.exceptionThrown", (params) => {
      if (consoleErrors.length >= 40) return;
      const details = params.exceptionDetails as { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } } | undefined;
      const text = (details?.exception?.description || details?.text || "Uncaught exception").slice(0, 400);
      consoleErrors.push({
        level: "error",
        text,
        url: details?.url || undefined,
        line: typeof details?.lineNumber === "number" ? details.lineNumber + 1 : undefined,
      });
    });

    page.on("Network.requestWillBeSent", (params) => {
      const reqId = String(params.requestId ?? "");
      const req = params.request as { url?: string; method?: string } | undefined;
      if (reqId && req?.url) requests.set(reqId, { url: req.url, method: req.method ?? "GET" });
    });

    page.on("Network.responseReceived", (params) => {
      if (networkFailures.length >= 40) return;
      const reqId = String(params.requestId ?? "");
      const res = params.response as { url?: string; status?: number; statusText?: string } | undefined;
      if (res && typeof res.status === "number" && res.status >= 400) {
        const meta = requests.get(reqId);
        networkFailures.push({
          url: res.url ?? meta?.url ?? "",
          method: meta?.method ?? "GET",
          status: res.status,
          reason: res.statusText || `HTTP ${res.status}`,
        });
      }
    });

    page.on("Network.loadingFailed", (params) => {
      if (networkFailures.length >= 40) return;
      if (params.canceled) return;
      const reqId = String(params.requestId ?? "");
      const meta = requests.get(reqId);
      if (!meta) return;
      networkFailures.push({
        url: meta.url,
        method: meta.method,
        status: null,
        reason: String(params.errorText ?? "Network error"),
      });
    });

    let resolveLoad!: () => void;
    const loaded = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    const offLoad = page.on("Page.loadEventFired", () => resolveLoad());
    const timer = setTimeout(() => resolveLoad(), NAV_TIMEOUT_MS);

    try {
      const nav = await page.send<{ errorText?: string }>("Page.navigate", { url });
      if (nav.errorText) {
        throw new Error(`Could not open ${url}: ${nav.errorText}`);
      }
      await loaded;
    } finally {
      clearTimeout(timer);
      offLoad();
    }

    // Wait for fonts and two animation frames so CSS/canvas paint settles cleanly.
    await evaluateValue(
      page,
      `new Promise((resolve) => {
        const finish = () => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, ${Math.max(0, settleMs)})));
        if (document.fonts && document.fonts.ready) {
          Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]).then(finish, finish);
        } else {
          finish();
        }
      })`,
    ).catch(() => {});

    return { consoleErrors, networkFailures };
  }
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
