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
  stripItemData,
  summarizeDiffsForAgent,
  summarizeShotsForAgent,
} from "./stage/controller.ts";
import {
  formatPinsPrompt,
  routeLabelOf,
  type Rect,
  type StageCanvasItemData,
  type ThemeMode,
  type ThemeScheme,
} from "./stage/model.ts";

const controller = new StageController();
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

function asRect(value: unknown): Rect | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Partial<Record<keyof Rect, unknown>>;
  if (typeof r.x !== "number" || typeof r.y !== "number" || typeof r.width !== "number" || typeof r.height !== "number") return undefined;
  return { x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) };
}

const host: CanvasHost<StageCanvasItemData> = {
  guidance: {
    summary:
      "capture and visually inspect running local web apps across viewports and light/dark themes, with DOM Point-and-Ask and before/after pixel diffs; when building, debugging, or verifying web UIs.",
    instructions:
      "Stage captures running local web apps via Chrome CDP and publishes visual snapshots and before/after diffs on the canvas. Use stage_snap to capture viewports/themes (set saveAsBaseline: true before edits), stage_diff after UI edits to verify pixel diffs and regressions, and stage_inspect to query an element's selector, computed styles, component hint, and cropped PNG. Call plugin_guide({ plugin: \"stage\" }) for full usage advice.",
    often:
      "After editing a running web app's UI, run stage_diff (or stage_snap) to verify layout, themes, console errors, and accessibility visually on the canvas.",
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
        "Capture a running local URL across one or more viewports (desktop, tablet, mobile, or WxH) and light/dark themes. Returns PNG paths, console/network errors, horizontal overflow, and a11y issues, and publishes an interactive snapshot card to the canvas.",
      command: { description: "Snap a local URL across viewports and themes (e.g. url=http://localhost:5173)" },
      input: {
        type: "object",
        properties: {
          url: { type: "string", description: "Local URL to capture (e.g. http://localhost:5173). Uses the Stage tab's current URL if omitted." },
          viewports: {
            type: "array",
            items: { type: "string" },
            description: 'Viewport presets ("desktop", "tablet", "mobile") or custom "WxH" (e.g. "1280x800"). Defaults to the workspace tab selection.',
          },
          theme: { type: "string", enum: ["light", "dark", "both"], description: 'Color scheme to emulate: "light", "dark", or "both".' },
          saveAsBaseline: { type: "boolean", description: "Save the captured screenshots as the visual diff baseline for this URL." },
          fullPage: { type: "boolean", description: "Capture beyond the viewport height." },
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
        });
        notifyWorkspace(context.workspace.id);

        const url = shots[0]?.url ?? String(input.url ?? "");
        const itemData: StageCanvasItemData = {
          kind: "snap",
          url,
          capturedAt: Date.now(),
          shots,
          pins: [],
        };
        context.publish({
          type: "snap",
          title: `Stage · ${routeLabelOf(url)}`,
          data: stripItemData(itemData),
        });

        const header = input.saveAsBaseline
          ? `Captured ${shots.length} baseline ${shots.length === 1 ? "snapshot" : "snapshots"} for ${url}:`
          : `Captured ${shots.length} ${shots.length === 1 ? "snapshot" : "snapshots"} for ${url}:`;
        return `${header}\n${summarizeShotsForAgent(shots)}`;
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
        });
        notifyWorkspace(context.workspace.id);

        const url = shots[0]?.url ?? String(input.url ?? "");
        const itemData: StageCanvasItemData = {
          kind: "diff",
          url,
          baselineUrl,
          capturedAt: Date.now(),
          diffs,
          shots,
          pins: [],
        };
        context.publish({
          type: "diff",
          title: `Diff · ${routeLabelOf(url)}`,
          data: stripItemData(itemData),
        });

        return `Visual diff for ${url} (${diffs.length} ${diffs.length === 1 ? "comparison" : "comparisons"}):\n${summarizeDiffsForAgent(diffs)}`;
      },
    },

    stage_inspect: {
      description:
        "Inspect a DOM element on a local URL by CSS selector, point (x, y), or box (x, y, width, height). Returns selector, bounding box, computed CSS, accessibility info, framework component/source hint, and a cropped PNG path.",
      input: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to inspect. Uses the Stage tab's current URL if omitted." },
          viewport: { type: "string", description: 'Viewport preset or "WxH". Defaults to "desktop".' },
          theme: { type: "string", enum: ["light", "dark"], description: 'Theme to emulate. Defaults to "light".' },
          selector: { type: "string", description: "CSS selector of the element to inspect." },
          x: { type: "number", description: "Viewport CSS X coordinate for point or box inspection." },
          y: { type: "number", description: "Viewport CSS Y coordinate for point or box inspection." },
          width: { type: "number", description: "Optional width for box inspection." },
          height: { type: "number", description: "Optional height for box inspection." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        controller.linkConversation(context.conversationId, context.workspace.id);
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const fallbackUrl = controller.readPersisted(wsStorage).url;
        const url = typeof input.url === "string" && input.url.trim() ? input.url : fallbackUrl;
        if (!url) throw new Error("Provide a url to inspect, or snap a URL in the Stage tab first.");

        const hasPoint = typeof input.x === "number" && typeof input.y === "number";
        const hasBox = hasPoint && typeof input.width === "number" && typeof input.height === "number";
        const res = await controller.inspectStandalone(context.workspace.id, {
          url,
          viewport: typeof input.viewport === "string" ? input.viewport : "desktop",
          theme: asThemeScheme(input.theme) ?? "light",
          selector: typeof input.selector === "string" && input.selector.trim() ? input.selector : undefined,
          box: hasBox ? { x: input.x as number, y: input.y as number, width: input.width as number, height: input.height as number } : undefined,
          point: hasPoint && !hasBox ? { x: input.x as number, y: input.y as number } : undefined,
        });

        const lines: string[] = [];
        if (res.inspection) {
          const el = res.inspection;
          lines.push(`Element: ${el.selector} (<${el.tag}>${el.matchCount && el.matchCount > 1 ? `, ${el.matchCount} matches` : ""})`);
          if (el.role || el.accessibleName) lines.push(`Accessibility: role=${el.role ?? "none"}, name=${JSON.stringify(el.accessibleName ?? "")}`);
          if (el.component) {
            lines.push(`Component: ${el.component.name}${el.component.file ? ` (${el.component.file}${el.component.line ? `:${el.component.line}` : ""})` : ""}`);
          }
          lines.push(`Box: x=${el.rect.x}, y=${el.rect.y}, ${el.rect.width}×${el.rect.height}px`);
          lines.push(`Computed styles: ${Object.entries(el.styles).map(([k, v]) => `${k}: ${v}`).join("; ")}`);
        } else {
          lines.push("No matching DOM element found at target.");
        }
        if (res.cropPath) lines.push(`Cropped screenshot: ${res.cropPath}`);
        if (res.fullImagePath) lines.push(`Full screenshot: ${res.fullImagePath}`);
        return lines.join("\n");
      },
    },
  },

  async action(item: PluginItem<StageCanvasItemData>, rawAction: unknown, context: CanvasActionContext<StageCanvasItemData>) {
    const action = (rawAction ?? {}) as Record<string, unknown>;
    controller.linkConversation(context.conversationId, context.workspace.id);
    const current = hydrateItemData(item.data);

    switch (action.type) {
      case "pin-at": {
        const shotId = String(action.shotId ?? "");
        const x = Number(action.x);
        const y = Number(action.y);
        const shot = current.shots.find((s) => s.id === shotId);
        if (!shot || !Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid pin target.");
        const pin = await controller.createPinForShot(context.workspace.id, shot, current.pins, { mode: "point", x, y });
        const next: StageCanvasItemData = { ...current, pins: [...current.pins, pin] };
        context.change(item.id, { data: stripItemData(next) });
        return pin;
      }
      case "pin-box": {
        const shotId = String(action.shotId ?? "");
        const box = asRect(action.box);
        const shot = current.shots.find((s) => s.id === shotId);
        if (!shot || !box) throw new Error("Invalid box pin target.");
        const pin = await controller.createPinForShot(context.workspace.id, shot, current.pins, { mode: "box", box });
        const next: StageCanvasItemData = { ...current, pins: [...current.pins, pin] };
        context.change(item.id, { data: stripItemData(next) });
        return pin;
      }
      case "update-pin": {
        const pinId = String(action.pinId ?? "");
        const note = String(action.note ?? "");
        const next: StageCanvasItemData = { ...current, pins: current.pins.map((p) => (p.id === pinId ? { ...p, note } : p)) };
        context.change(item.id, { data: stripItemData(next) });
        return { ok: true };
      }
      case "remove-pin": {
        const pinId = String(action.pinId ?? "");
        const nextPins = current.pins.filter((p) => p.id !== pinId).map((p, idx) => ({ ...p, index: idx + 1 }));
        context.change(item.id, { data: stripItemData({ ...current, pins: nextPins }) });
        return { ok: true };
      }
      case "clear-pins": {
        context.change(item.id, { data: stripItemData({ ...current, pins: [] }) });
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
      return controller.tabState(context.workspace.id, context.workspace.name, context.storage);
    },

    async action(rawAction: unknown, context: WorkspaceTabContext) {
      const action = (rawAction ?? {}) as Record<string, unknown>;
      const wsId = context.workspace.id;

      switch (action.type) {
        case "set-config": {
          controller.setConfig(wsId, context.storage, {
            ...(typeof action.url === "string" ? { url: action.url } : {}),
            ...(asStringArray(action.selectedViewports) ? { selectedViewports: asStringArray(action.selectedViewports) } : {}),
            ...(asThemeMode(action.themeMode) ? { themeMode: asThemeMode(action.themeMode) } : {}),
            ...(typeof action.watchTurns === "boolean" ? { watchTurns: action.watchTurns } : {}),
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
          context.changed();
          try {
            const result = await controller.capture(wsId, context.storage, {
              url: typeof action.url === "string" && action.url.trim() ? action.url : undefined,
              viewports: asStringArray(action.viewports),
              themeMode: asThemeMode(action.themeMode),
              saveAsBaseline: action.saveAsBaseline === true,
              fullPage: action.fullPage === true,
            });
            return { count: result.shots.length, diffs: result.diffs.length };
          } finally {
            context.changed();
          }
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
          const text = controller.formatWorkspacePins(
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
