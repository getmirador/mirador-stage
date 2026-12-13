export type ThemeScheme = "light" | "dark";
export type ThemeMode = "light" | "dark" | "both";

export interface ViewportSpec {
  id: string;
  label: string;
  width: number;
  height: number;
  dpr: number;
}

export const VIEWPORT_PRESETS: Record<string, ViewportSpec> = {
  desktop: { id: "desktop", label: "Desktop", width: 1440, height: 900, dpr: 1 },
  tablet: { id: "tablet", label: "Tablet", width: 768, height: 1024, dpr: 1 },
  mobile: { id: "mobile", label: "Mobile", width: 390, height: 844, dpr: 2 },
};

export const DEFAULT_VIEWPORT_IDS = ["desktop", "mobile"] as const;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ConsoleEntry {
  level: "error" | "warning";
  text: string;
  url?: string;
  line?: number;
}

export interface NetworkFailure {
  url: string;
  method: string;
  status: number | null;
  reason: string;
}

export interface A11yIssue {
  rule: string;
  severity: "error" | "warn";
  message: string;
  selector: string;
  rect?: Rect;
}

export interface ComponentHint {
  name: string;
  file?: string;
  line?: number;
}

export interface ElementInspection {
  selector: string;
  tag: string;
  id?: string;
  classes: string[];
  role?: string;
  accessibleName?: string;
  textPreview?: string;
  rect: Rect;
  styles: Record<string, string>;
  component?: ComponentHint;
  matchCount?: number;
}

export interface StageShot {
  id: string;
  url: string;
  title: string;
  viewport: ViewportSpec;
  theme: ThemeScheme;
  capturedAt: number;
  imagePath: string;
  imageDataUrl?: string;
  width: number;
  height: number;
  dpr: number;
  scrollWidth: number;
  scrollHeight: number;
  horizontalOverflow: boolean;
  consoleErrors: ConsoleEntry[];
  networkFailures: NetworkFailure[];
  a11yIssues: A11yIssue[];
}

export interface DiffRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  changedPixels: number;
}

export interface ShotDiff {
  id: string;
  shotId: string;
  baselineShotId: string;
  url: string;
  baselineUrl: string;
  viewport: ViewportSpec;
  theme: ThemeScheme;
  beforeImagePath: string;
  afterImagePath: string;
  diffImagePath: string;
  beforeImageDataUrl?: string;
  afterImageDataUrl?: string;
  diffImageDataUrl?: string;
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  changedPercent: number;
  sizeChanged: boolean;
  regions: DiffRegion[];
  newConsoleErrors: number;
  resolvedConsoleErrors: number;
  newNetworkFailures: number;
  resolvedNetworkFailures: number;
  newA11yIssues: number;
  resolvedA11yIssues: number;
}

export interface StagePin {
  id: string;
  index: number;
  shotId: string;
  url: string;
  viewport: ViewportSpec;
  theme: ThemeScheme;
  mode: "point" | "box";
  point?: { x: number; y: number };
  box: Rect;
  inspection: ElementInspection | null;
  note: string;
  cropPath: string | null;
  cropDataUrl?: string | null;
  createdAt: number;
}

export interface StageRoute {
  id: string;
  url: string;
  label: string;
}

export interface BrowserInfo {
  available: boolean;
  executablePath: string | null;
  label: string | null;
  error?: string;
}

export interface LiveSessionInfo {
  active: boolean;
  url: string;
  title: string;
  viewport: ViewportSpec;
  theme: ThemeScheme;
  canGoBack: boolean;
  canGoForward: boolean;
  scrollX: number;
  scrollY: number;
  focusedTag?: string;
}

export type ActStep =
  | { action: "navigate"; url: string }
  | { action: "click"; selector?: string; text?: string; x?: number; y?: number }
  | { action: "hover"; selector?: string; text?: string; x?: number; y?: number }
  | { action: "fill"; selector?: string; value: string; clear?: boolean }
  | { action: "type"; text: string }
  | { action: "press"; key: string }
  | { action: "scroll"; deltaX?: number; deltaY?: number; x?: number; y?: number }
  | { action: "wait"; ms?: number; selector?: string }
  | { action: "back" }
  | { action: "forward" }
  | { action: "reload" };

export interface StageTabState {
  workspaceName: string;
  browser: BrowserInfo;
  url: string;
  routes: StageRoute[];
  selectedViewports: string[];
  themeMode: ThemeMode;
  watchTurns: boolean;
  capturing: boolean;
  lastError: string | null;
  shots: StageShot[];
  baselineCount: number;
  diffs: ShotDiff[];
  pins: StagePin[];
  lastTurnAutoDiffAt: number | null;
  live: LiveSessionInfo | null;
}

export interface StageSnapItemData {
  kind: "snap";
  url: string;
  capturedAt: number;
  shots: StageShot[];
  pins: StagePin[];
}

export interface StageDiffItemData {
  kind: "diff";
  url: string;
  baselineUrl: string;
  capturedAt: number;
  diffs: ShotDiff[];
  shots: StageShot[];
  pins: StagePin[];
}

export type StageCanvasItemData = StageSnapItemData | StageDiffItemData;

export function parseViewport(spec: string): ViewportSpec {
  const normalized = spec.trim().toLowerCase();
  const preset = VIEWPORT_PRESETS[normalized];
  if (preset) return { ...preset };
  const match = /^(\d{2,4})x(\d{2,4})(?:@([123](?:\.\d+)?))?$/.exec(normalized);
  if (!match) {
    throw new Error(`Unknown viewport "${spec}". Use desktop, tablet, mobile, or WxH (e.g. 1280x800).`);
  }
  const width = clampInt(Number(match[1]), 240, 3840);
  const height = clampInt(Number(match[2]), 240, 4000);
  const dpr = match[3] ? Math.min(3, Math.max(1, Number(match[3]))) : 1;
  return { id: `${width}x${height}`, label: `${width}×${height}`, width, height, dpr };
}

export function themesOf(mode: ThemeMode): ThemeScheme[] {
  return mode === "both" ? ["light", "dark"] : [mode];
}

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Enter a URL to snap, e.g. http://localhost:5173.");
  const hasExplicitScheme =
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) || /^(?:javascript|data|vbscript|mailto|tel|ftp|blob):/i.test(trimmed);
  const withScheme = hasExplicitScheme ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid URL: "${raw}".`);
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}". Stage supports http://, https://, and file:// URLs.`);
  }
  return parsed.toString();
}

export function baselineKey(url: string, viewportId: string, theme: ThemeScheme): string {
  return `${url}|${viewportId}|${theme}`;
}

export function routeLabelOf(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") {
      const parts = parsed.pathname.split("/").filter(Boolean);
      return parts.at(-1) ?? parsed.pathname;
    }
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}${parsed.search}`;
  } catch {
    return url;
  }
}

export function formatPinsPrompt(pins: StagePin[], extraNote?: string): string {
  if (pins.length === 0) return extraNote?.trim() ?? "";
  const lines: string[] = [
    `Visual UI feedback captured in Stage (${pins.length} ${pins.length === 1 ? "pin" : "pins"}):`,
    "",
  ];
  for (const pin of pins) {
    lines.push(`### Pin #${pin.index} — ${pin.url} (${pin.viewport.label} ${pin.viewport.width}×${pin.viewport.height}, ${pin.theme})`);
    if (pin.note.trim()) lines.push(`- **Request:** ${pin.note.trim()}`);
    if (pin.inspection) {
      const el = pin.inspection;
      lines.push(`- **Element:** \`${el.selector}\` (\`<${el.tag}>\`)`);
      if (el.role || el.accessibleName) {
        const parts = [el.role ? `role="${el.role}"` : "", el.accessibleName ? `name="${el.accessibleName}"` : ""].filter(Boolean);
        lines.push(`- **Accessibility:** ${parts.join(", ")}`);
      }
      if (el.component) {
        const loc = el.component.file ? ` (${el.component.file}${el.component.line ? `:${el.component.line}` : ""})` : "";
        lines.push(`- **Component:** \`${el.component.name}\`${loc}`);
      }
      lines.push(`- **Box:** x=${Math.round(pin.box.x)}, y=${Math.round(pin.box.y)}, ${Math.round(pin.box.width)}×${Math.round(pin.box.height)}px`);
      const stylePairs = Object.entries(el.styles)
        .filter(([, value]) => value && value !== "none" && value !== "normal" && value !== "0px" && value !== "auto")
        .slice(0, 10)
        .map(([k, v]) => `${k}: ${v}`);
      if (stylePairs.length > 0) lines.push(`- **Computed CSS:** \`${stylePairs.join("; ")}\``);
    } else {
      lines.push(`- **Region:** x=${Math.round(pin.box.x)}, y=${Math.round(pin.box.y)}, ${Math.round(pin.box.width)}×${Math.round(pin.box.height)}px`);
    }
    if (pin.cropPath) lines.push(`- **Cropped screenshot:** \`${pin.cropPath}\``);
    lines.push("");
  }
  if (extraNote?.trim()) {
    lines.push(extraNote.trim());
  }
  return lines.join("\n").trim();
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}
