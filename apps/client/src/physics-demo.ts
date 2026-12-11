import {
  AmbientLight,
  Angles,
  BoxCollider,
  CameraComponent,
  Color,
  Component,
  DirectionalLight,
  GameObject,
  Input,
  ModelRenderer,
  PlaneCollider,
  ProceduralModels,
  Rigidbody,
  Rotation,
  SphereCollider,
  Tonemapping,
  TonemappingMode,
  Vector2,
  Vector3,
  register,
  type Scene,
} from "@radianengine/engine/client";
import { FreeCamera } from "./free-camera.ts";

/** Shows the physics world's body counts and step time - demo only. */
@register("Sample.PhysicsStats", { hidden: true })
class PhysicsStats extends Component {
  /** The overlay element. */
  element: HTMLElement | null = null;

  /** Refresh the overlay. */
  protected override onUpdate(): void {
    const world = this.scene?.physicsWorld;
    if (!world || !this.element)
      return;

    this.element.textContent = `${world.bodyCount} bodies  ${world.activeBodyCount} awake\nstep ${world.lastStepMs.toFixed(2)} ms  sync ${world.lastSyncMs.toFixed(2)} ms\nF: drop more  click: shove`;
  }
}

/** Drops another wave of boxes on F, and shoves whatever is under the crosshair on left click - demo only. */
@register("Sample.PhysicsSpawner", { hidden: true })
class PhysicsSpawner extends Component {
  /** Boxes per wave. */
  count = 60;

  /** Handle the demo's keys. */
  protected override onUpdate(): void {
    if (Input.pressed("Flashlight") || Input.pressed("Use"))
      dropWave(this.scene!, this.count);

    if (Input.pressed("Attack1")) {
      const camera = this.scene!.getAllComponents(CameraComponent)[0];
      if (!camera)
        return;

      const from = camera.worldPosition;
      const tr = this.scene!.trace.ray(from, from.add(camera.worldRotation.forward.mul(10000))).run();
      tr.gameObject?.getComponent(Rigidbody)?.applyImpulse(tr.direction.mul(2000 * Math.max(1, tr.gameObject.getComponent(Rigidbody)!.mass / 100)));
    }
  }
}

/** Spawn `count` tinted boxes and balls above the floor. */
function dropWave(scene: Scene, count: number): void {
  for (let i = 0; i < count; i++) {
    const go = new GameObject(true, `Body ${i}`, scene);
    const ball = i % 5 === 0;
    go.worldPosition = new Vector3((Math.random() - 0.5) * 500, (Math.random() - 0.5) * 500, 300 + i * 30);
    go.worldRotation = Rotation.from(new Angles(Math.random() * 360, Math.random() * 360, Math.random() * 360));
    const renderer = go.addComponent(ModelRenderer);
    renderer.model = ball ? ProceduralModels.sphere : ProceduralModels.cube;
    renderer.tint = Color.fromHsv(Math.random() * 360, 0.55, 0.95);
    if (ball)
      go.addComponent(SphereCollider).radius = 25;
    else
      go.addComponent(BoxCollider);

    go.addComponent(Rigidbody);
  }
}

/**
 * The engine's physics sample (`?physics`): a floor, a wall of static boxes and waves of falling boxes and balls
 * simulated by Box3D, with a fly camera and an overlay of the world's step time.
 */
export async function buildPhysicsDemo(scene: Scene, ui: HTMLElement): Promise<void> {
  const cameraObject = new GameObject(true, "Camera", scene);
  cameraObject.worldPosition = new Vector3(-1100, 700, 600);
  const camera = cameraObject.addComponent(CameraComponent);
  camera.fieldOfView = 80;
  camera.zNear = 4;
  camera.backgroundColor = new Color(0.08, 0.09, 0.12, 1);
  const tonemapping = cameraObject.addComponent(Tonemapping);
  tonemapping.mode = TonemappingMode.ACES;
  tonemapping.autoExposureEnabled = false;
  cameraObject.addComponent(FreeCamera).lookAt(new Vector3(0, 0, 100));
  cameraObject.addComponent(PhysicsSpawner);

  const sun = new GameObject(true, "Sun", scene);
  sun.worldRotation = Rotation.from(new Angles(50, 130, 0));
  sun.addComponent(DirectionalLight).lightColor = new Color(1.6, 1.5, 1.3, 1);
  new GameObject(true, "Ambient", scene).addComponent(AmbientLight).color = new Color(0.12, 0.13, 0.16, 1);

  const floor = new GameObject(true, "Floor", scene);
  floor.worldScale = new Vector3(100, 100, 1);
  floor.tags.add("world");
  const floorRenderer = floor.addComponent(ModelRenderer);
  floorRenderer.model = ProceduralModels.plane;
  floorRenderer.tint = new Color(0.35, 0.37, 0.4, 1);
  floor.addComponent(PlaneCollider).scale = new Vector2(100, 100);

  for (let i = 0; i < 8; i++) {
    const post = new GameObject(true, `Post ${i}`, scene);
    post.worldPosition = new Vector3(400, (i - 3.5) * 120, 50);
    post.worldScale = new Vector3(1, 1, 2);
    const renderer = post.addComponent(ModelRenderer);
    renderer.model = ProceduralModels.cube;
    renderer.tint = new Color(0.8, 0.3, 0.2, 1);
    post.addComponent(BoxCollider).static = true;
  }

  dropWave(scene, 150);

  const overlay = document.createElement("div");
  overlay.className = "debug-help";
  overlay.style.whiteSpace = "pre";
  overlay.style.top = "8px";
  overlay.style.right = "8px";
  overlay.style.bottom = "auto";
  overlay.style.left = "auto";
  ui.append(overlay);
  cameraObject.addComponent(PhysicsStats).element = overlay;
}
