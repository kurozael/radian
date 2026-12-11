import type { Material, MaterialValue } from "../resources/assets.ts";
import { RenderAttributes, type AttributeValue } from "../components/render-attributes.ts";
import type { CompiledShaderInfo, ShaderDefinition } from "./shader-registry.ts";

/** Something that holds attribute values by name: `RenderAttributes`, or a snapshot of one. */
export interface AttributeSource {
  /** The value set under `name`, or undefined. */
  get(name: string): AttributeValue | undefined;
}

/** A material value as numbers: arrays and vectors flatten, numeric strings parse, anything else is null. */
export function materialValueToNumbers(value: MaterialValue | undefined): number[] | null {
  if (value === undefined)
    return null;

  if (typeof value === "string") {
    const numbers = value.replace(/[[\]]/g, " ").trim().split(/[\s,]+/).map(Number);
    return numbers.length && !numbers.some(Number.isNaN) ? numbers : null;
  }

  return RenderAttributes.toNumbers(value);
}

/**
 * Write a material's parameters as a shader's `MaterialParams` (one vec4 per param, aliases tried in order, then the
 * default; a 3-component value gets w = 1), the layout the renderer uploads for mesh materials.
 */
export function packMaterialParams(definition: ShaderDefinition, material: Material, out: Float32Array): void {
  out.fill(0);
  definition.params.forEach((param, i) => {
    let values: number[] | null = null;
    for (const name of [param.name, ...(param.aliases ?? [])]) {
      values = materialValueToNumbers(material.params[name]);
      if (values)
        break;
    }

    values ??= typeof param.default === "number" ? [param.default] : param.default;
    for (let c = 0; c < 4; c++)
      out[i * 4 + c] = values[c] ?? (c === 3 && values.length === 3 ? 1 : 0);
  });
}

/** Floats in a shader's `MaterialParams` block (at least one vec4). */
export function materialParamsFloats(definition: ShaderDefinition): number {
  return Math.max(1, definition.params.length) * 4;
}

/**
 * Resolve the texture path for a single shader texture slot from `material.textures` or string `material.params`,
 * trying the slot's name and aliases in order. Returns null when unset.
 */
export function resolveMaterialTexturePath(
  slot: ShaderDefinition["textures"][number],
  material: Material,
): string | null {
  let candidate = material.textures[slot.name];
  if (candidate)
    return candidate;

  const param = material.params[slot.name];
  if (typeof param === "string" && param)
    return param;

  const aliases = slot.aliases;
  if (aliases) {
    for (let i = 0; i < aliases.length; i++) {
      const alias = aliases[i];
      candidate = material.textures[alias];
      if (candidate)
        return candidate;

      const aliasParam = material.params[alias];
      if (typeof aliasParam === "string" && aliasParam)
        return aliasParam;
    }
  }

  return null;
}

/**
 * Deterministic key covering a material's render-state and texture bindings (shader name, enabled combo bits, and
 * resolved texture paths), excluding pure numeric shader parameters. When a material's `version` bumps but its
 * {@link materialStateKey} is unchanged, only its numeric uniform buffer needs updating (`paramVersion`) without
 * rebuilding bind groups or reclassifying draws (`stateVersion`).
 */
export function materialStateKey(definition: ShaderDefinition, material: Material): string {
  let key = definition.name;
  const textures = definition.textures;
  for (let i = 0; i < textures.length; i++) {
    const path = resolveMaterialTexturePath(textures[i], material);
    key += "|";
    if (path)
      key += path;
  }
  return key;
}

/**
 * Write the custom attribute slots of one `Instance` (starting at float `offset + 24`): each attribute from
 * `attributes`, else the material parameter of the same name, else its default, like mesh instances.
 */
export function packAttributeSlots(info: CompiledShaderInfo, attributes: AttributeSource | null, material: Material | null, out: Float32Array, offset: number): void {
  const base = offset + 24;
  out.fill(0, base, base + info.customSlots * 4);
  for (const { attribute, slot, offset: component } of info.attributeSlots) {
    const value = attributes?.get(attribute.name);
    let values = value === undefined ? null : RenderAttributes.toNumbers(value);
    values ??= material ? materialValueToNumbers(material.params[attribute.name]) : null;
    values ??= typeof attribute.default === "number" ? [attribute.default] : attribute.default;
    for (let i = 0; i < attribute.size; i++)
      out[base + slot * 4 + component + i] = values[i] ?? 0;
  }
}
