import {
  AmbientLight,
  Angles,
  Bloom,
  CameraComponent,
  Color,
  Component,
  DirectionalLight,
  GameObject,
  Gizmo,
  Log,
  Material,
  ModelRenderer,
  PointLight,
  PrefabFile,
  ProceduralModels,
  Rotation,
  SkyBox2D,
  Time,
  Tonemapping,
  TonemappingMode,
  Transform,
  Vector3,
  register,
  type Scene,
} from "@radianengine/engine/client";
import { FreeCamera } from "./free-camera.ts";

/** Spins its GameObject around Z - demo only. */
@register("Sample.DemoSpinner", { hidden: true })
class DemoSpinner extends Component {
  degreesPerSecond = 20;

  protected override onUpdate(): void {
    this.localRotation = this.localRotation.mul(Rotation.fromYaw(this.degreesPerSecond * Time.delta));
  }
}

/** Draws world axes at the origin (X red = forward, Y green = left, Z blue = up) - demo only. */
@register("Sample.DemoAxes", { hidden: true })
class DemoAxes extends Component {
  protected override onUpdate(): void {
    Gizmo.draw.axes(Transform.identity, 400);
    Gizmo.draw.color = new Color(1, 1, 1, 0.15);
    for (let i = -10; i <= 10; i++) {
      Gizmo.draw.line(new Vector3(i * 200, -2000, -200), new Vector3(i * 200, 2000, -200));
      Gizmo.draw.line(new Vector3(-2000, i * 200, -200), new Vector3(2000, i * 200, -200));
    }
  }
}

/** Orbits a point light around the origin - demo only. */
@register("Sample.DemoOrbit", { hidden: true })
class DemoOrbit extends Component {
  radius = 500;

  protected override onUpdate(): void {
    const t = Time.now * 0.6;
    this.worldPosition = new Vector3(Math.cos(t) * this.radius, Math.sin(t) * this.radius, 150);
    Gizmo.draw.color = Color.orange;
    Gizmo.draw.lineSphere(this.worldPosition, 12, 12);
  }
}

/** Options for {@link buildDemoScene}. */
export interface DemoOptions {
  /** Prefab to spawn at the origin (`?prefab=prefabs/ships/mule.prefab`), if it exists. */
  prefab?: string | null;
}

/**
 * The engine's renderer sample (`?offline`): a self-contained, project-agnostic scene that needs no
 * imported assets - procedural boxes and spheres, a sun, an orbiting point light and a fly camera. Uses
 * the project's `materials/skybox.mat` when it has one, and spawns `options.prefab` at the origin.
 */
export async function buildDemoScene(scene: Scene, options: DemoOptions = {}): Promise<FreeCamera> {
  const cameraObject = new GameObject(true, "Camera", scene);
  cameraObject.worldPosition = new Vector3(-900, 500, 450);
  const camera = cameraObject.addComponent(CameraComponent);
  camera.fieldOfView = 80;
  camera.zNear = 4;
  camera.backgroundColor = new Color(0.02, 0.025, 0.04, 1);
  const tonemapping = cameraObject.addComponent(Tonemapping);
  tonemapping.mode = TonemappingMode.ACES;
  tonemapping.autoExposureEnabled = false;
  const bloom = cameraObject.addComponent(Bloom);
  bloom.threshold = 1.2;
  bloom.strength = 0.35;
  const fly = cameraObject.addComponent(FreeCamera);
  fly.lookAt(Vector3.zero);

  const sun = new GameObject(true, "Sun", scene);
  sun.worldRotation = Rotation.from(new Angles(45, 135, 0));
  sun.addComponent(DirectionalLight).lightColor = new Color(1.6, 1.5, 1.3, 1);

  new GameObject(true, "Ambient", scene).addComponent(AmbientLight).color = new Color(0.05, 0.06, 0.08, 1);
  new GameObject(true, "Axes", scene).addComponent(DemoAxes);

  const lightObject = new GameObject(true, "Orbit Light", scene);
  const light = lightObject.addComponent(PointLight);
  light.lightColor = new Color(6, 3, 1, 1);
  light.radius = 900;
  lightObject.addComponent(DemoOrbit);

  const skyMaterial = await Material.load("materials/skybox.mat").ready;
  if (skyMaterial.isLoaded) {
    const sky = new GameObject(true, "Sky", scene).addComponent(SkyBox2D);
    sky.skyMaterial = skyMaterial;
  }

  // A ring of procedural primitives with varied tints.
  const ring = new GameObject(true, "Primitives", scene);
  ring.addComponent(DemoSpinner).degreesPerSecond = 6;
  for (let i = 0; i < 12; i++) {
    const angle = (i / 12) * Math.PI * 2;
    const go = new GameObject(true, `Primitive ${i}`, ring);
    go.localPosition = new Vector3(Math.cos(angle) * 700, Math.sin(angle) * 700, 0);
    go.localScale = Vector3.all(1 + (i % 3) * 0.5);
    const renderer = go.addComponent(ModelRenderer);
    renderer.model = i % 2 === 0 ? ProceduralModels.cube : ProceduralModels.sphere;
    renderer.tint = Color.fromHsv((i / 12) * 360, 0.6, 0.9);
    go.addComponent(DemoSpinner).degreesPerSecond = 30 + i * 5;
  }

  const planet = new GameObject(true, "Planet", scene);
  planet.worldPosition = new Vector3(6000, -3000, 800);
  planet.worldScale = Vector3.all(80);
  const planetRenderer = planet.addComponent(ModelRenderer);
  planetRenderer.model = ProceduralModels.sphere;
  planetRenderer.tint = new Color(0.35, 0.5, 0.8, 1);

  // Forward marker: a long thin box along +X, so model orientation can be compared against it.
  const marker = new GameObject(true, "+X Marker", scene);
  marker.worldPosition = new Vector3(250, 0, -150);
  marker.worldScale = new Vector3(6, 0.3, 0.3);
  const markerRenderer = marker.addComponent(ModelRenderer);
  markerRenderer.model = ProceduralModels.cube;
  markerRenderer.tint = new Color(1, 0.2, 0.2, 1);

  if (options.prefab)
    await spawnShowcasePrefab(scene, options.prefab, fly);

  return fly;
}

/** Spawn a prefab at the origin and frame the camera on it once its model has loaded. */
async function spawnShowcasePrefab(scene: Scene, path: string, camera: FreeCamera): Promise<void> {
  const prefab = await PrefabFile.load(path).ready;
  if (!prefab.isLoaded) {
    Log.info(`Demo prefab ${path} not found - showing procedural scene only`);
    return;
  }

  const go = prefab.instantiate({ parent: scene, position: Vector3.zero });
  if (!go)
    return;

  const renderers = go.getComponentsInChildren(ModelRenderer, true);
  await Promise.all(renderers.map((r) => r.model?.ready));

  let radius = 200;
  for (const r of renderers)
    if (r.model?.isLoaded)
      radius = Math.max(radius, r.model.bounds.extents.length * r.worldScale.x);

  camera.worldPosition = new Vector3(-radius * 1.6, radius * 1.2, radius * 0.7);
  camera.lookAt(Vector3.zero);
  Log.info(`Spawned ${path} (${renderers.length} model renderers, radius ${radius.toFixed(0)})`);
}
