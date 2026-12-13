import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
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

function WorkspaceTabApp() {
  const [state, setState] = useState<StageTabState | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const [activeShotId, setActiveShotId] = useState<string | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"inspect" | "diff">("inspect");
  const [pinning, setPinning] = useState(false);
  const [sending, setSending] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  useEffect(() => {
    return bridge().onState((next) => {
      setState(next);
      setUrlInput((prev) => (prev === "" && next.url ? next.url : prev));
      if (next.lastError) setBannerError(next.lastError);
      if (next.shots.length > 0) {
        setActiveShotId((prev) => (prev && next.shots.some((s) => s.id === prev) ? prev : next.shots[0]!.id));
      }
      if (next.diffs.length === 0) setViewMode("inspect");
    });
  }, []);

  const runSnap = useCallback(
    async (opts: { url?: string; saveAsBaseline?: boolean } = {}) => {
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
      }
    },
    [state?.selectedViewports, state?.themeMode, urlInput],
  );

  const toggleViewport = async (id: string) => {
    if (!state) return;
    const exists = state.selectedViewports.includes(id);
    const next = exists ? state.selectedViewports.filter((v) => v !== id) : [...state.selectedViewports, id];
    if (next.length === 0) return;
    await sendAction({ type: "set-config", selectedViewports: next });
  };

  const setThemeMode = async (themeMode: ThemeMode) => {
    await sendAction({ type: "set-config", themeMode });
  };

  const toggleWatchTurns = async () => {
    if (!state) return;
    await sendAction({ type: "set-config", watchTurns: !state.watchTurns });
  };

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

  const handleUrlKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void runSnap();
    }
  };

  if (!state) return <div className="loading-state">Loading Stage…</div>;

  const activeShot: StageShot | null = state.shots.find((s) => s.id === activeShotId) ?? state.shots[0] ?? null;
  const activeDiff = activeShot ? state.diffs.find((d) => d.shotId === activeShot.id) ?? state.diffs[0] ?? null : state.diffs[0] ?? null;

  return (
    <div className="stage-shell">
      <header className="toolbar">
        <div className="url-row">
          <input
            type="text"
            className="url-input mono"
            placeholder="http://localhost:5173"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={handleUrlKeyDown}
            aria-label="Local URL to capture"
          />
          <button type="button" className="btn-primary" disabled={state.capturing || !state.browser.available} onClick={() => void runSnap()}>
            {state.capturing ? "Snapping…" : "Snap"}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={state.capturing || state.shots.length === 0}
            onClick={() => void sendAction({ type: "set-baseline" }).catch((e) => setBannerError(errorText(e)))}
            title="Pin current screenshots as the before/after diff baseline"
          >
            Set baseline{state.baselineCount > 0 ? ` (${state.baselineCount})` : ""}
          </button>
          <button
            type="button"
            className={`btn-toggle ${state.watchTurns ? "active" : ""}`}
            onClick={() => void toggleWatchTurns()}
            title="Automatically capture before/after diffs across agent turns"
          >
            Watch turns
          </button>
        </div>

        <div className="controls-row">
          <div className="seg-group" aria-label="Viewports">
            {PRESET_IDS.map((id) => {
              const preset = VIEWPORT_PRESETS[id]!;
              const on = state.selectedViewports.includes(id);
              return (
                <button key={id} type="button" className={on ? "active" : ""} onClick={() => void toggleViewport(id)}>
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="seg-group" aria-label="Theme">
            {(["light", "dark", "both"] as const).map((mode) => (
              <button key={mode} type="button" className={state.themeMode === mode ? "active" : ""} onClick={() => void setThemeMode(mode)}>
                {mode === "both" ? "Light + Dark" : mode === "light" ? "Light" : "Dark"}
              </button>
            ))}
          </div>

          {state.diffs.length > 0 && (
            <div className="seg-group" aria-label="Canvas mode">
              <button type="button" className={viewMode === "inspect" ? "active" : ""} onClick={() => setViewMode("inspect")}>
                Point &amp; Ask
              </button>
              <button type="button" className={viewMode === "diff" ? "active" : ""} onClick={() => setViewMode("diff")}>
                Before / After ({state.diffs.length})
              </button>
            </div>
          )}

          {state.browser.available && <span className="browser-chip">{state.browser.label}</span>}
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
                    void runSnap({ url: route.url });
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
              <h2>Visual review for your running web app</h2>
              <p>Enter a local URL above (such as <code>http://localhost:5173</code> or <code>http://127.0.0.1:4600</code>) and click <strong>Snap</strong> to capture Desktop &amp; Mobile in Light &amp; Dark themes.</p>
              <p>Click or drag anywhere on a snapshot to drop DOM-aware Point-and-Ask pins for your agent, or set a baseline to compare pixel diffs.</p>
            </div>
          ) : viewMode === "diff" && activeDiff ? (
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
                pinning={pinning}
                onSelectPin={setSelectedPinId}
                onPinPoint={(shotId, x, y) => void handlePinPoint(shotId, x, y)}
                onPinBox={(shotId, box) => void handlePinBox(shotId, box)}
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
                pinning={pinning}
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
