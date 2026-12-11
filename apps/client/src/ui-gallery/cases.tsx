/** @jsxImportSource @radianengine/engine */
import {
  CameraComponent,
  Color,
  GameObject,
  Language,
  Material,
  PanelComponent,
  Rotation,
  ScreenPanel,
  SkyBox2D,
  Transform,
  Vector2,
  Vector3,
  WorldPanel,
  register,
  type Child,
  type Scene,
} from "@radianengine/engine/client";
import { ConfirmWindow } from "./vast/confirm-window.tsx";
import { NotificationHud, NotificationKind, Notifications } from "./vast/notification-hud.tsx";
import { PlacementGrid } from "./vast/placement-grid.tsx";
import { SettingSlider } from "./vast/setting-slider.tsx";
import { ShipPreviewDemo } from "./ship-preview.ts";
import "./cases.scss";

/** The comparison page's phrases: the engine capture script's fixture text. */
const PHRASES: Readonly<Record<string, string>> = {
  "cases.e1": "Label with nowrap and ellipsis, no overflow",
  "cases.e2": "Label with nowrap, ellipsis and overflow hidden",
  "cases.e3": "Label inheriting ellipsis from its parent panel",
  "cases.e4": "Wrapping label with ellipsis and no nowrap at all here",
  "cases.news": "The Undertow stirs - the Hollow will run hungry in 15 minutes.",
  "cases.success": "Refined 120 Tholite into Ferrite Plate",
  "cases.warning": "Shield capacitor below 25%",
  "cases.confirm_title": "Discard Item",
  "cases.confirm_message": "This will destroy the Aegis Barrier. Are you sure?",
  "cases.confirm": "Discard",
};

/** The world origin of the capture scene (above the game's play space). */
const ORIGIN = new Vector3(0, 0, 30000);

/** The placement grid's scale in the capture script (TacticalGrid's recipe on a 4000 pixel panel). */
const GRID_SCALE = (40 * 100 * 2) / 0.92 / (4000 * 0.05);

/**
 * the engine capture scene's screen panel (see docs/ui-runtime.md, "Captures"): ellipsis labels, the ported
 * SettingSlider and a ScenePanel ship preview in a card, the Notification HUD and, with `&probe`, the containing
 * block probe, an `:intro` box and the ported ConfirmWindow.
 */
@register("Gallery.UiCases", { hidden: true })
class UiCases extends PanelComponent {
  /** Show the probe, intro box and dialog (the 1280 by 720 capture). */
  probe = false;

  /** Markup. */
  protected override render(): Child {
    return (
      <root>
        <div class="cases">
          <label class="case e1">#cases.e1</label>
          <label class="case e2">#cases.e2</label>
          <div class="case e3">
            <label class="case">#cases.e3</label>
          </div>
          <label class="case e4">#cases.e4</label>
          <SettingSlider min={0} max={1} step={0.05} value={0.6} />
          <ShipPreviewDemo class="preview" ref={(p: ShipPreviewDemo | null) => p && void p.useSky("skybox.mat")} />
        </div>
        {this.probe && (
          <div class="probe">
            <div class="static-box">
              <div class="abs-in-static" />
            </div>
            <div class="rel-box">
              <div class="abs-in-rel" />
            </div>
            <div class="static-offset" />
            <div class="row">
              <div class="wide" />
              <div class="fixed" />
            </div>
            <div class="centred">
              <div class="no-insets" />
            </div>
          </div>
        )}
        {this.probe && <div class="introbox intro-at" />}
        <NotificationHud />
        {this.probe && <ConfirmWindow />}
      </root>
    );
  }

  /** Static after the first build. */
  protected override buildHash(): unknown {
    return this.probe;
  }
}

/** Screen-space rects of the compared panels, in design pixels (engine `ui_panel_dump` order). */
function dumpRects(): Array<{ panel: string; x: number; y: number; w: number; h: number }> {
  const root = document.querySelector<HTMLElement>(".vast-ui-root:not(.vast-world-panel)");
  const scale = root ? root.getBoundingClientRect().height / root.offsetHeight : 1;
  const selectors = [".cases", ".case", "settingslider", ".preview", ".probe", ".probe *", "notificationhud .toast", "confirmwindow", "confirmwindow .window", "confirmwindow button"];
  const out: Array<{ panel: string; x: number; y: number; w: number; h: number }> = [];
  for (const element of document.querySelectorAll<HTMLElement>(selectors.join(", "))) {
    const r = element.getBoundingClientRect();
    out.push({ panel: `${element.tagName.toLowerCase()}.${element.className.replace(/ /g, ".")}`, x: Math.round(r.left / scale), y: Math.round(r.top / scale), w: Math.round(r.width / scale), h: Math.round(r.height / scale) });
  }

  return out;
}

/**
 * `?ui=cases`: the scene the engine captures were taken from (camera, PlacementGrid world panel, the cases card,
 * toasts; `&probe` adds the probe and dialog), so the two can be compared shot for shot. `window.uiCasesDump()`
 * returns the compared panels' rects.
 */
export async function buildUiCases(scene: Scene, params: URLSearchParams): Promise<void> {
  Language.addPhrases("en", PHRASES);

  const cameraObject = new GameObject(true, "UI Test Camera", scene);
  const view = Rotation.from(20, 0, 0);
  cameraObject.worldRotation = view;
  cameraObject.worldPosition = ORIGIN.add(view.forward.mul(-5600));
  const camera = cameraObject.addComponent(CameraComponent);
  camera.fieldOfView = 90;
  camera.zNear = 10;
  camera.zFar = 200000;
  camera.backgroundColor = new Color(0.015, 0.016, 0.022, 1);

  const sky = await Material.load("skybox.mat").ready;
  if (sky.isLoaded)
    new GameObject(true, "Sky", scene).addComponent(SkyBox2D).skyMaterial = sky;

  const grid = new GameObject(true, "UI Test Grid", scene);
  grid.addComponent(WorldPanel).panelSize = new Vector2(4000, 4000);
  grid.addComponent(PlacementGrid);
  grid.worldTransform = new Transform(ORIGIN, Rotation.from(-90, 180, 0), Vector3.all(GRID_SCALE));

  const screen = new GameObject(true, "UI Test Screen", scene);
  screen.addComponent(ScreenPanel);
  const cases = screen.addComponent(UiCases);
  cases.probe = params.has("probe");

  // Toasts stay up for the capture.
  Notifications.durationSeconds = 3600;
  Notifications.push(Language.getPhrase("cases.news"), NotificationKind.News, "explore");
  if (!cases.probe) {
    Notifications.push(Language.getPhrase("cases.success"), NotificationKind.Success, "check_circle");
    Notifications.push(Language.getPhrase("cases.warning"), NotificationKind.Warning, "warning");
  } else {
    // The dialog registers itself on its first build.
    const open = () => ConfirmWindow.instance
      ? ConfirmWindow.show(Language.getPhrase("cases.confirm_title"), Language.getPhrase("cases.confirm_message"), Language.getPhrase("cases.confirm"), () => {})
      : requestAnimationFrame(open);
    requestAnimationFrame(open);
  }

  (globalThis as { uiCasesDump?: typeof dumpRects }).uiCasesDump = dumpRects;
}
