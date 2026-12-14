import { useEffect, useState, type KeyboardEvent } from "react";
import type { BoxModelMetrics, StagePin } from "../stage/model.ts";

interface PinInspectorProps {
  pins: StagePin[];
  selectedPinId: string | null;
  canOpenInEditor: boolean;
  canStartConversation: boolean;
  canAddToComposer: boolean;
  sending: boolean;
  onSelectPin(pinId: string): void;
  onUpdateNote(pinId: string, note: string): void;
  onRemovePin(pinId: string): void;
  onClearPins(): void;
  onSendToChat(): void;
  onAddToComposer(): void;
  onStartConversation(): void;
  onOpenSource(file: string, line?: number): void;
}

function BoxModelDiagram({ box }: { box: BoxModelMetrics }) {
  const v = (n: number) => (n === 0 ? "–" : String(n));
  return (
    <div className="box-model" aria-label="CSS box model">
      <div className="bm-layer bm-margin">
        <span className="bm-label">margin</span>
        <span className="bm-top">{v(box.margin.top)}</span>
        <span className="bm-right">{v(box.margin.right)}</span>
        <span className="bm-bottom">{v(box.margin.bottom)}</span>
        <span className="bm-left">{v(box.margin.left)}</span>
        <div className="bm-layer bm-border">
          <span className="bm-label">border</span>
          <span className="bm-top">{v(box.border.top)}</span>
          <span className="bm-right">{v(box.border.right)}</span>
          <span className="bm-bottom">{v(box.border.bottom)}</span>
          <span className="bm-left">{v(box.border.left)}</span>
          <div className="bm-layer bm-padding">
            <span className="bm-label">padding</span>
            <span className="bm-top">{v(box.padding.top)}</span>
            <span className="bm-right">{v(box.padding.right)}</span>
            <span className="bm-bottom">{v(box.padding.bottom)}</span>
            <span className="bm-left">{v(box.padding.left)}</span>
            <div className="bm-content mono">
              {box.content.width} × {box.content.height}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Side inspector displaying DOM selector, CSS box model, computed styles, cropped PNG, component hint, and chat hand-off for pins. */
export function PinInspector({
  pins,
  selectedPinId,
  canOpenInEditor,
  canStartConversation,
  canAddToComposer,
  sending,
  onSelectPin,
  onUpdateNote,
  onRemovePin,
  onClearPins,
  onSendToChat,
  onAddToComposer,
  onStartConversation,
  onOpenSource,
}: PinInspectorProps) {
  const activePin = pins.find((p) => p.id === selectedPinId) ?? pins.at(-1) ?? null;
  const [draftNote, setDraftNote] = useState(activePin?.note ?? "");
  const [copiedSel, setCopiedSel] = useState(false);

  useEffect(() => {
    setDraftNote(activePin?.note ?? "");
    setCopiedSel(false);
  }, [activePin?.id, activePin?.note]);

  const commitNote = () => {
    if (activePin && draftNote !== activePin.note) {
      onUpdateNote(activePin.id, draftNote);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      commitNote();
      onSendToChat();
    }
  };

  const copySelector = async (selector: string) => {
    try {
      await navigator.clipboard.writeText(selector);
      setCopiedSel(true);
      setTimeout(() => setCopiedSel(false), 1400);
    } catch {
      // Clipboard may be unavailable.
    }
  };

  if (pins.length === 0) {
    return (
      <aside className="inspector-pane">
        <div className="inspector-header">
          <strong>Point &amp; Ask</strong>
        </div>
        <div className="inspector-empty">
          Flip to <strong>Pin &amp; Ask</strong> and hover or click any element (or drag a box) to inspect its selector, CSS box model, and framework source — then send pins straight to your agent.
        </div>
      </aside>
    );
  }

  const el = activePin?.inspection ?? null;
  const styleEntries = el
    ? Object.entries(el.styles).filter(([, value]) => value && value !== "none" && value !== "normal" && value !== "auto" && value !== "0px")
    : [];

  return (
    <aside className="inspector-pane">
      <div className="inspector-header">
        <strong>Point &amp; Ask ({pins.length})</strong>
        <button type="button" className="btn-ghost btn-xs" onClick={onClearPins}>
          Clear all
        </button>
      </div>

      <div className="pin-strip">
        {pins.map((pin) => (
          <button
            key={pin.id}
            type="button"
            className={`pin-chip ${activePin?.id === pin.id ? "active" : ""}`}
            onClick={() => {
              commitNote();
              onSelectPin(pin.id);
            }}
          >
            <span className="pin-chip-num">{pin.index}</span>
            <span className="pin-chip-text">{pin.inspection?.tag ?? "box"}</span>
          </button>
        ))}
      </div>

      {activePin && (
        <div className="inspector-body">
          <div className="inspector-pin-title">
            <span>
              Pin #{activePin.index} · {activePin.viewport.label} ({activePin.theme})
            </span>
            <button type="button" className="btn-ghost btn-xs" onClick={() => onRemovePin(activePin.id)} title="Remove pin">
              Remove
            </button>
          </div>

          {activePin.cropDataUrl && (
            <div className="pin-crop-preview">
              <img src={activePin.cropDataUrl} alt={`Pin #${activePin.index} crop`} />
            </div>
          )}

          <label className="pin-note-label">
            <span>Note for agent</span>
            <textarea
              className="pin-note-input"
              rows={3}
              placeholder="What should change here? (⌘Enter to send)"
              value={draftNote}
              onChange={(e) => setDraftNote(e.target.value)}
              onBlur={commitNote}
              onKeyDown={handleKeyDown}
            />
          </label>

          {el ? (
            <>
              {el.boxModel && <BoxModelDiagram box={el.boxModel} />}
              <dl className="inspector-kv">
                <dt>Selector</dt>
                <dd className="mono selector-dd">
                  <span>{el.selector}</span>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => void copySelector(el.selector)}
                    title="Copy CSS selector"
                  >
                    {copiedSel ? "Copied" : "Copy"}
                  </button>
                </dd>
                <dt>Box</dt>
                <dd className="mono">
                  x:{Math.round(activePin.box.x)} y:{Math.round(activePin.box.y)} · {Math.round(activePin.box.width)}×{Math.round(activePin.box.height)}px
                </dd>
                {(el.role || el.accessibleName) && (
                  <>
                    <dt>A11y</dt>
                    <dd>
                      {el.role ? `role=${el.role}` : ""} {el.accessibleName ? `"${el.accessibleName}"` : ""}
                    </dd>
                  </>
                )}
                {el.component && (
                  <>
                    <dt>Component</dt>
                    <dd className="mono">
                      {el.component.name}
                      {el.component.file &&
                        (canOpenInEditor ? (
                          <button
                            type="button"
                            className="link-btn mono"
                            onClick={() => onOpenSource(el.component!.file!, el.component!.line)}
                          >
                            {el.component.file}
                            {el.component.line ? `:${el.component.line}` : ""}
                          </button>
                        ) : (
                          <span className="muted-text">
                            {" "}
                            ({el.component.file}
                            {el.component.line ? `:${el.component.line}` : ""})
                          </span>
                        ))}
                    </dd>
                  </>
                )}
                {styleEntries.length > 0 && (
                  <>
                    <dt>CSS</dt>
                    <dd className="mono css-list">
                      {styleEntries.slice(0, 8).map(([k, v]) => (
                        <div key={k}>
                          {k}: {v}
                        </div>
                      ))}
                    </dd>
                  </>
                )}
              </dl>
            </>
          ) : (
            <div className="muted-text">
              Region x:{Math.round(activePin.box.x)}, y:{Math.round(activePin.box.y)}, {Math.round(activePin.box.width)}×{Math.round(activePin.box.height)}px
            </div>
          )}
        </div>
      )}

      <div className="inspector-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={sending}
          onClick={() => {
            commitNote();
            onSendToChat();
          }}
        >
          {sending ? "Sending…" : "Send to chat"}
        </button>
        {canAddToComposer && (
          <button
            type="button"
            className="btn-secondary"
            disabled={sending}
            onClick={() => {
              commitNote();
              onAddToComposer();
            }}
          >
            Add to composer
          </button>
        )}
        {canStartConversation && (
          <button
            type="button"
            className="btn-ghost"
            disabled={sending}
            onClick={() => {
              commitNote();
              onStartConversation();
            }}
          >
            New chat
          </button>
        )}
      </div>
    </aside>
  );
}
