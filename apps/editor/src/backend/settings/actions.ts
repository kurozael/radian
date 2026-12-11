import type { ProjectPaths } from "../paths.ts";
import type { ConnectionTestResult } from "./connection-test.ts";

/** A settings action: a named check a group's test button runs in the editor backend instead of one request. */
export type SettingsAction = (paths: ProjectPaths) => Promise<ConnectionTestResult>;

/** Registered actions by name. */
const actions = new Map<string, SettingsAction>();

/** Register an action (editor tooling modules do this when they load; the last registration wins). */
export function registerSettingsAction(name: string, action: SettingsAction): void {
  actions.set(name, action);
}

/** Run a registered action, or report that none has the name. */
export async function runSettingsAction(name: string, paths: ProjectPaths): Promise<ConnectionTestResult> {
  const action = actions.get(name);
  if (!action)
    return { ok: false, status: 0, message: `No editor action ${name}` };

  try {
    return await action(paths);
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) };
  }
}
