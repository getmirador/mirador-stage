import { useState } from "react";
import type { StageShot } from "../stage/model.ts";

interface DiagnosticsDrawerProps {
  shot: StageShot;
}

type DiagTab = "console" | "network" | "a11y";

/** Compact health pills for console errors, failed network requests, horizontal overflow, and a11y checks. */
export function DiagnosticsDrawer({ shot }: DiagnosticsDrawerProps) {
  const [openTab, setOpenTab] = useState<DiagTab | null>(null);

  const errCount = shot.consoleErrors.filter((c) => c.level === "error").length;
  const warnCount = shot.consoleErrors.filter((c) => c.level === "warning").length;
  const netCount = shot.networkFailures.length;
  const a11yCount = shot.a11yIssues.length;

  const toggle = (tab: DiagTab) => setOpenTab((cur) => (cur === tab ? null : tab));

  return (
    <div className="diag-wrap">
      <div className="diag-bar">
        <button type="button" className={`pill-btn ${errCount > 0 ? "pill-err" : "pill-ok"} ${openTab === "console" ? "selected" : ""}`} onClick={() => toggle("console")}>
          Console: {errCount} err{warnCount > 0 ? ` · ${warnCount} warn` : ""}
        </button>
        <button type="button" className={`pill-btn ${netCount > 0 ? "pill-err" : "pill-ok"} ${openTab === "network" ? "selected" : ""}`} onClick={() => toggle("network")}>
          Network: {netCount} failed
        </button>
        <button type="button" className={`pill-btn ${a11yCount > 0 ? "pill-warn" : "pill-ok"} ${openTab === "a11y" ? "selected" : ""}`} onClick={() => toggle("a11y")}>
          A11y: {a11yCount} {a11yCount === 1 ? "issue" : "issues"}
        </button>
        {shot.horizontalOverflow && <span className="pill pill-err">Overflow ({shot.scrollWidth}px &gt; {shot.viewport.width}px)</span>}
      </div>

      {openTab === "console" && (
        <div className="diag-body">
          {shot.consoleErrors.length === 0 ? (
            <div className="muted-text">No console errors or warnings recorded during load.</div>
          ) : (
            shot.consoleErrors.map((entry, idx) => (
              <div key={idx} className={`diag-row ${entry.level}`}>
                <span className="diag-tag">{entry.level}</span>
                <span className="mono">{entry.text}</span>
                {entry.url && (
                  <span className="muted-text mono">
                    {entry.url}
                    {entry.line ? `:${entry.line}` : ""}
                  </span>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {openTab === "network" && (
        <div className="diag-body">
          {shot.networkFailures.length === 0 ? (
            <div className="muted-text">All network requests succeeded.</div>
          ) : (
            shot.networkFailures.map((req, idx) => (
              <div key={idx} className="diag-row error">
                <span className="diag-tag">{req.status ?? "ERR"}</span>
                <span className="mono">
                  {req.method} {req.url}
                </span>
                <span className="muted-text">{req.reason}</span>
              </div>
            ))
          )}
        </div>
      )}

      {openTab === "a11y" && (
        <div className="diag-body">
          {shot.a11yIssues.length === 0 ? (
            <div className="muted-text">No accessibility issues detected by Stage's core checks.</div>
          ) : (
            shot.a11yIssues.map((issue, idx) => (
              <div key={idx} className={`diag-row ${issue.severity}`}>
                <span className="diag-tag">{issue.rule}</span>
                <span>{issue.message}</span>
                <span className="muted-text mono">{issue.selector}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
