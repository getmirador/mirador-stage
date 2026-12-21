import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BrowserInfo } from "./model.ts";

const LAUNCH_TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 25_000;
const IDLE_SHUTDOWN_MS = 3 * 60 * 1000;

interface PendingCommand {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type CdpEventHandler = (params: Record<string, unknown>) => void;

/** Discovers a locally installed Chromium-based browser or Playwright Chromium cache without downloading anything. */
export function discoverBrowser(env: Record<string, string | undefined> = process.env): BrowserInfo {
  const override = env.STAGE_CHROME_PATH?.trim();
  if (override) {
    if (existsSync(override)) {
      return { available: true, executablePath: override, label: basename(override) };
    }
    return { available: false, executablePath: null, label: null, error: `STAGE_CHROME_PATH does not exist: ${override}` };
  }

  const candidates: { path: string; label: string }[] = [];
  if (process.platform === "darwin") {
    candidates.push(
      { path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", label: "Google Chrome" },
      { path: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary", label: "Chrome Canary" },
      { path: "/Applications/Chromium.app/Contents/MacOS/Chromium", label: "Chromium" },
      { path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", label: "Brave" },
      { path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", label: "Microsoft Edge" },
    );
  } else if (process.platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((v): v is string => Boolean(v));
    for (const root of roots) {
      candidates.push(
        { path: join(root, "Google", "Chrome", "Application", "chrome.exe"), label: "Google Chrome" },
        { path: join(root, "Microsoft", "Edge", "Application", "msedge.exe"), label: "Microsoft Edge" },
        { path: join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), label: "Brave" },
      );
    }
  } else {
    for (const [cmd, label] of [
      ["google-chrome", "Google Chrome"],
      ["google-chrome-stable", "Google Chrome"],
      ["chromium", "Chromium"],
      ["chromium-browser", "Chromium"],
      ["brave-browser", "Brave"],
      ["microsoft-edge", "Microsoft Edge"],
    ] as const) {
      const resolved = Bun.which(cmd);
      if (resolved) candidates.push({ path: resolved, label });
    }
  }

  for (const candidate of candidates) {
    if (existsSync(candidate.path)) {
      return { available: true, executablePath: candidate.path, label: candidate.label };
    }
  }

  const playwrightBinary = findPlaywrightChromium(env);
  if (playwrightBinary) {
    return { available: true, executablePath: playwrightBinary, label: "Playwright Chromium" };
  }

  return {
    available: false,
    executablePath: null,
    label: null,
    error: "No local Chrome, Chromium, Brave, Edge, or Playwright Chromium binary found. Install Chrome or set STAGE_CHROME_PATH.",
  };
}

function findPlaywrightChromium(env: Record<string, string | undefined>): string | null {
  const cacheRoot =
    env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== "0"
      ? env.PLAYWRIGHT_BROWSERS_PATH
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Caches", "ms-playwright")
        : process.platform === "win32"
          ? join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ms-playwright")
          : join(homedir(), ".cache", "ms-playwright");

  if (!existsSync(cacheRoot)) return null;
  let dirs: string[];
  try {
    dirs = readdirSync(cacheRoot)
      .filter((name) => name.startsWith("chromium-") || name.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
  } catch {
    return null;
  }

  const relativeCandidates =
    process.platform === "darwin"
      ? [
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
          "chrome-headless-shell-mac-arm64/chrome-headless-shell",
          "chrome-headless-shell-mac/chrome-headless-shell",
        ]
      : process.platform === "win32"
        ? ["chrome-win/chrome.exe", "chrome-win64/chrome.exe", "chrome-headless-shell-win64/chrome-headless-shell.exe"]
        : ["chrome-linux/chrome", "chrome-linux64/chrome", "chrome-headless-shell-linux64/chrome-headless-shell"];

  for (const dir of dirs) {
    for (const rel of relativeCandidates) {
      const full = join(cacheRoot, dir, rel);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/** Launches a visible (headed) Chromium window against the exact same persistent profile for OAuth/SSO/2FA logins. */
export function launchVisibleChrome(profileDir: string, url: string): {
  proc: Bun.Subprocess<"ignore", "ignore", "ignore">;
  close: () => Promise<void>;
} {
  const info = discoverBrowser();
  if (!info.available || !info.executablePath) {
    throw new Error(info.error ?? "No local Chromium browser available.");
  }
  if (basename(info.executablePath).includes("headless-shell")) {
    throw new Error("The discovered Chromium binary is headless-shell only. Install Google Chrome or Chromium to open a visible login window.");
  }
  mkdirSync(profileDir, { recursive: true });
  const proc = Bun.spawn(
    [
      info.executablePath,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      url || "about:blank",
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  return {
    proc,
    close: async () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      await raceTimeout(proc.exited.catch(() => 0), 3000);
    },
  };
}

/** Direct CDP client speaking JSON-RPC over Bun's native WebSocket to a locally spawned headless Chromium. */
export class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, Set<CdpEventHandler>>();
  private closed = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly onClosed: () => void,
  ) {
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
      let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP command failed"));
        else entry.resolve(msg.result);
      } else if (typeof msg.method === "string") {
        const scopedKey = msg.sessionId ? `${msg.sessionId}:${msg.method}` : msg.method;
        this.emit(scopedKey, msg.params ?? {});
        if (msg.sessionId) this.emit(msg.method, { ...(msg.params ?? {}), _sessionId: msg.sessionId });
      }
    });

    ws.addEventListener("close", () => this.handleClose(new Error("Browser CDP WebSocket closed.")));
    ws.addEventListener("error", () => this.handleClose(new Error("Browser CDP WebSocket error.")));
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  private emit(key: string, params: Record<string, unknown>) {
    const set = this.listeners.get(key);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(params);
      } catch {
        // Keep CDP event dispatch resilient.
      }
    }
  }

  private handleClose(error: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.onClosed();
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    if (!this.isOpen) return Promise.reject(new Error("CDP connection is closed."));
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  on(method: string, handler: CdpEventHandler, sessionId?: string): () => void {
    const key = sessionId ? `${sessionId}:${method}` : method;
    const set = this.listeners.get(key) ?? new Set<CdpEventHandler>();
    set.add(handler);
    this.listeners.set(key, set);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.listeners.delete(key);
    };
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // Ignore already-closed sockets.
    }
  }
}

export interface ManagedPage {
  targetId: string;
  sessionId: string;
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  on(method: string, handler: CdpEventHandler): () => void;
  detach(): Promise<void>;
  close(): Promise<void>;
}

export interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  openerId?: string;
  browserContextId?: string;
}

/** Manages one lazily-launched headless Chromium process with idle shutdown and optional persistent browser profile. */
export class CdpBrowserPool {
  private proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private client: CdpClient | null = null;
  private tempUserDataDir: string | null = null;
  private launching: Promise<CdpClient> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activePages = 0;
  private readonly onProcessExit = () => {
    this.killSync();
  };

  constructor(readonly persistentProfileDir?: string) {}

  get isRunning(): boolean {
    return this.client?.isOpen === true || this.proc !== null;
  }

  async openPage(options: { persistent?: boolean; url?: string } = {}): Promise<ManagedPage> {
    this.clearIdleTimer();
    const client = await this.ensureClient();
    let browserContextId: string | undefined;
    if (!options.persistent) {
      const created = await client.send<{ browserContextId: string }>("Target.createBrowserContext", {
        disposeOnDetach: true,
      });
      browserContextId = created.browserContextId;
    }
    const { targetId } = await client.send<{ targetId: string }>("Target.createTarget", {
      url: options.url ?? "about:blank",
      // Of the pages sharing a window only the front one runs; Chrome never answers for the others, so each gets its own.
      ...(browserContextId ? { browserContextId } : { newWindow: true }),
    });
    return this.attachPage(client, targetId, browserContextId);
  }

  async attachExistingTarget(targetId: string): Promise<ManagedPage> {
    this.clearIdleTimer();
    const client = await this.ensureClient();
    return this.attachPage(client, targetId, undefined, false);
  }

  async enableTargetDiscovery(): Promise<void> {
    const client = await this.ensureClient();
    await client.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
  }

  async listPageTargets(): Promise<TargetInfo[]> {
    if (!this.client?.isOpen) return [];
    const res = await this.client.send<{ targetInfos?: TargetInfo[] }>("Target.getTargets").catch(() => ({ targetInfos: [] }));
    return (res.targetInfos ?? []).filter((t) => t.type === "page");
  }

  async closeTarget(targetId: string): Promise<void> {
    if (!this.client?.isOpen) return;
    await this.client.send("Target.closeTarget", { targetId }, undefined, 3000).catch(() => {});
  }

  onBrowserEvent(method: string, handler: CdpEventHandler): () => void {
    if (!this.client?.isOpen) return () => {};
    return this.client.on(method, handler);
  }

  private async attachPage(
    client: CdpClient,
    targetId: string,
    browserContextId?: string,
    closeTargetOnClose = true,
  ): Promise<ManagedPage> {
    const { sessionId } = await client.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });

    this.activePages++;
    let closed = false;
    const unsubs: (() => void)[] = [];

    return {
      targetId,
      sessionId,
      send: <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number) =>
        client.send<T>(method, params, sessionId, timeoutMs),
      on: (method: string, handler: CdpEventHandler) => {
        const off = client.on(method, handler, sessionId);
        unsubs.push(off);
        return off;
      },
      detach: async () => {
        if (closed) return;
        closed = true;
        for (const off of unsubs) off();
        try {
          if (client.isOpen) {
            await client.send("Target.detachFromTarget", { sessionId }, undefined, 2000).catch(() => {});
          }
        } finally {
          this.activePages = Math.max(0, this.activePages - 1);
          if (this.activePages === 0) this.scheduleIdleShutdown();
        }
      },
      close: async () => {
        if (closed) return;
        closed = true;
        for (const off of unsubs) off();
        try {
          if (client.isOpen) {
            if (closeTargetOnClose) {
              await client.send("Target.closeTarget", { targetId }, undefined, 3000).catch(() => {});
            } else {
              await client.send("Target.detachFromTarget", { sessionId }, undefined, 2000).catch(() => {});
            }
            if (browserContextId) {
              await client.send("Target.disposeBrowserContext", { browserContextId }, undefined, 3000).catch(() => {});
            }
          }
        } finally {
          this.activePages = Math.max(0, this.activePages - 1);
          if (this.activePages === 0) this.scheduleIdleShutdown();
        }
      },
    };
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const client = this.client;
    const proc = this.proc;
    this.client = null;
    if (client) {
      await client.send("Browser.close", {}, undefined, 2000).catch(() => {});
      client.close();
    }
    this.killSync();
    if (proc) {
      const exited = await raceTimeout(proc.exited.catch(() => 0), 3000);
      if (exited === "timeout") {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await raceTimeout(proc.exited.catch(() => 0), 1000);
      }
    }
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown() {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.activePages === 0) void this.close();
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  private ensureClient(): Promise<CdpClient> {
    if (this.client?.isOpen) return Promise.resolve(this.client);
    if (this.launching) return this.launching;
    this.launching = this.launch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  private async launch(): Promise<CdpClient> {
    const info = discoverBrowser();
    if (!info.available || !info.executablePath) {
      throw new Error(info.error ?? "No local Chromium browser available.");
    }

    let userDataDir: string;
    if (this.persistentProfileDir) {
      mkdirSync(this.persistentProfileDir, { recursive: true });
      userDataDir = this.persistentProfileDir;
      this.tempUserDataDir = null;
    } else {
      userDataDir = mkdtempSync(join(tmpdir(), "mirador-stage-chrome-"));
      this.tempUserDataDir = userDataDir;
    }

    const isHeadlessShell = basename(info.executablePath).includes("headless-shell");
    const userAgent = normalChromeUserAgent(info.executablePath);
    const args = [
      ...(isHeadlessShell ? [] : ["--headless=new"]),
      // Headless Chrome otherwise exposes navigator.webdriver as true, which agent-detection scripts read.
      "--disable-blink-features=AutomationControlled",
      ...(userAgent ? [`--user-agent=${userAgent}`] : []),
      "--remote-debugging-port=0",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      "--disable-component-update",
      "--mute-audio",
      "--hide-scrollbars",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ];

    const proc = Bun.spawn([info.executablePath, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;
    process.once("exit", this.onProcessExit);

    try {
      const wsUrl = await waitForDevToolsWsUrl(proc.stderr, LAUNCH_TIMEOUT_MS);
      const ws = await openWebSocket(wsUrl, 5000);
      const client = new CdpClient(ws, () => {
        if (this.client === client) this.client = null;
      });
      this.client = client;
      return client;
    } catch (error) {
      this.killSync();
      throw error;
    }
  }

  private killSync() {
    process.off("exit", this.onProcessExit);
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
    const dir = this.tempUserDataDir;
    this.tempUserDataDir = null;
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}

/** Builds the non-headless Chrome user agent for this browser so the launch flag does not reveal "HeadlessChrome". */
function normalChromeUserAgent(executablePath: string): string | null {
  let output = "";
  try {
    output = Bun.spawnSync([executablePath, "--version"]).stdout.toString();
  } catch {
    return null;
  }
  const major = /(\d+)\.\d+/.exec(output)?.[1];
  if (!major) return null;
  const platform =
    process.platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : process.platform === "win32"
        ? "Windows NT 10.0; Win64; x64"
        : process.arch === "arm64"
          ? "X11; Linux aarch64"
          : "X11; Linux x86_64";
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

async function waitForDevToolsWsUrl(stderr: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string> {
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for Chrome DevTools endpoint. Stderr:\n${buffer.slice(-800)}`);
      }
      const chunk = await raceTimeout(reader.read(), remaining);
      if (chunk === "timeout") {
        throw new Error(`Timed out waiting for Chrome DevTools endpoint. Stderr:\n${buffer.slice(-800)}`);
      }
      if (chunk.done) {
        throw new Error(`Chrome exited before exposing a DevTools endpoint. Stderr:\n${buffer.slice(-800)}`);
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
      if (match?.[1]) return match[1];
    }
  } finally {
    reader.releaseLock();
  }
}

function openWebSocket(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`Timed out connecting to CDP WebSocket at ${url}`));
    }, timeoutMs);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve(ws);
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error(`Failed connecting to CDP WebSocket at ${url}`));
      },
      { once: true },
    );
  });
}

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
