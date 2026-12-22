import { isAbsolute, resolve, sep } from "node:path";
import type {
  CanvasActionContext,
  CanvasHost,
  CanvasToolContext,
  PluginActivityEvent,
  PluginBackgroundContext,
  PluginItem,
  WorkspaceTabContext,
} from "./mirador/api.ts";
import {
  hydrateItemData,
  outcomeOfDiff,
  outcomeOfSnap,
  StageController,
  summarizeDiffsForAgent,
  summarizeShotsForAgent,
} from "./stage/controller.ts";
import {
  formatAriaTree,
  formatDiagnosticPrompt,
  formatPinsPrompt,
  type A11yIssue,
  type ConsoleEntry,
  type ConsoleLevel,
  type EmulationConfig,
  type MockRouteRule,
  type NetworkEntry,
  type NetworkThrottlePreset,
  type Rect,
  type StageCanvasItemData,
  type ThemeMode,
  type ThemeScheme,
} from "./stage/model.ts";
import { parseActSteps } from "./stage/steps.ts";

const controller = new StageController();

/** Mirador has no unload hook for plugins, so only tests close the browsers the host launched. */
export function closeStageBrowsers(): Promise<void> {
  return controller.close();
}
let bgContext: PluginBackgroundContext | null = null;

function workspaceHandle(workspaceId: string): { storage: WorkspaceTabContext["storage"]; changed: () => void } | null {
  if (!bgContext) return null;
  try {
    const ctx = bgContext.inWorkspace(workspaceId);
    return { storage: ctx.storage, changed: () => ctx.changed() };
  } catch {
    return null;
  }
}

function notifyWorkspace(workspaceId: string) {
  workspaceHandle(workspaceId)?.changed();
}

function workspaceStorageOf(workspaceId: string, fallback: CanvasToolContext["storage"]) {
  return workspaceHandle(workspaceId)?.storage ?? fallback;
}

function safeEditorFile(workspaceFolder: string, rawFile: string): string | null {
  const full = isAbsolute(rawFile) ? resolve(rawFile) : resolve(workspaceFolder, rawFile);
  const root = resolve(workspaceFolder);
  if (full === root || full.startsWith(root + sep)) return full;
  return null;
}

function openFileInLocalEditor(filePath: string, line: number): boolean {
  const envEditor = (process.env.VISUAL || process.env.EDITOR || "").trim().split(/\s+/)[0];
  const candidates = [envEditor, "cursor", "code", "zed"].filter((c): c is string => Boolean(c));
  for (const cmd of candidates) {
    const bin = Bun.which(cmd);
    if (!bin) continue;
    const base = cmd.split("/").pop() ?? cmd;
    const args =
      base === "code" || base === "cursor" || base === "code-insiders"
        ? ["--goto", `${filePath}:${line}`]
        : base === "zed"
          ? [`${filePath}:${line}`]
          : [filePath];
    try {
      const child = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      child.unref();
      return true;
    } catch {
      // Try next candidate.
    }
  }
  if (process.platform === "darwin") {
    try {
      const child = Bun.spawn(["open", filePath], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return items.length > 0 ? items : undefined;
}

function asThemeMode(value: unknown): ThemeMode | undefined {
  return value === "light" || value === "dark" || value === "both" ? value : undefined;
}

function asThemeScheme(value: unknown): ThemeScheme | undefined {
  return value === "light" || value === "dark" ? value : undefined;
}

function asThrottle(value: unknown): NetworkThrottlePreset | undefined {
  return value === "online" || value === "fast-3g" || value === "slow-3g" || value === "offline" ? value : undefined;
}

function asConsoleLevel(value: unknown): ConsoleLevel | "all" | undefined {
  return value === "all" || value === "error" || value === "warning" || value === "info" || value === "log" || value === "debug"
    ? value
    : undefined;
}

function asRect(value: unknown): Rect | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Partial<Record<keyof Rect, unknown>>;
  if (typeof r.x !== "number" || typeof r.y !== "number" || typeof r.width !== "number" || typeof r.height !== "number") return undefined;
  return { x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) };
}

function asStringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && k.trim()) out[k.trim()] = v;
  }
  return out;
}

function asMockRules(value: unknown): MockRouteRule[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: MockRouteRule[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (typeof m.urlPattern !== "string" || !m.urlPattern.trim()) continue;
    out.push({
      id: typeof m.id === "string" && m.id.trim() ? m.id.trim() : `mock-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      urlPattern: m.urlPattern.trim(),
      ...(typeof m.method === "string" && m.method.trim() ? { method: m.method.trim().toUpperCase() } : {}),
      ...(m.block === true ? { block: true } : {}),
      status: typeof m.status === "number" ? m.status : 200,
      contentType: typeof m.contentType === "string" && m.contentType.trim() ? m.contentType : "application/json; charset=utf-8",
      body: typeof m.body === "string" ? m.body : "",
      ...(asStringMap(m.headers) ? { headers: asStringMap(m.headers) } : {}),
      enabled: m.enabled !== false,
    });
  }
  return out;
}

const host: CanvasHost<StageCanvasItemData> = {
  guidance: {
    summary:
      "interactive local browser, live screencast, DevTools console/network/eval, ARIA tree, DOM Point-and-Ask, visual diffs, and .stage.json suites; when building, driving, debugging, or verifying web UIs.",
    instructions:
      "Stage runs an isolated per-workspace headless Chrome session over CDP and publishes live snapshots and before/after diffs on the canvas. Use stage_tree to read the semantic ARIA tree with selectors before clicking, stage_act to drive multi-step flows (click, dblclick, rightclick, drag, fill, select, check, upload, press shortcuts, wait, assert, eval, tabs), stage_eval to inspect live JS/app state, stage_logs to query full console logs and network request/response bodies, stage_emulate for throttling/reduced-motion/API mocking, stage_snap & stage_diff for visual verification, stage_inspect for element CSS/box-model/component hints, and stage_suite to replay .stage.json or saved flows. Call plugin_guide({ plugin: \"stage\" }) for full usage advice.",
    often:
      "After editing a running web app's UI, run stage_diff, stage_act, stage_logs, or stage_snap to verify interactions, API responses, layout, themes, console errors, and accessibility visually on the canvas.",
  },

  items: {
    snap: {
      icon: "◫",
      placement: "page",
      opensWithRoom: { setting: "open-items" },
      outcome: (data) => (data.kind === "snap" ? outcomeOfSnap(data.shots) : undefined),
      listed: (item) => hydrateItemData(item.data),
    },
    diff: {
      icon: "◧",
      placement: "page",
      opensWithRoom: { setting: "open-items" },
      outcome: (data) => (data.kind === "diff" ? outcomeOfDiff(data.diffs) : undefined),
      listed: (item) => hydrateItemData(item.data),
    },
  },

  tools: {
    stage_snap: {
      description:
        "Capture a running local URL (or the current live interactive session) across viewports (desktop, tablet, mobile, or WxH) and light/dark themes. Returns PNG paths, console/network errors, overflow, and a11y issues, and publishes an interactive snapshot card to the canvas.",
      command: { description: "Snap a local URL across viewports and themes (e.g. url=http://localhost:5173)" },
      input: {
        type: "object",
        properties: {
          url: { type: "string", description: "Local URL to capture (e.g. http://localhost:5173). Uses the Stage tab's current URL if omitted." },
          viewports: {
            type: "array",
            items: { type: "string" },
            description: 'Viewport presets ("desktop", "tablet", "mobile") or custom "WxH" (e.g. "1280x800").',
          },
          theme: { type: "string", enum: ["light", "dark", "both"], description: 'Color scheme to emulate: "light", "dark", or "both".' },
          saveAsBaseline: { type: "boolean", description: "Save captured screenshots as the visual diff baseline for this URL." },
          fullPage: { type: "boolean", description: "Capture beyond the viewport height." },
          useLiveSession: { type: "boolean", description: "Snap the currently open live interactive browser page without re-navigating." },
          profile: { type: "string", description: 'Optional named auth profile (defaults to workspace active profile, e.g. "default", "admin").' },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const { shots } = await controller.capture(context.workspace.id, wsStorage, {
          url: typeof input.url === "string" && input.url.trim() ? input.url : undefined,
          viewports: asStringArray(input.viewports),
          themeMode: asThemeMode(input.theme),
          saveAsBaseline: input.saveAsBaseline === true,
          fullPage: input.fullPage === true,
          useLiveSession: input.useLiveSession === true,
          profile: typeof input.profile === "string" ? input.profile : undefined,
        });
        notifyWorkspace(context.workspace.id);

        const url = shots[0]?.url ?? String(input.url ?? "");
        const itemData = controller.preserveItemMedia(context.workspace.id, wsStorage, {
          kind: "snap",
          url,
          capturedAt: Date.now(),
          shots,
          pins: [],
        });
        context.publish({
          type: "snap",
          title: `Snapshot · ${controller.titleLabelOf(context.workspace.id, wsStorage, url)}`,
          data: itemData,
        });

        const header = input.saveAsBaseline
          ? `Captured ${shots.length} baseline ${shots.length === 1 ? "snapshot" : "snapshots"} for ${url}:`
          : `Captured ${shots.length} ${shots.length === 1 ? "snapshot" : "snapshots"} for ${url}:`;
        return `${header}\n${summarizeShotsForAgent(shots)}`;
      },
    },

    stage_act: {
      description:
        "Drive the workspace's persistent live browser session through one or more steps (click, dblclick, rightclick, drag, hover, fill, type, press chords like Meta+a, select, check, upload, scroll, wait for selector/text/networkIdle, assert, eval, navigate, back/forward/reload, newTab/switchTab/closeTab). Preserves cookies, modals, and SPA state and publishes an interactive snapshot or diff on the canvas.",
      input: {
        type: "object",
        required: ["steps"],
        properties: {
          url: { type: "string", description: "Optional URL to open before running steps; omit to continue on the currently open live page." },
          viewport: { type: "string", description: 'Viewport preset ("desktop", "tablet", "mobile") or "WxH".' },
          theme: { type: "string", enum: ["light", "dark"], description: "Color scheme to emulate." },
          profile: { type: "string", description: "Optional named auth session profile." },
          steps: {
            type: "array",
            description: "Ordered list of browser actions to execute.",
            items: {
              type: "object",
              required: ["action"],
              properties: {
                action: {
                  type: "string",
                  enum: [
                    "navigate",
                    "click",
                    "dblclick",
                    "rightclick",
                    "hover",
                    "drag",
                    "fill",
                    "type",
                    "press",
                    "select",
                    "check",
                    "upload",
                    "scroll",
                    "wait",
                    "assert",
                    "eval",
                    "back",
                    "forward",
                    "reload",
                    "newTab",
                    "switchTab",
                    "closeTab",
                  ],
                },
                url: { type: "string" },
                selector: { type: "string" },
                text: { type: "string" },
                value: { type: "string" },
                label: { type: "string" },
                key: { type: "string" },
                modifiers: { type: "array", items: { type: "string" } },
                button: { type: "string", enum: ["left", "right", "middle"] },
                clickCount: { type: "number" },
                clear: { type: "boolean" },
                checked: { type: "boolean" },
                files: { type: "array", items: { type: "string" } },
                x: { type: "number" },
                y: { type: "number" },
                fromSelector: { type: "string" },
                fromX: { type: "number" },
                fromY: { type: "number" },
                toSelector: { type: "string" },
                toX: { type: "number" },
                toY: { type: "number" },
                deltaX: { type: "number" },
                deltaY: { type: "number" },
                ms: { type: "number" },
                networkIdle: { type: "boolean" },
                urlContains: { type: "string" },
                absent: { type: "boolean" },
                expression: { type: "string" },
                index: { type: "number" },
                targetId: { type: "string" },
              },
            },
          },
          saveAsBaseline: { type: "boolean", description: "Save the resulting post-action screenshot as the baseline." },
          diffAgainstBaseline: { type: "boolean", description: "Publish a before/after visual diff item if a baseline exists for this URL/viewport/theme." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const steps = parseActSteps(input.steps);
        const res = await controller.act(context.workspace.id, wsStorage, {
          url: typeof input.url === "string" && input.url.trim() ? input.url : undefined,
          viewport: typeof input.viewport === "string" ? input.viewport : undefined,
          theme: asThemeScheme(input.theme),
          profile: typeof input.profile === "string" ? input.profile : undefined,
          steps,
          saveAsBaseline: input.saveAsBaseline === true,
          diffAgainstBaseline: input.diffAgainstBaseline === true,
        });
        notifyWorkspace(context.workspace.id);

        const matchingDiffs = res.diffs.filter((d) => d.shotId === res.shot.id);
        if (input.diffAgainstBaseline === true && matchingDiffs.length > 0) {
          const itemData = controller.preserveItemMedia(context.workspace.id, wsStorage, {
            kind: "diff",
            url: res.shot.url,
            baselineUrl: matchingDiffs[0]!.baselineUrl,
            capturedAt: Date.now(),
            diffs: matchingDiffs,
            shots: [res.shot],
            pins: [],
          });
          context.publish({
            type: "diff",
            title: `Diff · ${controller.titleLabelOf(context.workspace.id, wsStorage, res.shot.url)}`,
            data: itemData,
          });
          return `Executed ${res.stepLog.length} step(s) on ${res.shot.url} (${res.stepLog.join(" → ")}):\n${summarizeDiffsForAgent(matchingDiffs)}\n${summarizeShotsForAgent([res.shot])}`;
        }

        const itemData = controller.preserveItemMedia(context.workspace.id, wsStorage, {
          kind: "snap",
          url: res.shot.url,
          capturedAt: Date.now(),
          shots: [res.shot],
          pins: [],
        });
        context.publish({
          type: "snap",
          title: `Snapshot · ${controller.titleLabelOf(context.workspace.id, wsStorage, res.shot.url)}`,
          data: itemData,
        });
        return `Executed ${res.stepLog.length} step(s) → now at ${res.shot.url} (${res.stepLog.join(" → ")}):\n${summarizeShotsForAgent([res.shot])}`;
      },
    },

    stage_diff: {
      description:
        "Capture a local URL and diff it against the saved baseline (or another baselineUrl). Computes pixel-change %, changed regions, console/network/a11y regressions, and publishes an interactive before/after slider and diff overlay to the canvas.",
      input: {
        type: "object",
        properties: {
          url: { type: "string", description: "Current URL to compare. Uses the Stage tab's current URL if omitted." },
          baselineUrl: { type: "string", description: "Optional second URL to snap on the fly as the baseline instead of using the saved baseline." },
          viewports: { type: "array", items: { type: "string" }, description: 'Viewports to compare (e.g. ["desktop", "mobile"]).' },
          theme: { type: "string", enum: ["light", "dark", "both"], description: "Theme(s) to compare." },
          profile: { type: "string", description: "Optional named auth session profile." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const { shots, diffs, baselineUrl } = await controller.compare(context.workspace.id, wsStorage, {
          url: typeof input.url === "string" && input.url.trim() ? input.url : undefined,
          baselineUrl: typeof input.baselineUrl === "string" && input.baselineUrl.trim() ? input.baselineUrl : undefined,
          viewports: asStringArray(input.viewports),
          themeMode: asThemeMode(input.theme),
          profile: typeof input.profile === "string" ? input.profile : undefined,
        });
        notifyWorkspace(context.workspace.id);

        const url = shots[0]?.url ?? String(input.url ?? "");
        const itemData = controller.preserveItemMedia(context.workspace.id, wsStorage, {
          kind: "diff",
          url,
          baselineUrl,
          capturedAt: Date.now(),
          diffs,
          shots,
          pins: [],
        });
        context.publish({
          type: "diff",
          title: `Diff · ${controller.titleLabelOf(context.workspace.id, wsStorage, url)}`,
          data: itemData,
        });

        return `Visual diff for ${url} (${diffs.length} ${diffs.length === 1 ? "comparison" : "comparisons"}):\n${summarizeDiffsForAgent(diffs)}`;
      },
    },

    stage_inspect: {
      description:
        "Inspect a DOM element on a local URL (or on the currently open live interactive session) by CSS selector, point (x, y), or box (x, y, width, height). Returns selector, bounding box, box model, computed CSS, accessibility info, framework component/source hint, and a cropped PNG path.",
      input: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to inspect. Omit with useLiveSession: true to inspect the currently open live page." },
          viewport: { type: "string", description: 'Viewport preset or "WxH". Defaults to "desktop".' },
          theme: { type: "string", enum: ["light", "dark"], description: 'Theme to emulate. Defaults to "light".' },
          selector: { type: "string", description: "CSS selector of the element to inspect." },
          x: { type: "number", description: "Viewport CSS X coordinate for point or box inspection." },
          y: { type: "number", description: "Viewport CSS Y coordinate for point or box inspection." },
          width: { type: "number", description: "Optional width for box inspection." },
          height: { type: "number", description: "Optional height for box inspection." },
          useLiveSession: { type: "boolean", description: "Inspect the currently open live page DOM (preserving open modals, form state & scroll)." },
          profile: { type: "string", description: "Optional named auth session profile." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const fallbackUrl = controller.readPersisted(context.workspace.id, wsStorage).url;
        const explicitUrl = typeof input.url === "string" && input.url.trim() ? input.url : undefined;

        const hasPoint = typeof input.x === "number" && typeof input.y === "number";
        const hasBox = hasPoint && typeof input.width === "number" && typeof input.height === "number";
        const res = await controller.inspectStandalone(
          context.workspace.id,
          {
            url: input.useLiveSession === true ? explicitUrl : explicitUrl ?? (fallbackUrl || undefined),
            viewport: typeof input.viewport === "string" ? input.viewport : "desktop",
            theme: asThemeScheme(input.theme) ?? "light",
            selector: typeof input.selector === "string" && input.selector.trim() ? input.selector : undefined,
            box: hasBox ? { x: input.x as number, y: input.y as number, width: input.width as number, height: input.height as number } : undefined,
            point: hasPoint && !hasBox ? { x: input.x as number, y: input.y as number } : undefined,
            useLiveSession: input.useLiveSession === true,
            profile: typeof input.profile === "string" ? input.profile : undefined,
          },
          wsStorage,
        );

        const lines: string[] = [];
        if (res.inspection) {
          const el = res.inspection;
          lines.push(`Element: ${el.selector} (<${el.tag}>${el.matchCount && el.matchCount > 1 ? `, ${el.matchCount} matches` : ""})`);
          if (el.role || el.accessibleName) lines.push(`Accessibility: role=${el.role ?? "none"}, name=${JSON.stringify(el.accessibleName ?? "")}`);
          if (el.component) {
            lines.push(`Component: ${el.component.name}${el.component.file ? ` (${el.component.file}${el.component.line ? `:${el.component.line}` : ""})` : ""}`);
          }
          lines.push(`Box: x=${el.rect.x}, y=${el.rect.y}, ${el.rect.width}×${el.rect.height}px`);
          if (el.boxModel) {
            const bm = el.boxModel;
            lines.push(
              `Box model: content=${bm.content.width}×${bm.content.height} · padding=${bm.padding.top}/${bm.padding.right}/${bm.padding.bottom}/${bm.padding.left} · margin=${bm.margin.top}/${bm.margin.right}/${bm.margin.bottom}/${bm.margin.left}`,
            );
          }
          lines.push(`Computed styles: ${Object.entries(el.styles).map(([k, v]) => `${k}: ${v}`).join("; ")}`);
        } else {
          lines.push("No matching DOM element found at target.");
        }
        if (res.cropPath) lines.push(`Cropped screenshot: ${res.cropPath}`);
        if ("fullImagePath" in res && res.fullImagePath) lines.push(`Full screenshot: ${res.fullImagePath}`);
        return lines.join("\n");
      },
    },

    stage_eval: {
      description:
        "Evaluate a JavaScript expression inside the live browser session (or a given URL) and return its serialized value. Useful for checking application state, localStorage, DOM counts, or computed invariants.",
      input: {
        type: "object",
        required: ["expression"],
        properties: {
          expression: { type: "string", description: "JavaScript expression (may return a Promise)." },
          url: { type: "string", description: "Optional URL; omit to evaluate on the currently open live page." },
          viewport: { type: "string" },
          theme: { type: "string", enum: ["light", "dark"] },
          useLiveSession: { type: "boolean", description: "Defaults to true when a live session is open and url is omitted." },
          profile: { type: "string" },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        const expression = typeof input.expression === "string" ? input.expression : "";
        if (!expression.trim()) throw new Error("expression is required.");
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const res = await controller.evalInWorkspace(context.workspace.id, wsStorage, {
          expression,
          url: typeof input.url === "string" && input.url.trim() ? input.url : undefined,
          viewport: typeof input.viewport === "string" ? input.viewport : undefined,
          theme: asThemeScheme(input.theme),
          useLiveSession: typeof input.useLiveSession === "boolean" ? input.useLiveSession : undefined,
          profile: typeof input.profile === "string" ? input.profile : undefined,
        });
        const formatted = res.value === undefined ? "undefined" : JSON.stringify(res.value, null, 2);
        return `Evaluated on ${res.url}:\n${formatted.slice(0, 12_000)}`;
      },
    },

    stage_tree: {
      description:
        "Return a compact semantic / accessibility (ARIA) tree of the live page (or a URL) with stable CSS selectors, roles, names, values, and states. Call this before stage_act so you target exact selectors instead of guessing.",
      input: {
        type: "object",
        properties: {
          url: { type: "string", description: "Optional URL; omit to read the currently open live page." },
          rootSelector: { type: "string", description: "Optional CSS selector to scope the tree (e.g. '#modal' or 'main')." },
          interactiveOnly: { type: "boolean", description: "Return only interactive controls (buttons, links, inputs, tabs, menus)." },
          maxNodes: { type: "number", description: "Maximum number of nodes (default 180, max 400)." },
          viewport: { type: "string" },
          theme: { type: "string", enum: ["light", "dark"] },
          useLiveSession: { type: "boolean" },
          profile: { type: "string" },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const res = await controller.ariaTreeInWorkspace(context.workspace.id, wsStorage, {
          url: typeof input.url === "string" && input.url.trim() ? input.url : undefined,
          rootSelector: typeof input.rootSelector === "string" && input.rootSelector.trim() ? input.rootSelector : undefined,
          interactiveOnly: input.interactiveOnly === true,
          maxNodes: typeof input.maxNodes === "number" ? input.maxNodes : undefined,
          viewport: typeof input.viewport === "string" ? input.viewport : undefined,
          theme: asThemeScheme(input.theme),
          useLiveSession: typeof input.useLiveSession === "boolean" ? input.useLiveSession : undefined,
          profile: typeof input.profile === "string" ? input.profile : undefined,
        });
        const body = res.nodes.length > 0 ? formatAriaTree(res.nodes) : "(no matching visible semantic elements)";
        return `Accessibility tree for ${res.url} (${res.title || "untitled"}):\n${body}`;
      },
    },

    stage_logs: {
      description:
        "Query captured console logs (all levels: log/info/warn/error/debug) and full network waterfall (status, timing, request payloads, response bodies) from the workspace's live Stage session.",
      input: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["console", "network", "both"], description: 'Which logs to return. Defaults to "both".' },
          level: { type: "string", enum: ["all", "error", "warning", "info", "log", "debug"], description: "Filter console entries by level." },
          urlContains: { type: "string", description: "Filter network entries whose URL contains this substring." },
          failedOnly: { type: "boolean", description: "Return only failed or HTTP >=400 network requests." },
          includeBodies: { type: "boolean", description: "Include request & response bodies on matching network entries." },
          limit: { type: "number", description: "Max entries per section (default 50)." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const kind = input.kind === "console" || input.kind === "network" ? input.kind : "both";
        const res = await controller.queryLogs(context.workspace.id, wsStorage, {
          kind,
          level: asConsoleLevel(input.level),
          urlContains: typeof input.urlContains === "string" ? input.urlContains : undefined,
          failedOnly: input.failedOnly === true,
          includeBodies: input.includeBodies === true,
          limit: typeof input.limit === "number" ? input.limit : undefined,
        });

        const lines: string[] = [`Stage DevTools logs for ${res.url || "(no page loaded)"}:`];
        if (kind !== "network") {
          lines.push(`\n## Console (${res.consoleLogs.length})`);
          if (res.consoleLogs.length === 0) {
            lines.push("(none)");
          } else {
            for (const c of res.consoleLogs) {
              lines.push(`- [${c.level}] ${c.text}${c.url ? ` (${c.url}${c.line ? `:${c.line}` : ""})` : ""}`);
            }
          }
        }
        if (kind !== "console") {
          lines.push(`\n## Network (${res.networkEntries.length})`);
          if (res.networkEntries.length === 0) {
            lines.push("(none)");
          } else {
            for (const n of res.networkEntries) {
              const dur = typeof n.durationMs === "number" ? ` · ${n.durationMs}ms` : "";
              const rt = n.resourceType ? ` [${n.resourceType}]` : "";
              lines.push(`- ${n.method} ${n.status ?? "ERR"} ${n.url}${rt}${dur}${n.reason ? ` (${n.reason})` : ""}`);
              if (input.includeBodies === true && n.requestBody) {
                lines.push(`  requestBody: ${n.requestBody.slice(0, 600)}`);
              }
              if (input.includeBodies === true && n.responseBody) {
                lines.push(`  responseBody: ${n.responseBody.slice(0, 1200)}`);
              }
            }
          }
        }
        return lines.join("\n");
      },
    },

    stage_emulate: {
      description:
        "Configure Stage's live network throttling (online, fast-3g, slow-3g, offline), prefers-reduced-motion, extra HTTP headers, and CDP request mocking/blocking rules for testing loading, error, and empty UI states.",
      input: {
        type: "object",
        properties: {
          throttle: { type: "string", enum: ["online", "fast-3g", "slow-3g", "offline"] },
          reducedMotion: { type: "boolean" },
          extraHeaders: { type: "object", additionalProperties: { type: "string" } },
          mocks: {
            type: "array",
            description: "Replace active request mock/block rules (pass [] to clear mocks).",
            items: {
              type: "object",
              required: ["urlPattern"],
              properties: {
                urlPattern: { type: "string", description: 'Glob or substring to match request URL (e.g. "*/api/orders*").' },
                method: { type: "string" },
                block: { type: "boolean", description: "Abort matching requests as network failure." },
                status: { type: "number", description: "HTTP status code (default 200)." },
                contentType: { type: "string", description: 'Defaults to "application/json; charset=utf-8".' },
                body: { type: "string", description: "Response body text or JSON string." },
                headers: { type: "object", additionalProperties: { type: "string" } },
              },
            },
          },
          reset: { type: "boolean", description: "Reset all emulation and clear all mocks." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const patch: Partial<EmulationConfig> =
          input.reset === true
            ? { throttle: "online", reducedMotion: false, extraHeaders: {}, mocks: [] }
            : {
                ...(asThrottle(input.throttle) ? { throttle: asThrottle(input.throttle) } : {}),
                ...(typeof input.reducedMotion === "boolean" ? { reducedMotion: input.reducedMotion } : {}),
                ...(asStringMap(input.extraHeaders) ? { extraHeaders: asStringMap(input.extraHeaders) } : {}),
                ...(asMockRules(input.mocks) !== undefined ? { mocks: asMockRules(input.mocks) } : {}),
              };
        const next = await controller.setEmulation(context.workspace.id, wsStorage, patch);
        notifyWorkspace(context.workspace.id);
        return `Stage emulation updated: throttle=${next.throttle}, reducedMotion=${next.reducedMotion}, extraHeaders=${Object.keys(next.extraHeaders).length}, activeMocks=${next.mocks.filter((m) => m.enabled !== false).length}.`;
      },
    },

    stage_suite: {
      description:
        "Replay one or all visual flows defined in the workspace's .stage.json file or saved in the Stage tab, capturing snapshots or before/after visual diffs across viewports and themes.",
      input: {
        type: "object",
        properties: {
          flowIds: { type: "array", items: { type: "string" }, description: "Optional list of flow IDs or names to run (omit to run all flows)." },
          saveAsBaseline: { type: "boolean", description: "Save each flow's captured screenshots as its regression baseline." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const results = await controller.runSuite(context.workspace.id, context.workspace.folder, wsStorage, {
          flowIds: asStringArray(input.flowIds),
          saveAsBaseline: input.saveAsBaseline === true,
        });
        notifyWorkspace(context.workspace.id);

        const allShots = results.flatMap((r) => r.shots);
        const allDiffs = results.flatMap((r) => r.diffs);
        const firstUrl = allShots[0]?.url ?? "";
        if (allDiffs.length > 0) {
          const itemData = controller.preserveItemMedia(context.workspace.id, wsStorage, {
            kind: "diff",
            url: firstUrl,
            baselineUrl: allDiffs[0]!.baselineUrl,
            capturedAt: Date.now(),
            diffs: allDiffs,
            shots: allShots,
            pins: [],
          });
          context.publish({
            type: "diff",
            title: `Suite Diff · ${results.length} ${results.length === 1 ? "flow" : "flows"}`,
            data: itemData,
          });
        } else if (allShots.length > 0) {
          const itemData = controller.preserveItemMedia(context.workspace.id, wsStorage, {
            kind: "snap",
            url: firstUrl,
            capturedAt: Date.now(),
            shots: allShots,
            pins: [],
          });
          context.publish({
            type: "snap",
            title: `Suite · ${results.length} ${results.length === 1 ? "flow" : "flows"}`,
            data: itemData,
          });
        }

        const lines: string[] = [`Ran ${results.length} Stage suite flow(s):`];
        for (const r of results) {
          if (!r.ok) {
            lines.push(`- ✗ ${r.flowName}: ${r.error}`);
            continue;
          }
          const maxDiff = r.diffs.length > 0 ? `${Math.max(...r.diffs.map((d) => d.changedPercent)).toFixed(2)}% max diff` : "no baseline";
          const errs = r.shots.reduce((n, s) => n + s.consoleErrors.filter((c) => c.level === "error").length + s.networkFailures.length, 0);
          lines.push(`- ✓ ${r.flowName} (${r.shots.length} shots · ${maxDiff}${errs > 0 ? ` · ${errs} err` : ""})`);
        }
        return lines.join("\n");
      },
    },
  },

  async action(item: PluginItem<StageCanvasItemData>, rawAction: unknown, context: CanvasActionContext<StageCanvasItemData>) {
    const action = (rawAction ?? {}) as Record<string, unknown>;
    controller.linkConversation(context.conversationId, context.workspace.id);
    const current = hydrateItemData(item.data);

    switch (action.type) {
      case "hydrate":
        return current;
      case "pin-at": {
        const shotId = String(action.shotId ?? "");
        const x = Number(action.x);
        const y = Number(action.y);
        const shot = current.shots.find((s) => s.id === shotId);
        if (!shot || !Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid pin target.");
        const pin = await controller.createPinForShot(context.workspace.id, shot, current.pins, { mode: "point", x, y }, "", context.storage);
        const next = controller.preserveItemMedia(context.workspace.id, workspaceStorageOf(context.workspace.id, context.storage), { ...current, pins: [...current.pins, pin] });
        context.change(item.id, { data: next });
        return next.pins.at(-1) ?? pin;
      }
      case "pin-box": {
        const shotId = String(action.shotId ?? "");
        const box = asRect(action.box);
        const shot = current.shots.find((s) => s.id === shotId);
        if (!shot || !box) throw new Error("Invalid box pin target.");
        const pin = await controller.createPinForShot(context.workspace.id, shot, current.pins, { mode: "box", box }, "", context.storage);
        const next = controller.preserveItemMedia(context.workspace.id, workspaceStorageOf(context.workspace.id, context.storage), { ...current, pins: [...current.pins, pin] });
        context.change(item.id, { data: next });
        return next.pins.at(-1) ?? pin;
      }
      case "update-pin": {
        const pinId = String(action.pinId ?? "");
        const note = String(action.note ?? "");
        const next: StageCanvasItemData = { ...current, pins: current.pins.map((p) => (p.id === pinId ? { ...p, note } : p)) };
        context.change(item.id, { data: next });
        return { ok: true };
      }
      case "remove-pin": {
        const pinId = String(action.pinId ?? "");
        const nextPins = current.pins.filter((p) => p.id !== pinId).map((p, idx) => ({ ...p, index: idx + 1 }));
        context.change(item.id, { data: { ...current, pins: nextPins } });
        return { ok: true };
      }
      case "clear-pins": {
        context.change(item.id, { data: { ...current, pins: [] } });
        return { ok: true };
      }
      case "send-pins": {
        const pinIds = asStringArray(action.pinIds);
        const extraNote = typeof action.extraNote === "string" ? action.extraNote : undefined;
        const chosen = pinIds ? current.pins.filter((p) => pinIds.includes(p.id)) : current.pins;
        const promptText = formatPinsPrompt(chosen, extraNote);
        if (!promptText) throw new Error("Add a pin or note before sending.");
        await context.prompt(promptText);
        return { ok: true };
      }
      case "open-in-stage": {
        const shot = current.shots.find((s) => s.id === action.shotId) ?? current.shots[0];
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const res = await controller.liveOpen(context.workspace.id, wsStorage, shot?.url ?? current.url, shot?.viewport.id, shot?.theme);
        notifyWorkspace(context.workspace.id);
        return { url: res.shot.url };
      }
      case "send-diagnostic": {
        const kind = action.kind === "console" || action.kind === "network" || action.kind === "a11y" ? action.kind : null;
        if (!kind || !action.payload || typeof action.payload !== "object") throw new Error("Invalid diagnostic payload.");
        const text = formatDiagnosticPrompt(kind, current.url, action.payload as ConsoleEntry | NetworkEntry | A11yIssue);
        await context.prompt(text);
        return { ok: true };
      }
      case "get-network-body": {
        const requestId = String(action.requestId ?? "");
        const body = await controller.getNetworkResponseBody(context.workspace.id, workspaceStorageOf(context.workspace.id, context.storage), requestId);
        return { body: body ?? null };
      }
      case "open-source": {
        const file = typeof action.file === "string" ? action.file : "";
        const line = typeof action.line === "number" && action.line > 0 ? Math.round(action.line) : 1;
        const resolved = safeEditorFile(context.workspace.folder, file);
        if (!resolved) throw new Error("Source file is outside this workspace.");
        context.openInEditor(resolved, line);
        return { ok: true };
      }
      default:
        throw new Error(`Unknown Stage item action: ${String(action.type)}`);
    }
  },

  workspaceTab: {
    state(context: WorkspaceTabContext) {
      return controller.tabState(context.workspace.id, context.workspace.name, context.storage, context.workspace.folder);
    },

    async action(rawAction: unknown, context: WorkspaceTabContext) {
      const action = (rawAction ?? {}) as Record<string, unknown>;
      const wsId = context.workspace.id;

      const withRefresh = async <T>(fn: () => Promise<T>): Promise<T> => {
        context.changed();
        try {
          return await fn();
        } finally {
          context.changed();
        }
      };

      switch (action.type) {
        case "set-config": {
          controller.setConfig(wsId, context.storage, {
            ...(typeof action.url === "string" ? { url: action.url } : {}),
            ...(asStringArray(action.selectedViewports) ? { selectedViewports: asStringArray(action.selectedViewports) } : {}),
            ...(asThemeMode(action.themeMode) ? { themeMode: asThemeMode(action.themeMode) } : {}),
            ...(typeof action.watchTurns === "boolean" ? { watchTurns: action.watchTurns } : {}),
            ...(typeof action.keepsSecrets === "boolean" ? { keepsSecrets: action.keepsSecrets } : {}),
          });
          context.changed();
          return { ok: true };
        }
        case "add-route": {
          const route = controller.addRoute(wsId, context.storage, String(action.url ?? ""), typeof action.label === "string" ? action.label : undefined);
          context.changed();
          return route;
        }
        case "remove-route": {
          controller.removeRoute(wsId, context.storage, String(action.routeId ?? ""));
          context.changed();
          return { ok: true };
        }
        case "snap": {
          return withRefresh(async () => {
            const result = await controller.capture(wsId, context.storage, {
              url: typeof action.url === "string" && action.url.trim() ? action.url : undefined,
              viewports: asStringArray(action.viewports),
              themeMode: asThemeMode(action.themeMode),
              saveAsBaseline: action.saveAsBaseline === true,
              fullPage: action.fullPage === true,
            });
            return { count: result.shots.length, diffs: result.diffs.length };
          });
        }
        case "live-open": {
          return withRefresh(async () => {
            const res = await controller.liveOpen(
              wsId,
              context.storage,
              typeof action.url === "string" ? action.url : undefined,
              typeof action.viewport === "string" ? action.viewport : undefined,
              asThemeScheme(action.theme),
            );
            return { shotId: res.shot.id, url: res.shot.url };
          });
        }
        case "live-click": {
          const x = Number(action.x);
          const y = Number(action.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid click coordinates.");
          return withRefresh(async () => {
            const res = await controller.liveClick(wsId, context.storage, x, y, {
              button: action.button === "right" || action.button === "middle" ? action.button : "left",
              clickCount: typeof action.clickCount === "number" ? action.clickCount : 1,
              modifiers: asStringArray(action.modifiers),
            });
            return { shotId: res.shot.id, url: res.shot.url };
          });
        }
        case "live-drag": {
          const fromX = Number(action.fromX);
          const fromY = Number(action.fromY);
          const toX = Number(action.toX);
          const toY = Number(action.toY);
          if (![fromX, fromY, toX, toY].every(Number.isFinite)) throw new Error("Invalid drag coordinates.");
          return withRefresh(async () => {
            const res = await controller.liveDrag(wsId, context.storage, fromX, fromY, toX, toY);
            return { shotId: res.shot.id, url: res.shot.url };
          });
        }
        case "live-hover": {
          const x = Number(action.x);
          const y = Number(action.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid hover coordinates.");
          return withRefresh(async () => {
            const res = await controller.liveHover(wsId, context.storage, x, y);
            return { shotId: res.shot.id };
          });
        }
        case "live-move-silent": {
          const x = Number(action.x);
          const y = Number(action.y);
          if (Number.isFinite(x) && Number.isFinite(y)) {
            await controller.liveMovePointerSilent(wsId, context.storage, x, y);
          }
          return { ok: true };
        }
        case "live-type": {
          const text = String(action.text ?? "");
          if (!text) return { ok: true };
          return withRefresh(async () => {
            const res = await controller.liveType(wsId, context.storage, text);
            return { shotId: res.shot.id };
          });
        }
        case "live-press": {
          const key = String(action.key ?? "");
          if (!key) throw new Error("Missing key name.");
          return withRefresh(async () => {
            const res = await controller.livePress(wsId, context.storage, key, asStringArray(action.modifiers));
            return { shotId: res.shot.id, url: res.shot.url };
          });
        }
        case "live-scroll": {
          const deltaX = Number(action.deltaX ?? 0);
          const deltaY = Number(action.deltaY ?? 0);
          const x = typeof action.x === "number" ? action.x : undefined;
          const y = typeof action.y === "number" ? action.y : undefined;
          return withRefresh(async () => {
            const res = await controller.liveScroll(wsId, context.storage, deltaX, deltaY, x, y);
            return { shotId: res.shot.id };
          });
        }
        case "live-back":
          return withRefresh(async () => {
            const res = await controller.liveBack(wsId, context.storage);
            return { shotId: res.shot.id, url: res.shot.url };
          });
        case "live-forward":
          return withRefresh(async () => {
            const res = await controller.liveForward(wsId, context.storage);
            return { shotId: res.shot.id, url: res.shot.url };
          });
        case "live-reload":
          return withRefresh(async () => {
            const res = await controller.liveReload(wsId, context.storage);
            return { shotId: res.shot.id, url: res.shot.url };
          });
        case "live-configure":
          return withRefresh(async () => {
            const res = await controller.liveConfigure(
              wsId,
              context.storage,
              typeof action.viewport === "string" ? action.viewport : undefined,
              asThemeScheme(action.theme),
            );
            return { shotId: res.shot.id };
          });
        case "live-new-tab":
          return withRefresh(async () => {
            const res = await controller.liveNewTab(wsId, context.storage, typeof action.url === "string" ? action.url : undefined);
            return { shotId: res.shot.id, url: res.shot.url };
          });
        case "live-switch-tab":
          return withRefresh(async () => {
            const res = await controller.liveSwitchTab(wsId, context.storage, {
              targetId: typeof action.targetId === "string" ? action.targetId : undefined,
              index: typeof action.index === "number" ? action.index : undefined,
              urlContains: typeof action.urlContains === "string" ? action.urlContains : undefined,
            });
            return { shotId: res.shot.id, url: res.shot.url };
          });
        case "live-close-tab":
          return withRefresh(async () => {
            return controller.liveCloseTab(wsId, context.storage, typeof action.targetId === "string" ? action.targetId : undefined);
          });
        case "live-frame": {
          // Lock-free screencast frame poller — intentionally does NOT call context.changed().
          const sinceSeq = typeof action.sinceSeq === "number" ? action.sinceSeq : 0;
          return controller.pollLiveFrame(wsId, context.storage, sinceSeq);
        }
        case "live-stop-stream": {
          await controller.stopLiveScreencast(wsId, context.storage);
          return { ok: true };
        }
        case "live-hover-inspect": {
          const x = Number(action.x);
          const y = Number(action.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
          return controller.hoverInspect(wsId, context.storage, x, y);
        }
        case "live-clear":
          return withRefresh(async () => {
            await controller.liveClearSession(wsId, context.storage);
            return { ok: true };
          });
        case "switch-profile": {
          const res = await controller.switchProfile(wsId, context.storage, String(action.profile ?? "default"));
          context.changed();
          return res;
        }
        case "delete-profile": {
          await controller.deleteProfile(wsId, context.storage, String(action.profile ?? ""));
          context.changed();
          return { ok: true };
        }
        case "open-visible-chrome": {
          const status = await controller.openVisibleChromeForLogin(
            wsId,
            context.storage,
            typeof action.url === "string" ? action.url : undefined,
            () => context.changed(),
          );
          context.changed();
          return status;
        }
        case "reconnect-visible-chrome": {
          return withRefresh(async () => {
            const res = await controller.reconnectFromVisibleChrome(wsId, context.storage);
            return { shotId: res?.shot.id ?? null, url: res?.shot.url ?? null };
          });
        }
        case "set-emulation": {
          const patch: Partial<EmulationConfig> = {
            ...(asThrottle(action.throttle) ? { throttle: asThrottle(action.throttle) } : {}),
            ...(typeof action.reducedMotion === "boolean" ? { reducedMotion: action.reducedMotion } : {}),
            ...(asStringMap(action.extraHeaders) ? { extraHeaders: asStringMap(action.extraHeaders) } : {}),
            ...(asMockRules(action.mocks) !== undefined ? { mocks: asMockRules(action.mocks) } : {}),
          };
          const next = await controller.setEmulation(wsId, context.storage, patch);
          context.changed();
          return next;
        }
        case "add-mock": {
          const rule = await controller.addMockRule(wsId, context.storage, {
            urlPattern: String(action.urlPattern ?? ""),
            method: typeof action.method === "string" ? action.method : undefined,
            block: action.block === true,
            status: typeof action.status === "number" ? action.status : 200,
            contentType: typeof action.contentType === "string" ? action.contentType : undefined,
            body: typeof action.body === "string" ? action.body : "",
          });
          context.changed();
          return rule;
        }
        case "remove-mock": {
          await controller.removeMockRule(wsId, context.storage, String(action.mockId ?? ""));
          context.changed();
          return { ok: true };
        }
        case "toggle-mock": {
          await controller.toggleMockRule(wsId, context.storage, String(action.mockId ?? ""));
          context.changed();
          return { ok: true };
        }
        case "get-network-body": {
          const body = await controller.getNetworkResponseBody(wsId, context.storage, String(action.requestId ?? ""));
          return { body: body ?? null };
        }
        case "get-storage": {
          return controller.getStorage(wsId, context.storage);
        }
        case "clear-diagnostics": {
          controller.clearDiagnostics(wsId, context.storage);
          context.changed();
          return { ok: true };
        }
        case "format-diagnostic": {
          const kind = action.kind === "console" || action.kind === "network" || action.kind === "a11y" ? action.kind : null;
          if (!kind || !action.payload || typeof action.payload !== "object") throw new Error("Invalid diagnostic payload.");
          const url = typeof action.url === "string" ? action.url : controller.readPersisted(wsId, context.storage).url;
          return { text: formatDiagnosticPrompt(kind, url, action.payload as ConsoleEntry | NetworkEntry | A11yIssue) };
        }
        case "save-flow": {
          const steps = Array.isArray(action.steps) ? parseActSteps(action.steps, { allowEmpty: true }) : [];
          const flow = controller.saveFlow(wsId, context.storage, {
            id: typeof action.id === "string" ? action.id : undefined,
            name: String(action.name ?? ""),
            url: typeof action.url === "string" ? action.url : undefined,
            steps,
            viewports: asStringArray(action.viewports),
            theme: asThemeMode(action.theme),
          });
          context.changed();
          return flow;
        }
        case "remove-flow": {
          controller.removeFlow(wsId, context.storage, String(action.flowId ?? ""));
          context.changed();
          return { ok: true };
        }
        case "run-flow": {
          return withRefresh(async () => {
            const res = await controller.runFlow(
              wsId,
              context.workspace.folder,
              context.storage,
              String(action.flowId ?? ""),
              { saveAsBaseline: action.saveAsBaseline === true },
            );
            return { ok: res.ok, error: res.error ?? null, shotId: res.shots[0]?.id ?? null, diffs: res.diffs.length };
          });
        }
        case "run-suite": {
          return withRefresh(async () => {
            const results = await controller.runSuite(wsId, context.workspace.folder, context.storage, {
              flowIds: asStringArray(action.flowIds),
              saveAsBaseline: action.saveAsBaseline === true,
            });
            return {
              total: results.length,
              passed: results.filter((r) => r.ok).length,
              failed: results.filter((r) => !r.ok).map((r) => ({ flowName: r.flowName, error: r.error })),
              shotId: results.find((r) => r.shots[0])?.shots[0]?.id ?? null,
            };
          });
        }
        case "open-source": {
          const file = typeof action.file === "string" ? action.file : "";
          const line = typeof action.line === "number" && action.line > 0 ? Math.round(action.line) : 1;
          const resolved = safeEditorFile(context.workspace.folder, file);
          if (!resolved) throw new Error("Source file is outside this workspace.");
          const opened = openFileInLocalEditor(resolved, line);
          return { ok: opened, path: resolved, line };
        }
        case "set-baseline": {
          const count = controller.setBaselineFromCurrent(wsId, context.storage);
          context.changed();
          return { count };
        }
        case "clear-baselines": {
          controller.clearBaselines(wsId, context.storage);
          context.changed();
          return { ok: true };
        }
        case "pin-at": {
          const pin = await controller.pinInWorkspace(wsId, context.storage, String(action.shotId ?? ""), {
            mode: "point",
            x: Number(action.x),
            y: Number(action.y),
          });
          context.changed();
          return pin;
        }
        case "pin-box": {
          const box = asRect(action.box);
          if (!box) throw new Error("Invalid box selection.");
          const pin = await controller.pinInWorkspace(wsId, context.storage, String(action.shotId ?? ""), { mode: "box", box });
          context.changed();
          return pin;
        }
        case "update-pin": {
          controller.updatePinNote(wsId, context.storage, String(action.pinId ?? ""), String(action.note ?? ""));
          context.changed();
          return { ok: true };
        }
        case "remove-pin": {
          controller.removePin(wsId, context.storage, String(action.pinId ?? ""));
          context.changed();
          return { ok: true };
        }
        case "clear-pins": {
          controller.clearPins(wsId, context.storage);
          context.changed();
          return { ok: true };
        }
        case "format-pins": {
          const text = controller.formatWorkspacePins(wsId, 
            context.storage,
            asStringArray(action.pinIds),
            typeof action.extraNote === "string" ? action.extraNote : undefined,
          );
          return { text };
        }
        default:
          throw new Error(`Unknown Stage tab action: ${String(action.type)}`);
      }
    },
  },

  background(context: PluginBackgroundContext) {
    bgContext = context;
  },

  async activity(event: PluginActivityEvent) {
    if (event.kind !== "turn-started" && event.kind !== "turn-ended") return;
    const ids = bgContext ? bgContext.workspaces().map((w) => w.id) : [];
    await controller.handleTurnActivity(event.kind, event.conversationId, event.ended, ids, workspaceHandle);
  },
};

export default host;
