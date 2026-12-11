import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Angles } from "../math/angles.ts";
import { Color } from "../math/color.ts";
import { TagSet } from "../core/tags.ts";
import { GameObject } from "../core/gameobject.ts";
import { Component } from "../core/component.ts";
import { TypeLibrary, registerPropertyClass, type PropertyKind, type PropertyOptions } from "../core/type-library.ts";

registerPropertyClass(Vector2, { kind: "vector2" });
registerPropertyClass(Vector3, { kind: "vector3" });
registerPropertyClass(Rotation, { kind: "rotation" });
registerPropertyClass(Angles, { kind: "angles" });
registerPropertyClass(Color, { kind: "color" });
registerPropertyClass(TagSet, { kind: "tags" });

/** A serializable object reference, written the way engine writes GameObject/Component references. */
export interface ReferenceResolver {
  /** Turn a referenced object into its JSON form. */
  writeObject(value: unknown, kind: "gameobject" | "component"): unknown;
  /** Resolve a reference later, once every object in the file exists. */
  deferObject(json: unknown, kind: "gameobject" | "component", assign: (value: unknown) => void): void;
}

/** Resource lookups the value codec needs - kept as an interface so this module stays resource-agnostic. */
export interface ResourceResolver {
  /** Get (and start loading) the resource at `path` for the given kind. */
  load(kind: string, path: string): unknown;
  /** Path of a loaded resource object, or null. */
  pathOf(value: unknown): string | null;
}

let resources: ResourceResolver = {
  load: (_kind, path) => path,
  pathOf: (value) => (typeof value === "string" ? value : null),
};

/** Installed by the resource library on import. */
export function setResourceResolver(resolver: ResourceResolver): void {
  resources = resolver;
}

/** Infer a property kind from a runtime value. Returns null when it cannot tell (null defaults). */
export function inferKind(value: unknown): PropertyKind | null {
  if (value === null || value === undefined)
    return null;

  switch (typeof value) {
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "string":
      return "string";
  }

  if (value instanceof Vector3) return "vector3";
  if (value instanceof Rotation) return "rotation";
  if (value instanceof Angles) return "angles";
  if (value instanceof Color) return "color";
  if (value instanceof Vector2) return "vector2";
  if (value instanceof TagSet) return "tags";
  if (value instanceof GameObject) return "gameobject";
  if (value instanceof Component) return "component";
  if (Array.isArray(value)) return "array";
  if (resources.pathOf(value) !== null) return "resource";
  return "object";
}

/** Resolve the effective options for a property given its declared options and current value. */
export function effectiveOptions(options: PropertyOptions, current: unknown): PropertyOptions {
  if (options.kind)
    return options;

  if (options.enum)
    return { ...options, kind: "enum" };

  const kind = inferKind(current);
  return kind ? { ...options, kind } : options;
}

function elementOptions(options: PropertyOptions): PropertyOptions {
  const of = options.of;
  if (!of)
    return {};

  return typeof of === "string" ? { kind: of } : of;
}

/** Serialize one property value to its engine JSON form. */
export function writeValue(value: unknown, options: PropertyOptions, refs: ReferenceResolver | null): unknown {
  if (value === null || value === undefined)
    return null;

  const kind = options.kind ?? (options.enum ? "enum" : inferKind(value));

  switch (kind) {
    case "number":
    case "int":
    case "boolean":
    case "string":
      return value;

    case "vector2":
    case "vector3":
    case "rotation":
    case "angles":
    case "color":
      return String(value);

    case "tags":
      return String(value);

    case "enum":
      return enumName(options.enum, value as number | string);

    case "flags":
      return flagsNames(options.enum, value as number);

    case "resource":
      return resources.pathOf(value);

    case "type":
      return typeof value === "function" ? TypeLibrary.nameOf(value) ?? null : value;

    case "gameobject":
    case "component":
      return refs ? refs.writeObject(value, kind) : null;

    case "array": {
      const element = elementOptions(options);
      return (value as unknown[]).map((v) => writeValue(v, element, refs));
    }

    case "value":
      return options.codec ? options.codec.write(value) : value;

    default:
      return value;
  }
}

/**
 * Parse one property value from JSON. `current` is the property's default on a freshly constructed
 * instance and is used to infer the kind. `assign` receives the result, possibly later for references.
 */
export function readValue(json: unknown, options: PropertyOptions, current: unknown, refs: ReferenceResolver | null, assign: (value: unknown) => void): void {
  let opts = effectiveOptions(options, current);

  // References are self-describing in the engine JSON, so a null default still resolves correctly.
  if (!opts.kind && json && typeof json === "object" && !Array.isArray(json)) {
    const tag = (json as { _type?: unknown })._type;
    if (tag === "gameobject" || tag === "component")
      opts = { ...opts, kind: tag };
  }

  if (json === null || json === undefined) {
    if (opts.kind === "resource" || opts.kind === "gameobject" || opts.kind === "component" || current === null || typeof current === "object")
      assign(null);

    return;
  }

  switch (opts.kind) {
    case "number":
      assign(typeof json === "number" ? json : Number(json));
      return;
    case "int":
      assign(Math.trunc(typeof json === "number" ? json : Number(json)));
      return;
    case "boolean":
      assign(json === true || json === "true" || json === 1);
      return;
    case "string":
      assign(String(json));
      return;
    case "vector2":
      assign(Vector2.parse(String(json)));
      return;
    case "vector3":
      assign(Vector3.parse(String(json)));
      return;
    case "rotation":
      assign(Rotation.parse(String(json)));
      return;
    case "angles":
      assign(Angles.parse(String(json)));
      return;
    case "color":
      assign(Color.parse(String(json)));
      return;
    case "tags": {
      if (current instanceof TagSet)
        current.parse(String(json));
      else
        assign(new TagSet(String(json)));
      return;
    }
    case "enum":
      assign(enumValue(opts.enum, json));
      return;
    case "flags":
      assign(flagsValue(opts.enum, json));
      return;
    case "resource": {
      // Engine writes a plain path, or { Id, Path } when a scene is serialized at runtime.
      const path = typeof json === "string" ? json : json && typeof json === "object" && typeof (json as { Path?: unknown }).Path === "string" ? (json as { Path: string }).Path : "";
      assign(path ? resources.load(opts.resource ?? "", path) : null);
      return;
    }
    case "type":
      assign(typeof json === "string" ? TypeLibrary.get(json)?.ctor ?? null : null);
      return;
    case "gameobject":
    case "component":
      if (refs)
        refs.deferObject(json, opts.kind, assign);
      return;
    case "array": {
      if (!Array.isArray(json))
        return;

      const element = elementOptions(opts);
      const result: unknown[] = new Array(json.length);
      json.forEach((item, i) => readValue(item, element, undefined, refs, (v) => (result[i] = v)));
      assign(result);
      return;
    }
    case "value":
      assign(opts.codec ? opts.codec.read(json, current) : json);
      return;
    default:
      assign(json);
  }
}

function enumName(enumObject: Record<string, string | number> | undefined, value: number | string): unknown {
  if (!enumObject || typeof value === "string")
    return value;

  const name = enumObject[value as unknown as string];
  return typeof name === "string" ? name : value;
}

function enumValue(enumObject: Record<string, string | number> | undefined, json: unknown): unknown {
  if (!enumObject)
    return json;

  if (typeof json === "number")
    return json;

  const text = String(json);
  const direct = enumObject[text];
  if (direct !== undefined)
    return direct;

  const lower = text.toLowerCase();
  for (const [key, value] of Object.entries(enumObject))
    if (key.toLowerCase() === lower)
      return value;

  const numeric = Number(text);
  return Number.isNaN(numeric) ? json : numeric;
}

function flagsNames(enumObject: Record<string, string | number> | undefined, value: number): unknown {
  if (!enumObject)
    return value;

  const names: string[] = [];
  for (const [key, bit] of Object.entries(enumObject))
    if (typeof bit === "number" && bit !== 0 && (value & bit) === bit)
      names.push(key);

  return names.length ? names.join(", ") : enumName(enumObject, 0);
}

function flagsValue(enumObject: Record<string, string | number> | undefined, json: unknown): number {
  if (typeof json === "number")
    return json;

  let result = 0;
  for (const part of String(json).split(",")) {
    const v = enumValue(enumObject, part.trim());
    if (typeof v === "number")
      result |= v;
  }

  return result;
}
