import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CdpBrowserPool, ManagedPage } from "./cdp.ts";
import { applyPageEmulation, attachDiagnostics, attachFetchMocking } from "./cdp-helpers.ts";
import {
  buildAriaTreeExpression,
  buildInspectExpression,
  buildPageAuditExpression,
  isAriaTreeNodes,
  isElementInspection,
  isPageAuditResult,
  type InspectTarget,
} from "./inspect.ts";
import {
  defaultEmulationConfig,
  type AriaTreeNode,
  type ConsoleEntry,
  type ElementInspection,
  type EmulationConfig,
  type NetworkEntry,
  type NetworkFailure,
  type Rect,
  type StageShot,
  type ThemeScheme,
  type ViewportSpec,
} from "./model.ts";
import { cropImage, decodePng, encodePng, pngToDataUrl } from "./png.ts";

export interface CaptureOptions {
  url: string;
  viewport: ViewportSpec;
  theme: ThemeScheme;
  cacheDir: string;
  /** Extra milliseconds to wait after load for fonts/layout transitions to settle. */
  settleMs?: number;
  fullPage?: boolean;
  emulation?: EmulationConfig;
  pool?: CdpBrowserPool;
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
  emulation?: EmulationConfig;
  pool?: CdpBrowserPool;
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
  constructor(private readonly defaultPool?: CdpBrowserPool) {}

  private poolOf(override?: CdpBrowserPool): CdpBrowserPool {
    const pool = override ?? this.defaultPool;
    if (!pool) throw new Error("No CDP browser pool configured.");
    return pool;
  }

  async close(): Promise<void> {
    if (this.defaultPool) await this.defaultPool.close();
  }

  async captureShot(options: CaptureOptions & { persistent?: boolean }): Promise<StageShot> {
    const pool = this.poolOf(options.pool);
    const page = await pool.openPage({ persistent: options.persistent });
    try {
      const { consoleErrors, consoleLogs, networkFailures, networkEntries } = await this.prepareAndNavigate(
        page,
        options.url,
        options.viewport,
        options.theme,
        options.settleMs ?? DEFAULT_SETTLE_MS,
        options.emulation,
      );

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
        consoleLogs,
        networkFailures,
        networkEntries,
        a11yIssues: audit.a11yIssues,
      };
    } finally {
      await page.close();
    }
  }

  async inspectTarget(options: InspectShotOptions & { persistent?: boolean }): Promise<InspectShotResult> {
    const pool = this.poolOf(options.pool);
    const page = await pool.openPage({ persistent: options.persistent });
    try {
      await this.prepareAndNavigate(page, options.url, options.viewport, options.theme, options.settleMs ?? DEFAULT_SETTLE_MS, options.emulation);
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

  async evaluateOnUrl(options: {
    url: string;
    expression: string;
    viewport: ViewportSpec;
    theme: ThemeScheme;
    emulation?: EmulationConfig;
    persistent?: boolean;
    pool?: CdpBrowserPool;
  }): Promise<{ value: unknown; consoleLogs: ConsoleEntry[] }> {
    const pool = this.poolOf(options.pool);
    const page = await pool.openPage({ persistent: options.persistent });
    try {
      const { consoleLogs } = await this.prepareAndNavigate(page, options.url, options.viewport, options.theme, DEFAULT_SETTLE_MS, options.emulation);
      const value = await evaluateValue(page, options.expression);
      return { value, consoleLogs };
    } finally {
      await page.close();
    }
  }

  async ariaTreeOnUrl(options: {
    url: string;
    viewport: ViewportSpec;
    theme: ThemeScheme;
    rootSelector?: string;
    interactiveOnly?: boolean;
    maxNodes?: number;
    emulation?: EmulationConfig;
    persistent?: boolean;
    pool?: CdpBrowserPool;
  }): Promise<{ url: string; title: string; nodes: AriaTreeNode[] }> {
    const pool = this.poolOf(options.pool);
    const page = await pool.openPage({ persistent: options.persistent });
    try {
      await this.prepareAndNavigate(page, options.url, options.viewport, options.theme, DEFAULT_SETTLE_MS, options.emulation);
      const title = String((await evaluateValue(page, "document.title || ''").catch(() => "")) ?? "");
      const raw = await evaluateValue(
        page,
        buildAriaTreeExpression({
          rootSelector: options.rootSelector,
          interactiveOnly: options.interactiveOnly,
          maxNodes: options.maxNodes,
        }),
      );
      return { url: options.url, title, nodes: isAriaTreeNodes(raw) ? raw : [] };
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
    emulation: EmulationConfig = defaultEmulationConfig(),
  ): Promise<{ consoleErrors: ConsoleEntry[]; consoleLogs: ConsoleEntry[]; networkFailures: NetworkFailure[]; networkEntries: NetworkEntry[] }> {
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    const offMock = attachFetchMocking(page, () => emulation.mocks ?? []);
    const diag = attachDiagnostics(page);
    await applyPageEmulation(page, viewport, theme, emulation);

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

    // Wait for fonts, two animation frames, and pending response bodies to settle.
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

    offMock();
    diag.detach();

    return {
      consoleErrors: diag.consoleErrors(),
      consoleLogs: [...diag.consoleLogs],
      networkFailures: diag.networkFailures(),
      networkEntries: [...diag.networkEntries],
    };
  }
}

async function evaluateValue(page: ManagedPage, expression: string): Promise<unknown> {
  const res = await page.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Page evaluation failed.");
  }
  return res.result?.value;
}
