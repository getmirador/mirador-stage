import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import type { PluginItem } from "../mirador/api.ts";
import {
  VIEWPORT_PRESETS,
  type Rect,
  type StageCanvasItemData,
  type StagePin,
  type StageShot,
  type StageTabState,
  type ThemeMode,
} from "../stage/model.ts";
import { bridge, errorText, sendAction } from "./bridge.ts";
import { DiagnosticsDrawer } from "./DiagnosticsDrawer.tsx";
import { DiffViewer } from "./DiffViewer.tsx";
import { PinInspector } from "./PinInspector.tsx";
import { ShotCanvas } from "./ShotCanvas.tsx";
import viewStyles from "./view.css" with { type: "text" };

const PRESET_IDS = Object.keys(VIEWPORT_PRESETS);

type WorkspaceMode = "interact" | "pin" | "diff";

function WorkspaceTabApp() {
  const [state, setState] = useState<StageTabState | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const urlFocusedRef = useRef(false);
  const [activeShotId, setActiveShotId] = useState<string | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [mode, setMode] = useState<WorkspaceMode>("interact");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  useEffect(() => {
    return bridge().onState((next) => {
      setState(next);
      if (!urlFocusedRef.current && next.url) {
        setUrlInput(next.url);
      }
      if (next.lastError) setBannerError(next.lastError);
      if (next.shots.length > 0) {
        setActiveShotId((prev) => (prev && next.shots.some((s) => s.id === prev) ? prev : next.shots[0]!.id));
      }
      if (next.diffs.length === 0) {
        setMode((cur) => (cur === "diff" ? "interact" : cur));
      }
    });
  }, []);

  const runLive = useCallback(async (action: Record<string, unknown>) => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = (await sendAction<{ shotId?: string; url?: string }>(action)) ?? {};
      if (res.shotId) setActiveShotId(res.shotId);
      if (res.url && !urlFocusedRef.current) setUrlInput(res.url);
    } catch (err) {
      setBannerError(errorText(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const runSnapMatrix = useCallback(
    async (opts: { url?: string; saveAsBaseline?: boolean } = {}) => {
      setBusy(true);
      setBannerError(null);
      try {
        await sendAction({
          type: "snap",
          url: opts.url ?? urlInput,
          viewports: state?.selectedViewports,
          themeMode: state?.themeMode,
          saveAsBaseline: opts.saveAsBaseline === true,
        });
      } catch (err) {
        setBannerError(errorText(err));
      } finally {
        setBusy(false);
      }
    },
    [state?.selectedViewports, state?.themeMode, urlInput],
  );

  const handleViewportClick = async (id: string) => {
    if (!state) return;
    if (mode === "interact" && state.live?.active) {
      await runLive({ type: "live-configure", viewport: id });
      return;
    }
    const exists = state.selectedViewports.includes(id);
    const next = exists ? state.selectedViewports.filter((v) => v !== id) : [...state.selectedViewports, id];
    if (next.length === 0) return;
    await sendAction({ type: "set-config", selectedViewports: next });
  };

  const handleThemeClick = async (themeMode: ThemeMode) => {
    await sendAction({ type: "set-config", themeMode });
    if (mode === "interact" && state?.live?.active && (themeMode === "light" || themeMode === "dark")) {
      await runLive({ type: "live-configure", theme: themeMode });
    }
  };

  const toggleWatchTurns = async () => {
    if (!state) return;
    await sendAction({ type: "set-config", watchTurns: !state.watchTurns });
  };

  const handlePinPoint = async (shotId: string, x: number, y: number) => {
    setBusy(true);
    setBannerError(null);
    try {
      const pin = await sendAction<StagePin>({ type: "pin-at", shotId, x, y });
      setSelectedPinId(pin.id);
    } catch (err) {
      setBannerError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePinBox = async (shotId: string, box: Rect) => {
    setBusy(true);
    setBannerError(null);
    try {
      const pin = await sendAction<StagePin>({ type: "pin-box", shotId, box });
      setSelectedPinId(pin.id);
    } catch (err) {
      setBannerError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const sendPinsWith = async (method: "prompt" | "composer" | "conversation") => {
    setSending(true);
    setBannerError(null);
    try {
      const { text } = await sendAction<{ text: string }>({ type: "format-pins" });
      if (!text.trim()) return;
      if (method === "prompt") await bridge().prompt(text);
      else if (method === "composer") await bridge().addToComposer(text);
      else await bridge().startConversation(text);
    } catch (err) {
      setBannerError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  const openOrSnapFromUrl = () => {
    if (mode === "interact") {
      void runLive({
        type: "live-open",
        url: urlInput,
        viewport: state?.live?.viewport.id ?? state?.selectedViewports[0] ?? "desktop",
        theme: state?.live?.theme ?? (state?.themeMode === "dark" ? "dark" : "light"),
      });
    } else {
      void runSnapMatrix();
    }
  };

  const handleUrlKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      openOrSnapFromUrl();
    }
  };

  if (!state) return <div className="loading-state">Loading Stage…</div>;

  const isBusy = busy || state.capturing;
  const activeShot: StageShot | null = state.shots.find((s) => s.id === activeShotId) ?? state.shots[0] ?? null;
  const activeDiff = activeShot ? state.diffs.find((d) => d.shotId === activeShot.id) ?? state.diffs[0] ?? null : state.diffs[0] ?? null;

  return (
    <div className="stage-shell">
      <header className="toolbar">
        <div className="url-row">
          <div className="nav-btns">
            <button
              type="button"
              className="btn-icon"
              disabled={isBusy || !state.live?.canGoBack}
              onClick={() => void runLive({ type: "live-back" })}
              title="Back"
              aria-label="Back"
            >
              ←
            </button>
            <button
              type="button"
              className="btn-icon"
              disabled={isBusy || !state.live?.canGoForward}
              onClick={() => void runLive({ type: "live-forward" })}
              title="Forward"
              aria-label="Forward"
            >
              →
            </button>
            <button
              type="button"
              className="btn-icon"
              disabled={isBusy || !state.live?.active}
              onClick={() => void runLive({ type: "live-reload" })}
              title="Reload live page"
              aria-label="Reload"
            >
              ↻
            </button>
          </div>

          <input
            type="text"
            className="url-input mono"
            placeholder="http://localhost:5173"
            value={urlInput}
            onFocus={() => {
              urlFocusedRef.current = true;
            }}
            onBlur={() => {
              urlFocusedRef.current = false;
            }}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={handleUrlKeyDown}
            aria-label="Local URL to open or snap"
          />

          <button type="button" className="btn-primary" disabled={isBusy || !state.browser.available} onClick={openOrSnapFromUrl}>
            {isBusy ? "Working…" : mode === "interact" ? "Open" : "Snap"}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={isBusy || !state.browser.available}
            onClick={() => void runSnapMatrix()}
            title="Capture every selected viewport × theme combination at once"
          >
            Snap matrix
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={isBusy || state.shots.length === 0}
            onClick={() => void sendAction({ type: "set-baseline" }).catch((e) => setBannerError(errorText(e)))}
            title="Pin current screenshots as the before/after diff baseline"
          >
            Baseline{state.baselineCount > 0 ? ` (${state.baselineCount})` : ""}
          </button>
        </div>

        <div className="controls-row">
          <div className="seg-group mode-seg" role="tablist" aria-label="Interaction mode">
            <button type="button" className={mode === "interact" ? "active" : ""} onClick={() => setMode("interact")}>
              ↖ Interact
            </button>
            <button type="button" className={mode === "pin" ? "active" : ""} onClick={() => setMode("pin")}>
              ◎ Pin &amp; Ask{state.pins.length > 0 ? ` (${state.pins.length})` : ""}
            </button>
            {state.diffs.length > 0 && (
              <button type="button" className={mode === "diff" ? "active" : ""} onClick={() => setMode("diff")}>
                ◧ Before / After ({state.diffs.length})
              </button>
            )}
          </div>

          <div className="seg-group" aria-label="Viewports">
            {PRESET_IDS.map((id) => {
              const preset = VIEWPORT_PRESETS[id]!;
              const on = mode === "interact" && state.live?.active ? state.live.viewport.id === id : state.selectedViewports.includes(id);
              return (
                <button key={id} type="button" className={on ? "active" : ""} onClick={() => void handleViewportClick(id)}>
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="seg-group" aria-label="Theme">
            {(["light", "dark", "both"] as const).map((tm) => {
              const active =
                mode === "interact" && state.live?.active && tm !== "both" ? state.live.theme === tm : state.themeMode === tm;
              return (
                <button key={tm} type="button" className={active ? "active" : ""} onClick={() => void handleThemeClick(tm)}>
                  {tm === "both" ? "Light + Dark" : tm === "light" ? "Light" : "Dark"}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className={`btn-toggle ${state.watchTurns ? "active" : ""}`}
            onClick={() => void toggleWatchTurns()}
            title="Automatically capture before/after diffs across agent turns"
          >
            Watch turns
          </button>

          {state.live?.active && (
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={isBusy}
              onClick={() => void runLive({ type: "live-clear" })}
              title="Clear cookies, localStorage, and close the live browser session"
            >
              Clear session
            </button>
          )}

          {state.browser.available && (
            <span className="browser-chip">
              {state.live?.active ? <span className="live-dot" /> : null}
              {state.browser.label}
            </span>
          )}
        </div>

        {state.routes.length > 0 && (
          <div className="routes-row">
            {state.routes.map((route) => (
              <div key={route.id} className={`route-chip ${route.url === state.url ? "active" : ""}`}>
                <button
                  type="button"
                  className="route-btn"
                  onClick={() => {
                    setUrlInput(route.url);
                    if (mode === "interact") void runLive({ type: "live-open", url: route.url });
                    else void runSnapMatrix({ url: route.url });
                  }}
                >
                  {route.label}
                </button>
                <button
                  type="button"
                  className="route-x"
                  aria-label={`Remove ${route.label}`}
                  onClick={() => void sendAction({ type: "remove-route", routeId: route.id })}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
      </header>

      {!state.browser.available && <div className="error-banner">{state.browser.error}</div>}
      {bannerError && (
        <div className="error-banner">
          <span>{bannerError}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setBannerError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {state.shots.length > 1 && (
        <div className="shot-tabs">
          {state.shots.map((shot) => {
            const diffForShot = state.diffs.find((d) => d.shotId === shot.id);
            const errCount = shot.consoleErrors.filter((c) => c.level === "error").length + shot.networkFailures.length;
            return (
              <button
                key={shot.id}
                type="button"
                className={`shot-tab ${activeShot?.id === shot.id ? "active" : ""}`}
                onClick={() => setActiveShotId(shot.id)}
              >
                <span>
                  {shot.id.startsWith("live-") ? "● " : ""}
                  {shot.viewport.label} · {shot.theme}
                </span>
                {diffForShot && <span className="mini-tag">{diffForShot.changedPercent.toFixed(1)}%</span>}
                {errCount > 0 && <span className="mini-tag err">{errCount} err</span>}
              </button>
            );
          })}
        </div>
      )}

      <div className="stage-workspace">
        <main className="stage-main">
          {!activeShot ? (
            <div className="welcome-empty">
              <h2>Interactive browser &amp; visual review for your running web app</h2>
              <p>
                Enter a local URL above (such as <code>http://localhost:5173</code>) and click <strong>Open</strong> to browse it live in{" "}
                <strong>Interact</strong> mode — click links, fill forms, open modals, and log in with persistent cookies.
              </p>
              <p>
                Flip to <strong>Pin &amp; Ask</strong> anytime to click or drag on the exact live DOM state and send selector, CSS, component source, and cropped screenshots straight to your agent.
              </p>
            </div>
          ) : mode === "diff" && activeDiff ? (
            <>
              <DiffViewer diff={activeDiff} />
              <DiagnosticsDrawer shot={activeShot} />
            </>
          ) : (
            <>
              <ShotCanvas
                shot={activeShot}
                pins={state.pins}
                selectedPinId={selectedPinId}
                busy={isBusy}
                mode={mode === "interact" ? "interact" : "pin"}
                live={state.live}
                onSelectPin={setSelectedPinId}
                onPinPoint={(shotId, x, y) => void handlePinPoint(shotId, x, y)}
                onPinBox={(shotId, box) => void handlePinBox(shotId, box)}
                onInteractClick={(x, y) => void runLive({ type: "live-click", x, y })}
                onInteractType={(text) => void runLive({ type: "live-type", text })}
                onInteractPress={(key) => void runLive({ type: "live-press", key })}
                onInteractScroll={(deltaX, deltaY, x, y) => void runLive({ type: "live-scroll", deltaX, deltaY, x, y })}
              />
              <DiagnosticsDrawer shot={activeShot} />
            </>
          )}
        </main>

        <PinInspector
          pins={state.pins}
          selectedPinId={selectedPinId}
          canOpenInEditor={false}
          canStartConversation={true}
          canAddToComposer={true}
          sending={sending}
          onSelectPin={setSelectedPinId}
          onUpdateNote={(pinId, note) => void sendAction({ type: "update-pin", pinId, note })}
          onRemovePin={(pinId) => void sendAction({ type: "remove-pin", pinId })}
          onClearPins={() => void sendAction({ type: "clear-pins" })}
          onSendToChat={() => void sendPinsWith("prompt")}
          onAddToComposer={() => void sendPinsWith("composer")}
          onStartConversation={() => void sendPinsWith("conversation")}
          onOpenSource={() => {}}
        />
      </div>
    </div>
  );
}

function CanvasItemApp() {
  const [item, setItem] = useState<PluginItem<StageCanvasItemData> | null>(null);
  const [activeShotId, setActiveShotId] = useState<string | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"inspect" | "diff">("inspect");
  const [pinning, setPinning] = useState(false);
  const [sending, setSending] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  useEffect(() => {
    return bridge().onItem((next) => {
      setItem(next);
      if (next.data.kind === "diff") setViewMode("diff");
      if (next.data.shots.length > 0) {
        setActiveShotId((prev) => (prev && next.data.shots.some((s) => s.id === prev) ? prev : next.data.shots[0]!.id));
      }
      const needsHydrate =
        next.data.shots.some((s) => !s.imageDataUrl) ||
        (next.data.kind === "diff" && next.data.diffs.some((d) => !d.beforeImageDataUrl || !d.afterImageDataUrl || !d.diffImageDataUrl));
      if (needsHydrate) {
        void sendAction<StageCanvasItemData>({ type: "hydrate" })
          .then((hydrated) => {
            if (hydrated) setItem((cur) => (cur && cur.id === next.id ? { ...cur, data: hydrated } : cur));
          })
          .catch(() => {});
      }
    });
  }, []);

  if (!item) return <div className="loading-state">Loading Stage item…</div>;

  const data = item.data;
  const activeShot = data.shots.find((s) => s.id === activeShotId) ?? data.shots[0] ?? null;
  const diffs = data.kind === "diff" ? data.diffs : [];
  const activeDiff = activeShot ? diffs.find((d) => d.shotId === activeShot.id) ?? diffs[0] ?? null : diffs[0] ?? null;

  const handlePinPoint = async (shotId: string, x: number, y: number) => {
    setPinning(true);
    setBannerError(null);
    try {
      const pin = await sendAction<StagePin>({ type: "pin-at", shotId, x, y });
      setSelectedPinId(pin.id);
    } catch (err) {
      setBannerError(errorText(err));
    } finally {
      setPinning(false);
    }
  };

  const handlePinBox = async (shotId: string, box: Rect) => {
    setPinning(true);
    setBannerError(null);
    try {
      const pin = await sendAction<StagePin>({ type: "pin-box", shotId, box });
      setSelectedPinId(pin.id);
    } catch (err) {
      setBannerError(errorText(err));
    } finally {
      setPinning(false);
    }
  };

  const sendPins = async () => {
    setSending(true);
    setBannerError(null);
    try {
      await sendAction({ type: "send-pins" });
    } catch (err) {
      setBannerError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="stage-shell">
      <header className="toolbar">
        <div className="controls-row">
          <strong className="item-url mono">{data.url}</strong>
          {diffs.length > 0 && (
            <div className="seg-group">
              <button type="button" className={viewMode === "diff" ? "active" : ""} onClick={() => setViewMode("diff")}>
                Before / After
              </button>
              <button type="button" className={viewMode === "inspect" ? "active" : ""} onClick={() => setViewMode("inspect")}>
                Point &amp; Ask
              </button>
            </div>
          )}
        </div>
      </header>

      {bannerError && (
        <div className="error-banner">
          <span>{bannerError}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setBannerError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {data.shots.length > 1 && (
        <div className="shot-tabs">
          {data.shots.map((shot) => {
            const diffForShot = diffs.find((d) => d.shotId === shot.id);
            return (
              <button
                key={shot.id}
                type="button"
                className={`shot-tab ${activeShot?.id === shot.id ? "active" : ""}`}
                onClick={() => setActiveShotId(shot.id)}
              >
                <span>
                  {shot.viewport.label} · {shot.theme}
                </span>
                {diffForShot && <span className="mini-tag">{diffForShot.changedPercent.toFixed(1)}%</span>}
              </button>
            );
          })}
        </div>
      )}

      <div className="stage-workspace">
        <main className="stage-main">
          {viewMode === "diff" && activeDiff ? (
            <>
              <DiffViewer diff={activeDiff} />
              {activeShot && <DiagnosticsDrawer shot={activeShot} />}
            </>
          ) : activeShot ? (
            <>
              <ShotCanvas
                shot={activeShot}
                pins={data.pins}
                selectedPinId={selectedPinId}
                busy={pinning}
                mode="pin"
                onSelectPin={setSelectedPinId}
                onPinPoint={(shotId, x, y) => void handlePinPoint(shotId, x, y)}
                onPinBox={(shotId, box) => void handlePinBox(shotId, box)}
              />
              <DiagnosticsDrawer shot={activeShot} />
            </>
          ) : (
            <div className="empty-card">No screenshots attached.</div>
          )}
        </main>

        <PinInspector
          pins={data.pins}
          selectedPinId={selectedPinId}
          canOpenInEditor={true}
          canStartConversation={false}
          canAddToComposer={false}
          sending={sending}
          onSelectPin={setSelectedPinId}
          onUpdateNote={(pinId, note) => void sendAction({ type: "update-pin", pinId, note })}
          onRemovePin={(pinId) => void sendAction({ type: "remove-pin", pinId })}
          onClearPins={() => void sendAction({ type: "clear-pins" })}
          onSendToChat={() => void sendPins()}
          onAddToComposer={() => {}}
          onStartConversation={() => {}}
          onOpenSource={(file, line) => void sendAction({ type: "open-source", file, line }).catch((e) => setBannerError(errorText(e)))}
        />
      </div>
    </div>
  );
}

function mount() {
  const styleEl = document.createElement("style");
  styleEl.textContent = viewStyles;
  document.head.appendChild(styleEl);

  let rootEl = document.getElementById("root");
  if (!rootEl) {
    rootEl = document.createElement("div");
    rootEl.id = "root";
    document.body.appendChild(rootEl);
  }

  const place = bridge().place;
  createRoot(rootEl).render(place === "canvas" ? <CanvasItemApp /> : <WorkspaceTabApp />);
}

mount();
