import { Component } from "../core/component.ts";
import type { Panel } from "./panel.ts";

/** Components that own a root panel (engine `IRootPanelComponent`): ScreenPanel and WorldPanel. */
export interface RootPanelComponent {
  /** Marks the component as owning a root panel. */
  readonly _isRootPanelComponent: true;
  /** The root panel PanelComponents on this GameObject attach to, created on demand. */
  getPanel(): Panel | null;
}

/** Whether a component owns a root panel. */
export function isRootPanelComponent(component: unknown): component is RootPanelComponent & Component {
  return component instanceof Component && (component as Partial<RootPanelComponent>)._isRootPanelComponent === true;
}
