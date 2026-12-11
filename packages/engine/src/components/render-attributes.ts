import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { Color } from "../math/color.ts";
import type { Material, MaterialValue, Texture } from "../resources/assets.ts";

/** A value a shader can read per object. */
export type AttributeValue = number | boolean | Vector2 | Vector3 | Color | Texture | number[];

/**
 * Per-object shader parameters (engine `RenderAttributes`), e.g. per-instance tint, wear, or custom
 * shader state. Values override material parameters of the same name. {@link version} lets the renderer
 * skip re-uploading unchanged objects.
 */
export class RenderAttributes {
  private readonly values = new Map<string, AttributeValue>();
  private readonly combos = new Map<string, number>();

  /** Bumped on every change. */
  version = 0;

  set(name: string, value: AttributeValue): void {
    const current = this.values.get(name);
    if (current === value || (current instanceof Object && value instanceof Object && "equals" in current && (current as Vector3).equals?.(value as Vector3)))
      return;

    this.values.set(name, value);
    this.version++;
  }

  /** Static shader variant switch (engine `SetCombo`). */
  setCombo(name: string, value: number | boolean): void {
    const v = typeof value === "boolean" ? (value ? 1 : 0) : value;
    if (this.combos.get(name) === v)
      return;

    this.combos.set(name, v);
    this.version++;
  }

  get(name: string): AttributeValue | undefined {
    return this.values.get(name);
  }

  getCombo(name: string): number {
    return this.combos.get(name) ?? 0;
  }

  clear(): void {
    if (this.values.size === 0 && this.combos.size === 0)
      return;

    this.values.clear();
    this.combos.clear();
    this.version++;
  }

  entries(): IterableIterator<[string, AttributeValue]> {
    return this.values.entries();
  }

  combosEntries(): IterableIterator<[string, number]> {
    return this.combos.entries();
  }

  /** Flatten a value to numbers for GPU upload. Textures and unknowns return null. */
  static toNumbers(value: AttributeValue | MaterialValue): number[] | null {
    if (typeof value === "number")
      return [value];

    if (typeof value === "boolean")
      return [value ? 1 : 0];

    if (Array.isArray(value))
      return value;

    if (value instanceof Vector3)
      return [value.x, value.y, value.z];

    if (value instanceof Vector2)
      return [value.x, value.y];

    if (value instanceof Color)
      return [value.r, value.g, value.b, value.a];

    return null;
  }
}

/**
 * The render-side handle for a renderer component (engine `SceneObject` / `SceneModel`). Gameplay
 * code sets attributes and flags on it; the client renderer reads them.
 */
export class SceneObject {
  readonly attributes = new RenderAttributes();

  /** Extra tint multiplied with the component's Tint. */
  colorTint = Color.white;

  /** Draw into the shadow pass. */
  castShadows = true;

  /** Hidden without disabling the component. */
  renderingEnabled = true;

  /** Tags the camera's RenderTags / RenderExcludeTags filter against. */
  readonly tags = new Set<string>();

  /**
   * Whether the renderer may draw this object instanced with others sharing its mesh and material (engine
   * `Batchable`). Per-object attributes travel in instance data here, so it is a hint only.
   */
  batchable = true;

  /** Scene object flags (engine `SceneObject.Flags`), a bitmask the renderer may read. */
  flags = 0;

  /** A material drawn in place of the model's (engine `SceneModel.SetMaterialOverride`), or null. */
  materialOverride: Material | null = null;

  /** Whether {@link delete} was called. */
  deleted = false;

  /** Replace the model's materials with one (engine `SetMaterialOverride`); null restores them. */
  setMaterialOverride(material: Material | null): void {
    this.materialOverride = material;
  }

  /** Remove it from the world (engine `Delete`): it stops rendering for good. */
  delete(): void {
    this.deleted = true;
    this.renderingEnabled = false;
  }

  /** Whether it still exists (engine `IsValid`). */
  get isValid(): boolean {
    return !this.deleted;
  }
}
