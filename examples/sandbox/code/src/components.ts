import { Color, Component, Log, Material, ModelRenderer, Rotation, Time, Vector3, button, property, register } from "@radianengine/engine";
import { buildPrimitiveModel, type PrimitiveShape } from "./primitives.ts";

/**
 * Procedural PBR primitive mesh component for the Radian Sandbox.
 * Runs live in both Edit Mode and Play Mode so changing shape, color, roughness,
 * metalness, emissive, or Snell optical refraction updates the viewport immediately.
 */
@register("Radian.PrimitiveMesh", { category: "Rendering", icon: "deployed_code" })
export class PrimitiveMesh extends Component {
  static override executeInEditor = true;

  @property({ group: "Geometry" })
  shape: PrimitiveShape = "octahedron";

  @property({ group: "Geometry", range: { min: 0.2, max: 120, step: 0.1 } })
  size = 24;

  @property({ group: "Material" })
  color: Color = new Color(0.22, 0.25, 0.32, 1);

  @property({ group: "Material", range: { min: 0.04, max: 1, step: 0.01 } })
  roughness = 0.28;

  @property({ group: "Material", range: { min: 0, max: 1, step: 0.01 } })
  metalness = 0.82;

  @property({ group: "Emission" })
  emissive: Color = new Color(0.9, 0.64, 0.25, 1);

  @property({ group: "Emission", range: { min: 0, max: 8, step: 0.05 } })
  emissiveStrength = 0;

  @property({ group: "Optics", range: { min: 0, max: 1, step: 0.01 } })
  refractFactor = 0;

  private mat: Material | null = null;
  private builtShape: PrimitiveShape | null = null;
  private builtSize = -1;
  private pulseBoost = 0;

  @button("Cycle Primitive Shape")
  cycleShape(): void {
    const order: PrimitiveShape[] = ["octahedron", "sphere", "torus", "box", "cylinder", "plane"];
    const next = order[(order.indexOf(this.shape) + 1) % order.length];
    this.shape = next;
    this.syncGeometry();
    Log.info(`[Radian.PrimitiveMesh] ${this.gameObject.name} shape -> ${next}`);
  }

  /** Trigger a brief emissive burst (also callable from sibling components). */
  triggerPulse(amount = 2.6): void {
    this.pulseBoost = Math.max(this.pulseBoost, amount);
  }

  override onEnabled(): void {
    this.syncGeometry();
    this.syncMaterial();
  }

  override onUpdate(): void {
    if (this.pulseBoost > 0.001)
      this.pulseBoost = Math.max(0, this.pulseBoost - Time.delta * 3.2);

    if (this.builtShape !== this.shape || Math.abs(this.builtSize - this.size) > 0.001)
      this.syncGeometry();

    this.syncMaterial();
  }

  private ensureRenderer(): ModelRenderer {
    return this.gameObject.getComponent(ModelRenderer) ?? this.gameObject.addComponent(ModelRenderer);
  }

  private syncGeometry(): void {
    this.mat ??= Material.create(`radian_demo_${this.id}`, "shaders/radian_demo_pbr.shader");
    const renderer = this.ensureRenderer();
    renderer.model = buildPrimitiveModel(this.shape, this.size, this.mat);
    this.builtShape = this.shape;
    this.builtSize = this.size;
  }

  private syncMaterial(): void {
    if (!this.mat)
      return;

    const c = this.color instanceof Color ? this.color : Color.white;
    const e = this.emissive instanceof Color ? this.emissive : Color.black;
    const emissiveGain = Math.max(0, this.emissiveStrength + this.pulseBoost);

    this.mat.set("BaseColor", [c.r, c.g, c.b, c.a]);
    this.mat.set("Roughness", Math.min(0.98, Math.max(0.04, this.roughness)));
    this.mat.set("Metalness", Math.min(1, Math.max(0, this.metalness)));
    this.mat.set("EmissiveColor", [e.r, e.g, e.b, emissiveGain]);

    const renderer = this.gameObject.getComponent(ModelRenderer);
    if (renderer?.sceneObject)
      renderer.sceneObject.attributes.set("Refract", Math.min(1, Math.max(0, this.refractFactor)));
  }
}

/**
 * Smoothly rotates a GameObject in Play Mode and exposes an Inspector @button action.
 */
@register("Radian.SpinMotion", { category: "Motion", icon: "autorenew" })
export class SpinMotion extends Component {
  @property({ group: "Rotation" })
  degreesPerSecond: Vector3 = new Vector3(0, 0, 22);

  @property({ group: "Bob", range: { min: 0, max: 12, step: 0.1 } })
  bobAmplitude = 0;

  @property({ group: "Bob", range: { min: 0.1, max: 6, step: 0.1 } })
  bobSpeed = 1.4;

  private originZ = 0;
  private elapsed = 0;

  @button("Pulse Emissive")
  pulseEmissive(): void {
    const prim = this.gameObject.getComponent(PrimitiveMesh);
    if (prim) {
      prim.triggerPulse(3.4);
      Log.info(`[Radian.SpinMotion] Pulsed ${this.gameObject.name}`);
    }
  }

  override onStart(): void {
    this.originZ = this.gameObject.localPosition.z;
    this.elapsed = 0;
  }

  override onUpdate(): void {
    const dt = Time.delta;
    this.elapsed += dt;
    const rate = this.degreesPerSecond instanceof Vector3 ? this.degreesPerSecond : Vector3.zero;
    const deltaRot = Rotation.from(rate.y * dt, rate.z * dt, rate.x * dt);
    this.gameObject.localRotation = this.gameObject.localRotation.mul(deltaRot);

    if (this.bobAmplitude > 0) {
      const p = this.gameObject.localPosition;
      this.gameObject.localPosition = new Vector3(p.x, p.y, this.originZ + Math.sin(this.elapsed * this.bobSpeed) * this.bobAmplitude);
    }
  }
}

/**
 * Orbits a light or object around a world-space point during Play Mode.
 */
@register("Radian.OrbitMotion", { category: "Motion", icon: "orbit" })
export class OrbitMotion extends Component {
  @property({ group: "Orbit" })
  center: Vector3 = new Vector3(0, 0, 18);

  @property({ group: "Orbit", range: { min: 4, max: 140, step: 1 } })
  radius = 42;

  @property({ group: "Orbit", range: { min: -4, max: 4, step: 0.05 } })
  angularSpeed = 0.75;

  @property({ group: "Orbit", range: { min: 0, max: 6.28, step: 0.05 } })
  phase = 0;

  @property({ group: "Orbit", range: { min: 0, max: 25, step: 0.5 } })
  verticalAmplitude = 6;

  private angle = 0;

  @button("Step +90° Orbit")
  stepQuarterOrbit(): void {
    this.phase = (this.phase + Math.PI * 0.5) % (Math.PI * 2);
    this.applyAngle(this.phase);
    Log.info(`[Radian.OrbitMotion] Advanced ${this.gameObject.name} orbit phase`);
  }

  override onStart(): void {
    this.angle = this.phase;
  }

  override onUpdate(): void {
    this.angle += this.angularSpeed * Time.delta;
    this.applyAngle(this.angle);
  }

  private applyAngle(a: number): void {
    const c = this.center instanceof Vector3 ? this.center : Vector3.zero;
    this.gameObject.worldPosition = new Vector3(
      c.x + Math.cos(a) * this.radius,
      c.y + Math.sin(a) * this.radius,
      c.z + Math.sin(a * 1.4) * this.verticalAmplitude,
    );
  }
}
