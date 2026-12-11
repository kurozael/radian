import { BBox } from "../math/bbox.ts";
import { Color32 } from "../math/color32.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import { Log } from "../core/log.ts";
import type { Scene } from "../core/scene.ts";
import type { Material } from "../resources/assets.ts";
import { type RenderAttributes, SceneObject } from "./render-attributes.ts";
import { SceneRegistry } from "./scene-registry.ts";

/** A four-component vector, for the {@link Vertex} fields engine types as `Vector4`. */
export interface VertexVector4 {
  /** First component. */
  x: number;
  /** Second component. */
  y: number;
  /** Third component. */
  z: number;
  /** Fourth component (a tangent's bitangent sign). */
  w: number;
}

/**
 * the engine's general vertex (`Sandbox.Vertex`), for {@link GpuBuffer}s drawn with {@link Graphics.draw}. The renderer
 * packs it into its mesh layout, which keeps the position, normal, tangent with its sign and `texCoord0.xy`; the
 * colour, `texCoord0.zw` and `texCoord1` have no vertex inputs there and are dropped.
 */
export class Vertex {
  /** Position, in the drawing object's space. */
  position: Vector3 = Vector3.zero;
  /** Vertex colour. */
  color: Color32 = Color32.white;
  /** Unit normal. */
  normal: Vector3 = Vector3.zero;
  /** First texture coordinate. */
  texCoord0: VertexVector4 = { x: 0, y: 0, z: 0, w: 0 };
  /** Second texture coordinate. */
  texCoord1: VertexVector4 = { x: 0, y: 0, z: 0, w: 0 };
  /** Unit tangent, w the bitangent sign. */
  tangent: VertexVector4 = { x: 0, y: 0, z: 0, w: 0 };

  /** A vertex with the given fields (C# object initializer); the rest keep their defaults. */
  constructor(init?: Partial<Vertex>) {
    if (init)
      Object.assign(this, init);
  }
}

/** What a {@link GpuBuffer} is bound as (engine `GpuBuffer.UsageFlags`). */
export enum GpuBufferUsage {
  /** Vertex data. */
  Vertex = 1,
  /** Index data. */
  Index = 2,
  /** Structured data for shaders. */
  Structured = 4,
}

/**
 * A buffer of elements for the GPU (engine `GpuBuffer<T>`), with a fixed element count. It holds the elements on the
 * CPU and bumps {@link version} on {@link setData}; a renderer uploads it when drawn, so code that creates one also
 * runs on the dedicated server. Index buffers hold numbers, 16 bits wide when `elementSize` is 2 (C# `ushort`).
 */
export class GpuBuffer<T> {
  /** The usage flags (engine `GpuBuffer.UsageFlags`). */
  static readonly UsageFlags = GpuBufferUsage;

  /** The elements, as last set. */
  readonly data: T[];

  /** Bumped on every {@link setData}. */
  version = 0;

  /** Whether {@link dispose} was called. */
  private disposed = false;

  /** A buffer of `elementCount` elements. `elementSize` is the byte width of an index buffer's indices (2 or 4). */
  constructor(readonly elementCount: number, readonly usage: GpuBufferUsage = GpuBufferUsage.Structured, readonly debugName = "GpuBuffer", readonly elementSize = 4) {
    this.data = new Array<T>(elementCount);
  }

  /** Whether it can still be drawn (engine `IsValid`). */
  get isValid(): boolean {
    return !this.disposed;
  }

  /** Copy the first `count` of `data` (a C# span) in at `elementOffset` (engine `SetData`). */
  setData(data: ArrayLike<T>, elementOffset = 0, count = data.length): void {
    if (elementOffset < 0 || elementOffset + count > this.elementCount)
      throw new RangeError(`${this.debugName}: ${count} elements at ${elementOffset} exceed its ${this.elementCount}`);

    for (let i = 0; i < count; i++)
      this.data[elementOffset + i] = data[i];

    this.version++;
  }

  /** Release it; renderers drop their copy (engine `Dispose`). */
  dispose(): void {
    this.disposed = true;
  }
}

/** One indexed draw a {@link SceneCustomObject} issued through {@link Graphics.draw}. */
export interface CustomDraw {
  /** The vertices. */
  vertexBuffer: GpuBuffer<Vertex>;
  /** The triangle-list indices. */
  indexBuffer: GpuBuffer<number>;
  /** The material drawn with. */
  material: Material;
  /** First index drawn. */
  startIndex: number;
  /** Indices drawn. */
  indexCount: number;
  /** Attributes for this draw, or null for the object's own. */
  attributes: RenderAttributes | null;
}

/**
 * Draw calls from inside {@link SceneCustomObject.renderSceneObject} (engine `Graphics`, the subset custom objects
 * use). Each draw renders in the object's space like a model, through the same passes and sorting: opaque materials
 * in the opaque pass and shadow maps, translucent ones back to front.
 */
export class Graphics {
  /** The draw list of the object being rendered, null outside a render block. */
  private static target: CustomDraw[] | null = null;

  /** @internal Collect draws into `target` until {@link _end}. */
  static _begin(target: CustomDraw[]): void {
    Graphics.target = target;
  }

  /** @internal Stop collecting. */
  static _end(): void {
    Graphics.target = null;
  }

  /**
   * Draw indexed triangles (engine `Graphics.Draw( vertexBuffer, indexBuffer, material, startIndex, indexCount,
   * attributes )`). An `indexCount` of 0 draws every index from `startIndex`.
   */
  static draw(vertexBuffer: GpuBuffer<Vertex>, indexBuffer: GpuBuffer<number>, material: Material, startIndex = 0, indexCount = 0, attributes: RenderAttributes | null = null): void {
    const target = Graphics.target;
    if (!target)
      throw new Error("Graphics.draw is only valid while a scene object renders");

    if (indexCount <= 0)
      indexCount = indexBuffer.elementCount - startIndex;

    if (startIndex < 0 || startIndex + indexCount > indexBuffer.elementCount)
      throw new RangeError(`Graphics.draw: indices ${startIndex} to ${startIndex + indexCount} exceed ${indexBuffer.debugName}`);

    if (indexCount > 0 && vertexBuffer.isValid && indexBuffer.isValid)
      target.push({ vertexBuffer, indexBuffer, material, startIndex, indexCount, attributes });
  }
}

/** Every live {@link SceneCustomObject}, by scene. */
export const sceneCustomObjects = new SceneRegistry<SceneCustomObject>();

/** The bounds of an object that has none set: always drawn. */
const infiniteBounds = new BBox(Vector3.all(-Infinity), Vector3.all(Infinity));

/**
 * A scene object that draws itself (engine `SceneCustomObject`): each frame it is visible, the renderer calls
 * {@link renderSceneObject}, which issues {@link Graphics.draw} calls. Bounds start infinite, so it draws until
 * {@link bounds} narrows it for culling; {@link transform} places the draws.
 */
export class SceneCustomObject extends SceneObject {
  /** Where the draws are placed (engine `SceneObject.Transform`); identity draws in world space. */
  transform: Transform = Transform.identity;

  /** World-space bounds for culling and sorting (engine `Bounds`); infinite until set. */
  bounds: BBox = infiniteBounds;

  /** Called by the default {@link renderSceneObject} (engine `RenderOverride`). */
  renderOverride: ((object: SceneObject) => void) | null = null;

  /** The scene it draws in. */
  private readonly world: Scene;

  /** A custom object drawing in `world` (engine takes the scene's SceneWorld). */
  constructor(world: Scene) {
    super();
    this.world = world;
    sceneCustomObjects.add(world, this);
  }

  /** Issue this frame's draws (engine `RenderSceneObject`); invokes {@link renderOverride} by default. */
  renderSceneObject(): void {
    this.renderOverride?.(this);
  }

  /** @internal Render, logging instead of throwing (engine `RenderInternal`). */
  _renderInternal(): void {
    if (!this.isValid)
      return;

    try {
      this.renderSceneObject();
    } catch (error) {
      Log.error(error);
    }
  }

  /** Remove it from its scene for good (engine `Delete`). */
  override delete(): void {
    super.delete();
    sceneCustomObjects.remove(this.world, this);
  }
}
