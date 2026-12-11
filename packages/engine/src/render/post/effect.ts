import type { BasePostProcess } from "../../components/post-processing.ts";
import type { PostFrame } from "./frame.ts";
import type { WeightedEffect } from "./post-stack.ts";

/**
 * Renders one post process component type, like an engine `BasePostProcess.Render()`: read the weighted settings
 * from `group` and schedule passes with {@link PostFrame.insert}. One instance serves every view, and `build` and
 * the scheduled passes run back to back for each view, so instances may stash settings between them.
 */
export interface PostEffect<T extends BasePostProcess = BasePostProcess> {
  /** The component type. */
  readonly type: abstract new (...args: never[]) => T;
  /** Schedule this frame's passes, or nothing when the effect is a no-op. */
  build(frame: PostFrame, group: readonly WeightedEffect<T>[]): void;
}
