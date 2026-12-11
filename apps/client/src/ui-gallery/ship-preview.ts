import {
  AmbientLight,
  CameraComponent,
  Color,
  DirectionalLight,
  Material,
  Mouse,
  PrefabFile,
  RealTime,
  Rotation,
  ScenePanel,
  SkyBox2D,
  Tonemapping,
  TonemappingMode,
  Vector3,
  type GameObject,
  type MousePanelEvent,
} from "@radianengine/engine/client";

/**
 * A ScenePanel showing a turning ship hull in its own scene (gallery-only, in the spirit of Vast's ShipPreview):
 * a camera, key and fill lights and the hull prefab, rendered into the panel each frame. Drag to turn it. The camera
 * clears to transparent like Vast's previews, so the card behind shows through; {@link useSky} gives it a sky
 * instead (Vast's preview nebula).
 */
export class ShipPreviewDemo extends ScenePanel {
  /** Element name. */
  static override readonly elementTag: string = "shippreviewdemo";

  /** Hull prefab to show. */
  hullPrefab = "prefabs/ships/mule.prefab";

  /** Degrees per second of idle spin. */
  spinSpeed = 12;

  /** Current yaw of the model. */
  private yaw = 35;

  /** The spawned hull. */
  private hull: GameObject | null = null;

  /** The camera, placed each tick. */
  private readonly camera: CameraComponent;

  /** Build the preview scene. */
  constructor() {
    super();
    const scene = this.renderScene!;

    const cameraObject = scene.createObject(true, "Preview Camera");
    this.camera = cameraObject.addComponent(CameraComponent);
    this.camera.fieldOfView = 40;
    this.camera.zNear = 1;
    this.camera.zFar = 20000;
    this.camera.backgroundColor = Color.transparent;
    cameraObject.addComponent(Tonemapping).mode = TonemappingMode.HableFilmic;

    const ambient = cameraObject.addComponent(AmbientLight);
    ambient.color = new Color(0.22, 0.24, 0.3);

    const key = scene.createObject(true, "Key Light").addComponent(DirectionalLight);
    key.worldRotation = Rotation.lookAt(new Vector3(-0.5, -0.4, -0.6).normal);
    const fill = scene.createObject(true, "Fill Light").addComponent(DirectionalLight);
    fill.worldRotation = Rotation.lookAt(new Vector3(0.6, 0.4, 0.5).normal);
    fill.lightColor = new Color(0.35, 0.4, 0.5);

    void this.spawnHull();
  }

  /** The sky material shown, once {@link useSky} was called. */
  private skyPath: string | null = null;

  /** Draw `material` (a sky material path) behind the hull instead of the transparent clear; once. */
  async useSky(material: string): Promise<void> {
    if (this.skyPath !== null)
      return;

    this.skyPath = material;
    const sky = await Material.load(material).ready;
    const scene = this.renderScene;
    if (sky.isLoaded && scene && this.isValid)
      scene.createObject(true, "Sky").addComponent(SkyBox2D).skyMaterial = sky;
  }

  /** Load and place the hull. */
  private async spawnHull(): Promise<void> {
    const prefab = await PrefabFile.load(this.hullPrefab).ready;
    const scene = this.renderScene;
    if (!prefab.isLoaded || !scene || !this.isValid)
      return;

    this.hull = prefab.instantiate({ parent: scene, position: Vector3.zero });
  }

  /** Spin the hull and orbit the camera, then let ScenePanel tick and render. */
  override tick(): void {
    if (!this.hasActive)
      this.yaw += this.spinSpeed * RealTime.delta;

    if (this.hull)
      this.hull.worldRotation = Rotation.fromYaw(this.yaw);

    const view = Rotation.from(16, 215, 0);
    this.camera.worldRotation = view;
    this.camera.worldPosition = view.forward.mul(-420);
    super.tick();
  }

  /** Dragging turns the hull (the press captures the mouse, like Vast's previews). */
  protected override onMouseMove(event: MousePanelEvent): void {
    super.onMouseMove(event);
    if (this.hasActive)
      this.yaw += Mouse.delta.x * 0.45;
  }
}
