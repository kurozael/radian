import { BBox } from "../math/bbox.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Color } from "../math/color.ts";
import { Transform } from "../math/transform.ts";
import { GameObject } from "../core/gameobject.ts";
import { Game } from "../core/game.ts";
import { registerPropertyClass } from "../core/type-library.ts";
import { Log } from "../core/log.ts";
import { Hotload } from "../core/hotload.ts";
import { Resource, ResourceLibrary, type AssetProvider } from "./resource-library.ts";
import { deserializeObject, setPrefabLoader, setPrefabReferenceResolver, type GameObjectJson } from "../serialization/serializer.ts";
import { setResourceResolver } from "../serialization/values.ts";
import type { MeshData } from "../render/glb.ts";
import { ModelBuilder } from "./mesh.ts";
import { setProceduralTriangles } from "../render/trace/procedural-triangles.ts";

/** A named attachment point on a model, in model space. */
export interface ModelAttachment {
  name: string;
  position: Vector3;
  rotation: Rotation;
}

/**
 * The compiled `.model` descriptor the importer writes next to each converted `.glb`. It replaces the
 * Engine `.vmdl` (which pointed at an FBX plus import settings).
 */
export interface ModelJson {
  version: number;
  /** Original engine path, e.g. `models/ships/mule.vmdl`. */
  source?: string;
  /** The binary glTF holding the render meshes. */
  mesh: string;
  /** glTF material name -> `.mat` path. */
  materials: Record<string, string>;
  bounds: { mins: number[]; maxs: number[] };
  /** Optional convex hull points (model space) for collision. */
  hull?: number[];
  attachments?: Array<{ name: string; position: number[]; rotation: number[] }>;
  /** Named material groups (skins): group name -> (glTF material -> `.mat`). */
  materialGroups?: Record<string, Record<string, string>>;
  /**
   * The model's materials in the engine slot order (`Model.Materials`, which `ModelRenderer.Materials` overrides index).
   * Files written before the importer recorded it use {@link materials}' distinct values in order.
   */
  slots?: string[];
}

/** A renderable model (engine `Model`). Gameplay reads bounds/attachments; the renderer loads the meshes. */
export class Model extends Resource {
  json: ModelJson | null = null;
  bounds = BBox.zero;
  attachments: ModelAttachment[] = [];

  /** Renderer-owned GPU data. Opaque to gameplay. */
  renderData: unknown = null;

  /** Built-in or procedural models have no file. */
  isProcedural = false;

  /** Materials of a procedural model's submeshes, by submesh material name (see {@link fromMeshData}). */
  proceduralMaterials: ReadonlyMap<string, Material> | null = null;

  /** {@link materialSlot}'s slot order, built on first use. */
  private slotPaths: string[] | null = null;

  static load(path: string): Model {
    return ResourceLibrary.get(Model, path);
  }

  /** A new {@link ModelBuilder} (engine `Model.Builder`): `Model.builder.addMesh(mesh).create()`. */
  static get builder(): ModelBuilder {
    return new ModelBuilder();
  }

  /**
   * A procedural model from CPU mesh data (what {@link ModelBuilder} makes). The renderer uploads it on first draw;
   * `materials` maps the submesh material names to their materials.
   */
  static fromMeshData(path: string, data: MeshData, materials: ReadonlyMap<string, Material> = new Map()): Model {
    const model = new Model(path);
    model.state = "loaded";
    model.isProcedural = true;
    model.proceduralMaterials = materials;
    model.bounds = new BBox(Vector3.fromArray(data.mins), Vector3.fromArray(data.maxs));
    model.renderData = { status: "loading", mesh: null, pending: data, version: model.version };
    setProceduralTriangles(model, data.positions, data.indices);
    return model;
  }

  get meshPath(): string | null {
    return this.json?.mesh ?? null;
  }

  /**
   * the engine material slot a glTF material name renders in: its `.mat` path's index in {@link ModelJson.slots}.
   * Names the `.model` does not map fall back like the renderer does, to the `"*"` entry or a single material.
   * -1 when unknown.
   */
  materialSlot(gltfName: string): number {
    const json = this.json;
    if (!json)
      return -1;

    this.slotPaths ??= json.slots ?? [...new Set(Object.values(json.materials))];
    const path = json.materials[gltfName] ?? json.materials["*"] ?? (this.slotPaths.length === 1 ? this.slotPaths[0] : undefined);
    return path === undefined ? -1 : this.slotPaths.indexOf(path);
  }

  /** Material for a glTF material name, after remaps. */
  materialFor(gltfName: string, group?: string | null): Material | null {
    const procedural = this.proceduralMaterials?.get(gltfName);
    if (procedural)
      return procedural;

    const groupMap = group ? this.json?.materialGroups?.[group] : undefined;
    const path = groupMap?.[gltfName] ?? this.json?.materials[gltfName];
    return path ? Material.load(path) : null;
  }

  /**
   * How many material groups (skins) the model has, its default one included (engine `Model.MaterialGroupCount`); 0
   * until the model has loaded.
   */
  get materialGroupCount(): number {
    const json = this.json;
    if (!json)
      return 0;

    let count = 1;
    for (const name in json.materialGroups ?? {}) {
      if (name !== "default")
        count++;
    }

    return count;
  }

  getAttachment(name: string): ModelAttachment | null {
    const lower = name.toLowerCase();
    return this.attachments.find((a) => a.name.toLowerCase() === lower) ?? null;
  }

  protected parse(json: ModelJson): void {
    this.json = json;
    this.slotPaths = null;
    this.bounds = new BBox(Vector3.fromArray(json.bounds.mins), Vector3.fromArray(json.bounds.maxs));
    this.attachments = (json.attachments ?? []).map((a) => ({
      name: a.name,
      position: Vector3.fromArray(a.position),
      rotation: new Rotation(a.rotation[0], a.rotation[1], a.rotation[2], a.rotation[3]),
    }));
  }
}

/** A material parameter value. Vectors and colors are stored as number arrays. */
export type MaterialValue = number | number[] | string | boolean;

/** The compiled `.mat` descriptor, converted from an engine `.vmat`. */
export interface MaterialJson {
  shader: string;
  params?: Record<string, MaterialValue>;
  textures?: Record<string, string>;
}

/** A shader plus parameters and textures (engine `Material`). */
export class Material extends Resource {
  shader = "shaders/complex.shader";
  params: Record<string, MaterialValue> = {};
  textures: Record<string, string> = {};

  /** Renderer-owned GPU data. */
  renderData: unknown = null;

  static load(path: string): Material {
    return ResourceLibrary.get(Material, path);
  }

  /**
   * The shared material drawing with a shader and its defaults (engine `Material.FromShader`): one per shader path, so
   * every caller gets the same material.
   */
  static fromShader(shader: string): Material {
    const path = ResourceLibrary.normalizePath(shader);
    let material = shaderMaterials.get(path);
    if (!material) {
      material = Material.create(`__shader_${path.replace(/\.shader$/, "").replace(/\//g, "_")}`, path);
      shaderMaterials.set(path, material);
    }

    return material;
  }

  /** A procedural material that is not backed by a file (engine `Material.Create`). */
  static create(name: string, shader: string): Material {
    const material = new Material(`procedural/${name}`);
    material.shader = shader;
    material.state = "loaded";
    return material;
  }

  /** Set a parameter at runtime (engine `Material.Set`). */
  set(name: string, value: MaterialValue | Vector3 | Color | Texture): void {
    if (value instanceof Texture)
      this.textures[name] = value.path;
    else if (value instanceof Vector3)
      this.params[name] = [value.x, value.y, value.z];
    else if (value instanceof Color)
      this.params[name] = [value.r, value.g, value.b, value.a];
    else
      this.params[name] = value;

    this.version++;
  }

  getNumber(name: string, fallback = 0): number {
    const v = this.params[name];
    return typeof v === "number" ? v : typeof v === "string" ? Number(v) || fallback : fallback;
  }

  getColor(name: string, fallback = Color.white): Color {
    const v = this.params[name];
    return Array.isArray(v) ? new Color(v[0] ?? 1, v[1] ?? 1, v[2] ?? 1, v[3] ?? 1) : fallback;
  }

  /**
   * An independent runtime copy (engine `CreateCopy`). engine loads a material before returning it, so code copies a
   * material it has just loaded; here that one may still be loading, so the copy loads with it: it takes the
   * material's shader, parameters and textures once they arrive, under any it was given in the meantime.
   */
  createCopy(): Material {
    const copy = new Material(`${this.path}#copy${++copyCounter}`);
    if (this.state === "loaded") {
      copy.shader = this.shader;
      copy.params = structuredClone(this.params);
      copy.textures = { ...this.textures };
      copy.state = "loaded";
      return copy;
    }

    copy.copySource = this;
    void copy.startLoad();
    return copy;
  }

  /** The material a {@link createCopy} copy is waiting on, or null. */
  private copySource: Material | null = null;

  /** A copy fills in from its source when that has loaded; files load as usual. */
  protected override loadSync(provider: AssetProvider): boolean {
    if (!this.copySource)
      return super.loadSync(provider);

    if (!this.copySource.isLoaded)
      return false;

    this.copyFromSource(this.copySource);
    return true;
  }

  /** A copy waits for its source; files load as usual. */
  protected override async loadAsync(provider: AssetProvider): Promise<void> {
    const source = this.copySource;
    if (!source)
      return super.loadAsync(provider);

    await source.ready;
    if (!source.isLoaded)
      throw new Error(`${source.path} failed to load`);

    this.copyFromSource(source);
  }

  /** Take the source's shader, parameters and textures, keeping values set on this copy while it loaded. */
  private copyFromSource(source: Material): void {
    this.shader = source.shader;
    this.params = { ...structuredClone(source.params), ...this.params };
    this.textures = { ...source.textures, ...this.textures };
  }

  protected parse(json: MaterialJson): void {
    this.shader = json.shader;
    this.params = json.params ?? {};
    this.textures = json.textures ?? {};
  }
}

let copyCounter = 0;

/** The materials {@link Material.fromShader} made, by shader path. */
const shaderMaterials = new Map<string, Material>();

/** An image asset (engine `Texture`). Clients decode it on the GPU; servers never load pixels. */
export class Texture extends Resource {
  width = 0;
  height = 0;

  /** Renderer-owned GPU data. */
  renderData: unknown = null;

  static load(path: string): Texture {
    return ResourceLibrary.get(Texture, path);
  }

  protected override loadSync(): boolean {
    return true;
  }

  protected override async loadAsync(): Promise<void> {}

  protected parse(): void {}
}

/** A sound event (engine `SoundEvent`, the `.sound` file). */
export class SoundEvent extends Resource {
  sounds: string[] = [];
  volume = 1;
  pitch = 1;
  /** Extra engine fields preserved as-is (falloff, distance, UI flag...). */
  settings: Record<string, unknown> = {};

  static load(path: string): SoundEvent {
    return ResourceLibrary.get(SoundEvent, path);
  }

  protected parse(json: Record<string, unknown>): void {
    this.settings = json;
    this.sounds = Array.isArray(json.Sounds) ? (json.Sounds as unknown[]).map((s) => ResourceLibrary.normalizePath(String(s))) : [];
    this.volume = numberOr(json.Volume, 1);
    this.pitch = numberOr(json.Pitch, 1);
  }
}

function numberOr(value: unknown, fallback: number): number {
  if (typeof value === "number")
    return value;

  // Engine stores ranged floats as "min,max" strings; take the midpoint.
  if (typeof value === "string") {
    const parts = value.split(/[ ,]+/).map(Number).filter((n) => !Number.isNaN(n));
    if (parts.length)
      return parts.reduce((a, b) => a + b, 0) / parts.length;
  }

  return fallback;
}

/** A `.prefab` file (engine `PrefabFile`). */
export class PrefabFile extends Resource {
  json: { RootObject?: GameObjectJson; [key: string]: unknown } | null = null;
  private templateObject: GameObject | null = null;

  static load(path: string): PrefabFile {
    return ResourceLibrary.get(PrefabFile, path);
  }

  get rootJson(): GameObjectJson | null {
    return this.json?.RootObject ?? null;
  }

  /**
   * The prefab as an orphan, inactive GameObject tree you can read components off without spawning
   * it (engine `GameObject.GetPrefab`). Built once and cached.
   */
  get template(): GameObject | null {
    if (!this.templateObject && this.rootJson) {
      this.templateObject = deserializeObject(this.rootJson, null, { orphan: true });
      // Marks it as this prefab, so references to it serialize as { prefab: path } and clones keep the link.
      this.templateObject.prefabSource = this.path;
    }

    return this.templateObject;
  }

  /** The template if it has been built, without building it. */
  get cachedTemplate(): GameObject | null {
    return this.templateObject;
  }

  /** Spawn a copy into the active scene (or `parent`) with fresh ids. */
  instantiate(options: { parent?: GameObject | null; position?: Vector3; rotation?: Rotation; scale?: Vector3; transform?: Transform } = {}): GameObject | null {
    const root = this.rootJson;
    if (!root) {
      Log.warning(`Prefab ${this.path} is not loaded`);
      return null;
    }

    const base = new Transform(
      Vector3.parse(root.Position ?? "0,0,0"),
      Rotation.parse(root.Rotation ?? "0,0,0,1"),
      Vector3.parse(root.Scale ?? "1,1,1"),
    );
    // A whole transform is the engine's `GameObject.Clone( prefabPath, transform )`: the prefab root keeps its own position,
    // rotation and scale on top of it (GameObject.Clone.cs in upstream engine).
    const transform = options.transform
      ? new Transform(options.transform.position.add(base.position), options.transform.rotation.mul(base.rotation), options.transform.scale.mul(base.scale))
      : new Transform(options.position ?? base.position, options.rotation ?? base.rotation, options.scale ?? base.scale);
    const parent = options.parent === undefined ? Game.activeScene : options.parent;
    const go = deserializeObject(root, parent, { newIds: true, transform });
    go.prefabSource = this.path;
    return go;
  }

  override reload(): Promise<this> {
    this.templateObject?.destroyImmediate();
    this.templateObject = null;
    return super.reload();
  }

  protected parse(json: PrefabFile["json"]): void {
    this.json = json;
  }
}

/** A `.scene` file (engine `SceneFile`). */
export class SceneFile extends Resource {
  json: Record<string, unknown> | null = null;

  static load(path: string): SceneFile {
    return ResourceLibrary.get(SceneFile, path);
  }

  protected parse(json: Record<string, unknown>): void {
    this.json = json;
  }
}

/** Engine `GameObject.GetPrefab(path)`: the cached template, or null when missing / not yet loaded. */
export function getPrefab(path: string): GameObject | null {
  return PrefabFile.load(path).template;
}

/** Engine `GameObject.Clone(prefabPath, ...)`: spawn a prefab into the active scene. */
export function spawnPrefab(path: string, options: Parameters<PrefabFile["instantiate"]>[0] = {}): GameObject | null {
  return PrefabFile.load(path).instantiate(options);
}

registerPropertyClass(Model, { kind: "resource", resource: "model" });
registerPropertyClass(Material, { kind: "resource", resource: "material" });
registerPropertyClass(Texture, { kind: "resource", resource: "texture" });
registerPropertyClass(SoundEvent, { kind: "resource", resource: "sound" });
registerPropertyClass(PrefabFile, { kind: "resource", resource: "prefab" });
registerPropertyClass(SceneFile, { kind: "resource", resource: "scene" });
registerPropertyClass(GameObject, { kind: "gameobject" });

const resourceByKind: Record<string, (path: string) => Resource> = {
  model: Model.load,
  material: Material.load,
  texture: Texture.load,
  sound: SoundEvent.load,
  prefab: PrefabFile.load,
  scene: SceneFile.load,
};

const resourceByExtension: Record<string, (path: string) => Resource> = {
  ".model": Model.load,
  ".mat": Material.load,
  ".png": Texture.load,
  ".jpg": Texture.load,
  ".sound": SoundEvent.load,
  ".prefab": PrefabFile.load,
  ".scene": SceneFile.load,
};

setResourceResolver({
  load(kind, path) {
    const byKind = resourceByKind[kind];
    if (byKind)
      return byKind(path);

    const normalized = ResourceLibrary.normalizePath(path);
    const ext = normalized.slice(normalized.lastIndexOf("."));
    return (resourceByExtension[ext] ?? ((p: string) => p))(path);
  },
  pathOf(value) {
    return value instanceof Resource ? value.path : null;
  },
});

setPrefabLoader((path) => PrefabFile.load(path).rootJson);

// Cached prefab templates hold component instances too; hotload swaps them like scene components.
Hotload.addRoots(function* prefabTemplates() {
  for (const resource of ResourceLibrary.loaded())
    if (resource instanceof PrefabFile && resource.cachedTemplate) yield resource.cachedTemplate;
});

setPrefabReferenceResolver((path, assign) => {
  const prefab = PrefabFile.load(path);
  if (prefab.isLoaded || prefab.state === "error") {
    assign(prefab.template);
    return;
  }

  void prefab.ready.then(() => assign(prefab.template));
});
