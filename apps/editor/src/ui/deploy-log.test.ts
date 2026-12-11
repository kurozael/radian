import { describe, expect, it } from "vitest";
import {
  classifyDeployLine,
  classifyPlanStepTone,
  formatDuration,
  formatLogForCopy,
  formatRelativeTime,
  parseDeployLog,
  type DeployLine,
} from "./deploy-log.ts";

describe("deploy-log parser and formatting", () => {
  it("classifies step headers, shell commands, errors, details, and success lines", () => {
    expect(classifyDeployLine({ time: 0, level: "info", text: "== Building the client" })).toEqual({
      kind: "step",
      displayText: "Building the client",
    });
    expect(classifyDeployLine({ time: 0, level: "info", text: "> npm run typecheck" })).toEqual({
      kind: "command",
      displayText: "npm run typecheck",
    });
    expect(classifyDeployLine({ time: 0, level: "error", text: "  SSH connection refused" })).toEqual({
      kind: "error",
      displayText: "SSH connection refused",
    });
    expect(classifyDeployLine({ time: 0, level: "info", text: "  uploaded 12 blobs" })).toEqual({
      kind: "detail",
      displayText: "uploaded 12 blobs",
    });
    expect(classifyDeployLine({ time: 0, level: "info", text: "Published build 2026.12.04-001 to https://vast.example" }).kind).toBe("success");
  });

  it("groups lines into stages with durations, command counts, and error counts", () => {
    const start = 1_700_000_000_000;
    const lines: DeployLine[] = [
      { time: start + 100, level: "info", text: "Note: using default target" },
      { time: start + 500, level: "info", text: "== Typecheck and tests" },
      { time: start + 600, level: "info", text: "> npm run typecheck" },
      { time: start + 2500, level: "info", text: "  0 errors" },
      { time: start + 3000, level: "info", text: "== Uploading to Cloudflare" },
      { time: start + 4200, level: "error", text: "Token rejected (403)" },
    ];

    const stages = parseDeployLog(lines, "failed", start, start + 4500);
    expect(stages).toHaveLength(3);
    expect(stages[0].title).toBe("Initialization");
    expect(stages[0].status).toBe("succeeded");
    expect(stages[0].durationMs).toBe(500);

    expect(stages[1].title).toBe("Typecheck and tests");
    expect(stages[1].status).toBe("succeeded");
    expect(stages[1].commandCount).toBe(1);
    expect(stages[1].durationMs).toBe(2500);

    expect(stages[2].title).toBe("Uploading to Cloudflare");
    expect(stages[2].status).toBe("failed");
    expect(stages[2].errorCount).toBe(1);
    expect(stages[2].durationMs).toBe(1500);
  });

  it("formats relative timestamps, durations, step tones, and copyable logs", () => {
    expect(formatRelativeTime(10_000 + 75_400, 10_000)).toBe("+01:15");
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(12_340)).toBe("12.3s");
    expect(formatDuration(134_000)).toBe("2m 14s");

    expect(classifyPlanStepTone("systemctl stop vast (saves world)")).toBe("warn");
    expect(classifyPlanStepTone("Wait for /status to report the new version")).toBe("safe");
    expect(classifyPlanStepTone("Upload the server archive over ssh")).toBe("normal");

    const copied = formatLogForCopy([
      { time: 1_700_000_000_000, level: "info", text: "== Step 1" },
      { time: 1_700_000_001_000, level: "error", text: "Boom" },
    ]);
    expect(copied).toContain("== Step 1");
    expect(copied).toContain("ERROR Boom");
  });
});
