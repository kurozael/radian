import { Component } from "../core/component.ts";
import { TypeLibrary } from "../core/type-library.ts";
import type { Vector2 } from "../math/vector2.ts";
import { Panel } from "./panel.ts";
import type { MousePanelEvent } from "./events.ts";
import type { Child } from "./jsx-runtime.ts";
import { isRootPanelComponent } from "./root-component.ts";
import type { GameObject } from "../core/gameobject.ts";

/**
 * The panel a {@link PanelComponent} renders into (the engine's `CustomBuildPanel`): its markup, hash, tree callbacks
 * and mouse handlers are the component's.
 */
class ComponentPanel extends Panel {
  /** The component this panel belongs to. Re-pointed by hotload when the component's class is replaced. */
  owner: PanelComponent;

  /** A panel for `owner`, named after the component's class. */
  constructor(owner: PanelComponent, elementName: string) {
    super(null, null, elementName);
    this.owner = owner;
  }

  /** The component's markup. */
  override render(): Child {
    return this.owner._render();
  }

  /** Always renders: the component decides what. */
  override get hasRenderTree(): boolean {
    return true;
  }

  /** The component's hash, combined with the parent like the engine. */
  protected override buildHash(): unknown {
    return this.owner._buildHash();
  }

  /** Forward to the component's tree callbacks. */
  protected override onAfterTreeRender(firstTime: boolean): void {
    this.owner._treeRendered(firstTime);
  }

  /** Forward to the component. */
  protected override onMouseDown(e: MousePanelEvent): void {
    this.owner._mouse("down", e);
  }

  /** Forward to the component. */
  protected override onMouseMove(e: MousePanelEvent): void {
    this.owner._mouse("move", e);
  }

  /** Forward to the component. */
  protected override onMouseUp(e: MousePanelEvent): void {
    this.owner._mouse("up", e);
  }

  /** Forward to the component. */
  protected override onMouseOut(e: MousePanelEvent): void {
    this.owner._mouse("out", e);
  }

  /** Forward to the component. */
  protected override onMouseOver(e: MousePanelEvent): void {
    this.owner._mouse("over", e);
  }

  /** Forward to the component. */
  override onMouseWheel(value: Vector2): void {
    this.owner._wheel(value);
  }
}

/**
 * A Component that draws UI (engine `PanelComponent`, the base of every `@inherits PanelComponent` razor file).
 * While enabled it owns a panel, named after the class (`tacticalgrid`), parented to the ScreenPanel or WorldPanel
 * on its GameObject, or to the nearest PanelComponent above it. Implement {@link render} with markup; it rebuilds
 * when {@link buildHash} changes, after mouse events and after {@link stateHasChanged}, like a Razor panel.
 *
 * ```tsx
 * @register("Vast.Credits")
 * class Credits extends PanelComponent {
 *   protected override render() { return <root><label>{Wallet.credits}</label></root>; }
 *   protected override buildHash() { return Wallet.credits; }
 * }
 * ```
 */
export abstract class PanelComponent extends Component {
  /** The panel, while the component is enabled on a client. */
  private panelObject: ComponentPanel | null = null;

  /** The panel (engine `Panel`); null while disabled or on the server. */
  get panel(): Panel | null {
    return this.panelObject;
  }

  /** The component's markup (a Razor file's `BuildRenderTree`). Usually returns a `<root>` element. */
  protected render(): Child {
    return null;
  }

  /** Values the markup depends on; when the result changes the panel rebuilds (engine `BuildHash`). */
  protected buildHash(): unknown {
    return 0;
  }

  /** Called after the first build of the markup (engine `OnTreeFirstBuilt`). */
  protected onTreeFirstBuilt(): void {}

  /** Called after every build of the markup (engine `OnTreeBuilt`). */
  protected onTreeBuilt(): void {}

  /** Rebuild next frame (engine `StateHasChanged`). */
  stateHasChanged(): void {
    this.panelObject?.stateHasChanged();
  }

  /** A mouse button went down on the panel. */
  protected onMouseDown(_event: MousePanelEvent): void {}

  /** The cursor moved over the panel. */
  protected onMouseMove(_event: MousePanelEvent): void {}

  /** A mouse button came up after a press on the panel. */
  protected onMouseUp(_event: MousePanelEvent): void {}

  /** The cursor left the panel. */
  protected onMouseOut(_event: MousePanelEvent): void {}

  /** The cursor entered the panel. */
  protected onMouseOver(_event: MousePanelEvent): void {}

  /** The wheel turned over the panel. */
  protected onMouseWheel(_value: Vector2): void {}

  /**
   * Create or destroy the panel as the component becomes active or inactive, before the component's own
   * `onEnabled` / after its `onDisabled` (the engine's internal enable hooks), so overrides need not call super.
   */
  override _updateState(): void {
    const wasActive = this.active;
    if (!wasActive && this._shouldBeActive())
      this.ensurePanel();

    super._updateState();

    if (wasActive && !this.active)
      this.destroyPanel();
  }

  /** Create the panel and attach it. */
  private ensurePanel(): void {
    if (typeof document === "undefined" || (this.panelObject && this.panelObject.isValid))
      return;

    const name = (this.constructor as { name: string }).name;
    const panel = new ComponentPanel(this, elementNameFor(this) ?? name.toLowerCase());
    panel.gameObject = this.gameObject;
    this.panelObject = panel;
    this.updateParent();
  }

  /** Delete the panel. */
  private destroyPanel(): void {
    const panel = this.panelObject;
    this.panelObject = null;
    if (panel && panel.isValid)
      panel.delete(true);
  }

  /** @internal Recreate the panel if its root deleted it, and re-attach (engine `EnsureParentPanel`). */
  _ensureParentPanel(): void {
    if (!this.active)
      return;

    if (!this.panelObject || !this.panelObject.isValid)
      this.ensurePanel();
    else
      this.updateParent();
  }

  /** Re-attach to the right parent panel (after the GameObject moved, or a root appeared). */
  updateParent(): void {
    const panel = this.panelObject;
    if (!panel || !panel.isValid)
      return;

    const parent = this.findParentPanel();
    if (parent && panel.parent !== parent)
      panel.parent = parent;
  }

  /** Attach once started, in case the root component was enabled after this one. */
  protected override onStart(): void {
    this.updateParent();
  }

  /** The root panel on this GameObject, else the panel of the nearest PanelComponent above (engine `FindParentPanel`). */
  private findParentPanel(): Panel | null {
    for (const component of this.gameObject.components) {
      if (isRootPanelComponent(component) && component.enabled)
        return component.getPanel();
    }

    for (let go = this.gameObject.parent; go; go = go.parent) {
      for (const component of go.components) {
        if (!component.enabled)
          continue;

        if (isRootPanelComponent(component))
          return component.getPanel();

        if (component instanceof PanelComponent && component.panelObject)
          return component.panelObject;
      }
    }

    return null;
  }

  /** @internal The markup, for the panel. */
  _render(): Child {
    return this.render();
  }

  /** @internal The hash, for the panel. */
  _buildHash(): unknown {
    return this.buildHash();
  }

  /** @internal Tree built: the engine's `OnTreeRenderedInternal`. */
  _treeRendered(firstTime: boolean): void {
    if (firstTime)
      this.onTreeFirstBuilt();

    this.onTreeBuilt();
  }

  /** @internal Mouse events, for the panel. */
  _mouse(kind: "down" | "move" | "up" | "out" | "over", event: MousePanelEvent): void {
    switch (kind) {
      case "down": this.onMouseDown(event); break;
      case "move": this.onMouseMove(event); break;
      case "up": this.onMouseUp(event); break;
      case "out": this.onMouseOut(event); break;
      case "over": this.onMouseOver(event); break;
    }
  }

  /** @internal The wheel, for the panel. */
  _wheel(value: Vector2): void {
    this.onMouseWheel(value);
  }
}

/** The element name for a component's panel: its registered class name, lowercased. */
function elementNameFor(component: PanelComponent): string | null {
  return TypeLibrary.get(component.constructor)?.className.toLowerCase() ?? null;
}

/** Re-attach every enabled PanelComponent on `gameObject` and below (a root panel component was just enabled). */
export function ensureParentPanels(gameObject: GameObject): void {
  for (const component of gameObject.getComponentsInChildren(PanelComponent as unknown as abstract new () => PanelComponent, false, true))
    component._ensureParentPanel();
}
