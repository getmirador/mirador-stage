import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import type { LiveSessionInfo, Rect, StagePin, StageShot } from "../stage/model.ts";

export type CanvasInteractionMode = "interact" | "pin";

interface ShotCanvasProps {
  shot: StageShot;
  pins: StagePin[];
  selectedPinId: string | null;
  busy: boolean;
  mode: CanvasInteractionMode;
  live?: LiveSessionInfo | null;
  onSelectPin(pinId: string): void;
  onPinPoint(shotId: string, x: number, y: number): void;
  onPinBox(shotId: string, box: Rect): void;
  onInteractClick?(x: number, y: number): void;
  onInteractType?(text: string): void;
  onInteractPress?(key: string): void;
  onInteractScroll?(deltaX: number, deltaY: number, x: number, y: number): void;
}

interface DragState {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

interface ClickRipple {
  xPct: number;
  yPct: number;
  key: number;
}

const DRAG_THRESHOLD_PX = 6;
const TYPE_DEBOUNCE_MS = 160;
const WHEEL_DEBOUNCE_MS = 180;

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

/** Interactive screenshot viewport supporting both live browser interaction (click/type/scroll) and DOM Point-and-Ask pins. */
export function ShotCanvas({
  shot,
  pins,
  selectedPinId,
  busy,
  mode,
  live,
  onSelectPin,
  onPinPoint,
  onPinBox,
  onInteractClick,
  onInteractType,
  onInteractPress,
  onInteractScroll,
}: ShotCanvasProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [ripple, setRipple] = useState<ClickRipple | null>(null);
  const [quickText, setQuickText] = useState("");

  const typeBufferRef = useRef("");
  const typeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelAccRef = useRef({ dx: 0, dy: 0, x: 0, y: 0 });
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
      setRipple({ xPct: pt.normX * 100, yPct: pt.normY * 100, key: Date.now() });
      onInteractClick?.(Math.round(pt.x), Math.round(pt.y));
      return;
    }

    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag || mode !== "pin") return;
    const pt = toViewportCoords(event.clientX, event.clientY);
    if (!pt) return;
    setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag || mode !== "pin") return;
    const pt = toViewportCoords(event.clientX, event.clientY) ?? { x: drag.curX, y: drag.curY };
    setDrag(null);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if capture already ended.
    }

    const dx = Math.abs(pt.x - drag.startX);
    const dy = Math.abs(pt.y - drag.startY);
    if (dx < DRAG_THRESHOLD_PX && dy < DRAG_THRESHOLD_PX) {
      onPinPoint(shot.id, Math.round(pt.x), Math.round(pt.y));
    } else {
      const x = Math.round(Math.min(drag.startX, pt.x));
      const y = Math.round(Math.min(drag.startY, pt.y));
      const width = Math.max(8, Math.round(Math.abs(pt.x - drag.startX)));
      const height = Math.max(8, Math.round(Math.abs(pt.y - drag.startY)));
      onPinBox(shot.id, { x, y, width, height });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (mode !== "interact" || event.metaKey || event.ctrlKey || event.altKey) return;
    if (FORWARDED_KEYS.has(event.key)) {
      event.preventDefault();
      flushTypeBuffer();
      onInteractPress?.(event.key);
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

  const shotPins = pins.filter((p) => p.shotId === shot.id);
  const vpW = Math.max(1, shot.viewport.width);
  const vpH = Math.max(1, shot.viewport.height);

  const dragBox = drag
    ? {
        left: `${(Math.min(drag.startX, drag.curX) / vpW) * 100}%`,
        top: `${(Math.min(drag.startY, drag.curY) / vpH) * 100}%`,
        width: `${(Math.abs(drag.curX - drag.startX) / vpW) * 100}%`,
        height: `${(Math.abs(drag.curY - drag.startY) / vpH) * 100}%`,
      }
    : null;

  return (
    <div className="shot-stage">
      <div className="shot-meta-bar">
        <span className="shot-title">
          {shot.viewport.label} · {shot.viewport.width}×{shot.viewport.height} · <span className={`theme-chip ${shot.theme}`}>{shot.theme}</span>
          {live?.active && live.scrollY > 0 && <span className="muted-text"> · scroll y={live.scrollY}</span>}
          {live?.active && live.focusedTag && <span className="muted-text"> · focused &lt;{live.focusedTag}&gt;</span>}
        </span>
        <span className="shot-hint">
          {busy
            ? mode === "interact"
              ? "Updating live page…"
              : "Inspecting element…"
            : mode === "interact"
              ? "Click, scroll, or type directly on the live page — switch to Pin & Ask anytime"
              : "Click or drag on the page to drop a Point-and-Ask pin"}
        </span>
      </div>

      <div className="shot-viewport-wrap">
        {shot.imageDataUrl ? (
          <div
            ref={surfaceRef}
            tabIndex={mode === "interact" ? 0 : -1}
            className={`shot-image-surface mode-${mode} ${busy ? "is-busy" : ""}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onKeyDown={handleKeyDown}
            onWheel={handleWheel}
          >
            <img ref={imgRef} src={shot.imageDataUrl} alt={`${shot.url} (${shot.viewport.label} ${shot.theme})`} draggable={false} />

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
              <span
                key={ripple.key}
                className="click-ripple"
                style={{ left: `${ripple.xPct}%`, top: `${ripple.yPct}%` }}
              />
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
            placeholder="Type or paste text into focused element… (Enter to submit)"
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
