import { afterEach, describe, expect, it } from "vitest";
import { editor, logEntryId } from "./editor.ts";

afterEach(() => {
  editor.clearLogs();
});

describe("editor console log state", () => {
  it("computes per-level counts and assigns stable monotonic entry ids", () => {
    const a = { level: "info" as const, message: "loaded", time: 1 };
    const b = { level: "warning" as const, message: "slow", time: 2 };
    const c = { level: "error" as const, message: "boom", time: 3, stack: "Error: boom" };
    const d = { level: "error" as const, message: "boom 2", time: 4 };

    editor.logs.value = [a, b, c, d];
    expect(editor.logCounts.value).toEqual({ info: 1, warning: 1, error: 2, trace: 0 });

    const idA = logEntryId(a);
    const idC = logEntryId(c);
    expect(idC).toBeGreaterThan(idA);
    // Dropping earlier entries must not change later entries' ids.
    editor.logs.value = [c, d];
    expect(logEntryId(c)).toBe(idC);
    expect(editor.logCounts.value).toEqual({ info: 0, warning: 0, error: 2, trace: 0 });

    editor.clearLogs();
    expect(editor.logs.value).toHaveLength(0);
    expect(editor.logCounts.value).toEqual({ info: 0, warning: 0, error: 0, trace: 0 });
  });
});
