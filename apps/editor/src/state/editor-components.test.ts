import { afterEach, describe, expect, it } from "vitest";
import { Component, Scene, property, register } from "@radianengine/engine";
import { editor } from "./editor.ts";
import type { EditorDocument } from "./document.ts";

/** Calls the fake component saw, in order. */
const calls: string[] = [];

/** A fake component recording `reset` and `onValidate`, sizing itself like Vast's collision shapes. */
@register("EditorTest.ResetRecorder")
class ResetRecorder extends Component {
  /** Fitted on reset. */
  @property size = 1;

  /** Base reset, then fit to the object's scale. */
  override reset(): void {
    super.reset();
    calls.push("reset");
    this.size = this.worldScale.x * 10;
  }

  /** Record validation. */
  protected override onValidate(): void {
    calls.push("validate");
  }
}

/** A document stand-in whose edits run immediately, recording their undo labels. */
function fakeDocument(labels: string[]): EditorDocument {
  return { edit: (label: string, mutate: () => void) => { labels.push(label); mutate(); } } as unknown as EditorDocument;
}

afterEach(() => {
  calls.length = 0;
  editor.active.value = null;
});

describe("editor component hooks", () => {
  it("resets a component when Add Component adds it, inside the undo step", () => {
    const labels: string[] = [];
    editor.active.value = fakeDocument(labels);
    const go = new Scene({ isEditor: true }).createObject(true, "Hull");
    go.localScale = 4;

    editor.addComponent(go, "EditorTest.ResetRecorder");
    const added = go.getComponent(ResetRecorder, true)!;
    expect(added).not.toBeNull();
    expect(calls).toEqual(["reset", "validate"]);
    expect(added.size).toBe(40);
    expect(labels).toEqual(["Add ResetRecorder"]);
  });

  it("resets from the component menu as its own undo step", () => {
    const labels: string[] = [];
    editor.active.value = fakeDocument(labels);
    const component = new Scene({ isEditor: true }).createObject(true, "Hull").addComponent(ResetRecorder);
    component.size = 99;

    editor.resetComponent(component);
    expect(component.size).toBe(10);
    expect(calls).toEqual(["reset", "validate"]);
    expect(labels).toEqual(["Reset ResetRecorder"]);
  });
});
