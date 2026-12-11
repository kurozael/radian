import { Gizmo } from "../render/gizmo.ts";
import { Transform } from "../math/transform.ts";
import { Color } from "../math/color.ts";
import { GameObjectFlags, type GameObject } from "./gameobject.ts";
import { ComponentFlags, type Component } from "./component.ts";
import { TypeLibrary } from "./type-library.ts";

/** What {@link drawSceneGizmos} draws (the parts of the engine's `Gizmo.Settings` and selection it reads). */
export interface SceneGizmoOptions {
  /** The editor selection: their components draw with {@link Gizmo.isSelected} set. */
  selection: ReadonlySet<GameObject> | readonly GameObject[];
  /** Whether gizmos are shown at all (engine `Gizmo.Settings.GizmosEnabled`, the viewport's Gizmos toggle). */
  gizmosEnabled?: boolean;
  /** Whether a component type's gizmos are shown, by registered name (engine `Gizmo.Settings.IsGizmoEnabled`). */
  isGizmoEnabled?: (typeName: string) => boolean;
}

/**
 * Run every component's {@link Component.drawGizmos} for one editor frame, the way the engine's scene view does through
 * `Scene.EditorDraw` and `GameObject.DrawGizmos`: every active object not flagged or tagged hidden, children after
 * their parent; each enabled, non-hidden component that overrides `drawGizmos` (last component first) inside its
 * object's world {@link Gizmo.transform}, with {@link Gizmo.isSelected} true when the object is selected and the
 * draw color reset to white. Nothing draws while gizmos are off. Call it before the frame renders.
 * Ported from the engine `GameObject.DrawGizmos` (engine/Sandbox.Engine/Scene/GameObject/GameObject.Gizmo.cs, MIT).
 */
export function drawSceneGizmos(root: GameObject, options: SceneGizmoOptions): void {
  if (options.gizmosEnabled === false)
    return;

  const selection = options.selection instanceof Set ? options.selection : new Set(options.selection as readonly GameObject[]);
  const savedTransform = Gizmo.transform;
  const savedSelected = Gizmo.isSelected;
  const savedColor = Gizmo.draw.color;
  const savedDepth = Gizmo.draw.ignoreDepth;
  try {
    drawObject(root, selection, options.isGizmoEnabled ?? null);
  } finally {
    Gizmo.transform = savedTransform;
    Gizmo.isSelected = savedSelected;
    Gizmo.draw.color = savedColor;
    Gizmo.draw.ignoreDepth = savedDepth;
  }
}

/** One object's component gizmos, then its visible children's. */
function drawObject(go: GameObject, selection: ReadonlySet<GameObject>, isGizmoEnabled: ((typeName: string) => boolean) | null): void {
  if (!go.active)
    return;

  const components = go.components;
  for (let i = components.length - 1; i >= 0 && i < components.length; i--) {
    const c = components[i];
    if (!c || !c.enabled || c.isDestroyed || !c._overridesDrawGizmos || (c.flags & ComponentFlags.Hidden) !== 0)
      continue;

    if (isGizmoEnabled && !isGizmoEnabled(typeNameOf(c)))
      continue;

    // Engine draws each component in its own Gizmo.Scope inside the object's scope.
    Gizmo.transform = go.isScene ? Transform.identity : go.worldTransform;
    Gizmo.isSelected = selection.has(go);
    Gizmo.draw.color = Color.white;
    Gizmo.draw.ignoreDepth = false;
    c._drawGizmos();
  }

  for (const child of go.children) {
    if ((child.flags & GameObjectFlags.Hidden) === 0 && !child.tags.has("hidden"))
      drawObject(child, selection, isGizmoEnabled);
  }
}

/** The registered (C#) name of a component's type, or its class name when unregistered. */
function typeNameOf(component: Component): string {
  return TypeLibrary.getType(component.constructor)?.name ?? component.constructor.name;
}
