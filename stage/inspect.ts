import type { A11yIssue, ElementInspection, Rect } from "./model.ts";

export interface PageAuditResult {
  title: string;
  scrollWidth: number;
  scrollHeight: number;
  horizontalOverflow: boolean;
  a11yIssues: A11yIssue[];
}

const SHARED_DOM_HELPERS = `
function stageSelectorFor(el) {
  if (!el || el.nodeType !== 1) return "";
  if (el.getAttribute("data-testid")) return '[data-testid="' + CSS.escape(el.getAttribute("data-testid")) + '"]';
  if (el.id) return "#" + CSS.escape(el.id);
  const parts = [];
  let cur = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && depth < 5) {
    const tag = cur.tagName.toLowerCase();
    if (cur.id) {
      parts.unshift("#" + CSS.escape(cur.id));
      break;
    }
    const testId = cur.getAttribute("data-testid");
    if (testId) {
      parts.unshift('[data-testid="' + CSS.escape(testId) + '"]');
      break;
    }
    let part = tag;
    const classes = Array.from(cur.classList || []).filter((c) => c && c.length < 36 && !/^[a-z0-9]{10,}$/i.test(c)).slice(0, 2);
    if (classes.length > 0) part += "." + classes.map((c) => CSS.escape(c)).join(".");
    const parent = cur.parentElement;
    if (parent) {
      const sameTag = Array.from(parent.children).filter((ch) => ch.tagName === cur.tagName);
      if (sameTag.length > 1) part += ":nth-of-type(" + (sameTag.indexOf(cur) + 1) + ")";
    }
    parts.unshift(part);
    if (tag === "body" || tag === "html") break;
    cur = parent;
    depth++;
  }
  return parts.join(" > ");
}

function stageAccessibleName(el) {
  const aria = el.getAttribute("aria-label");
  if (aria && aria.trim()) return aria.trim();
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent?.trim() || "").filter(Boolean).join(" ");
    if (text) return text;
  }
  if (el.id) {
    const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    if (lbl && lbl.textContent && lbl.textContent.trim()) return lbl.textContent.trim();
  }
  const wrappingLabel = el.closest && el.closest("label");
  if (wrappingLabel && wrappingLabel.textContent && wrappingLabel.textContent.trim()) return wrappingLabel.textContent.trim();
  const alt = el.getAttribute("alt");
  if (alt && alt.trim()) return alt.trim();
  const title = el.getAttribute("title");
  if (title && title.trim()) return title.trim();
  const placeholder = el.getAttribute("placeholder");
  if (placeholder && placeholder.trim()) return placeholder.trim();
  const txt = (el.textContent || "").replace(/\\s+/g, " ").trim();
  return txt.slice(0, 80);
}

function stageParseRgb(str) {
  const m = /rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)/.exec(str || "");
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function stageComposite(fg, bg) {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function stageEffectiveBg(el) {
  const layers = [];
  let cur = el;
  while (cur && cur.nodeType === 1) {
    const bg = stageParseRgb(getComputedStyle(cur).backgroundColor);
    if (bg && bg.a > 0) layers.unshift(bg);
    cur = cur.parentElement;
  }
  let base = { r: 255, g: 255, b: 255, a: 1 };
  const darkScheme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (darkScheme && layers.length === 0) base = { r: 18, g: 18, b: 20, a: 1 };
  for (const layer of layers) base = stageComposite(layer, base);
  return base;
}

function stageLuminance(c) {
  const lin = [c.r, c.g, c.b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function stageContrast(fg, bg) {
  const l1 = stageLuminance(fg);
  const l2 = stageLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function stageComponentHint(el) {
  let cur = el;
  for (let steps = 0; cur && steps < 10; steps++, cur = cur.parentElement) {
    const keys = Object.keys(cur);
    const reactKey = keys.find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
    if (reactKey) {
      let fiber = cur[reactKey];
      for (let f = 0; fiber && f < 20; f++, fiber = fiber.return) {
        const type = fiber.type;
        if (typeof type === "function" || (type && typeof type === "object" && (type.displayName || type.render))) {
          const name = type.displayName || type.name || type.render?.displayName || type.render?.name;
          if (name && name.length > 1) {
            const src = fiber._debugSource || fiber._debugOwner?._debugSource;
            return {
              name,
              file: src?.fileName || undefined,
              line: typeof src?.lineNumber === "number" ? src.lineNumber : undefined,
            };
          }
        }
      }
    }
    if (cur.__vueParentComponent) {
      const comp = cur.__vueParentComponent;
      const name = comp.type?.__name || comp.type?.name;
      if (name) return { name, file: comp.type?.__file || undefined };
    }
    if (cur.__svelte_meta && cur.__svelte_meta.loc) {
      return {
        name: cur.tagName.toLowerCase(),
        file: cur.__svelte_meta.loc.file || undefined,
        line: typeof cur.__svelte_meta.loc.line === "number" ? cur.__svelte_meta.loc.line + 1 : undefined,
      };
    }
  }
  return undefined;
}
`;

/** Builds the JS expression that collects layout metrics and core WCAG/a11y checks on the active page. */
export function buildPageAuditExpression(mobileViewport: boolean): string {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    const issues = [];
    const seenKeys = new Set();
    const pushIssue = (rule, severity, message, el) => {
      if (issues.length >= 40) return;
      const selector = stageSelectorFor(el);
      const key = rule + "::" + selector;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      const r = el.getBoundingClientRect();
      issues.push({
        rule,
        severity,
        message,
        selector,
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      });
    };

    const isVisible = (el) => {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    // 1. Images missing alt
    for (const img of document.querySelectorAll("img")) {
      if (!isVisible(img)) continue;
      if (!img.hasAttribute("alt") && img.getAttribute("role") !== "presentation" && img.getAttribute("aria-hidden") !== "true") {
        pushIssue("img-alt", "error", "Visible <img> is missing an alt attribute.", img);
      }
    }

    // 2. Unlabeled interactive controls
    for (const ctrl of document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button]")) {
      if (!isVisible(ctrl) || ctrl.getAttribute("aria-hidden") === "true") continue;
      if (!stageAccessibleName(ctrl)) {
        pushIssue("control-name", "error", "Interactive <" + ctrl.tagName.toLowerCase() + "> has no accessible name.", ctrl);
      }
      if (${mobileViewport ? "true" : "false"}) {
        const r = ctrl.getBoundingClientRect();
        if (r.width < 32 || r.height < 32) {
          pushIssue("tap-target", "warn", "Small mobile tap target (" + Math.round(r.width) + "×" + Math.round(r.height) + "px < 32px).", ctrl);
        }
      }
    }

    // 3. Heading hierarchy jumps
    let lastHeading = 0;
    for (const h of document.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      if (!isVisible(h)) continue;
      const level = Number(h.tagName[1]);
      if (lastHeading > 0 && level > lastHeading + 1) {
        pushIssue("heading-order", "warn", "Heading jumps from h" + lastHeading + " to h" + level + ".", h);
      }
      lastHeading = level;
    }

    // 4. Text contrast on direct text nodes (capped for speed)
    let contrastChecked = 0;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) && contrastChecked < 250) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const el = node.parentElement;
      if (!el || !isVisible(el)) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript") continue;
      contrastChecked++;
      const cs = getComputedStyle(el);
      const fg = stageParseRgb(cs.color);
      if (!fg) continue;
      const bg = stageEffectiveBg(el);
      const blendedFg = stageComposite(fg, bg);
      const ratio = stageContrast(blendedFg, bg);
      const fontSize = parseFloat(cs.fontSize) || 14;
      const weight = parseInt(cs.fontWeight, 10) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700);
      const minRatio = isLarge ? 3.0 : 4.5;
      if (ratio < minRatio) {
        pushIssue(
          "color-contrast",
          "warn",
          "Low contrast " + ratio.toFixed(1) + ":1 (min " + minRatio.toFixed(1) + ":1) on text " + JSON.stringify(node.nodeValue.trim().slice(0, 32)) + ".",
          el,
        );
      }
    }

    const docEl = document.documentElement;
    const scrollWidth = Math.max(docEl.scrollWidth, document.body?.scrollWidth || 0);
    const scrollHeight = Math.max(docEl.scrollHeight, document.body?.scrollHeight || 0);
    return {
      title: document.title || "",
      scrollWidth,
      scrollHeight,
      horizontalOverflow: scrollWidth > window.innerWidth + 1,
      a11yIssues: issues,
    };
  })()`;
}

export type InspectTarget =
  | { kind: "point"; x: number; y: number }
  | { kind: "box"; box: Rect }
  | { kind: "selector"; selector: string };

/** Builds the JS expression that inspects the DOM element at a point, inside a box, or matching a CSS selector. */
export function buildInspectExpression(target: InspectTarget): string {
  return `((target) => {
    ${SHARED_DOM_HELPERS}

    function deepElementFromPoint(x, y) {
      let el = document.elementFromPoint(x, y);
      while (el && el.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    }

    function bestElementInBox(box) {
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      let best = null;
      let bestScore = -1;
      const boxArea = Math.max(1, box.width * box.height);
      const candidates = document.querySelectorAll("body *");
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const ix0 = Math.max(box.x, r.left);
        const iy0 = Math.max(box.y, r.top);
        const ix1 = Math.min(box.x + box.width, r.right);
        const iy1 = Math.min(box.y + box.height, r.bottom);
        if (ix1 <= ix0 || iy1 <= iy0) continue;
        const inter = (ix1 - ix0) * (iy1 - iy0);
        const union = boxArea + r.width * r.height - inter;
        const iou = inter / Math.max(1, union);
        if (iou > bestScore) {
          bestScore = iou;
          best = el;
        }
      }
      return bestScore >= 0.18 ? best : deepElementFromPoint(cx, cy);
    }

    let el = null;
    let matchCount = 1;
    if (target.kind === "selector") {
      const list = document.querySelectorAll(target.selector);
      matchCount = list.length;
      el = list[0] || null;
    } else if (target.kind === "point") {
      el = deepElementFromPoint(target.x, target.y);
    } else {
      el = bestElementInBox(target.box);
    }

    if (!el || el.nodeType !== 1) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const styleKeys = [
      "display", "position", "width", "height", "margin", "padding",
      "fontFamily", "fontSize", "fontWeight", "lineHeight",
      "color", "backgroundColor", "borderRadius", "gap",
      "alignItems", "justifyContent", "zIndex", "opacity", "overflow",
    ];
    const styles = {};
    for (const k of styleKeys) {
      const cssName = k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
      styles[cssName] = cs[k];
    }

    return {
      selector: stageSelectorFor(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || undefined,
      classes: Array.from(el.classList || []),
      role: el.getAttribute("role") || undefined,
      accessibleName: stageAccessibleName(el) || undefined,
      textPreview: (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120) || undefined,
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
      styles,
      component: stageComponentHint(el),
      matchCount,
    };
  })(${JSON.stringify(target)})`;
}

export function isPageAuditResult(value: unknown): value is PageAuditResult {
  return typeof value === "object" && value !== null && "scrollWidth" in value && "a11yIssues" in value;
}

export function isElementInspection(value: unknown): value is ElementInspection {
  return typeof value === "object" && value !== null && "selector" in value && "rect" in value;
}
