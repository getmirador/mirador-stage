import type { ActStep } from "./model.ts";

/** Validates and normalizes an array of Stage interaction steps from tool input or .stage.json. */
export function parseActSteps(value: unknown, options: { allowEmpty?: boolean } = {}): ActStep[] {
  if (!Array.isArray(value)) {
    throw new Error("steps must be an array of browser actions.");
  }
  if (!options.allowEmpty && value.length === 0) {
    throw new Error("steps must be a non-empty array of browser actions.");
  }
  const steps: ActStep[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") throw new Error("Each step must be an object with an action field.");
    const s = raw as Record<string, unknown>;
    const modifiers = Array.isArray(s.modifiers)
      ? s.modifiers.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : undefined;

    switch (s.action) {
      case "navigate":
        if (typeof s.url !== "string" || !s.url.trim()) throw new Error("navigate step requires a url.");
        steps.push({ action: "navigate", url: s.url });
        break;
      case "click":
        steps.push({
          action: "click",
          ...(typeof s.selector === "string" ? { selector: s.selector } : {}),
          ...(typeof s.text === "string" ? { text: s.text } : {}),
          ...(typeof s.x === "number" ? { x: s.x } : {}),
          ...(typeof s.y === "number" ? { y: s.y } : {}),
          ...(s.button === "left" || s.button === "right" || s.button === "middle" ? { button: s.button } : {}),
          ...(typeof s.clickCount === "number" ? { clickCount: s.clickCount } : {}),
          ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
        });
        break;
      case "dblclick":
        steps.push({
          action: "dblclick",
          ...(typeof s.selector === "string" ? { selector: s.selector } : {}),
          ...(typeof s.text === "string" ? { text: s.text } : {}),
          ...(typeof s.x === "number" ? { x: s.x } : {}),
          ...(typeof s.y === "number" ? { y: s.y } : {}),
        });
        break;
      case "rightclick":
        steps.push({
          action: "rightclick",
          ...(typeof s.selector === "string" ? { selector: s.selector } : {}),
          ...(typeof s.text === "string" ? { text: s.text } : {}),
          ...(typeof s.x === "number" ? { x: s.x } : {}),
          ...(typeof s.y === "number" ? { y: s.y } : {}),
        });
        break;
      case "hover":
        steps.push({
          action: "hover",
          ...(typeof s.selector === "string" ? { selector: s.selector } : {}),
          ...(typeof s.text === "string" ? { text: s.text } : {}),
          ...(typeof s.x === "number" ? { x: s.x } : {}),
          ...(typeof s.y === "number" ? { y: s.y } : {}),
        });
        break;
      case "drag":
        steps.push({
          action: "drag",
          ...(typeof s.fromSelector === "string" ? { fromSelector: s.fromSelector } : {}),
          ...(typeof s.fromX === "number" ? { fromX: s.fromX } : {}),
          ...(typeof s.fromY === "number" ? { fromY: s.fromY } : {}),
          ...(typeof s.toSelector === "string" ? { toSelector: s.toSelector } : {}),
          ...(typeof s.toX === "number" ? { toX: s.toX } : {}),
          ...(typeof s.toY === "number" ? { toY: s.toY } : {}),
        });
        break;
      case "fill":
        if (typeof s.value !== "string") throw new Error("fill step requires a string value.");
        steps.push({
          action: "fill",
          ...(typeof s.selector === "string" ? { selector: s.selector } : {}),
          value: s.value,
          ...(typeof s.clear === "boolean" ? { clear: s.clear } : {}),
        });
        break;
      case "type":
        if (typeof s.text !== "string") throw new Error("type step requires a string text.");
        steps.push({ action: "type", text: s.text });
        break;
      case "press":
        if (typeof s.key !== "string" || !s.key) throw new Error("press step requires a key name (e.g. Enter, Meta+a, Shift+Tab).");
        steps.push({
          action: "press",
          key: s.key,
          ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
        });
        break;
      case "select":
        if (typeof s.selector !== "string" || !s.selector.trim()) throw new Error("select step requires a selector.");
        steps.push({
          action: "select",
          selector: s.selector,
          ...(typeof s.value === "string" ? { value: s.value } : {}),
          ...(typeof s.label === "string" ? { label: s.label } : {}),
        });
        break;
      case "check":
        if (typeof s.selector !== "string" || !s.selector.trim()) throw new Error("check step requires a selector.");
        steps.push({
          action: "check",
          selector: s.selector,
          ...(typeof s.checked === "boolean" ? { checked: s.checked } : {}),
        });
        break;
      case "upload": {
        if (typeof s.selector !== "string" || !s.selector.trim()) throw new Error("upload step requires a selector.");
        const files = Array.isArray(s.files) ? s.files.filter((f): f is string => typeof f === "string" && f.trim() !== "") : [];
        if (files.length === 0) throw new Error("upload step requires a non-empty files array of paths.");
        steps.push({ action: "upload", selector: s.selector, files });
        break;
      }
      case "scroll":
        steps.push({
          action: "scroll",
          ...(typeof s.deltaX === "number" ? { deltaX: s.deltaX } : {}),
          ...(typeof s.deltaY === "number" ? { deltaY: s.deltaY } : {}),
          ...(typeof s.x === "number" ? { x: s.x } : {}),
          ...(typeof s.y === "number" ? { y: s.y } : {}),
        });
        break;
      case "wait":
        steps.push({
          action: "wait",
          ...(typeof s.ms === "number" ? { ms: s.ms } : {}),
          ...(typeof s.selector === "string" ? { selector: s.selector } : {}),
          ...(typeof s.text === "string" ? { text: s.text } : {}),
          ...(s.networkIdle === true ? { networkIdle: true } : {}),
        });
        break;
      case "assert":
        steps.push({
          action: "assert",
          ...(typeof s.selector === "string" ? { selector: s.selector } : {}),
          ...(typeof s.text === "string" ? { text: s.text } : {}),
          ...(typeof s.urlContains === "string" ? { urlContains: s.urlContains } : {}),
          ...(s.absent === true ? { absent: true } : {}),
        });
        break;
      case "eval":
        if (typeof s.expression !== "string" || !s.expression.trim()) throw new Error("eval step requires an expression.");
        steps.push({ action: "eval", expression: s.expression });
        break;
      case "back":
      case "forward":
      case "reload":
        steps.push({ action: s.action });
        break;
      case "newTab":
        steps.push({
          action: "newTab",
          ...(typeof s.url === "string" && s.url.trim() ? { url: s.url } : {}),
        });
        break;
      case "switchTab":
        steps.push({
          action: "switchTab",
          ...(typeof s.index === "number" ? { index: s.index } : {}),
          ...(typeof s.urlContains === "string" ? { urlContains: s.urlContains } : {}),
          ...(typeof s.targetId === "string" ? { targetId: s.targetId } : {}),
        });
        break;
      case "closeTab":
        steps.push({
          action: "closeTab",
          ...(typeof s.targetId === "string" ? { targetId: s.targetId } : {}),
        });
        break;
      default:
        throw new Error(`Unknown stage_act step action: ${String(s.action)}`);
    }
  }
  return steps;
}
