import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import type { PluginItem } from "../mirador/api.ts";
import {
  VIEWPORT_PRESETS,
  type A11yIssue,
  type ConsoleEntry,
  type HoverInspection,
  type NetworkEntry,
  type NetworkThrottlePreset,
  type Rect,
  type StageCanvasItemData,
  type StagePin,
  type StageShot,
  type StageTabState,
  type StorageSnapshot,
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
type ToolDrawer = "emulate" | "flows" | "profiles" | null;

interface LiveFrameReply {
  active: boolean;
  changed: boolean;
  seq: number;
  frameDataUrl?: string;
  live?: StageTabState["live"];
}

/** Mirador keeps the tabs of conversations left a while ago in hidden frames, which still call themselves visible and keep their size. */
let frameIsShown = true;
new IntersectionObserver((entries) => {
  frameIsShown = entries.at(-1)!.isIntersecting;
}).observe(document.documentElement);

const isOnScreen = () => document.visibilityState === "visible" && frameIsShown;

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
  const [drawer, setDrawer] = useState<ToolDrawer>(null);

  // Live screencast state
  const [liveStreamEnabled, setLiveStreamEnabled] = useState(true);
  const [liveFrameUrl, setLiveFrameUrl] = useState<string | null>(null);
  const frameSeqRef = useRef(0);

  // A11y overlay state
  const [highlightedA11yIndex, setHighlightedA11yIndex] = useState<number | null>(null);
  const [showAllA11y, setShowAllA11y] = useState(false);

  // Custom viewport input
  const [customVp, setCustomVp] = useState("");

  // Mock rule inline form
  const [mockPattern, setMockPattern] = useState("");
  const [mockStatus, setMockStatus] = useState("500");
  const [mockBody, setMockBody] = useState('{"error":"Simulated failure"}');
  const [mockBlock, setMockBlock] = useState(false);

  // Profile / Flow inline inputs
  const [newProfileName, setNewProfileName] = useState("");
  const [newFlowName, setNewFlowName] = useState("");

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

  // Live CDP screencast poller — runs only in Interact mode while tab is visible and live page is active
  const liveActive = Boolean(state?.live?.active);
  useEffect(() => {
    if (!liveStreamEnabled || mode !== "interact" || !liveActive || busy) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      if (cancelled) return;
      if (!isOnScreen()) {
        timer = setTimeout(() => void tick(), 900);
        return;
      }
      try {
        const res = await sendAction<LiveFrameReply>({ type: "live-frame", sinceSeq: frameSeqRef.current });
        if (cancelled) return;
        if (res?.changed && res.frameDataUrl) {
          frameSeqRef.current = res.seq;
          setLiveFrameUrl(res.frameDataUrl);
        }
        if (res?.live?.url && !urlFocusedRef.current && res.live.url !== "about:blank") {
          setUrlInput(res.live.url);
        }
      } catch {
        // Ignore transient poll errors while browser restarts.
      }
      if (!cancelled) timer = setTimeout(() => void tick(), 260);
    };

    timer = setTimeout(() => void tick(), 120);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      void sendAction({ type: "live-stop-stream" }).catch(() => {});
    };
  }, [liveStreamEnabled, mode, liveActive, busy]);

  // Clear stale live frame when switching active shot or clearing session
  useEffect(() => {
    if (!liveActive) {
      setLiveFrameUrl(null);
      frameSeqRef.current = 0;
    }
  }, [liveActive]);

  const runLive = useCallback(async (action: Record<string, unknown>) => {
    setBusy(true);
    setBannerError(null);
    try {
      const res = (await sendAction<{ shotId?: string; url?: string }>(action)) ?? {};
      if (res.shotId) {
        setActiveShotId(res.shotId);
        setLiveFrameUrl(null);
      }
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
        setLiveFrameUrl(null);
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

  const applyCustomViewport = async () => {
    const spec = customVp.trim();
    if (!spec) return;
    if (state?.live?.active) {
      await runLive({ type: "live-configure", viewport: spec });
    } else {
      await sendAction({ type: "set-config", selectedViewports: [spec] }).catch((e) => setBannerError(errorText(e)));
    }
  };

  const rotateViewport = async () => {
    const current = state?.live?.viewport ?? state?.shots[0]?.viewport;
    if (!current) return;
    const rotated = `${current.height}x${current.width}${current.dpr > 1 ? `@${current.dpr}` : ""}`;
    if (state?.live?.active) {
      await runLive({ type: "live-configure", viewport: rotated });
    } else {
      await sendAction({ type: "set-config", selectedViewports: [rotated] }).catch((e) => setBannerError(errorText(e)));
    }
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

  const handleAskDiagnostic = async (kind: "console" | "network" | "a11y", payload: ConsoleEntry | NetworkEntry | A11yIssue) => {
    setBannerError(null);
    try {
      const { text } = await sendAction<{ text: string }>({
        type: "format-diagnostic",
        kind,
        url: activeShot?.url ?? state?.url ?? "",
        payload,
      });
      if (text?.trim()) await bridge().prompt(text);
    } catch (err) {
      setBannerError(errorText(err));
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

  const handleAddMock = async () => {
    if (!mockPattern.trim()) return;
    setBannerError(null);
    try {
      await sendAction({
        type: "add-mock",
        urlPattern: mockPattern.trim(),
        block: mockBlock,
        status: Number(mockStatus) || 200,
        body: mockBody,
      });
      setMockPattern("");
    } catch (err) {
      setBannerError(errorText(err));
    }
  };

  const handleCreateProfile = async () => {
    if (!newProfileName.trim()) return;
    await sendAction({ type: "switch-profile", profile: newProfileName.trim() }).catch((e) => setBannerError(errorText(e)));
    setNewProfileName("");
  };

  const handleSaveFlow = async () => {
    const name = newFlowName.trim();
    if (!name) return;
    await sendAction({
      type: "save-flow",
      name,
      url: urlInput || state?.url || "",
      steps: [],
    }).catch((e) => setBannerError(errorText(e)));
    setNewFlowName("");
  };

  if (!state) return <div className="loading-state">Loading Stage…</div>;

  const isBusy = busy || state.capturing;
  const activeShot: StageShot | null = state.shots.find((s) => s.id === activeShotId) ?? state.shots[0] ?? null;
  const activeDiff = activeShot ? state.diffs.find((d) => d.shotId === activeShot.id) ?? state.diffs[0] ?? null : state.diffs[0] ?? null;

  const activeMockCount = state.emulation.mocks.filter((m) => m.enabled !== false).length;
  const emulationActive = state.emulation.throttle !== "online" || state.emulation.reducedMotion || activeMockCount > 0;
  const liveTabs = state.live?.tabs ?? [];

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
          <button
            type="button"
            className="btn-icon"
            disabled={!urlInput.trim()}
            onClick={() => bridge().openLink(urlInput.trim())}
            title="Open current URL in your default browser"
            aria-label="Open in browser"
          >
            ↗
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

          <div className="vp-custom">
            <input
              type="text"
              className="vp-input mono"
              placeholder="WxH"
              value={customVp}
              onChange={(e) => setCustomVp(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void applyCustomViewport();
                }
              }}
              aria-label="Custom viewport WxH"
            />
            <button type="button" className="btn-icon btn-icon-sm" disabled={isBusy || !activeShot} onClick={() => void rotateViewport()} title="Rotate viewport (swap width & height)">
              ⟲
            </button>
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
            className={`btn-toggle ${liveStreamEnabled ? "active" : ""}`}
            onClick={() => setLiveStreamEnabled((v) => !v)}
            title="Stream live browser repaints (HMR, spinners, animations) automatically in Interact mode"
          >
            {liveStreamEnabled ? "● Live" : "○ Live"}
          </button>

          <button
            type="button"
            className={`btn-toggle ${state.watchTurns ? "active" : ""}`}
            onClick={() => void toggleWatchTurns()}
            title="Automatically capture before/after diffs across agent turns"
          >
            Watch turns
          </button>

          <button
            type="button"
            className={`btn-toggle ${drawer === "emulate" || emulationActive ? "active" : ""}`}
            onClick={() => setDrawer((d) => (d === "emulate" ? null : "emulate"))}
            title="Network throttling, reduced motion, and request mocking"
          >
            Emulate{emulationActive ? ` (${activeMockCount + (state.emulation.throttle !== "online" ? 1 : 0) + (state.emulation.reducedMotion ? 1 : 0)})` : ""}
          </button>

          <button
            type="button"
            className={`btn-toggle ${drawer === "flows" ? "active" : ""}`}
            onClick={() => setDrawer((d) => (d === "flows" ? null : "flows"))}
            title="Saved multi-step flows and .stage.json visual regression suite"
          >
            Flows{state.flows.length > 0 ? ` (${state.flows.length})` : ""}
          </button>

          <button
            type="button"
            className={`btn-toggle ${drawer === "profiles" || state.activeProfile !== "default" ? "active" : ""}`}
            onClick={() => setDrawer((d) => (d === "profiles" ? null : "profiles"))}
            title="Auth session profiles and visible Chrome login for OAuth/SSO/2FA"
          >
            Auth: {state.activeProfile}
          </button>

          {state.browser.available && (
            <span className="browser-chip">
              {state.live?.active ? <span className="live-dot" /> : null}
              {state.browser.label}
            </span>
          )}
        </div>

        {/* Multi-tab strip (shown when popups or multiple tabs exist) */}
        {liveTabs.length > 1 && (
          <div className="browser-tabs-row">
            {liveTabs.map((tab, idx) => (
              <div key={tab.targetId} className={`browser-tab-chip ${tab.active ? "active" : ""}`}>
                <button
                  type="button"
                  className="route-btn"
                  disabled={isBusy}
                  onClick={() => void runLive({ type: "live-switch-tab", targetId: tab.targetId })}
                  title={tab.url}
                >
                  {tab.title || tab.url || `Tab ${idx + 1}`}
                </button>
                <button
                  type="button"
                  className="route-x"
                  disabled={isBusy}
                  aria-label={`Close tab ${tab.title || idx + 1}`}
                  onClick={() => void runLive({ type: "live-close-tab", targetId: tab.targetId })}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={isBusy}
              onClick={() => void runLive({ type: "live-new-tab" })}
              title="Open new browser tab"
            >
              + Tab
            </button>
          </div>
        )}

        {/* Collapsible Auth / Profiles & Visible Chrome login drawer */}
        {drawer === "profiles" && (
          <div className="sub-panel">
            <div className="sub-panel-row">
              <strong>Profile:</strong>
              {state.profiles.map((p) => (
                <div key={p} className={`route-chip ${p === state.activeProfile ? "active" : ""}`}>
                  <button
                    type="button"
                    className="route-btn"
                    onClick={() => void sendAction({ type: "switch-profile", profile: p }).catch((e) => setBannerError(errorText(e)))}
                  >
                    {p}
                  </button>
                  {p !== "default" && (
                    <button
                      type="button"
                      className="route-x"
                      aria-label={`Delete profile ${p}`}
                      onClick={() => void sendAction({ type: "delete-profile", profile: p }).catch((e) => setBannerError(errorText(e)))}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
              <input
                type="text"
                className="inline-input"
                placeholder="New profile (e.g. admin)"
                value={newProfileName}
                onChange={(e) => setNewProfileName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateProfile();
                  }
                }}
              />
              <button type="button" className="btn-secondary btn-xs" onClick={() => void handleCreateProfile()}>
                Add
              </button>
              <span className="sub-spacer" />
              <button
                type="button"
                className="btn-secondary btn-xs"
                disabled={isBusy || !state.browser.available}
                onClick={() => void sendAction({ type: "open-visible-chrome", url: urlInput }).catch((e) => setBannerError(errorText(e)))}
                title="Open visible Chrome on this workspace's profile to complete OAuth, SSO, passkeys, or 2FA"
              >
                Log in with Chrome
              </button>
              {state.live?.active && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={isBusy}
                  onClick={() => void runLive({ type: "live-clear" })}
                >
                  Clear cookies
                </button>
              )}
              {state.live?.active && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={isBusy}
                  onClick={() => void runLive({ type: "live-new-tab" })}
                >
                  + New tab
                </button>
              )}
            </div>
            <div className="sub-panel-row">
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={state.keepsSecrets}
                  onChange={(e) => void sendAction({ type: "set-config", keepsSecrets: e.target.checked }).catch((error) => setBannerError(errorText(error)))}
                />
                Save secrets in page addresses and extra headers
              </label>
              <span className={state.keepsSecrets ? "warning-text" : "muted-text"}>
                {state.keepsSecrets
                  ? "⚠ Tokens and passwords in them are saved on this computer as readable text."
                  : "Stage forgets them when Mirador restarts, so enter them again then."}
              </span>
            </div>
          </div>
        )}

        {/* Collapsible Emulation & Request Mocking drawer */}
        {drawer === "emulate" && (
          <div className="sub-panel">
            <div className="sub-panel-row">
              <strong>Network:</strong>
              <div className="seg-group seg-xs">
                {(["online", "fast-3g", "slow-3g", "offline"] as NetworkThrottlePreset[]).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={state.emulation.throttle === preset ? "active" : ""}
                    onClick={() => void sendAction({ type: "set-emulation", throttle: preset }).catch((e) => setBannerError(errorText(e)))}
                  >
                    {preset === "online" ? "Online" : preset === "fast-3g" ? "Fast 3G" : preset === "slow-3g" ? "Slow 3G" : "Offline"}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`btn-toggle btn-xs ${state.emulation.reducedMotion ? "active" : ""}`}
                onClick={() =>
                  void sendAction({ type: "set-emulation", reducedMotion: !state.emulation.reducedMotion }).catch((e) => setBannerError(errorText(e)))
                }
              >
                Reduced motion
              </button>
            </div>

            <div className="sub-panel-row">
              <strong>Mock route:</strong>
              <input
                type="text"
                className="inline-input mono"
                placeholder="URL pattern (e.g. */api/orders*)"
                value={mockPattern}
                onChange={(e) => setMockPattern(e.target.value)}
              />
              <label className="inline-check">
                <input type="checkbox" checked={mockBlock} onChange={(e) => setMockBlock(e.target.checked)} />
                Block
              </label>
              {!mockBlock && (
                <>
                  <input
                    type="text"
                    className="inline-input-sm mono"
                    placeholder="500"
                    value={mockStatus}
                    onChange={(e) => setMockStatus(e.target.value)}
                    aria-label="Mock HTTP status"
                  />
                  <input
                    type="text"
                    className="inline-input mono"
                    placeholder='{"error":"boom"}'
                    value={mockBody}
                    onChange={(e) => setMockBody(e.target.value)}
                    aria-label="Mock response body"
                  />
                </>
              )}
              <button type="button" className="btn-secondary btn-xs" onClick={() => void handleAddMock()}>
                Add mock
              </button>
            </div>

            {state.emulation.mocks.length > 0 && (
              <div className="mock-list">
                {state.emulation.mocks.map((m) => (
                  <div key={m.id} className={`mock-chip ${m.enabled === false ? "disabled" : ""}`}>
                    <button
                      type="button"
                      className="route-btn mono"
                      onClick={() => void sendAction({ type: "toggle-mock", mockId: m.id })}
                      title="Click to toggle mock"
                    >
                      {m.enabled === false ? "○ " : "● "}
                      {m.urlPattern} → {m.block ? "BLOCK" : `HTTP ${m.status ?? 200}`}
                    </button>
                    <button
                      type="button"
                      className="route-x"
                      onClick={() => void sendAction({ type: "remove-mock", mockId: m.id })}
                      aria-label={`Remove mock ${m.urlPattern}`}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Collapsible Saved Flows & .stage.json Suite drawer */}
        {drawer === "flows" && (
          <div className="sub-panel">
            <div className="sub-panel-row">
              <strong>Flows{state.hasSuiteConfig ? " (.stage.json detected)" : ""}:</strong>
              <input
                type="text"
                className="inline-input"
                placeholder="Save current URL as flow…"
                value={newFlowName}
                onChange={(e) => setNewFlowName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSaveFlow();
                  }
                }}
              />
              <button type="button" className="btn-secondary btn-xs" disabled={!newFlowName.trim()} onClick={() => void handleSaveFlow()}>
                Save flow
              </button>
              {state.flows.length > 0 && (
                <>
                  <span className="sub-spacer" />
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    disabled={isBusy}
                    onClick={() => void runLive({ type: "run-suite" })}
                  >
                    Run all ({state.flows.length})
                  </button>
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    disabled={isBusy}
                    onClick={() => void runLive({ type: "run-suite", saveAsBaseline: true })}
                  >
                    Update baselines
                  </button>
                </>
              )}
            </div>
            {state.flows.length > 0 ? (
              <div className="mock-list">
                {state.flows.map((flow) => (
                  <div key={flow.id} className="route-chip">
                    <button
                      type="button"
                      className="route-btn"
                      disabled={isBusy}
                      onClick={() => void runLive({ type: "run-flow", flowId: flow.id })}
                      title={`Run flow "${flow.name}" (${flow.steps.length} steps)`}
                    >
                      ▶ {flow.name}
                      {flow.source === "config" ? " · .stage.json" : ""}
                    </button>
                    {flow.source !== "config" && (
                      <button
                        type="button"
                        className="route-x"
                        onClick={() => void sendAction({ type: "remove-flow", flowId: flow.id })}
                        aria-label={`Remove flow ${flow.name}`}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="muted-text">
                Save key routes here or add a <code>.stage.json</code> file in your workspace root with multi-step flows for 1-click visual regression checks.
              </div>
            )}
          </div>
        )}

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

      {state.visibleChrome?.open && (
        <div className="info-banner">
          <span>
            Visible Chrome is open on profile <strong>{state.visibleChrome.profile}</strong> — finish logging in (OAuth/SSO/2FA), then close Chrome or reconnect Stage.
          </span>
          <button
            type="button"
            className="btn-primary btn-xs"
            disabled={isBusy}
            onClick={() => void runLive({ type: "reconnect-visible-chrome" })}
          >
            Reconnect Stage
          </button>
        </div>
      )}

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
                onClick={() => {
                  setActiveShotId(shot.id);
                  setHighlightedA11yIndex(null);
                }}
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
              <h2>Interactive browser, DevTools &amp; visual QA for your running web app</h2>
              <p>
                Enter a local URL above (such as <code>http://localhost:5173</code>) and click <strong>Open</strong> to stream it live in{" "}
                <strong>Interact</strong> mode — click, drag, right-click, use keyboard shortcuts, inspect full Console &amp; Network payloads, or sign in with <strong>Auth → Log in with Chrome</strong>.
              </p>
              <p>
                Flip to <strong>Pin &amp; Ask</strong> anytime to hover-inspect live DOM box models and send selector, CSS, component source, and cropped PNGs straight to your agent.
              </p>
            </div>
          ) : mode === "diff" && activeDiff ? (
            <>
              <DiffViewer diff={activeDiff} />
              <DiagnosticsDrawer
                shot={activeShot}
                highlightedA11yIndex={highlightedA11yIndex}
                showAllA11y={showAllA11y}
                onHighlightA11y={setHighlightedA11yIndex}
                onToggleShowAllA11y={() => setShowAllA11y((v) => !v)}
                onAskAgent={(k, p) => void handleAskDiagnostic(k, p)}
                onLoadNetworkBody={async (requestId) => {
                  const res = await sendAction<{ body: string | null }>({ type: "get-network-body", requestId });
                  return res?.body ?? null;
                }}
                onLoadStorage={() => sendAction<StorageSnapshot | null>({ type: "get-storage" })}
                onClearDiagnostics={() => void sendAction({ type: "clear-diagnostics" })}
              />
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
                liveFrameUrl={activeShot.id === state.shots[0]?.id ? liveFrameUrl : null}
                streaming={liveStreamEnabled && mode === "interact" && liveActive}
                highlightedA11yIndex={highlightedA11yIndex}
                showAllA11y={showAllA11y}
                onSelectPin={setSelectedPinId}
                onPinPoint={(shotId, x, y) => void handlePinPoint(shotId, x, y)}
                onPinBox={(shotId, box) => void handlePinBox(shotId, box)}
                onHoverInspect={
                  liveActive && activeShot.id === state.shots[0]?.id
                    ? (x, y) => sendAction<HoverInspection | null>({ type: "live-hover-inspect", x, y })
                    : undefined
                }
                onInteractClick={(x, y, opts) => void runLive({ type: "live-click", x, y, ...opts })}
                onInteractDrag={(fromX, fromY, toX, toY) => void runLive({ type: "live-drag", fromX, fromY, toX, toY })}
                onInteractMoveSilent={(x, y) => void sendAction({ type: "live-move-silent", x, y }).catch(() => {})}
                onInteractType={(text) => void runLive({ type: "live-type", text })}
                onInteractPress={(key, modifiers) => void runLive({ type: "live-press", key, modifiers })}
                onInteractScroll={(deltaX, deltaY, x, y) => void runLive({ type: "live-scroll", deltaX, deltaY, x, y })}
              />
              <DiagnosticsDrawer
                shot={activeShot}
                highlightedA11yIndex={highlightedA11yIndex}
                showAllA11y={showAllA11y}
                onHighlightA11y={setHighlightedA11yIndex}
                onToggleShowAllA11y={() => setShowAllA11y((v) => !v)}
                onAskAgent={(k, p) => void handleAskDiagnostic(k, p)}
                onLoadNetworkBody={async (requestId) => {
                  const res = await sendAction<{ body: string | null }>({ type: "get-network-body", requestId });
                  return res?.body ?? null;
                }}
                onLoadStorage={() => sendAction<StorageSnapshot | null>({ type: "get-storage" })}
                onClearDiagnostics={() => void sendAction({ type: "clear-diagnostics" })}
              />
            </>
          )}
        </main>

        <PinInspector
          pins={state.pins}
          selectedPinId={selectedPinId}
          canOpenInEditor={true}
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
          onOpenSource={(file, line) => void sendAction({ type: "open-source", file, line }).catch((e) => setBannerError(errorText(e)))}
        />
      </div>
    </div>
  );
}

function capturedAtLabel(capturedAt: number): string {
  return new Date(capturedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function CanvasItemApp() {
  const [item, setItem] = useState<PluginItem<StageCanvasItemData> | null>(null);
  const [openInStage, setOpenInStage] = useState<"idle" | "opening" | "opened">("idle");
  const [activeShotId, setActiveShotId] = useState<string | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"inspect" | "diff">("inspect");
  const [pinning, setPinning] = useState(false);
  const [sending, setSending] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [highlightedA11yIndex, setHighlightedA11yIndex] = useState<number | null>(null);
  const [showAllA11y, setShowAllA11y] = useState(false);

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

  const handleAskDiagnostic = async (kind: "console" | "network" | "a11y", payload: ConsoleEntry | NetworkEntry | A11yIssue) => {
    setBannerError(null);
    try {
      await sendAction({ type: "send-diagnostic", kind, payload });
    } catch (err) {
      setBannerError(errorText(err));
    }
  };

  const loadInLiveBrowser = async () => {
    setOpenInStage("opening");
    setBannerError(null);
    try {
      await sendAction({ type: "open-in-stage", shotId: activeShot?.id });
      setOpenInStage("opened");
    } catch (err) {
      setOpenInStage("idle");
      setBannerError(errorText(err));
    }
  };

  return (
    <div className="stage-shell">
      <header className="toolbar">
        <div className="controls-row">
          <span className="snapshot-pill">
            {data.kind === "diff" ? "Diff" : "Snapshot"} · {capturedAtLabel(data.capturedAt)}
          </span>
          <strong className="item-url mono">{data.url}</strong>
          <button type="button" className="btn-icon btn-icon-sm" onClick={() => bridge().openLink(data.url)} title="Open URL in browser">
            ↗
          </button>
          <button
            type="button"
            className="btn-secondary btn-xs"
            disabled={openInStage === "opening"}
            onClick={() => void loadInLiveBrowser()}
            title="Load this page in Stage's live browser"
          >
            {openInStage === "opening" ? "Opening…" : openInStage === "opened" ? "Opened in the Stage tab" : "Open in Stage"}
          </button>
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
                onClick={() => {
                  setActiveShotId(shot.id);
                  setHighlightedA11yIndex(null);
                }}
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
              {activeShot && (
                <DiagnosticsDrawer
                  shot={activeShot}
                  highlightedA11yIndex={highlightedA11yIndex}
                  showAllA11y={showAllA11y}
                  onHighlightA11y={setHighlightedA11yIndex}
                  onToggleShowAllA11y={() => setShowAllA11y((v) => !v)}
                  onAskAgent={(k, p) => void handleAskDiagnostic(k, p)}
                  onLoadNetworkBody={async (requestId) => {
                    const res = await sendAction<{ body: string | null }>({ type: "get-network-body", requestId });
                    return res?.body ?? null;
                  }}
                />
              )}
            </>
          ) : activeShot ? (
            <>
              <ShotCanvas
                shot={activeShot}
                pins={data.pins}
                selectedPinId={selectedPinId}
                busy={pinning}
                mode="pin"
                highlightedA11yIndex={highlightedA11yIndex}
                showAllA11y={showAllA11y}
                onSelectPin={setSelectedPinId}
                onPinPoint={(shotId, x, y) => void handlePinPoint(shotId, x, y)}
                onPinBox={(shotId, box) => void handlePinBox(shotId, box)}
              />
              <DiagnosticsDrawer
                shot={activeShot}
                highlightedA11yIndex={highlightedA11yIndex}
                showAllA11y={showAllA11y}
                onHighlightA11y={setHighlightedA11yIndex}
                onToggleShowAllA11y={() => setShowAllA11y((v) => !v)}
                onAskAgent={(k, p) => void handleAskDiagnostic(k, p)}
                onLoadNetworkBody={async (requestId) => {
                  const res = await sendAction<{ body: string | null }>({ type: "get-network-body", requestId });
                  return res?.body ?? null;
                }}
              />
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
