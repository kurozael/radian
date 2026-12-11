/** @jsxImportSource @radianengine/engine */
import {
  AmbientLight,
  Bloom,
  CameraComponent,
  Checkbox,
  Color,
  DirectionalLight,
  DropDown,
  GameObject,
  Language,
  Log,
  Material,
  PanelComponent,
  PrefabFile,
  ResourceLibrary,
  Rotation,
  ScreenPanel,
  SkyBox2D,
  SliderControl,
  TextEntry,
  Tonemapping,
  TonemappingMode,
  Vector2,
  Vector3,
  WorldPanel,
  hashCombine,
  register,
  type Child,
  type Panel,
  type PanelEvent,
  type Scene,
} from "@radianengine/engine/client";
import { HUD } from "./vast/hud.tsx";
import { NotificationHud, NotificationKind, Notifications } from "./vast/notification-hud.tsx";
import { SettingSlider } from "./vast/setting-slider.tsx";
import { GRID_PANEL_PIXELS, TacticalGrid } from "./vast/tactical-grid.tsx";
import { ShipPreviewDemo } from "./ship-preview.ts";
import { ShipThumbnailDemo } from "./ship-thumbnail.ts";
import "./gallery.scss";

/** The gallery's own phrases (dev page text), resolved through the same `#token` path as game text. */
const PHRASES: Readonly<Record<string, string>> = {
  "gallery.title": "UI Runtime",
  "gallery.subtitle": "Engine controls and Vast ports",
  "gallery.slider": "Setting Slider",
  "gallery.toasts": "Toasts",
  "gallery.info": "Info",
  "gallery.success": "Success",
  "gallery.warning": "Warning",
  "gallery.news": "News",
  "gallery.toast_tooltip": "Pushes a toast into the ported Notification HUD",
  "gallery.callsign": "Callsign",
  "gallery.callsign_placeholder": "Type and press Enter",
  "gallery.controls": "Controls",
  "gallery.check": "Check Box",
  "gallery.engine": "Engine Slider",
  "gallery.choice": "Drop Down",
  "gallery.choice_mule": "Mule",
  "gallery.choice_navigator": "Navigator",
  "gallery.choice_dreadnought": "Dreadnought",
  "gallery.preview": "Scene Panel",
  "gallery.preview_hint": "A ScenePanel rendering its own scene with a transparent clear; drag to turn the hull",
  "gallery.thumbnails": "Thumbnails",
  "gallery.snapshot": "Snapshot",
  "gallery.snapshot_tooltip": "Copies the Scene Panel's frame into a RenderTexture shown as a background image",
  "gallery.toast_info": "Docking request queued with Haven Trade Hub",
  "gallery.toast_success": "Refined 120 Tholite into Ferrite Plate",
  "gallery.toast_warning": "Shield capacitor below 25%",
  "gallery.toast_news": "A convoy was ambushed near CRU-3",
  "gallery.submitted": "Submitted: {Text}",
};

/**
 * The gallery's screen UI (not a Vast panel): the ported Notification HUD and a card with engine controls, the
 * ported SettingSlider and a ScenePanel. State lives here so the card rebuilds through its hash.
 */
@register("Gallery.UiGallery", { hidden: true })
class UiGallery extends PanelComponent {
  /** Slider value. */
  volume = 0.6;

  /** Last submitted callsign. */
  submitted = "";

  /** Check box state. */
  checked = true;

  /** The ScenePanel, for snapshots. */
  private preview: ShipPreviewDemo | null = null;

  /** The panel showing the last snapshot. */
  private snapshotSlot: Panel | null = null;

  /** Copy the preview's current frame into the snapshot slot's background (ScenePanel.snapshot). */
  private snapshot(): void {
    const texture = this.preview?.snapshot();
    if (texture && this.snapshotSlot)
      this.snapshotSlot.style.backgroundImage = texture;
  }

  /** Push a toast of `kind`. */
  private toast(kind: NotificationKind): void {
    const message = ["gallery.toast_info", "gallery.toast_success", "gallery.toast_warning", "gallery.toast_news"][kind];
    const glyph = ["info", "check_circle", "warning", "satellite_alt"][kind];
    Notifications.push(Language.getPhrase(message), kind, glyph);
  }

  /** Markup. */
  protected override render(): Child {
    return (
      <root>
        <NotificationHud />
        <div class="gallery-card">
          <div class="gc-head">
            <label class="title">#gallery.title</label>
            <label class="gc-sub">#gallery.subtitle</label>
          </div>
          <div class="gc-body">
            <div class="gc-row">
              <label class="gc-key">#gallery.slider</label>
              <SettingSlider min={0} max={1} step={0.05} value={this.volume} onValueChanged={(v: number) => (this.volume = v)} />
              <label class="gc-value">{`${Math.round(this.volume * 100)}%`}</label>
            </div>
            <div class="gc-row">
              <label class="gc-key">#gallery.toasts</label>
              <button class="gc-button" tooltip={Language.getPhrase("gallery.toast_tooltip")} onclick={() => this.toast(NotificationKind.Info)}>
                <i>info</i>
                <span>#gallery.info</span>
              </button>
              <button class="gc-button" onclick={() => this.toast(NotificationKind.Success)}>#gallery.success</button>
              <button class="gc-button" onclick={() => this.toast(NotificationKind.Warning)}>#gallery.warning</button>
              <button class="gc-button" onclick={() => this.toast(NotificationKind.News)}>#gallery.news</button>
            </div>
            <div class="gc-row">
              <label class="gc-key">#gallery.callsign</label>
              <TextEntry class="gc-input" placeholder={Language.getPhrase("gallery.callsign_placeholder")} maxLength={24} onsubmit={(e: PanelEvent) => (this.submitted = String(e.value ?? ""))} />
            </div>
            {this.submitted !== "" && <label class="gc-echo">{Language.getPhrase("gallery.submitted", { Text: this.submitted })}</label>}
            <div class="gc-row">
              <label class="gc-key">#gallery.controls</label>
              <Checkbox class="gc-check" checked={this.checked} labelText={Language.getPhrase("gallery.check")} onValueChanged={(v: boolean) => (this.checked = v)} />
              <img class="gc-icon" src="ui/items/aegis_barrier.png" tooltip="Aegis Barrier" />
              <i class="gc-glyph">rocket_launch</i>
            </div>
            <div class="gc-row">
              <label class="gc-key">#gallery.engine</label>
              <SliderControl min={0} max={100} step={5} value={40} />
            </div>
            <div class="gc-row">
              <label class="gc-key">#gallery.choice</label>
              <DropDown class="gc-select" options={HULL_CHOICES} value={HULL_CHOICES[0].value} />
            </div>
            <label class="gc-key">#gallery.preview</label>
            <ShipPreviewDemo class="gc-preview" ref={(p: ShipPreviewDemo | null) => (this.preview = p)} />
            <div class="gc-row">
              <label class="gc-key">#gallery.thumbnails</label>
              <ShipThumbnailDemo class="gc-thumb" />
              <div class="gc-thumb gc-snapshot" ref={(p: Panel | null) => (this.snapshotSlot = p)} />
              <button class="gc-button" tooltip={Language.getPhrase("gallery.snapshot_tooltip")} onclick={() => this.snapshot()}>#gallery.snapshot</button>
            </div>
            <label class="gc-hint">#gallery.preview_hint</label>
          </div>
        </div>
      </root>
    );
  }

  /** Rebuild when the card's state changes. */
  protected override buildHash(): unknown {
    return hashCombine(this.volume, this.submitted, this.checked);
  }
}

/** Choices for the gallery's drop-down. */
const HULL_CHOICES = [
  { title: "#gallery.choice_mule", value: "prefabs/ships/mule.prefab", icon: "local_shipping" },
  { title: "#gallery.choice_navigator", value: "prefabs/ships/navigator.prefab", icon: "explore" },
  { title: "#gallery.choice_dreadnought", value: "prefabs/ships/dreadnought.prefab", icon: "shield" },
];

/** Asteroid prefabs scattered around the grid, like the reference capture's field. */
const ASTEROIDS: ReadonlyArray<[string, Vector3, number]> = [
  ["prefabs/asteroids/tholiteasteroid.prefab", new Vector3(2600, 1700, 500), 3],
  ["prefabs/asteroids/ferriteasteroid.prefab", new Vector3(3200, -900, 200), 2.5],
  ["prefabs/asteroids/cupriteasteroid.prefab", new Vector3(-1500, 2600, -300), 3.5],
  ["prefabs/asteroids/pyriteasteroid.prefab", new Vector3(-900, -2600, -200), 3],
  ["prefabs/asteroids/drossiteasteroid.prefab", new Vector3(5200, 900, 900), 4],
];

/** Load the asset manifest (for localization and UI sounds) and the English phrases, plus the gallery's own. */
async function loadLanguage(): Promise<void> {
  try {
    const manifest = await ResourceLibrary.readJson<{ assets?: Array<{ path?: string }> }>("manifest.json");
    ResourceLibrary.manifest = (manifest.assets ?? []).map((a) => a.path ?? "").filter((p) => p !== "");
  } catch (error) {
    Log.warning("UI gallery: no asset manifest", error);
  }

  await Language.load("en");
  Language.addPhrases("en", PHRASES);
}

/** Camera, sky, lights and asteroids framed like `reference captures`. */
async function buildWorld(scene: Scene): Promise<void> {
  const cameraObject = new GameObject(true, "Camera", scene);
  const view = Rotation.from(20, 0, 0);
  cameraObject.worldRotation = view;
  cameraObject.worldPosition = view.forward.mul(-5600);
  const camera = cameraObject.addComponent(CameraComponent);
  camera.fieldOfView = 90;
  camera.zNear = 10;
  camera.zFar = 200000;
  camera.backgroundColor = new Color(0.015, 0.016, 0.022, 1);
  cameraObject.addComponent(Tonemapping).mode = TonemappingMode.HableFilmic;
  cameraObject.addComponent(Bloom);

  const sun = new GameObject(true, "Sun", scene).addComponent(DirectionalLight);
  sun.worldRotation = Rotation.lookAt(new Vector3(-0.6, 0.5, -0.4).normal);
  new GameObject(true, "Ambient", scene).addComponent(AmbientLight).color = new Color(0.05, 0.05, 0.06);

  const sky = await Material.load("skybox.mat").ready;
  if (sky.isLoaded)
    new GameObject(true, "Sky", scene).addComponent(SkyBox2D).skyMaterial = sky;

  for (const [path, position, scale] of ASTEROIDS) {
    const prefab = await PrefabFile.load(path).ready;
    if (prefab.isLoaded)
      prefab.instantiate({ parent: scene, position, rotation: Rotation.from(position.x % 90, position.y % 180, 0), scale: Vector3.all(scale) });
  }

  // The tactical grid: a WorldPanel at the ship (the origin) with Vast's panel size.
  const grid = new GameObject(true, "Tactical Grid", scene);
  const world = grid.addComponent(WorldPanel);
  world.panelSize = new Vector2(GRID_PANEL_PIXELS, GRID_PANEL_PIXELS);
  grid.addComponent(TacticalGrid);
}

/** The client's debug overlays would cover the panels being compared; `?stats` keeps them. */
function hideDebugOverlays(params: URLSearchParams): void {
  if (params.has("stats"))
    return;

  const style = document.createElement("style");
  style.textContent = ".debug-stats, .debug-help { display: none; }";
  document.head.appendChild(style);
}

/**
 * `?ui`: the UI runtime gallery. A 3D view framed like the engine asteroid field capture with the ported Tactical
 * Grid on a WorldPanel, the ported HUD readouts and Notification HUD on a ScreenPanel, and a card of engine controls
 * with the ported SettingSlider and a ScenePanel. `?ui=cases` builds the engine capture scene instead (cases.tsx);
 * `?ui=generated` shows the porting tool's generated Razor panels beside these hand ports (compare.tsx).
 */
export async function buildUiGallery(scene: Scene, _ui: HTMLElement, params: URLSearchParams): Promise<void> {
  await loadLanguage();
  hideDebugOverlays(params);
  if (params.get("ui") === "cases") {
    const { buildUiCases } = await import("./cases.tsx");
    await buildUiCases(scene, params);
    return;
  }

  if (params.get("ui") === "generated") {
    const { buildUiCompare } = await import("./compare.tsx");
    await buildUiCompare(scene, params);
    return;
  }

  await buildWorld(scene);

  // Each PanelComponent root fills its ScreenPanel (as in the engine, two would sit side by side in one root's row).
  const hud = new GameObject(true, "HUD", scene);
  hud.addComponent(ScreenPanel);
  hud.addComponent(HUD);

  const gallery = new GameObject(true, "Gallery", scene);
  gallery.addComponent(ScreenPanel).zIndex = 101;
  gallery.addComponent(UiGallery);

  Notifications.push(Language.getPhrase("gallery.toast_success"), NotificationKind.Success, "check_circle");
}
