import { useState } from "react";
import type { ShotDiff } from "../stage/model.ts";

type DiffMode = "split" | "overlay" | "side";

interface DiffViewerProps {
  diff: ShotDiff;
}

/** Interactive before/after visual diff viewer supporting split slider, magenta diff overlay, and side-by-side modes. */
export function DiffViewer({ diff }: DiffViewerProps) {
  const [mode, setMode] = useState<DiffMode>("split");
  const [split, setSplit] = useState(50);

  return (
    <div className="diff-panel">
      <div className="diff-header">
        <div className="diff-stats">
          <span className={`pill ${diff.changedPercent === 0 ? "pill-ok" : "pill-accent"}`}>
            {diff.changedPercent === 0 ? "0% · Identical" : `${diff.changedPercent.toFixed(2)}% changed`}
          </span>
          {diff.sizeChanged && <span className="pill pill-warn">Dimensions changed</span>}
          {diff.newConsoleErrors > 0 && <span className="pill pill-err">+{diff.newConsoleErrors} console err</span>}
          {diff.resolvedConsoleErrors > 0 && <span className="pill pill-ok">−{diff.resolvedConsoleErrors} console err</span>}
          {diff.newNetworkFailures > 0 && <span className="pill pill-err">+{diff.newNetworkFailures} network err</span>}
          {diff.newA11yIssues > 0 && <span className="pill pill-warn">+{diff.newA11yIssues} a11y</span>}
          {diff.resolvedA11yIssues > 0 && <span className="pill pill-ok">−{diff.resolvedA11yIssues} a11y</span>}
          {diff.regions.length > 0 && <span className="muted-text">{diff.regions.length} changed {diff.regions.length === 1 ? "region" : "regions"}</span>}
        </div>

        <div className="seg-group" role="tablist" aria-label="Visual diff mode">
          <button type="button" className={mode === "split" ? "active" : ""} onClick={() => setMode("split")}>
            Split
          </button>
          <button type="button" className={mode === "overlay" ? "active" : ""} onClick={() => setMode("overlay")}>
            Diff overlay
          </button>
          <button type="button" className={mode === "side" ? "active" : ""} onClick={() => setMode("side")}>
            Side by side
          </button>
        </div>
      </div>

      {mode === "split" && (
        <div className="diff-split-wrap">
          <div className="diff-split-frame" style={{ "--split": `${split}%` } as Record<string, string>}>
            {diff.beforeImageDataUrl && <img className="diff-img-before" src={diff.beforeImageDataUrl} alt="Before" draggable={false} />}
            {diff.afterImageDataUrl && <img className="diff-img-after" src={diff.afterImageDataUrl} alt="After" draggable={false} />}
            <div className="diff-divider-line" />
            <span className="diff-corner before">Before</span>
            <span className="diff-corner after">After</span>
          </div>
          <div className="diff-slider-row">
            <span>Before</span>
            <input
              type="range"
              min={2}
              max={98}
              value={split}
              onChange={(e) => setSplit(Number(e.target.value))}
              aria-label="Before and after split position"
            />
            <span>After</span>
          </div>
        </div>
      )}

      {mode === "overlay" && (
        <div className="diff-overlay-wrap">
          {diff.diffImageDataUrl ? (
            <img src={diff.diffImageDataUrl} alt="Pixel diff highlight" />
          ) : (
            <div className="empty-card">Diff image not in cache.</div>
          )}
        </div>
      )}

      {mode === "side" && (
        <div className="diff-side-grid">
          <div className="diff-side-col">
            <div className="diff-side-label">Before</div>
            {diff.beforeImageDataUrl && <img src={diff.beforeImageDataUrl} alt="Before" />}
          </div>
          <div className="diff-side-col">
            <div className="diff-side-label">After</div>
            {diff.afterImageDataUrl && <img src={diff.afterImageDataUrl} alt="After" />}
          </div>
        </div>
      )}
    </div>
  );
}
