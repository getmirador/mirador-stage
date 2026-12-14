import { useState } from "react";
import type { A11yIssue, ConsoleEntry, ConsoleLevel, NetworkEntry, StageShot, StorageSnapshot } from "../stage/model.ts";

interface DiagnosticsDrawerProps {
  shot: StageShot;
  highlightedA11yIndex?: number | null;
  showAllA11y?: boolean;
  onHighlightA11y?(index: number | null): void;
  onToggleShowAllA11y?(): void;
  onAskAgent?(kind: "console" | "network" | "a11y", payload: ConsoleEntry | NetworkEntry | A11yIssue): void;
  onLoadNetworkBody?(requestId: string): Promise<string | null>;
  onLoadStorage?(): Promise<StorageSnapshot | null>;
  onClearDiagnostics?(): void;
}

type DiagTab = "console" | "network" | "a11y" | "storage";

/** Expandable DevTools drawer for full Console logs, Network waterfall + payloads, A11y findings, and Storage. */
export function DiagnosticsDrawer({
  shot,
  highlightedA11yIndex = null,
  showAllA11y = false,
  onHighlightA11y,
  onToggleShowAllA11y,
  onAskAgent,
  onLoadNetworkBody,
  onLoadStorage,
  onClearDiagnostics,
}: DiagnosticsDrawerProps) {
  const [openTab, setOpenTab] = useState<DiagTab | null>(null);
  const [consoleFilter, setConsoleFilter] = useState<"all" | "error" | "warning" | "log">("all");
  const [networkFailedOnly, setNetworkFailedOnly] = useState(false);
  const [expandedReqId, setExpandedReqId] = useState<string | null>(null);
  const [loadedBodies, setLoadedBodies] = useState<Record<string, string | null>>({});
  const [storage, setStorage] = useState<StorageSnapshot | null>(null);
  const [loadingStorage, setLoadingStorage] = useState(false);

  const consoleLogs: ConsoleEntry[] = shot.consoleLogs && shot.consoleLogs.length > 0 ? shot.consoleLogs : shot.consoleErrors;
  const networkEntries: NetworkEntry[] =
    shot.networkEntries && shot.networkEntries.length > 0
      ? shot.networkEntries
      : shot.networkFailures.map((f, idx) => ({
          id: `fail-${idx}`,
          url: f.url,
          method: f.method,
          status: f.status,
          failed: true,
          reason: f.reason,
          startedAt: shot.capturedAt,
        }));

  const errCount = consoleLogs.filter((c) => c.level === "error").length;
  const warnCount = consoleLogs.filter((c) => c.level === "warning").length;
  const totalLogs = consoleLogs.length;
  const netFailedCount = networkEntries.filter((n) => n.failed || (n.status !== null && n.status >= 400)).length;
  const netTotalCount = networkEntries.length;
  const a11yCount = shot.a11yIssues.length;

  const toggle = async (tab: DiagTab) => {
    const next = openTab === tab ? null : tab;
    setOpenTab(next);
    if (next === "storage" && onLoadStorage) {
      setLoadingStorage(true);
      try {
        setStorage(await onLoadStorage());
      } finally {
        setLoadingStorage(false);
      }
    }
  };

  const toggleRequestExpand = async (req: NetworkEntry) => {
    if (expandedReqId === req.id) {
      setExpandedReqId(null);
      return;
    }
    setExpandedReqId(req.id);
    if (req.responseBody === undefined && loadedBodies[req.id] === undefined && onLoadNetworkBody) {
      const body = await onLoadNetworkBody(req.id).catch(() => null);
      setLoadedBodies((prev) => ({ ...prev, [req.id]: body }));
    }
  };

  const filteredConsole = consoleLogs.filter((entry) => {
    if (consoleFilter === "all") return true;
    if (consoleFilter === "log") return entry.level === "log" || entry.level === "info" || entry.level === "debug";
    return entry.level === consoleFilter;
  });

  const filteredNetwork = networkFailedOnly
    ? networkEntries.filter((n) => n.failed || (n.status !== null && n.status >= 400))
    : networkEntries;

  return (
    <div className="diag-wrap">
      <div className="diag-bar">
        <button
          type="button"
          className={`pill-btn ${errCount > 0 ? "pill-err" : warnCount > 0 ? "pill-warn" : "pill-ok"} ${openTab === "console" ? "selected" : ""}`}
          onClick={() => void toggle("console")}
        >
          Console: {errCount} err{warnCount > 0 ? ` · ${warnCount} warn` : ""}{totalLogs > errCount + warnCount ? ` · ${totalLogs} total` : ""}
        </button>

        <button
          type="button"
          className={`pill-btn ${netFailedCount > 0 ? "pill-err" : "pill-ok"} ${openTab === "network" ? "selected" : ""}`}
          onClick={() => void toggle("network")}
        >
          Network: {netTotalCount} req{netFailedCount > 0 ? ` · ${netFailedCount} failed` : ""}
        </button>

        <button
          type="button"
          className={`pill-btn ${a11yCount > 0 ? "pill-warn" : "pill-ok"} ${openTab === "a11y" ? "selected" : ""}`}
          onClick={() => void toggle("a11y")}
        >
          A11y: {a11yCount} {a11yCount === 1 ? "issue" : "issues"}
        </button>

        {onLoadStorage && (
          <button
            type="button"
            className={`pill-btn pill-neutral ${openTab === "storage" ? "selected" : ""}`}
            onClick={() => void toggle("storage")}
          >
            Storage
          </button>
        )}

        {shot.horizontalOverflow && <span className="pill pill-err">Overflow ({shot.scrollWidth}px &gt; {shot.viewport.width}px)</span>}

        {openTab && (
          <div className="diag-bar-right">
            {openTab === "console" && (
              <div className="seg-group seg-xs">
                {(["all", "error", "warning", "log"] as const).map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    className={consoleFilter === lvl ? "active" : ""}
                    onClick={() => setConsoleFilter(lvl)}
                  >
                    {lvl === "all" ? "All" : lvl === "error" ? "Err" : lvl === "warning" ? "Warn" : "Log"}
                  </button>
                ))}
              </div>
            )}
            {openTab === "network" && (
              <button
                type="button"
                className={`btn-toggle btn-xs ${networkFailedOnly ? "active" : ""}`}
                onClick={() => setNetworkFailedOnly((v) => !v)}
              >
                Failed only
              </button>
            )}
            {openTab === "a11y" && onToggleShowAllA11y && a11yCount > 0 && (
              <button
                type="button"
                className={`btn-toggle btn-xs ${showAllA11y ? "active" : ""}`}
                onClick={onToggleShowAllA11y}
              >
                {showAllA11y ? "Hide boxes" : "Show on page"}
              </button>
            )}
            {onClearDiagnostics && (openTab === "console" || openTab === "network") && (
              <button type="button" className="btn-ghost btn-xs" onClick={onClearDiagnostics}>
                Clear
              </button>
            )}
            {openTab === "storage" && onLoadStorage && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => {
                  setLoadingStorage(true);
                  void onLoadStorage()
                    .then((s) => setStorage(s))
                    .finally(() => setLoadingStorage(false));
                }}
              >
                Refresh
              </button>
            )}
          </div>
        )}
      </div>

      {openTab === "console" && (
        <div className="diag-body">
          {filteredConsole.length === 0 ? (
            <div className="muted-text">No console entries matching this filter.</div>
          ) : (
            filteredConsole.map((entry, idx) => (
              <div key={idx} className={`diag-row diag-level-${entry.level}`}>
                <span className={`diag-tag tag-${levelClass(entry.level)}`}>{entry.level}</span>
                <span className="mono diag-text">{entry.text}</span>
                {entry.url && (
                  <span className="muted-text mono diag-loc">
                    {shortUrl(entry.url)}
                    {entry.line ? `:${entry.line}` : ""}
                  </span>
                )}
                {onAskAgent && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs diag-ask-btn"
                    onClick={() => onAskAgent("console", entry)}
                    title="Send this console entry to your agent"
                  >
                    Ask agent
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {openTab === "network" && (
        <div className="diag-body">
          {filteredNetwork.length === 0 ? (
            <div className="muted-text">{networkFailedOnly ? "No failed network requests." : "No network requests recorded yet."}</div>
          ) : (
            filteredNetwork.map((req) => {
              const isExpanded = expandedReqId === req.id;
              const isErr = req.failed || (req.status !== null && req.status >= 400);
              const body = req.responseBody ?? loadedBodies[req.id];
              return (
                <div key={req.id} className="net-entry">
                  <div className="diag-row net-row">
                    <button
                      type="button"
                      className="net-expand-btn"
                      onClick={() => void toggleRequestExpand(req)}
                      title="Inspect headers and payload"
                    >
                      <span className={`diag-tag ${isErr ? "tag-err" : "tag-ok"}`}>{req.status ?? "ERR"}</span>
                      <span className="mono net-method">{req.method}</span>
                      <span className="mono diag-text">{shortUrl(req.url)}</span>
                      {req.resourceType && <span className="muted-text">{req.resourceType}</span>}
                      {typeof req.durationMs === "number" && <span className="muted-text mono">{req.durationMs}ms</span>}
                      {req.reason && isErr && <span className="muted-text">{req.reason}</span>}
                    </button>
                    {onAskAgent && (
                      <button
                        type="button"
                        className="btn-ghost btn-xs diag-ask-btn"
                        onClick={() => onAskAgent("network", { ...req, ...(body ? { responseBody: body } : {}) })}
                        title="Send this request and response to your agent"
                      >
                        Ask agent
                      </button>
                    )}
                  </div>
                  {isExpanded && (
                    <div className="net-detail mono">
                      <div>
                        <strong>URL:</strong> {req.url}
                      </div>
                      {req.requestBody && (
                        <div>
                          <strong>Request body:</strong>
                          <pre className="net-pre">{prettyMaybeJson(req.requestBody)}</pre>
                        </div>
                      )}
                      <div>
                        <strong>Response body:</strong>
                        {body ? (
                          <pre className="net-pre">{prettyMaybeJson(body)}</pre>
                        ) : (
                          <span className="muted-text"> (empty or binary body)</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {openTab === "a11y" && (
        <div className="diag-body">
          {shot.a11yIssues.length === 0 ? (
            <div className="muted-text">No accessibility issues detected by Stage's core checks.</div>
          ) : (
            shot.a11yIssues.map((issue, idx) => {
              const active = highlightedA11yIndex === idx;
              return (
                <div key={idx} className={`diag-row a11y-row ${active ? "active" : ""}`}>
                  <button
                    type="button"
                    className="net-expand-btn"
                    onClick={() => onHighlightA11y?.(active ? null : idx)}
                    title="Highlight this element on the screenshot"
                  >
                    <span className={`diag-tag ${issue.severity === "error" ? "tag-err" : "tag-warn"}`}>
                      #{idx + 1} {issue.rule}
                    </span>
                    <span className="diag-text">{issue.message}</span>
                    <span className="muted-text mono">{issue.selector}</span>
                  </button>
                  {onAskAgent && (
                    <button
                      type="button"
                      className="btn-ghost btn-xs diag-ask-btn"
                      onClick={() => onAskAgent("a11y", issue)}
                      title="Ask agent to fix this accessibility issue"
                    >
                      Ask agent
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {openTab === "storage" && (
        <div className="diag-body">
          {loadingStorage ? (
            <div className="muted-text">Reading cookies and web storage…</div>
          ) : !storage ? (
            <div className="muted-text">Open a live page in Interact mode to inspect cookies and localStorage.</div>
          ) : (
            <div className="storage-grid mono">
              <div className="storage-section">
                <strong>Cookies ({storage.cookies.length})</strong>
                {storage.cookies.length === 0 ? (
                  <div className="muted-text">None</div>
                ) : (
                  storage.cookies.map((c, idx) => (
                    <div key={idx} className="storage-kv">
                      <span>{c.name}</span>
                      <span className="muted-text">
                        = {c.value}
                        {c.httpOnly ? " [HttpOnly]" : ""}
                      </span>
                    </div>
                  ))
                )}
              </div>
              <div className="storage-section">
                <strong>localStorage ({Object.keys(storage.localStorage).length})</strong>
                {Object.keys(storage.localStorage).length === 0 ? (
                  <div className="muted-text">Empty</div>
                ) : (
                  Object.entries(storage.localStorage).map(([k, v]) => (
                    <div key={k} className="storage-kv">
                      <span>{k}</span>
                      <span className="muted-text">= {v}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function levelClass(level: ConsoleLevel): string {
  if (level === "error") return "err";
  if (level === "warning") return "warn";
  return "neutral";
}

function shortUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.pathname}${u.search}` || raw;
  } catch {
    return raw;
  }
}

function prettyMaybeJson(text: string): string {
  const trimmed = text.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2).slice(0, 3000);
    } catch {
      return text.slice(0, 3000);
    }
  }
  return text.slice(0, 3000);
}
