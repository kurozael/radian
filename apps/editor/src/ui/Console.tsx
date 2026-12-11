import { signal } from "@preact/signals";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { LogLevel } from "@radianengine/engine";
import { editor, logEntryId } from "../state/editor.ts";

/** Log levels whose lines are hidden. */
const hidden = signal(new Set<LogLevel>(["trace"]));

/** The console's text filter. */
const filter = signal("");

/** Initial number of newest matching lines rendered in the DOM to keep scrolling smooth. */
const CONSOLE_WINDOW = 300;

/** Filter chips, in order, with their icons. */
const LEVELS: Array<{ level: LogLevel; label: string; icon: string }> = [
  { level: "info", label: "Log", icon: "info" },
  { level: "warning", label: "Warn", icon: "warning" },
  { level: "error", label: "Error", icon: "error" },
  { level: "trace", label: "Trace", icon: "subject" },
];

/** Per-level Material Symbols icon for individual log lines. */
const LEVEL_ICON: Record<LogLevel, string> = {
  info: "info",
  warning: "warning",
  error: "error",
  trace: "subject",
};

/** "hh:mm:ss" for a log line. */
function time(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/** Show or hide one log level. */
function toggle(level: LogLevel): void {
  const next = new Set(hidden.value);
  if (next.has(level))
    next.delete(level);
  else
    next.add(level);

  hidden.value = next;
}

/** Reset severity filters so all primary log levels (Log, Warn, Error) are visible. */
function showAllLevels(): void {
  const current = hidden.value;
  const anyPrimaryHidden = current.has("info") || current.has("warning") || current.has("error");
  hidden.value = anyPrimaryHidden ? new Set<LogLevel>(["trace"]) : new Set<LogLevel>();
}

/** Log output with level filters and a text filter; sticks to the bottom while new lines arrive. */
export function Console() {
  const ref = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(CONSOLE_WINDOW);

  const allLogs = editor.logs.value;
  const hiddenSet = hidden.value;
  const query = filter.value.trim().toLowerCase();
  const counts = editor.logCounts.value;
  const primaryAllShown = !hiddenSet.has("info") && !hiddenSet.has("warning") && !hiddenSet.has("error");

  const filteredLogs = useMemo(
    () => allLogs.filter((l) => !hiddenSet.has(l.level) && (!query || l.message.toLowerCase().includes(query))),
    [allLogs, hiddenSet, query],
  );

  const hiddenEarlier = Math.max(0, filteredLogs.length - visibleLimit);
  const visibleLogs = hiddenEarlier > 0 ? filteredLogs.slice(hiddenEarlier) : filteredLogs;

  useEffect(() => {
    setVisibleLimit(CONSOLE_WINDOW);
  }, [query, hiddenSet]);

  useEffect(() => {
    const el = ref.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 80)
      el.scrollTop = el.scrollHeight;
  }, [filteredLogs.length]);

  useEffect(() => {
    if (copiedId === null)
      return;
    const timer = setTimeout(() => setCopiedId(null), 1200);
    return () => clearTimeout(timer);
  }, [copiedId]);

  useEffect(() => {
    if (!copiedAll)
      return;
    const timer = setTimeout(() => setCopiedAll(false), 1200);
    return () => clearTimeout(timer);
  }, [copiedAll]);

  const copyVisible = () => {
    if (filteredLogs.length === 0)
      return;
    const text = filteredLogs
      .map((l) => `[${time(l.time)}] [${l.level.toUpperCase()}] ${l.message}${l.stack ? `\n${l.stack}` : ""}`)
      .join("\n");
    void navigator.clipboard.writeText(text);
    setCopiedAll(true);
  };

  return (
    <div
      class="console-panel"
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
          e.preventDefault();
          e.stopPropagation();
          searchRef.current?.focus();
          searchRef.current?.select();
        }
      }}
    >
      <div class="browser-toolbar">
        <div class="console-filters" role="group" aria-label="Log severity filters">
          <button
            class={`chip all${primaryAllShown ? " on" : ""}`}
            title={primaryAllShown && hiddenSet.has("trace") ? "Include Trace logs as well" : "Show all primary log levels"}
            onClick={showAllLevels}
          >
            All
            <span class="chip-count">{allLogs.length}</span>
          </button>
          {LEVELS.map(({ level, label, icon }) => (
            <button key={level} class={`chip ${level}${hiddenSet.has(level) ? "" : " on"}`} title={`Toggle ${label} messages`} onClick={() => toggle(level)}>
              <span class="icon">{icon}</span>
              {label}
              <span class="chip-count">{counts[level]}</span>
            </button>
          ))}
        </div>
        <span class="spacer" />
        <div class="search-field">
          <span class="icon">filter_list</span>
          <input
            ref={searchRef}
            placeholder="Filter console..."
            value={filter.value}
            onInput={(e) => (filter.value = (e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") filter.value = "";
            }}
          />
          {filter.value && (
            <button class="search-clear" title="Clear filter (Esc)" onClick={() => (filter.value = "")}>
              <span class="icon">close</span>
            </button>
          )}
        </div>
        <button
          class={`icon-button${copiedAll ? " active" : ""}`}
          title={copiedAll ? "Copied visible logs" : "Copy visible logs"}
          disabled={filteredLogs.length === 0}
          onClick={copyVisible}
        >
          <span class="icon">{copiedAll ? "check" : "content_copy"}</span>
        </button>
        <button class="icon-button" title="Clear Console" disabled={allLogs.length === 0} onClick={() => editor.clearLogs()}>
          <span class="icon">delete_sweep</span>
        </button>
      </div>
      <div class="console" ref={ref}>
        {hiddenEarlier > 0 && (
          <div class="console-older">
            <button class="status-inline-btn" onClick={() => setVisibleLimit(visibleLimit + CONSOLE_WINDOW)}>
              Show {Math.min(CONSOLE_WINDOW, hiddenEarlier)} earlier lines ({hiddenEarlier} hidden)
            </button>
          </div>
        )}
        {visibleLogs.map((l) => {
          const entryId = logEntryId(l);
          const hasStack = !!l.stack;
          const isOpen = expandedId === entryId;
          const isCopied = copiedId === entryId;
          return (
            <div
              key={entryId}
              class={`line ${l.level}${hasStack ? " expandable" : ""}${isOpen ? " open" : ""}`}
              onClick={() => hasStack && setExpandedId(isOpen ? null : entryId)}
            >
              <div class="line-main">
                {hasStack && (
                  <span class="icon line-expand">{isOpen ? "expand_more" : "chevron_right"}</span>
                )}
                <span class="icon line-icon">{LEVEL_ICON[l.level]}</span>
                <span class="time">{time(l.time)}</span>
                <span class="message">{l.message}</span>
                <button
                  class={`line-copy${isCopied ? " copied" : ""}`}
                  title={isCopied ? "Copied" : "Copy log message"}
                  onClick={(e) => {
                    e.stopPropagation();
                    void navigator.clipboard.writeText(l.stack ? `${l.message}\n${l.stack}` : l.message);
                    setCopiedId(entryId);
                  }}
                >
                  <span class="icon">{isCopied ? "check" : "content_copy"}</span>
                </button>
              </div>
              {hasStack && isOpen && <div class="line-stack">{l.stack}</div>}
            </div>
          );
        })}
        {filteredLogs.length === 0 && (
          <div class="empty-state">
            <span class="icon">terminal</span>
            <div class="empty-title">{allLogs.length ? "No Matching Lines" : "Console Is Empty"}</div>
            {allLogs.length > 0 && (
              <div class="empty-actions">
                <button
                  class="btn"
                  onClick={() => {
                    filter.value = "";
                    hidden.value = new Set<LogLevel>(["trace"]);
                  }}
                >
                  <span class="icon">filter_alt_off</span>
                  Reset Filters
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
