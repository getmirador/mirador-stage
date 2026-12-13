import { describe, expect, test } from "bun:test";
import host from "../host.ts";
import { formatPinsPrompt, normalizeUrl, parseViewport, routeLabelOf, type StagePin } from "../stage/model.ts";

describe("Stage model helpers", () => {
  test("parses viewport presets and custom WxH strings", () => {
    expect(parseViewport("desktop")).toEqual({ id: "desktop", label: "Desktop", width: 1440, height: 900, dpr: 1 });
    expect(parseViewport("mobile")).toEqual({ id: "mobile", label: "Mobile", width: 390, height: 844, dpr: 2 });
    expect(parseViewport("1280x800")).toEqual({ id: "1280x800", label: "1280×800", width: 1280, height: 800, dpr: 1 });
    expect(parseViewport("375x812@2")).toEqual({ id: "375x812", label: "375×812", width: 375, height: 812, dpr: 2 });
    expect(() => parseViewport("nonsense")).toThrow();
  });

  test("normalizes URLs and rejects unsupported schemes", () => {
    expect(normalizeUrl("localhost:5173/settings")).toBe("http://localhost:5173/settings");
    expect(normalizeUrl("127.0.0.1:4600")).toBe("http://127.0.0.1:4600/");
    expect(normalizeUrl("https://example.test/app")).toBe("https://example.test/app");
    expect(normalizeUrl("file:///tmp/demo.html")).toBe("file:///tmp/demo.html");
    expect(routeLabelOf("http://localhost:5173/settings?tab=voice")).toBe("localhost:5173/settings?tab=voice");
    expect(() => normalizeUrl("javascript:alert(1)")).toThrow();
    expect(() => normalizeUrl("ftp://example.test")).toThrow();
    expect(() => normalizeUrl("")).toThrow();
  });

  test("formats Point-and-Ask pins into clear agent prompt markdown", () => {
    const pin: StagePin = {
      id: "pin-1",
      index: 1,
      shotId: "shot-1",
      url: "http://localhost:4600/settings",
      viewport: parseViewport("desktop"),
      theme: "dark",
      mode: "point",
      point: { x: 120, y: 160 },
      box: { x: 112, y: 151, width: 108, height: 28 },
      inspection: {
        selector: '[data-testid="save-btn"]',
        tag: "button",
        classes: ["primary"],
        role: "button",
        accessibleName: "Save changes",
        rect: { x: 112, y: 151, width: 108, height: 28 },
        styles: { display: "inline-flex", "margin-top": "8px", padding: "6px 12px" },
        component: { name: "SettingsFooter", file: "web/Settings.tsx", line: 184 },
      },
      note: "Align with Cancel button.",
      cropPath: "/tmp/stage/pin-1.png",
      createdAt: 1,
    };

    const text = formatPinsPrompt([pin]);
    expect(text).toContain("Pin #1");
    expect(text).toContain('[data-testid="save-btn"]');
    expect(text).toContain("SettingsFooter");
    expect(text).toContain("web/Settings.tsx:184");
    expect(text).toContain("Align with Cancel button.");
    expect(text).toContain("/tmp/stage/pin-1.png");
  });

  test("exports valid Mirador CanvasHost shape", () => {
    expect(host.items.snap?.placement).toBe("page");
    expect(host.items.diff?.placement).toBe("page");
    expect(typeof host.tools.stage_snap?.run).toBe("function");
    expect(typeof host.tools.stage_act?.run).toBe("function");
    expect(typeof host.tools.stage_diff?.run).toBe("function");
    expect(typeof host.tools.stage_inspect?.run).toBe("function");
    expect(typeof host.workspaceTab?.state).toBe("function");
    expect(typeof host.workspaceTab?.action).toBe("function");
    expect(typeof host.activity).toBe("function");
    expect(typeof host.background).toBe("function");
  });
});
