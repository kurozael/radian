// Types for the module `vastProject()` (tools/build/index.mjs) generates in the editor and the client.
declare module "virtual:vast-project" {
  import type { ProjectConfig } from "@radianengine/engine";
  import type { ClientEntry } from "@radianengine/engine/client";

  /** The open project's settings. */
  export const project: ProjectConfig;

  /** The project's evaluated code entry modules (null when the project has none of that kind). */
  export const code: {
    shared: Record<string, unknown> | null;
    client: { default?: ClientEntry } | null;
    server: null;
  };

  /**
   * Loaders for the project's code groups (the porting tool's `modules.ts` barrels beside the shared and client
   * entries), present when the barrel exists: each imports every module of its group, on request.
   */
  export const modules: {
    shared?: () => Promise<Record<string, unknown>>;
    client?: () => Promise<Record<string, unknown>>;
  };
}

// Registers the open project's fonts (every .ttf/.otf under its assets) by their internal family names; see vastUi().
declare module "virtual:vast-ui-fonts" {
  /** The generated `@font-face` rules. */
  const css: string;
  export default css;
}
