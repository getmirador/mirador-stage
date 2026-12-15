import type { ManagedPage } from "./cdp.ts";
import {
  defaultEmulationConfig,
  matchesUrlPattern,
  type ConsoleEntry,
  type ConsoleLevel,
  type EmulationConfig,
  type MockRouteRule,
  type NetworkEntry,
  type NetworkFailure,
  type NetworkThrottlePreset,
  type ThemeScheme,
  type ViewportSpec,
} from "./model.ts";

const MAX_CONSOLE_ENTRIES = 120;
const MAX_NETWORK_ENTRIES = 150;
const MAX_BODY_CHARS = 32_000;

// Agent-detection scripts flag presses under 50 ms after the last pointer move and holds under 15 ms.
const CLICK_MOVE_PAUSE_MS = 80;
const CLICK_HOLD_MS = 60;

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
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

const EDIT_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  v: "paste",
  x: "cut",
  z: "undo",
  y: "redo",
};

export function modifierBitmask(modifiers?: string[]): number {
  let mask = 0;
  for (const raw of modifiers ?? []) {
    const m = raw.trim().toLowerCase();
    if (m === "alt" || m === "option") mask |= 1;
    else if (m === "control" || m === "ctrl") mask |= 2;
    else if (m === "meta" || m === "cmd" || m === "command" || m === "super") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}

export function parseKeyChord(rawKey: string, extraModifiers?: string[]): { key: string; modifiers: number } {
  let modifiers = modifierBitmask(extraModifiers);
  const trimmed = rawKey.trim();
  if (!trimmed.includes("+") || trimmed === "+") {
    return { key: trimmed || rawKey, modifiers };
  }
  const parts = trimmed.split("+");
  const keyPart = parts.pop()!;
  modifiers |= modifierBitmask(parts);
  return { key: keyPart, modifiers };
}

export async function dispatchKeyChord(page: ManagedPage, rawKey: string, extraModifiers?: string[]): Promise<void> {
  const { key, modifiers } = parseKeyChord(rawKey, extraModifiers);
  const def = SPECIAL_KEYS[key];
  if (def) {
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: def.key,
      code: def.code,
      modifiers,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.windowsVirtualKeyCode,
      ...(def.text && modifiers === 0 ? { text: def.text, unmodifiedText: def.text } : {}),
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: def.key,
      code: def.code,
      modifiers,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.windowsVirtualKeyCode,
    });
    return;
  }

  if (key.length === 1 && modifiers === 0) {
    await page.send("Input.insertText", { text: key });
    return;
  }

  if (key.length === 1) {
    const lower = key.toLowerCase();
    const isAccel = (modifiers & 4) !== 0 || (modifiers & 2) !== 0;
    const isShift = (modifiers & 8) !== 0;
    const cmd = isAccel ? (lower === "z" && isShift ? "redo" : EDIT_COMMANDS[lower]) : undefined;
    const upperCode = /^[a-z]$/.test(lower) ? `Key${lower.toUpperCase()}` : /^[0-9]$/.test(lower) ? `Digit${lower}` : undefined;
    const vk = /^[a-z0-9]$/.test(lower) ? lower.toUpperCase().charCodeAt(0) : key.charCodeAt(0);
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      ...(upperCode ? { code: upperCode } : {}),
      modifiers,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      ...(cmd ? { commands: [cmd] } : {}),
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      ...(upperCode ? { code: upperCode } : {}),
      modifiers,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    return;
  }

  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key, modifiers });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, modifiers });
}

export async function dispatchMouseClick(
  page: ManagedPage,
  x: number,
  y: number,
  options: { button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: string[] } = {},
): Promise<void> {
  const button = options.button ?? "left";
  const count = Math.max(1, options.clickCount ?? 1);
  const modifiers = modifierBitmask(options.modifiers);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
  await new Promise((resolve) => setTimeout(resolve, CLICK_MOVE_PAUSE_MS));
  for (let i = 1; i <= count; i++) {
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i, modifiers });
    await new Promise((resolve) => setTimeout(resolve, CLICK_HOLD_MS));
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i, modifiers });
  }
}

export async function dispatchMouseDrag(
  page: ManagedPage,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  steps = 8,
): Promise<void> {
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: fromX, y: fromY });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: fromX, y: fromY, button: "left", clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = fromX + (toX - fromX) * t;
    const y = fromY + (toY - fromY) * t;
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 1 });
    await new Promise((r) => setTimeout(r, 15));
  }
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: toX, y: toY, button: "left", clickCount: 1 });
}

export function networkThrottleParams(preset: NetworkThrottlePreset): {
  offline: boolean;
  latency: number;
  downloadThroughput: number;
  uploadThroughput: number;
} {
  switch (preset) {
    case "offline":
      return { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 };
    case "slow-3g":
      return { offline: false, latency: 400, downloadThroughput: (500 * 1024) / 8, uploadThroughput: (500 * 1024) / 8 };
    case "fast-3g":
      return { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 };
    case "online":
    default:
      return { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
  }
}

export async function applyPageEmulation(
  page: ManagedPage,
  viewport: ViewportSpec,
  theme: ThemeScheme,
  emulation: EmulationConfig = defaultEmulationConfig(),
): Promise<void> {
  const isMobile = viewport.width <= 500;
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.dpr,
    mobile: isMobile,
  });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: isMobile }).catch(() => {});
  await page.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: theme },
      { name: "prefers-reduced-motion", value: emulation.reducedMotion ? "reduce" : "no-preference" },
    ],
  });
  await page.send("Network.emulateNetworkConditions", networkThrottleParams(emulation.throttle)).catch(() => {});
  await page.send("Network.setExtraHTTPHeaders", { headers: emulation.extraHeaders ?? {} }).catch(() => {});
  await hideHeadlessUserAgent(page);

  const activeMocks = (emulation.mocks ?? []).filter((m) => m.enabled !== false && m.urlPattern.trim() !== "");
  if (activeMocks.length > 0) {
    await page.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }).catch(() => {});
  } else {
    await page.send("Fetch.disable").catch(() => {});
  }
}

async function hideHeadlessUserAgent(page: ManagedPage): Promise<void> {
  const res = await page
    .send<{ result?: { value?: string } }>("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true })
    .catch(() => null);
  const userAgent = res?.result?.value;
  if (typeof userAgent === "string" && userAgent.includes("HeadlessChrome")) {
    await page.send("Emulation.setUserAgentOverride", { userAgent: userAgent.replace("HeadlessChrome", "Chrome") }).catch(() => {});
  }
}

export function attachFetchMocking(page: ManagedPage, getMocks: () => MockRouteRule[]): () => void {
  return page.on("Fetch.requestPaused", (params) => {
    const requestId = String(params.requestId ?? "");
    if (!requestId) return;
    const req = params.request as { url?: string; method?: string } | undefined;
    const url = req?.url ?? "";
    const method = (req?.method ?? "GET").toUpperCase();
    const mocks = getMocks().filter((m) => m.enabled !== false && m.urlPattern.trim() !== "");
    const match = mocks.find((rule) => {
      if (rule.method && rule.method.trim().toUpperCase() !== method) return false;
      return matchesUrlPattern(url, rule.urlPattern);
    });

    if (!match) {
      void page.send("Fetch.continueRequest", { requestId }).catch(() => {});
      return;
    }

    if (match.block) {
      void page.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
      return;
    }

    const headers: { name: string; value: string }[] = [];
    const customHeaders = match.headers ?? {};
    let hasContentType = false;
    for (const [name, value] of Object.entries(customHeaders)) {
      if (name.toLowerCase() === "content-type") hasContentType = true;
      headers.push({ name, value });
    }
    if (!hasContentType) {
      headers.push({ name: "Content-Type", value: match.contentType || "application/json; charset=utf-8" });
    }
    const bodyBase64 = Buffer.from(match.body ?? "", "utf8").toString("base64");
    void page
      .send("Fetch.fulfillRequest", {
        requestId,
        responseCode: match.status ?? 200,
        responseHeaders: headers,
        body: bodyBase64,
      })
      .catch(() => {});
  });
}

export interface DiagnosticsCollector {
  readonly consoleLogs: ConsoleEntry[];
  readonly networkEntries: NetworkEntry[];
  readonly inFlightCount: number;
  consoleErrors(): ConsoleEntry[];
  networkFailures(): NetworkFailure[];
  getResponseBody(requestId: string): Promise<string | undefined>;
  clear(): void;
  detach(): void;
}

function normalizeConsoleLevel(raw: string): ConsoleLevel {
  if (raw === "error" || raw === "assert") return "error";
  if (raw === "warning") return "warning";
  if (raw === "info") return "info";
  if (raw === "debug" || raw === "trace") return "debug";
  return "log";
}

function shouldCaptureResponseBody(entry: NetworkEntry): boolean {
  const rt = (entry.resourceType ?? "").toLowerCase();
  if (rt === "xhr" || rt === "fetch" || rt === "document") return true;
  const mime = (entry.mimeType ?? "").toLowerCase();
  return mime.includes("json") || mime.includes("text/") || mime.includes("xml") || mime.includes("graphql");
}

function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v.slice(0, 500);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Captures full console logs and full network waterfall (including request & response bodies) on a CDP page. */
export function attachDiagnostics(page: ManagedPage): DiagnosticsCollector {
  const consoleLogs: ConsoleEntry[] = [];
  const networkEntries: NetworkEntry[] = [];
  const byRequestId = new Map<string, NetworkEntry>();
  const inFlight = new Set<string>();

  const pushConsole = (entry: ConsoleEntry) => {
    if (consoleLogs.length >= MAX_CONSOLE_ENTRIES) consoleLogs.shift();
    consoleLogs.push(entry);
  };

  const pushNetwork = (entry: NetworkEntry) => {
    if (networkEntries.length >= MAX_NETWORK_ENTRIES) {
      const removed = networkEntries.shift();
      if (removed) byRequestId.delete(removed.id);
    }
    networkEntries.push(entry);
    byRequestId.set(entry.id, entry);
  };

  const unsubs: (() => void)[] = [];

  unsubs.push(
    page.on("Runtime.consoleAPICalled", (params) => {
      const level = normalizeConsoleLevel(String(params.type ?? "log"));
      const args = Array.isArray(params.args) ? (params.args as { value?: unknown; description?: string; preview?: { properties?: { name: string; value?: string }[] } }[]) : [];
      const text = args
        .map((a) => {
          if (typeof a.value === "string") return a.value;
          if (a.value !== undefined) return JSON.stringify(a.value);
          if (a.preview?.properties && a.preview.properties.length > 0) {
            const props = a.preview.properties.map((p) => `${p.name}: ${p.value ?? "?"}`).join(", ");
            return `{ ${props} }`;
          }
          return a.description ?? "";
        })
        .filter(Boolean)
        .join(" ")
        .slice(0, 800);
      const frames = (params.stackTrace as { callFrames?: { url?: string; lineNumber?: number }[] } | undefined)?.callFrames;
      pushConsole({
        level,
        text: text || `console.${level}`,
        url: frames?.[0]?.url || undefined,
        line: typeof frames?.[0]?.lineNumber === "number" ? frames[0].lineNumber + 1 : undefined,
        timestamp: Date.now(),
      });
    }),
  );

  unsubs.push(
    page.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails as { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } } | undefined;
      const text = (details?.exception?.description || details?.text || "Uncaught exception").slice(0, 800);
      pushConsole({
        level: "error",
        text,
        url: details?.url || undefined,
        line: typeof details?.lineNumber === "number" ? details.lineNumber + 1 : undefined,
        timestamp: Date.now(),
      });
    }),
  );

  unsubs.push(
    page.on("Network.requestWillBeSent", (params) => {
      const reqId = String(params.requestId ?? "");
      const req = params.request as { url?: string; method?: string; headers?: unknown; postData?: string } | undefined;
      if (!reqId || !req?.url) return;
      if (req.url.startsWith("data:")) return;
      inFlight.add(reqId);
      const existing = byRequestId.get(reqId);
      if (existing) {
        existing.url = req.url;
        existing.method = req.method ?? existing.method;
        return;
      }
      pushNetwork({
        id: reqId,
        url: req.url,
        method: req.method ?? "GET",
        resourceType: typeof params.type === "string" ? params.type : undefined,
        status: null,
        failed: false,
        requestHeaders: sanitizeHeaders(req.headers),
        requestBody: typeof req.postData === "string" ? req.postData.slice(0, 8_000) : undefined,
        startedAt: Date.now(),
      });
    }),
  );

  unsubs.push(
    page.on("Network.responseReceived", (params) => {
      const reqId = String(params.requestId ?? "");
      const res = params.response as { url?: string; status?: number; statusText?: string; mimeType?: string; headers?: unknown } | undefined;
      if (!reqId || !res) return;
      let entry = byRequestId.get(reqId);
      if (!entry && res.url && !res.url.startsWith("data:")) {
        entry = {
          id: reqId,
          url: res.url,
          method: "GET",
          resourceType: typeof params.type === "string" ? params.type : undefined,
          status: null,
          failed: false,
          startedAt: Date.now(),
        };
        pushNetwork(entry);
      }
      if (!entry) return;
      if (typeof params.type === "string" && !entry.resourceType) entry.resourceType = params.type;
      if (typeof res.status === "number") {
        entry.status = res.status;
        entry.statusText = res.statusText || undefined;
        if (res.status >= 400) {
          entry.failed = true;
          entry.reason = res.statusText || `HTTP ${res.status}`;
        }
      }
      entry.mimeType = res.mimeType || entry.mimeType;
      entry.responseHeaders = sanitizeHeaders(res.headers);
    }),
  );

  unsubs.push(
    page.on("Network.loadingFinished", (params) => {
      const reqId = String(params.requestId ?? "");
      inFlight.delete(reqId);
      const entry = byRequestId.get(reqId);
      if (!entry) return;
      entry.durationMs = Math.max(0, Date.now() - entry.startedAt);
      if (typeof params.encodedDataLength === "number") entry.encodedBytes = Math.round(params.encodedDataLength);
      if (shouldCaptureResponseBody(entry) && entry.responseBody === undefined) {
        void page
          .send<{ body?: string; base64Encoded?: boolean }>("Network.getResponseBody", { requestId: reqId }, 3000)
          .then((res) => {
            if (!res?.body) return;
            const text = res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body;
            entry.responseBody = text.slice(0, MAX_BODY_CHARS);
          })
          .catch(() => {});
      }
    }),
  );

  unsubs.push(
    page.on("Network.loadingFailed", (params) => {
      const reqId = String(params.requestId ?? "");
      inFlight.delete(reqId);
      if (params.canceled) return;
      const entry = byRequestId.get(reqId);
      if (!entry) return;
      entry.durationMs = Math.max(0, Date.now() - entry.startedAt);
      entry.failed = true;
      entry.reason = String(params.errorText ?? "Network error");
    }),
  );

  return {
    get consoleLogs() {
      return consoleLogs;
    },
    get networkEntries() {
      return networkEntries;
    },
    get inFlightCount() {
      return inFlight.size;
    },
    consoleErrors() {
      return consoleLogs.filter((c) => c.level === "error" || c.level === "warning");
    },
    networkFailures() {
      return networkEntries
        .filter((n) => n.failed || (n.status !== null && n.status >= 400))
        .map((n) => ({
          url: n.url,
          method: n.method,
          status: n.status,
          reason: n.reason ?? n.statusText ?? (n.status ? `HTTP ${n.status}` : "Network error"),
        }));
    },
    async getResponseBody(requestId: string) {
      const entry = byRequestId.get(requestId);
      if (entry?.responseBody !== undefined) return entry.responseBody;
      try {
        const res = await page.send<{ body?: string; base64Encoded?: boolean }>("Network.getResponseBody", { requestId }, 3000);
        if (!res?.body) return undefined;
        const text = res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body;
        const trimmed = text.slice(0, MAX_BODY_CHARS);
        if (entry) entry.responseBody = trimmed;
        return trimmed;
      } catch {
        return undefined;
      }
    },
    clear() {
      consoleLogs.length = 0;
      networkEntries.length = 0;
      byRequestId.clear();
      inFlight.clear();
    },
    detach() {
      for (const off of unsubs) off();
    },
  };
}
