export type ThemeScheme = "light" | "dark";
export type ThemeMode = "light" | "dark" | "both";
export type NetworkThrottlePreset = "online" | "fast-3g" | "slow-3g" | "offline";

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

export interface BoxEdges {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface BoxModelMetrics {
  margin: BoxEdges;
  border: BoxEdges;
  padding: BoxEdges;
  content: { width: number; height: number };
}

export type ConsoleLevel = "log" | "info" | "debug" | "warning" | "error";

export interface ConsoleEntry {
  level: ConsoleLevel;
  text: string;
  url?: string;
  line?: number;
  timestamp?: number;
}

export interface NetworkFailure {
  url: string;
  method: string;
  status: number | null;
  reason: string;
}

export interface NetworkEntry {
  id: string;
  url: string;
  method: string;
  resourceType?: string;
  status: number | null;
  statusText?: string;
  failed: boolean;
  reason?: string;
  mimeType?: string;
  durationMs?: number;
  encodedBytes?: number;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  startedAt: number;
}

export interface CookieSummary {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
}

export interface StorageSnapshot {
  origin: string;
  cookies: CookieSummary[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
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
  boxModel?: BoxModelMetrics;
  component?: ComponentHint;
  matchCount?: number;
}

export interface HoverInspection {
  selector: string;
  tag: string;
  rect: Rect;
  boxModel?: BoxModelMetrics;
  accessibleName?: string;
  component?: ComponentHint;
}

export interface AriaTreeNode {
  role: string;
  name?: string;
  tag: string;
  selector: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  level?: number;
  href?: string;
  rect?: Rect;
  children?: AriaTreeNode[];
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
  consoleLogs?: ConsoleEntry[];
  networkFailures: NetworkFailure[];
  networkEntries?: NetworkEntry[];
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

export interface LiveTabInfo {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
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
  profile?: string;
  tabs?: LiveTabInfo[];
  streaming?: boolean;
  frameSeq?: number;
}

export interface VisibleChromeStatus {
  open: boolean;
  profile: string;
  url: string;
}

export interface MockRouteRule {
  id: string;
  urlPattern: string;
  method?: string;
  block?: boolean;
  status?: number;
  contentType?: string;
  body?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface EmulationConfig {
  throttle: NetworkThrottlePreset;
  reducedMotion: boolean;
  extraHeaders: Record<string, string>;
  mocks: MockRouteRule[];
}

export function defaultEmulationConfig(): EmulationConfig {
  return {
    throttle: "online",
    reducedMotion: false,
    extraHeaders: {},
    mocks: [],
  };
}

export type ActStep =
  | { action: "navigate"; url: string }
  | {
      action: "click";
      selector?: string;
      text?: string;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      clickCount?: number;
      modifiers?: string[];
    }
  | { action: "dblclick"; selector?: string; text?: string; x?: number; y?: number }
  | { action: "rightclick"; selector?: string; text?: string; x?: number; y?: number }
  | { action: "hover"; selector?: string; text?: string; x?: number; y?: number }
  | {
      action: "drag";
      fromSelector?: string;
      fromX?: number;
      fromY?: number;
      toSelector?: string;
      toX?: number;
      toY?: number;
    }
  | { action: "fill"; selector?: string; value: string; clear?: boolean }
  | { action: "type"; text: string }
  | { action: "press"; key: string; modifiers?: string[] }
  | { action: "select"; selector: string; value?: string; label?: string }
  | { action: "check"; selector: string; checked?: boolean }
  | { action: "upload"; selector: string; files: string[] }
  | { action: "scroll"; deltaX?: number; deltaY?: number; x?: number; y?: number }
  | { action: "wait"; ms?: number; selector?: string; text?: string; networkIdle?: boolean }
  | { action: "assert"; selector?: string; text?: string; urlContains?: string; absent?: boolean }
  | { action: "eval"; expression: string }
  | { action: "back" }
  | { action: "forward" }
  | { action: "reload" }
  | { action: "newTab"; url?: string }
  | { action: "switchTab"; index?: number; urlContains?: string; targetId?: string }
  | { action: "closeTab"; targetId?: string };

export interface StageFlow {
  id: string;
  name: string;
  url?: string;
  steps: ActStep[];
  viewports?: string[];
  theme?: ThemeMode;
  source?: "saved" | "config";
}

export interface StageSuiteResult {
  flowId: string;
  flowName: string;
  ok: boolean;
  error?: string;
  url: string;
  shots: StageShot[];
  diffs: ShotDiff[];
  stepLog: string[];
}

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
  activeProfile: string;
  profiles: string[];
  visibleChrome: VisibleChromeStatus | null;
  emulation: EmulationConfig;
  /** Whether secrets in page addresses and extra headers are saved with them. */
  keepsSecrets: boolean;
  flows: StageFlow[];
  hasSuiteConfig: boolean;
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

export function sanitizeProfileName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "default";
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

export function baselineKey(url: string, viewportId: string, theme: ThemeScheme, flowId?: string): string {
  return flowId ? `flow:${flowId}|${viewportId}|${theme}` : `${url}|${viewportId}|${theme}`;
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

export function matchesUrlPattern(url: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === "*") return true;
  if (!trimmed.includes("*")) return url.includes(trimmed);
  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(escaped, "i").test(url);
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

export function formatDiagnosticPrompt(
  kind: "console" | "network" | "a11y",
  url: string,
  payload: ConsoleEntry | NetworkEntry | NetworkFailure | A11yIssue,
): string {
  if (kind === "console") {
    const entry = payload as ConsoleEntry;
    const loc = entry.url ? ` at \`${entry.url}${entry.line ? `:${entry.line}` : ""}\`` : "";
    return `Fix this browser console ${entry.level} observed in Stage on \`${url}\`${loc}:\n\n\`\`\`\n${entry.text}\n\`\`\``;
  }
  if (kind === "network") {
    const req = payload as NetworkEntry & Partial<NetworkFailure>;
    const lines = [
      `Investigate and fix this network issue observed in Stage on \`${url}\`:`,
      `- **Request:** \`${req.method} ${req.url}\``,
      `- **Status:** \`${req.status ?? "FAILED"}\`${req.reason || req.statusText ? ` (${req.reason ?? req.statusText})` : ""}`,
    ];
    if (req.requestBody) lines.push(`- **Request body:**\n\`\`\`json\n${req.requestBody.slice(0, 1200)}\n\`\`\``);
    if (req.responseBody) lines.push(`- **Response body:**\n\`\`\`\n${req.responseBody.slice(0, 1600)}\n\`\`\``);
    return lines.join("\n");
  }
  const issue = payload as A11yIssue;
  return `Fix this accessibility issue (\`${issue.rule}\`, ${issue.severity}) observed in Stage on \`${url}\`:\n- **Element:** \`${issue.selector}\`\n- **Issue:** ${issue.message}`;
}

export function formatAriaTree(nodes: AriaTreeNode[], indent = 0): string {
  const lines: string[] = [];
  const pad = "  ".repeat(indent);
  for (const node of nodes) {
    const attrs: string[] = [];
    if (node.name) attrs.push(JSON.stringify(node.name));
    if (node.value !== undefined && node.value !== "") attrs.push(`value=${JSON.stringify(node.value)}`);
    if (node.checked !== undefined) attrs.push(node.checked ? "checked" : "unchecked");
    if (node.expanded !== undefined) attrs.push(node.expanded ? "expanded" : "collapsed");
    if (node.disabled) attrs.push("disabled");
    if (node.href) attrs.push(`href=${JSON.stringify(node.href)}`);
    const suffix = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
    lines.push(`${pad}- ${node.role}${suffix} [${node.selector}]`);
    if (node.children && node.children.length > 0) {
      lines.push(formatAriaTree(node.children, indent + 1));
    }
  }
  return lines.join("\n");
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}
