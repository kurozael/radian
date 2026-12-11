import { afterEach, describe, expect, it } from "vitest";
import {
  AmbientLight,
  Angles,
  CameraComponent,
  Color,
  Component,
  ComponentFlags,
  DirectionalLight,
  GameObjectFlags,
  Gizmo,
  ParticleEffect,
  PointLight,
  Rotation,
  Scene,
  SoundPointComponent,
  SpotLight,
  Vector2,
  Vector3,
  VolumetricFogVolume,
  register,
} from "@radianengine/engine";
import { drawComponentGizmos } from "./component-gizmos.ts";
import { EditorCamera } from "./editor-camera.ts";
import {
  alignCameraToView,
  findSelectedCamera,
  projectViewportIcons,
  snapViewToCamera,
} from "../ui/ViewportOverlays.tsx";

/** Per draw: the object name and whether it was selected. */
const draws: Array<{ name: string; selected: boolean }> = [];

/** A fake component counting its gizmo draws. */
@register("EditorTest.GizmoCounter")
class GizmoCounter extends Component {
  /** Record the draw. */
  protected override drawGizmos(): void {
    draws.push({ name: this.gameObject.name, selected: Gizmo.isSelected });
  }
}

/** Create an editor camera at the origin looking down +X with a 1280x720 viewport. */
function makeForwardCamera(): EditorCamera {
  const camera = new EditorCamera();
  camera.size = new Vector2(1280, 720);
  camera.position = Vector3.zero;
  camera.angles = new Angles(0, 0, 0);
  camera.fieldOfView = 90;
  return camera;
}

afterEach(() => {
  draws.length = 0;
});

describe("drawComponentGizmos", () => {
  it("draws every object's gizmos each frame, flagging the selected ones", () => {
    const scene = new Scene({ isEditor: true });
    const a = scene.createObject(true, "A");
    a.addComponent(GizmoCounter);
    scene.createObject(true, "B").addComponent(GizmoCounter);

    for (let frame = 0; frame < 3; frame++)
      expect(drawComponentGizmos({ scene, selection: [a], gameView: false, showGizmos: true })).toBe(true);

    expect(draws.length).toBe(6);
    expect(draws.filter((d) => d.name === "A").every((d) => d.selected)).toBe(true);
    expect(draws.filter((d) => d.name === "B").every((d) => !d.selected)).toBe(true);
  });

  it("draws nothing with gizmos hidden or in the Game view", () => {
    const scene = new Scene({ isEditor: true });
    const a = scene.createObject(true, "A");
    a.addComponent(GizmoCounter);

    expect(drawComponentGizmos({ scene, selection: [a], gameView: false, showGizmos: false })).toBe(false);
    expect(drawComponentGizmos({ scene, selection: [a], gameView: true, showGizmos: true })).toBe(false);
    expect(draws).toEqual([]);
  });
});

describe("projectViewportIcons", () => {
  it("projects Camera, Light, Fog, Audio, and Particle objects in front of the camera", () => {
    const scene = new Scene({ isEditor: true });
    const camera = makeForwardCamera();

    const entries: Array<{ name: string; pos: Vector3; setup: (go: ReturnType<Scene["createObject"]>) => void; icon: string }> = [
      { name: "MainCam", pos: new Vector3(200, 0, 0), setup: (go) => go.addComponent(CameraComponent), icon: "videocam" },
      { name: "Sun", pos: new Vector3(220, 40, 20), setup: (go) => go.addComponent(DirectionalLight), icon: "light_mode" },
      { name: "Lamp", pos: new Vector3(240, -40, 10), setup: (go) => {
        const light = go.addComponent(PointLight);
        light.lightColor = new Color(1, 0.25, 0.1, 1);
      }, icon: "lightbulb" },
      { name: "Spot", pos: new Vector3(260, 20, -20), setup: (go) => go.addComponent(SpotLight), icon: "flashlight_on" },
      { name: "Ambient", pos: new Vector3(280, -20, -10), setup: (go) => go.addComponent(AmbientLight), icon: "wb_twilight" },
      { name: "FogBox", pos: new Vector3(300, 50, 0), setup: (go) => go.addComponent(VolumetricFogVolume), icon: "foggy" },
      { name: "Sfx", pos: new Vector3(320, -50, 0), setup: (go) => go.addComponent(SoundPointComponent), icon: "volume_up" },
      { name: "Sparks", pos: new Vector3(340, 0, 30), setup: (go) => go.addComponent(ParticleEffect), icon: "auto_awesome" },
    ];

    const objects = entries.map((entry) => {
      const go = scene.createObject(true, entry.name);
      go.worldPosition = entry.pos;
      entry.setup(go);
      return go;
    });

    const icons = projectViewportIcons(scene, camera, [objects[2]]);
    expect(icons.map((i) => i.name).sort()).toEqual(entries.map((e) => e.name).sort());

    for (const entry of entries) {
      const projected = icons.find((i) => i.name === entry.name);
      expect(projected).toBeDefined();
      expect(projected!.icon).toBe(entry.icon);
      expect(projected!.x).toBeGreaterThan(0);
      expect(projected!.x).toBeLessThan(1280);
      expect(projected!.y).toBeGreaterThan(0);
      expect(projected!.y).toBeLessThan(720);
    }

    // Center object sits at viewport center.
    const camIcon = icons.find((i) => i.name === "MainCam")!;
    expect(camIcon.x).toBeCloseTo(640, 2);
    expect(camIcon.y).toBeCloseTo(360, 2);

    // Selected object is flagged, rendered last (top-most), and keeps its custom light color tint.
    const selectedIcon = icons.at(-1)!;
    expect(selectedIcon.name).toBe("Lamp");
    expect(selectedIcon.selected).toBe(true);
    expect(selectedIcon.opacity).toBe(1);
    expect(selectedIcon.color).toBe("rgb(255, 64, 26)");
  });

  it("culls objects behind the camera and outside viewport bounds", () => {
    const scene = new Scene({ isEditor: true });
    const camera = makeForwardCamera();

    const inFront = scene.createObject(true, "InFront");
    inFront.worldPosition = new Vector3(200, 0, 0);
    inFront.addComponent(PointLight);

    const behind = scene.createObject(true, "Behind");
    behind.worldPosition = new Vector3(-200, 0, 0);
    behind.addComponent(PointLight);

    const farSide = scene.createObject(true, "FarSide");
    farSide.worldPosition = new Vector3(100, 5000, 0);
    farSide.addComponent(PointLight);

    const icons = projectViewportIcons(scene, camera, []);
    expect(icons.map((i) => i.name)).toEqual(["InFront"]);
  });

  it("skips hidden objects, disabled objects, disabled components, and hidden components", () => {
    const scene = new Scene({ isEditor: true });
    const camera = makeForwardCamera();

    const visible = scene.createObject(true, "Visible");
    visible.worldPosition = new Vector3(200, 0, 0);
    visible.addComponent(PointLight);

    const hiddenObj = scene.createObject(true, "HiddenObj");
    hiddenObj.flags |= GameObjectFlags.Hidden;
    hiddenObj.worldPosition = new Vector3(200, 10, 0);
    hiddenObj.addComponent(PointLight);

    const disabledObj = scene.createObject(false, "DisabledObj");
    disabledObj.worldPosition = new Vector3(200, 20, 0);
    disabledObj.addComponent(PointLight);

    const disabledCompObj = scene.createObject(true, "DisabledComp");
    disabledCompObj.worldPosition = new Vector3(200, 30, 0);
    const disabledLight = disabledCompObj.addComponent(PointLight);
    disabledLight.enabled = false;

    const hiddenCompObj = scene.createObject(true, "HiddenComp");
    hiddenCompObj.worldPosition = new Vector3(200, 40, 0);
    const hiddenLight = hiddenCompObj.addComponent(PointLight);
    hiddenLight.flags |= ComponentFlags.Hidden;

    const icons = projectViewportIcons(scene, camera, []);
    expect(icons.map((i) => i.name)).toEqual(["Visible"]);
  });

  it("emits one badge per GameObject using priority order and fades very distant unselected badges", () => {
    const scene = new Scene({ isEditor: true });
    const camera = makeForwardCamera();

    const combo = scene.createObject(true, "CameraRig");
    combo.worldPosition = new Vector3(300, 0, 0);
    combo.addComponent(PointLight);
    combo.addComponent(CameraComponent);

    const distant = scene.createObject(true, "DistantSun");
    distant.worldPosition = new Vector3(25000, 0, 0);
    distant.addComponent(DirectionalLight);

    const icons = projectViewportIcons(scene, camera, []);
    expect(icons).toHaveLength(2);
    expect(icons.find((i) => i.name === "CameraRig")?.icon).toBe("videocam");
    expect(icons.find((i) => i.name === "CameraRig")?.opacity).toBe(1);
    expect(icons.find((i) => i.name === "DistantSun")!.opacity).toBeLessThan(0.5);
  });
});

describe("camera preview helpers", () => {
  it("finds the first enabled CameraComponent on an active selected GameObject", () => {
    const scene = new Scene({ isEditor: true });
    const lightGo = scene.createObject(true, "Light");
    lightGo.addComponent(PointLight);

    const camGo = scene.createObject(true, "MainCam");
    const cam = camGo.addComponent(CameraComponent);

    expect(findSelectedCamera([lightGo])).toBeNull();
    expect(findSelectedCamera([lightGo, camGo])).toBe(cam);

    cam.enabled = false;
    expect(findSelectedCamera([camGo])).toBeNull();

    cam.enabled = true;
    camGo.enabled = false;
    expect(findSelectedCamera([camGo])).toBeNull();
  });

  it("alignCameraToView moves a camera GameObject to match the editor view, even when parented", () => {
    const scene = new Scene({ isEditor: true });
    const parent = scene.createObject(true, "RigParent");
    parent.worldPosition = new Vector3(100, -50, 25);
    parent.worldRotation = Rotation.from(new Angles(0, 90, 0));

    const camGo = scene.createObject(true, "ChildCam");
    camGo.setParent(parent, false);
    const cam = camGo.addComponent(CameraComponent);

    const view = new EditorCamera();
    view.position = new Vector3(420, 180, 95);
    view.angles = new Angles(15, -45, 0);

    alignCameraToView(cam.gameObject, view);

    expect(cam.worldPosition.x).toBeCloseTo(420, 3);
    expect(cam.worldPosition.y).toBeCloseTo(180, 3);
    expect(cam.worldPosition.z).toBeCloseTo(95, 3);

    const viewFwd = view.rotation.forward;
    const camFwd = cam.worldRotation.forward;
    expect(camFwd.x).toBeCloseTo(viewFwd.x, 4);
    expect(camFwd.y).toBeCloseTo(viewFwd.y, 4);
    expect(camFwd.z).toBeCloseTo(viewFwd.z, 4);
  });

  it("snapViewToCamera moves the editor view to match the camera and places pivot ahead of it", () => {
    const scene = new Scene({ isEditor: true });
    const camGo = scene.createObject(true, "LookCam");
    camGo.worldPosition = new Vector3(-120, 340, 80);
    camGo.worldRotation = Rotation.from(new Angles(20, 60, 0));
    const cam = camGo.addComponent(CameraComponent);

    const view = new EditorCamera();
    snapViewToCamera(view, cam, 300);

    expect(view.position.x).toBeCloseTo(-120, 3);
    expect(view.position.y).toBeCloseTo(340, 3);
    expect(view.position.z).toBeCloseTo(80, 3);

    const expectedFwd = cam.worldRotation.forward;
    const actualFwd = view.rotation.forward;
    expect(actualFwd.x).toBeCloseTo(expectedFwd.x, 4);
    expect(actualFwd.y).toBeCloseTo(expectedFwd.y, 4);
    expect(actualFwd.z).toBeCloseTo(expectedFwd.z, 4);

    const expectedPivot = cam.worldPosition.add(expectedFwd.mul(300));
    expect(view.pivot.x).toBeCloseTo(expectedPivot.x, 3);
    expect(view.pivot.y).toBeCloseTo(expectedPivot.y, 3);
    expect(view.pivot.z).toBeCloseTo(expectedPivot.z, 3);
  });
});
