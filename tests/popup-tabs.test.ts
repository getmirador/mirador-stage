import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpBrowserPool, discoverBrowser } from "../stage/cdp.ts";
import { LivePageSession } from "../stage/session.ts";

describe.skipIf(!discoverBrowser().available)("a link that opens a new tab", () => {
  let cacheDir: string;
  let pool: CdpBrowserPool;
  let session: LivePageSession;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "stage-popup-"));
    pool = new CdpBrowserPool(join(cacheDir, "profile"));
    session = new LivePageSession(pool, cacheDir);
    server = Bun.serve({
      port: 0,
      fetch: (request) => new Response(`<title>${new URL(request.url).pathname}</title><a id="popup" href="/popup" target="_blank">Open a popup</a>`, { headers: { "Content-Type": "text/html" } }),
    });
  });
  afterAll(async () => {
    await session.close();
    await pool.close();
    server.stop(true);
    rmSync(cacheDir, { recursive: true, force: true });
  });

  async function openAndClickThePopup() {
    await session.openUrl(`http://127.0.0.1:${server.port}/links`);
    await session.runSteps({ steps: [{ action: "click", selector: "#popup" }, { action: "wait", ms: 500 }] });
    return (await session.evaluateExpression("`${location.pathname} ${document.visibilityState}`")).value;
  }

  test(
    "leaves the live page in front and running, also in a Chrome started since the first one ended",
    async () => {
      expect(await openAndClickThePopup()).toBe("/links visible");
      await pool.close();
      expect(await openAndClickThePopup()).toBe("/links visible");
    },
    60_000,
  );
});
