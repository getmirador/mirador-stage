import { useRef, useState, type PointerEvent } from "react";
import type { Rect, StagePin, StageShot } from "../stage/model.ts";

interface ShotCanvasProps {
  shot: StageShot;
  pins: StagePin[];
  selectedPinId: string | null;
  pinning: boolean;
  onSelectPin(pinId: string): void;
  onPinPoint(shotId: string, x: number, y: number): void;
  onPinBox(shotId: string, box: Rect): void;
}

interface DragState {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

const DRAG_THRESHOLD_PX = 6;

/** Interactive screenshot viewport supporting click-to-inspect and drag-to-box Point-and-Ask pins. */
export function ShotCanvas({ shot, pins, selectedPinId, pinning, onSelectPin, onPinPoint, onPinBox }: ShotCanvasProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);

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
    };
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (pinning || event.button !== 0) return;
    if ((event.target as HTMLElement).closest(".pin-badge")) return;
    const pt = toViewportCoords(event.clientX, event.clientY);
    if (!pt) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const pt = toViewportCoords(event.clientX, event.clientY);
    if (!pt) return;
    setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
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
        </span>
        <span className="shot-hint">{pinning ? "Inspecting element…" : "Click or drag on the page to drop a Point-and-Ask pin"}</span>
      </div>

      <div className="shot-viewport-wrap">
        {shot.imageDataUrl ? (
          <div
            className={`shot-image-surface ${pinning ? "is-busy" : ""}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
          >
            <img ref={imgRef} src={shot.imageDataUrl} alt={`${shot.url} (${shot.viewport.label} ${shot.theme})`} draggable={false} />

            {shotPins.map((pin) => {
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

            {dragBox && <div className="drag-selection-box" style={dragBox} />}
          </div>
        ) : (
          <div className="empty-card">Screenshot file is no longer in cache. Click Snap to recapture.</div>
        )}
      </div>
    </div>
  );
}
