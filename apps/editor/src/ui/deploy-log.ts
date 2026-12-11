/** One line of a deploy job's log (mirrors the backend's DeployLogLine). */
export interface DeployLine {
  /** ms since epoch. */
  time: number;
  /** Severity. */
  level: "info" | "error";
  /** Text, secrets already redacted by the backend. */
  text: string;
}

/** Supported deploy job kinds. */
export type DeployJobKind = "cloudflare" | "deploy" | "desktop" | "steam" | "msstore";

/** Lifecycle status of a deploy job. */
export type DeployJobStatus = "running" | "succeeded" | "failed";

/** Semantic display category for one deploy console line. */
export type DeployLineKind = "step" | "command" | "error" | "success" | "detail" | "info";

/** A parsed log line attached to a deploy stage. */
export interface ParsedDeployLine {
  /** 0-based index in the raw job log. */
  index: number;
  /** ms since epoch. */
  time: number;
  /** Raw severity from backend. */
  level: "info" | "error";
  /** Semantic visual category. */
  kind: DeployLineKind;
  /** Original raw text. */
  text: string;
  /** Cleaned display text (prefixes like `== ` or `> ` stripped). */
  displayText: string;
  /** Index of the stage this line belongs to. */
  stageIndex: number;
}

/** One logical stage in a deploy run (delimited by `== <step>` headers). */
export interface DeployLogStage {
  /** 0-based stage index. */
  index: number;
  /** Stage heading without `== `. */
  title: string;
  /** Computed stage outcome. */
  status: DeployJobStatus;
  /** Start timestamp (ms since epoch). */
  startedAt: number;
  /** End timestamp (ms since epoch). */
  endedAt: number;
  /** Stage duration in milliseconds. */
  durationMs: number;
  /** Number of error lines inside this stage. */
  errorCount: number;
  /** Number of shell command lines (`> ...`) inside this stage. */
  commandCount: number;
  /** Body lines inside this stage (excluding the `== ` header itself). */
  lines: ParsedDeployLine[];
}

const SUCCESS_LINE_PATTERN = /^(?:Published build\b|Published desktop installer\b|Published Steam build\b|Published Microsoft Store build\b|Desktop installer live at\b|Dry run: nothing was|All \d+ checks passed|.*deployed to 100%|.*is live at\b|.*reported version\b)/i;

/** Classify a raw backend log line into a semantic display category. */
export function classifyDeployLine(line: DeployLine): { kind: DeployLineKind; displayText: string } {
  const raw = line.text;
  if (line.level === "error")
    return { kind: "error", displayText: raw.trimStart() };

  if (raw.startsWith("== "))
    return { kind: "step", displayText: raw.slice(3).trim() };

  const trimmed = raw.trimStart();
  if (trimmed.startsWith("> "))
    return { kind: "command", displayText: trimmed.slice(2) };

  if (SUCCESS_LINE_PATTERN.test(trimmed))
    return { kind: "success", displayText: trimmed };

  if (raw.startsWith("  "))
    return { kind: "detail", displayText: raw.slice(2) };

  return { kind: "info", displayText: raw };
}

/** Group flat deploy log lines into structured stages with durations and per-stage status. */
export function parseDeployLog(
  lines: readonly DeployLine[],
  status: DeployJobStatus,
  startedAt: number,
  finishedAt?: number,
  now = Date.now(),
): DeployLogStage[] {
  const stages: DeployLogStage[] = [];
  let current: DeployLogStage | null = null;

  const openStage = (title: string, time: number): DeployLogStage => {
    if (current)
      current.endedAt = Math.max(current.startedAt, time);
    const stage: DeployLogStage = {
      index: stages.length,
      title,
      status: "succeeded",
      startedAt: time,
      endedAt: time,
      durationMs: 0,
      errorCount: 0,
      commandCount: 0,
      lines: [],
    };
    stages.push(stage);
    current = stage;
    return stage;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const { kind, displayText } = classifyDeployLine(line);
    if (kind === "step") {
      openStage(displayText || "Step", line.time);
      continue;
    }

    if (!current)
      openStage("Initialization", startedAt || line.time);

    const target = current!;
    target.lines.push({
      index: i,
      time: line.time,
      level: line.level,
      kind,
      text: line.text,
      displayText,
      stageIndex: target.index,
    });
    target.endedAt = Math.max(target.endedAt, line.time);
    if (kind === "error")
      target.errorCount++;
    else if (kind === "command")
      target.commandCount++;
  }

  const runEnd = finishedAt ?? (status === "running" ? now : lines.at(-1)?.time ?? startedAt);
  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    const isLast = i === stages.length - 1;
    if (isLast)
      stage.endedAt = Math.max(stage.endedAt, runEnd);
    stage.durationMs = Math.max(0, stage.endedAt - stage.startedAt);
    if (isLast)
      stage.status = status;
    else
      stage.status = stage.errorCount > 0 ? "failed" : "succeeded";
  }

  return stages;
}

/** Format epoch ms as local `HH:MM:SS`. */
export function formatClockTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/** Format timestamp relative to run start as `+mm:ss`. */
export function formatRelativeTime(ms: number, startedAt: number): string {
  const totalSec = Math.max(0, Math.floor((ms - startedAt) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `+${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** Format a duration in ms compactly (`0.4s`, `18.2s`, `2m 14s`). */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000)
    return `${Math.round(safe)}ms`;
  const totalSec = safe / 1000;
  if (totalSec < 60)
    return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

/** Semantic tone for a planned deploy step in the pre-flight timeline. */
export function classifyPlanStepTone(step: string): "normal" | "warn" | "safe" {
  if (/systemctl stop|restart countdown|switch .* to the new release/i.test(step))
    return "warn";
  if (/on any failure|rolls? .* back|wait for \/status|deploy the staged|promote the client|keep \d+ releases/i.test(step))
    return "safe";
  return "normal";
}

/** Format deploy log lines for clipboard copy. */
export function formatLogForCopy(lines: readonly DeployLine[]): string {
  return lines
    .map((line) => `${formatClockTime(line.time)} ${line.level === "error" ? "ERROR " : ""}${line.text}`)
    .join("\n");
}
