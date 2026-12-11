import {
  AmbientLight,
  CameraComponent,
  Color,
  DirectionalLight,
  ModelRenderer,
  Panel,
  PrefabFile,
  RealTime,
  RenderTexture,
  Rotation,
  Scene,
  Time,
  UISystem,
  Vector3,
  type BBox,
} from "@radianengine/engine/client";

/** Thumbnail size: the hangar card banner's 2:1 aspect (Vast's `ThumbnailWidth` and `ThumbnailHeight`). */
const WIDTH = 512;

/** Thumbnail height. */
const HEIGHT = 256;

/** Horizontal field of view, degrees (Vast's preview FOV). */
const FIELD_OF_VIEW = 40;

/** Orbit for the shot: front-right quarter, slightly above (Vast's `CameraPitch` and `CameraYaw`). */
const ORBIT = Rotation.from(11, 203, 0);

/** Frames to keep re-rendering after the hull first shows, so late textures land in the shot. */
const SETTLE_FRAMES = 30;

/** Frames to wait for the hull before giving up. */
const GIVE_UP_FRAMES = 600;

/** One thumbnail being rendered. */
interface Job {
  /** The texture it renders into. */
  readonly texture: RenderTexture;
  /** The throwaway scene. */
  readonly scene: Scene;
  /** The shot's camera. */
  readonly camera: CameraComponent;
  /** Frames rendered with the hull visible. */
  settled: number;
  /** Frames rendered in all. */
  frames: number;
  /** Whether the camera was framed on the loaded hull. */
  framed: boolean;
}

/** Finished thumbnails by prefab (null when the hull could not be rendered). */
const cache = new Map<string, RenderTexture | null>();

/** Thumbnails being rendered, by prefab. */
const jobs = new Map<string, Job>();

/** Stops the per-frame render pass once no job is left. */
let stopPass: (() => void) | null = null;

/**
 * Gallery stand-in for Vast's `ShipThumbnails` (Code/ui/ShipThumbnails.cs): each hull renders once into a
 * {@link RenderTexture} from a throwaway scene with a transparent clear and is cached; the texture is a UI image
 * source, so a panel shows it with `style.backgroundImage`. The browser loads meshes and textures asynchronously, so
 * the job re-renders each frame until the hull shows ({@link RenderTexture.getPixels} finds opaque pixels) and a
 * few frames more, instead of the engine's single synchronous shot.
 */
export const ShipThumbnails = {
  /** The finished thumbnail for a hull prefab, starting its render on first request; null until it is ready. */
  for(prefab: string): RenderTexture | null {
    const done = cache.get(prefab);
    if (done !== undefined)
      return done;

    if (!jobs.has(prefab))
      void start(prefab);

    return null;
  },
};

/** Build the job's scene and queue it. */
async function start(prefab: string): Promise<void> {
  const scene = new Scene({ activate: false });
  const cameraObject = scene.createObject(true, "Thumbnail Camera");
  const camera = cameraObject.addComponent(CameraComponent);
  camera.fieldOfView = FIELD_OF_VIEW;
  camera.zNear = 1;
  camera.backgroundColor = Color.transparent;
  cameraObject.addComponent(AmbientLight).color = new Color(0.2, 0.22, 0.28);
  const key = scene.createObject(true, "Key Light").addComponent(DirectionalLight);
  key.worldRotation = Rotation.lookAt(new Vector3(-0.55, -0.35, -0.75).normal);
  key.lightColor = Color.white.mul(2.8);
  const rim = scene.createObject(true, "Rim Light").addComponent(DirectionalLight);
  rim.worldRotation = Rotation.lookAt(new Vector3(0.35, 0.75, -0.55).normal);
  rim.lightColor = new Color(0.75, 0.85, 1).mul(3.2);

  const job: Job = { texture: RenderTexture.create(`ship-thumb-${prefab}`, WIDTH, HEIGHT), scene, camera, settled: 0, frames: 0, framed: false };
  jobs.set(prefab, job);

  const file = await PrefabFile.load(prefab).ready;
  if (!file.isLoaded) {
    finish(prefab, job, false);
    return;
  }

  file.instantiate({ parent: scene, position: Vector3.zero });
  stopPass ??= UISystem.afterTick(renderJobs);
}

/** Render every job once; finish the ones that settled or gave up. */
function renderJobs(): void {
  for (const [prefab, job] of jobs) {
    tick(job.scene);
    if (!job.framed && !frame(job))
      continue;

    job.frames++;
    if (!job.texture.render(job.scene, job.camera))
      continue;

    if (job.settled > 0 || hasContent(job.texture))
      job.settled++;

    if (job.settled >= SETTLE_FRAMES)
      finish(prefab, job, true);
    else if (job.frames >= GIVE_UP_FRAMES)
      finish(prefab, job, false);
  }

  if (jobs.size === 0 && stopPass) {
    stopPass();
    stopPass = null;
  }
}

/** Tick a job's scene (components start and load) without leaving its clock in the game's globals. */
function tick(scene: Scene): void {
  const now = Time.now;
  const delta = Time.delta;
  const fixedDelta = Time.fixedDelta;
  scene.tick(RealTime.delta);
  Time.now = now;
  Time.delta = delta;
  Time.fixedDelta = fixedDelta;
}

/** Aim the camera at the hull once its models have loaded (Vast's seed fit against the frame's short axis). */
function frame(job: Job): boolean {
  let bounds: BBox | null = null;
  for (const renderer of job.scene.getAllComponents(ModelRenderer, false)) {
    if (!renderer.model?.isLoaded)
      return false;

    bounds = bounds ? bounds.addBBox(renderer.bounds) : renderer.bounds;
  }

  if (!bounds)
    return false;

  const tanHalfHeight = Math.tan((FIELD_OF_VIEW * Math.PI) / 360) * (HEIGHT / WIDTH);
  const radius = Math.max(bounds.size.length * 0.5, 1);
  const distance = (radius / Math.sin(Math.atan(tanHalfHeight))) * 0.55;
  job.camera.worldRotation = ORBIT;
  job.camera.worldPosition = bounds.center.sub(ORBIT.forward.mul(distance));
  job.camera.zFar = distance * 7;
  job.framed = true;
  return true;
}

/** Whether any pixel of the shot is opaque (the clear is transparent). */
function hasContent(texture: RenderTexture): boolean {
  const pixels = texture.getPixels();
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] > 200)
      return true;
  }

  return false;
}

/** Cache the result and drop the scene. */
function finish(prefab: string, job: Job, rendered: boolean): void {
  jobs.delete(prefab);
  cache.set(prefab, rendered ? job.texture : null);
  job.scene.destroyImmediate();
}

/**
 * A panel wearing a hull's cached thumbnail as its background (Vast's `ShipThumbnail`); transparent until the
 * thumbnail is ready.
 */
export class ShipThumbnailDemo extends Panel {
  /** Element name. */
  static readonly elementTag: string = "shipthumbnail";

  /** Hull prefab to show. */
  hullPrefab = "prefabs/ships/navigator.prefab";

  /** Whether the background was set. */
  private applied = false;

  /** Apply the thumbnail once it exists. */
  override tick(): void {
    super.tick();
    if (this.applied)
      return;

    const texture = ShipThumbnails.for(this.hullPrefab);
    if (texture) {
      this.style.backgroundImage = texture;
      this.applied = true;
    }
  }
}
