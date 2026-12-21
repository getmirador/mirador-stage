import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanvasPluginStorage } from "../mirador/api.ts";
import { discoverBrowser } from "../stage/cdp.ts";
import { StageController } from "../stage/controller.ts";
import type { ActStep } from "../stage/model.ts";
import { scopeIn } from "./stage-scope.ts";
import { pointStageCacheAt } from "./stage-cache-env.ts";

function memoryStorage(): CanvasPluginStorage {
  const map = new Map<string, unknown>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => {
      if (v === undefined) map.delete(k);
      else map.set(k, v);
    },
  };
}

const detectorPageHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Agent Detector Fixture</title></head>
<body>
  <button id="btn" type="button" style="padding:10px 18px">Click me</button>
  <script>
    const clicks = [];
    let lastMove = null;
    let previousMove = -Infinity;
    let movesSinceLastClick = 0;
    let press = null;

    document.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "mouse") return;
      previousMove = lastMove ? lastMove.time : -Infinity;
      lastMove = { time: event.timeStamp, x: event.clientX, y: event.clientY };
      movesSinceLastClick++;
    });

    document.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "mouse") return;
      press = {
        at: event.timeStamp,
        synthetic:
          lastMove !== null &&
          event.timeStamp - lastMove.time <= 50 &&
          lastMove.x === event.clientX &&
          lastMove.y === event.clientY &&
          lastMove.time - previousMove > 300 &&
          movesSinceLastClick <= 1,
      };
    });

    document.addEventListener("pointerup", (event) => {
      if (event.pointerType !== "mouse" || press === null) return;
      clicks.push({
        holdMs: event.timeStamp - press.at,
        moveToPressMs: press.at - (lastMove ? lastMove.time : press.at),
        synthetic: press.synthetic,
      });
      movesSinceLastClick = 0;
      press = null;
    });

    window.__agentDetection = () => {
      const recent = clicks.slice(-10);
      let score = 0;
      if (navigator.webdriver === true) score += 2;
      if (recent.length >= 5) {
        const syntheticRatio = recent.filter((click) => click.synthetic).length / recent.length;
        if (syntheticRatio >= 0.5) score += 1;
        const holds = recent.map((click) => click.holdMs).sort((a, b) => a - b);
        const p90 = holds[Math.min(holds.length - 1, Math.ceil(holds.length * 0.9) - 1)];
        if (p90 < 15) score += 1;
      }
      return { verdict: score >= 2 ? "agent" : "human", score, clicks };
    };
  </script>
</body>
</html>`;

const browserInfo = discoverBrowser();

describe.skipIf(!browserInfo.available)("Stage browser passes agent-detection checks", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let cacheDir: string;
  let restoreCacheEnv: () => void;
  let controller: StageController;

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "mirador-stage-agent-test-"));
    restoreCacheEnv = pointStageCacheAt(cacheDir);
    controller = new StageController(undefined, cacheDir);
    server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(detectorPageHtml, { headers: { "Content-Type": "text/html" } });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await controller.close();
    server.stop(true);
    rmSync(cacheDir, { recursive: true, force: true });
    restoreCacheEnv();
  });

  test(
    "reports navigator.webdriver=false, a normal Chrome user agent, and human-like click timing after repeated clicks",
    async () => {
      const storage = memoryStorage();
      const ws = "ws-agent-detection";
      await controller.liveOpen(scopeIn(ws, storage), `${baseUrl}/`, "desktop", "light");

      const webdriver = await controller.evalInWorkspace(scopeIn(ws, storage), { expression: "navigator.webdriver" });
      expect(webdriver.value).toBe(false);

      const liveUserAgent = await controller.evalInWorkspace(scopeIn(ws, storage), { expression: "navigator.userAgent" });
      expect(String(liveUserAgent.value)).not.toContain("HeadlessChrome");
      expect(String(liveUserAgent.value)).toContain("Chrome/");

      const clientHintBrands = await controller.evalInWorkspace(scopeIn(ws, storage), {
        expression: "navigator.userAgentData?.brands?.length ?? -1",
      });
      expect(Number(clientHintBrands.value)).toBeGreaterThan(0);

      const captureUserAgent = await controller.evalInWorkspace(scopeIn(ws, storage), {
        url: `${baseUrl}/`,
        useLiveSession: false,
        expression: "navigator.userAgent",
      });
      expect(String(captureUserAgent.value)).not.toContain("HeadlessChrome");
      expect(String(captureUserAgent.value)).toContain("Chrome/");

      const steps = Array.from({ length: 6 }, (): ActStep[] => [
        { action: "click", selector: "#btn" },
        { action: "wait", ms: 320 },
      ]).flat();
      await controller.act(scopeIn(ws, storage), { steps });

      const result = await controller.evalInWorkspace(scopeIn(ws, storage), { expression: "window.__agentDetection()" });
      const detection = result.value as {
        verdict: string;
        score: number;
        clicks: Array<{ holdMs: number; moveToPressMs: number; synthetic: boolean }>;
      };
      expect(detection.clicks.length).toBe(6);
      expect(detection.clicks.every((click) => click.holdMs >= 15)).toBe(true);
      expect(detection.clicks.every((click) => click.moveToPressMs > 50)).toBe(true);
      expect(detection.clicks.every((click) => !click.synthetic)).toBe(true);
      expect(detection.score).toBe(0);
      expect(detection.verdict).toBe("human");
    },
    30_000,
  );
});
