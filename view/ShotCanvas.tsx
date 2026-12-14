import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type WheelEvent } from "react";
import type { HoverInspection, LiveSessionInfo, Rect, StagePin, StageShot } from "../stage/model.ts";

export type CanvasInteractionMode = "interact" | "pin";
export type ZoomMode = "fit" | "100" | "50";

interface ShotCanvasProps {
  shot: StageShot;
  pins: StagePin[];
  selectedPinId: string | null;
  busy: boolean;
  mode: CanvasInteractionMode;
  live?: LiveSessionInfo | null;
  liveFrameUrl?: string | null;
  streaming?: boolean;
  highlightedA11yIndex?: number | null;
  showAllA11y?: boolean;
  onSelectPin(pinId: string): void;
  onPinPoint(shotId: string, x: number, y: number): void;
  onPinBox(shotId: string, box: Rect): void;
  onHoverInspect?(x: number, y: number): Promise<HoverInspection | null>;
  onInteractClick?(x: number, y: number, opts?: { button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: string[] }): void;
  onInteractDrag?(fromX: number, fromY: number, toX: number, toY: number): void;
  onInteractMoveSilent?(x: number, y: number): void;
  onInteractType?(text: string): void;
  onInteractPress?(key: string, modifiers?: string[]): void;
  onInteractScroll?(deltaX: number, deltaY: number, x: number, y: number): void;
}

interface DragState {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  modifiers: string[];
  detail: number;
}

interface ClickRipple {
  xPct: number;
  yPct: number;
  key: number;
}

interface ReferenceOverlay {
  dataUrl: string;
  name: string;
  opacity: number;
  blend: "normal" | "difference";
  visible: boolean;
}

const DRAG_THRESHOLD_PX = 7;
const TYPE_DEBOUNCE_MS = 150;
const WHEEL_DEBOUNCE_MS = 170;
const HOVER_THROTTLE_MS = 85;
const MOVE_THROTTLE_MS = 130;

const FORWARDED_KEYS = new Set([
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const FORWARDED_ACCEL_KEYS = new Set(["a", "c", "v", "x", "z", "y", "k"]);

function activeModifiersOf(event: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): string[] {
  const mods: string[] = [];
  if (event.metaKey) mods.push("Meta");
  if (event.ctrlKey) mods.push("Control");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  return mods;
}

/** Interactive viewport supporting live screencast interaction, DevTools hover box-model, pins, a11y highlights, reference mockup overlay, and PNG export. */
export function ShotCanvas({
  shot,
  pins,
  selectedPinId,
  busy,
  mode,
  live,
  liveFrameUrl,
  streaming = false,
  highlightedA11yIndex = null,
  showAllA11y = false,
  onSelectPin,
  onPinPoint,
  onPinBox,
  onHoverInspect,
  onInteractClick,
  onInteractDrag,
  onInteractMoveSilent,
  onInteractType,
  onInteractPress,
  onInteractScroll,
}: ShotCanvasProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [drag, setDrag] = useState<DragState | null>(null);
  const [ripple, setRipple] = useState<ClickRipple | null>(null);
  const [quickText, setQuickText] = useState("");
  const [hoverInfo, setHoverInfo] = useState<HoverInspection | null>(null);
  const [zoom, setZoom] = useState<ZoomMode>("fit");
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<ReferenceOverlay | null>(null);

  const typeBufferRef = useRef("");
  const typeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelAccRef = useRef({ dx: 0, dy: 0, x: 0, y: 0 });
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHoverAtRef = useRef(0);
  const hoverPendingRef = useRef(false);
  const lastMoveAtRef = useRef(0);

  const flushTypeBuffer = () => {
    if (typeTimerRef.current) {
      clearTimeout(typeTimerRef.current);
      typeTimerRef.current = null;
    }
    const text = typeBufferRef.current;
    typeBufferRef.current = "";
    if (text && onInteractType) onInteractType(text);
  };

  useEffect(() => {
    if (mode !== "pin") setHoverInfo(null);
  }, [mode]);

  useEffect(() => {
    return () => {
      if (typeTimerRef.current) clearTimeout(typeTimerRef.current);
      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
    };
  }, []);

  const toViewportCoords = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const normX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      x: normX * shot.viewport.width,
      y: normY * shot.viewport.height,
      normX,
      normY,
    };
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (busy || event.button !== 0) return;
    if ((event.target as HTMLElement).closest(".pin-badge")) return;
    const pt = toViewportCoords(event.clientX, event.clientY);
    if (!pt) return;

    if (mode === "interact") {
      surfaceRef.current?.focus();
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({
      startX: pt.x,
      startY: pt.y,
      curX: pt.x,
      curY: pt.y,
      modifiers: activeModifiersOf(event),
      detail: event.detail,
    });
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const pt = toViewportCoords(event.clientX, event.clientY);
    if (!pt) return;

    if (drag) {
      setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
      return;
    }

    if (mode === "pin" && onHoverInspect && !busy) {
      const now = Date.now();
      if (now - lastHoverAtRef.current >= HOVER_THROTTLE_MS && !hoverPendingRef.current) {
        lastHoverAtRef.current = now;
        hoverPendingRef.current = true;
        void onHoverInspect(Math.round(pt.x), Math.round(pt.y))
          .then((info) => setHoverInfo(info))
          .catch(() => {})
          .finally(() => {
            hoverPendingRef.current = false;
          });
      }
      return;
    }

    if (mode === "interact" && streaming && onInteractMoveSilent && !busy) {
      const now = Date.now();
      if (now - lastMoveAtRef.current >= MOVE_THROTTLE_MS) {
        lastMoveAtRef.current = now;
        onInteractMoveSilent(Math.round(pt.x), Math.round(pt.y));
      }
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const pt = toViewportCoords(event.clientX, event.clientY) ?? {
      x: drag.curX,
      y: drag.curY,
      normX: drag.curX / Math.max(1, shot.viewport.width),
      normY: drag.curY / Math.max(1, shot.viewport.height),
    };
    const prevDrag = drag;
    setDrag(null);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if capture already ended.
    }

    const dx = Math.abs(pt.x - prevDrag.startX);
    const dy = Math.abs(pt.y - prevDrag.startY);

    if (mode === "interact") {
      if (dx >= DRAG_THRESHOLD_PX || dy >= DRAG_THRESHOLD_PX) {
        onInteractDrag?.(Math.round(prevDrag.startX), Math.round(prevDrag.startY), Math.round(pt.x), Math.round(pt.y));
      } else {
        setRipple({ xPct: pt.normX * 100, yPct: pt.normY * 100, key: Date.now() });
        onInteractClick?.(Math.round(pt.x), Math.round(pt.y), {
          button: "left",
          clickCount: prevDrag.detail >= 2 ? 2 : 1,
          modifiers: prevDrag.modifiers.length > 0 ? prevDrag.modifiers : undefined,
        });
      }
      return;
    }

    if (dx < DRAG_THRESHOLD_PX && dy < DRAG_THRESHOLD_PX) {
      onPinPoint(shot.id, Math.round(pt.x), Math.round(pt.y));
    } else {
      const x = Math.round(Math.min(prevDrag.startX, pt.x));
      const y = Math.round(Math.min(prevDrag.startY, pt.y));
      const width = Math.max(8, Math.round(Math.abs(pt.x - prevDrag.startX)));
      const height = Math.max(8, Math.round(Math.abs(pt.y - prevDrag.startY)));
      onPinBox(shot.id, { x, y, width, height });
    }
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (mode !== "interact" || busy || !onInteractClick) return;
    const pt = toViewportCoords(event.clientX, event.clientY);
    if (!pt) return;
    event.preventDefault();
    setRipple({ xPct: pt.normX * 100, yPct: pt.normY * 100, key: Date.now() });
    onInteractClick(Math.round(pt.x), Math.round(pt.y), { button: "right" });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (mode !== "interact") return;
    const mods = activeModifiersOf(event);
    const hasAccel = event.metaKey || event.ctrlKey;

    if (hasAccel && FORWARDED_ACCEL_KEYS.has(event.key.toLowerCase())) {
      event.preventDefault();
      flushTypeBuffer();
      onInteractPress?.(event.key.toLowerCase(), mods);
      return;
    }
    if (hasAccel || event.altKey) return;

    if (FORWARDED_KEYS.has(event.key)) {
      event.preventDefault();
      flushTypeBuffer();
      onInteractPress?.(event.key, mods.length > 0 ? mods : undefined);
      return;
    }
    if (event.key.length === 1) {
      event.preventDefault();
      typeBufferRef.current += event.key;
      if (typeTimerRef.current) clearTimeout(typeTimerRef.current);
      typeTimerRef.current = setTimeout(flushTypeBuffer, TYPE_DEBOUNCE_MS);
    }
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (mode !== "interact" || !onInteractScroll) return;
    const pt = toViewportCoords(event.clientX, event.clientY);
    if (!pt) return;
    event.preventDefault();
    wheelAccRef.current.dx += event.deltaX;
    wheelAccRef.current.dy += event.deltaY;
    wheelAccRef.current.x = Math.round(pt.x);
    wheelAccRef.current.y = Math.round(pt.y);
    if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = setTimeout(() => {
      const { dx, dy, x, y } = wheelAccRef.current;
      wheelAccRef.current = { dx: 0, dy: 0, x: 0, y: 0 };
      wheelTimerRef.current = null;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        onInteractScroll(Math.round(dx), Math.round(dy), x, y);
      }
    }, WHEEL_DEBOUNCE_MS);
  };

  const sendQuickText = (andEnter = false) => {
    const value = quickText;
    if (value) {
      setQuickText("");
      onInteractType?.(value);
    }
    if (andEnter) {
      setTimeout(() => onInteractPress?.("Enter"), value ? 220 : 0);
    }
  };

  const displayedSrc = mode === "interact" && liveFrameUrl ? liveFrameUrl : shot.imageDataUrl;

  const copyPngToClipboard = async () => {
    const src = shot.imageDataUrl ?? displayedSrc;
    if (!src) return;
    try {
      const res = await fetch(src);
      const blob = await res.blob();
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
        setCopyStatus("Copied PNG");
      } else {
        await navigator.clipboard.writeText(shot.imagePath);
        setCopyStatus("Copied path");
      }
    } catch {
      try {
        await navigator.clipboard.writeText(shot.imagePath);
        setCopyStatus("Copied path");
      } catch {
        setCopyStatus("Copy failed");
      }
    }
    setTimeout(() => setCopyStatus(null), 1600);
  };

  const downloadPng = () => {
    const src = shot.imageDataUrl ?? displayedSrc;
    if (!src) return;
    const a = document.createElement("a");
    a.href = src;
    a.download = `stage-${shot.viewport.id}-${shot.theme}.png`;
    a.click();
  };

  const handleOverlayFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setOverlay({ dataUrl: reader.result, name: file.name, opacity: 45, blend: "normal", visible: true });
      }
    };
    reader.readAsDataURL(file);
    event.target.value = "";
  };

  const shotPins = pins.filter((p) => p.shotId === shot.id);
  const vpW = Math.max(1, shot.viewport.width);
  const vpH = Math.max(1, shot.viewport.height);

  const dragBox =
    drag && mode === "pin"
      ? {
          left: `${(Math.min(drag.startX, drag.curX) / vpW) * 100}%`,
          top: `${(Math.min(drag.startY, drag.curY) / vpH) * 100}%`,
          width: `${(Math.abs(drag.curX - drag.startX) / vpW) * 100}%`,
          height: `${(Math.abs(drag.curY - drag.startY) / vpH) * 100}%`,
        }
      : null;

  const visibleA11y = shot.a11yIssues
    .map((issue, index) => ({ issue, index }))
    .filter(({ issue, index }) => issue.rect && issue.rect.width > 0 && issue.rect.height > 0 && (showAllA11y || highlightedA11yIndex === index));

  const surfaceStyle =
    zoom === "100"
      ? { width: `${shot.viewport.width}px`, maxWidth: "none" }
      : zoom === "50"
        ? { width: `${Math.round(shot.viewport.width * 0.5)}px`, maxWidth: "none" }
        : undefined;

  return (
    <div className="shot-stage">
      <div className="shot-meta-bar">
        <span className="shot-title">
          {mode === "interact" && streaming && <span className="live-pill">● LIVE</span>}
          {shot.viewport.label} · {shot.viewport.width}×{shot.viewport.height} · <span className={`theme-chip ${shot.theme}`}>{shot.theme}</span>
          {live?.active && live.scrollY > 0 && <span className="muted-text"> · y={live.scrollY}</span>}
          {live?.active && live.focusedTag && <span className="muted-text"> · &lt;{live.focusedTag}&gt;</span>}
        </span>

        <div className="shot-actions">
          <div className="seg-group seg-xs" aria-label="Zoom">
            {(["fit", "100", "50"] as const).map((z) => (
              <button key={z} type="button" className={zoom === z ? "active" : ""} onClick={() => setZoom(z)}>
                {z === "fit" ? "Fit" : `${z}%`}
              </button>
            ))}
          </div>

          <input ref={fileInputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={handleOverlayFile} />
          <button
            type="button"
            className={`btn-ghost btn-xs ${overlay?.visible ? "active-inline" : ""}`}
            onClick={() => (overlay ? setOverlay((o) => (o ? { ...o, visible: !o.visible } : null)) : fileInputRef.current?.click())}
            title="Overlay a Figma/mockup image on top of the live app"
          >
            {overlay ? (overlay.visible ? "Overlay: On" : "Overlay: Off") : "Mockup overlay"}
          </button>

          <button type="button" className="btn-ghost btn-xs" onClick={() => void copyPngToClipboard()} title="Copy screenshot PNG to clipboard">
            {copyStatus ?? "Copy PNG"}
          </button>
          <button type="button" className="btn-ghost btn-xs" onClick={downloadPng} title="Download screenshot PNG">
            Save PNG
          </button>
        </div>
      </div>

      {overlay && (
        <div className="overlay-bar">
          <span className="muted-text">Reference: <strong>{overlay.name}</strong></span>
          <label className="overlay-slider">
            <span>Opacity {overlay.opacity}%</span>
            <input
              type="range"
              min={5}
              max={100}
              value={overlay.opacity}
              onChange={(e) => setOverlay((o) => (o ? { ...o, opacity: Number(e.target.value) } : null))}
            />
          </label>
          <div className="seg-group seg-xs">
            <button
              type="button"
              className={overlay.blend === "normal" ? "active" : ""}
              onClick={() => setOverlay((o) => (o ? { ...o, blend: "normal" } : null))}
            >
              Normal
            </button>
            <button
              type="button"
              className={overlay.blend === "difference" ? "active" : ""}
              onClick={() => setOverlay((o) => (o ? { ...o, blend: "difference" } : null))}
            >
              Difference
            </button>
          </div>
          <button type="button" className="btn-ghost btn-xs" onClick={() => fileInputRef.current?.click()}>
            Replace
          </button>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setOverlay(null)}>
            Clear
          </button>
        </div>
      )}

      <div className="shot-viewport-wrap">
        {displayedSrc ? (
          <div
            ref={surfaceRef}
            tabIndex={mode === "interact" ? 0 : -1}
            style={surfaceStyle}
            className={`shot-image-surface mode-${mode} ${busy ? "is-busy" : ""}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={() => setHoverInfo(null)}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
            onWheel={handleWheel}
          >
            <img ref={imgRef} src={displayedSrc} alt={`${shot.url} (${shot.viewport.label} ${shot.theme})`} draggable={false} />

            {overlay?.visible && (
              <img
                src={overlay.dataUrl}
                alt="Design reference overlay"
                className="reference-overlay-img"
                style={{ opacity: overlay.opacity / 100, mixBlendMode: overlay.blend }}
                draggable={false}
              />
            )}

            {/* DevTools-style live hover highlight box-model in Pin & Ask mode */}
            {mode === "pin" && !drag && hoverInfo && hoverInfo.rect.width > 0 && hoverInfo.rect.height > 0 && (
              <HoverOverlay hover={hoverInfo} vpW={vpW} vpH={vpH} />
            )}

            {/* On-canvas accessibility issue highlights */}
            {visibleA11y.map(({ issue, index }) => {
              const r = issue.rect!;
              const selected = highlightedA11yIndex === index;
              return (
                <div
                  key={`a11y-${index}`}
                  className={`a11y-overlay-box ${issue.severity} ${selected ? "selected" : ""}`}
                  style={{
                    left: `${(r.x / vpW) * 100}%`,
                    top: `${(r.y / vpH) * 100}%`,
                    width: `${(r.width / vpW) * 100}%`,
                    height: `${(r.height / vpH) * 100}%`,
                  }}
                >
                  <span className="a11y-overlay-tag">
                    #{index + 1} {issue.rule}
                  </span>
                </div>
              );
            })}

            {mode === "pin" &&
              shotPins.map((pin) => {
                const selected = pin.id === selectedPinId;
                return (
                  <div
                    key={pin.id}
                    className={`pin-overlay-box ${selected ? "selected" : ""}`}
                    style={{
                      left: `${(pin.box.x / vpW) * 100}%`,
                      top: `${(pin.box.y / vpH) * 100}%`,
                      width: `${(pin.box.width / vpW) * 100}%`,
                      height: `${(pin.box.height / vpH) * 100}%`,
                    }}
                  >
                    <button
                      type="button"
                      className={`pin-badge ${selected ? "selected" : ""}`}
                      onClick={() => onSelectPin(pin.id)}
                      title={pin.inspection?.selector ?? `Pin #${pin.index}`}
                    >
                      {pin.index}
                    </button>
                  </div>
                );
              })}

            {mode === "interact" && ripple && (
              <span key={ripple.key} className="click-ripple" style={{ left: `${ripple.xPct}%`, top: `${ripple.yPct}%` }} />
            )}

            {dragBox && <div className="drag-selection-box" style={dragBox} />}
          </div>
        ) : (
          <div className="empty-card">Screenshot is not in cache. Click Open or Snap to capture it again.</div>
        )}
      </div>

      {mode === "interact" && (
        <div className="interact-input-bar">
          <input
            type="text"
            className="interact-text-input"
            placeholder="Type or paste into focused element… (Enter submits; click page for live keyboard/Cmd+A/C/V/K, drag, right-click)"
            value={quickText}
            onChange={(e) => setQuickText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                sendQuickText(true);
              }
            }}
          />
          <button type="button" className="btn-secondary btn-xs" disabled={busy || !quickText} onClick={() => sendQuickText(false)}>
            Type
          </button>
          <button type="button" className="btn-ghost btn-xs" disabled={busy} onClick={() => onInteractPress?.("Enter")}>
            ↵ Enter
          </button>
          <button type="button" className="btn-ghost btn-xs" disabled={busy} onClick={() => onInteractPress?.("Tab")}>
            ⇥ Tab
          </button>
          <button type="button" className="btn-ghost btn-xs" disabled={busy} onClick={() => onInteractPress?.("Backspace")}>
            ⌫
          </button>
          <button type="button" className="btn-ghost btn-xs" disabled={busy} onClick={() => onInteractPress?.("Escape")}>
            Esc
          </button>
        </div>
      )}
    </div>
  );
}

function HoverOverlay({ hover, vpW, vpH }: { hover: HoverInspection; vpW: number; vpH: number }) {
  const { rect, boxModel } = hover;
  const m = boxModel?.margin ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const p = boxModel?.padding ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const b = boxModel?.border ?? { top: 0, right: 0, bottom: 0, left: 0 };

  const marginLeft = rect.x - m.left;
  const marginTop = rect.y - m.top;
  const marginW = rect.width + m.left + m.right;
  const marginH = rect.height + m.top + m.bottom;

  const contentLeft = rect.x + b.left + p.left;
  const contentTop = rect.y + b.top + p.top;
  const contentW = Math.max(0, rect.width - b.left - b.right - p.left - p.right);
  const contentH = Math.max(0, rect.height - b.top - b.bottom - p.top - p.bottom);

  const tooltipBelow = rect.y < 32;

  return (
    <>
      {(m.top > 0 || m.right > 0 || m.bottom > 0 || m.left > 0) && (
        <div
          className="hover-box-margin"
          style={{
            left: `${(marginLeft / vpW) * 100}%`,
            top: `${(marginTop / vpH) * 100}%`,
            width: `${(marginW / vpW) * 100}%`,
            height: `${(marginH / vpH) * 100}%`,
          }}
        />
      )}
      <div
        className="hover-box-padding"
        style={{
          left: `${(rect.x / vpW) * 100}%`,
          top: `${(rect.y / vpH) * 100}%`,
          width: `${(rect.width / vpW) * 100}%`,
          height: `${(rect.height / vpH) * 100}%`,
        }}
      >
        <div className={`hover-tooltip mono ${tooltipBelow ? "below" : "above"}`}>
          <span className="hover-sel">{hover.selector}</span>
          <span className="hover-dims">
            {rect.width}×{rect.height}
          </span>
          {hover.component && <span className="hover-comp">{hover.component.name}</span>}
        </div>
      </div>
      {contentW > 0 && contentH > 0 && (
        <div
          className="hover-box-content"
          style={{
            left: `${(contentLeft / vpW) * 100}%`,
            top: `${(contentTop / vpH) * 100}%`,
            width: `${(contentW / vpW) * 100}%`,
            height: `${(contentH / vpH) * 100}%`,
          }}
        />
      )}
    </>
  );
}
