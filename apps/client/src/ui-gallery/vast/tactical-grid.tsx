/** @jsxImportSource @radianengine/engine */
import { CameraComponent, Language, MathX, PanelComponent, Rotation, Time, Transform, Vector3, hashCombine, register, type Child } from "@radianengine/engine/client";
import "./tactical-grid.razor.scss";

/** One range ring. */
interface Ring {
  /** Diameter as a percentage of the panel. */
  readonly pct: number;
  /** Offset from the panel's edges, percent. */
  readonly inset: number;
  /** Whether this is the outermost ring. */
  readonly outer: boolean;
  /** The distance label. */
  readonly label: string;
}

/** Ring radii in kilometres; the largest sets the grid's world size. */
const RING_KM = [2, 5, 10, 20, 40];

/** Logical pixel size of the panel root (matches the scss root and the WorldPanel's panelSize). */
export const GRID_PANEL_PIXELS = 4000;

/** World units per WorldPanel logical pixel at scale 1 (engine constant). */
const SCREEN_TO_WORLD_SCALE = 0.05;

/** Fraction of the panel the outer ring fills, leaving margin so its label isn't clipped. */
const RING_FILL = 0.92;

/** Vast's world units per kilometre (`FloatExtensions.WorldUnitsPerKilometer`). */
const WORLD_UNITS_PER_KILOMETER = 100;

/** How quickly the opacity eases toward its target, per second. */
const FADE_RATE = 5;

/**
 * Hand port of Vast's `Code/ui/TacticalGrid.razor` (gallery fixture): labelled range rings flat on the ecliptic,
 * hosted on a WorldPanel. The markup, scss, hash and placement maths are Vast's; the gallery stands in for the
 * game state (`CameraController`, the local ship, settings) with {@link centre} and a fade target of 1.
 */
@register("Gallery.TacticalGrid", { hidden: true })
export class TacticalGrid extends PanelComponent {
  /** Where the pilot's ship is (Vast follows the ship's interpolated view). */
  centre = Vector3.zero;

  /** Current opacity, eased toward the target. */
  private opacity = 0;

  /** The rings, built once. */
  private static rings(): Ring[] {
    const outerKm = RING_KM[RING_KM.length - 1];
    return RING_KM.map((km) => {
      const pct = (km / outerKm) * RING_FILL * 100;
      return { pct, inset: (100 - pct) * 0.5, outer: km >= outerKm - 0.001, label: Language.getPhrase("ui.placement.ring_distance", { Value: km.toFixed(0) }) };
    });
  }

  /** Markup. */
  protected override render(): Child {
    return (
      <root class="tactical-grid" style={`opacity: ${Number(this.opacity.toFixed(3))};`}>
        {TacticalGrid.rings().map((ring) => (
          <div class={`ring ${ring.outer ? "outer" : ""}`} style={`width: ${ring.pct}%; height: ${ring.pct}%; left: ${ring.inset}%; top: ${ring.inset}%;`}>
            <label class="ring-label">{ring.label}</label>
          </div>
        ))}
      </root>
    );
  }

  /** Fade in, centre on the ship and face the camera's yaw (Vast's `OnUpdate`). */
  protected override onUpdate(): void {
    const camera = this.scene?.getAllComponents(CameraComponent, false)[0] ?? null;
    const target = 1;
    this.opacity = MathX.lerp(this.opacity, target, MathX.clamp(Time.delta * FADE_RATE, 0, 1));

    const visible = this.opacity > 0.005;
    this.panel?.element.style.setProperty("display", visible ? "" : "none");
    if (!visible || !camera)
      return;

    const yaw = camera.worldRotation.angles().yaw;
    const scale = ((RING_KM[RING_KM.length - 1] * WORLD_UNITS_PER_KILOMETER * 2) / RING_FILL) / (GRID_PANEL_PIXELS * SCREEN_TO_WORLD_SCALE);
    this.gameObject.worldTransform = new Transform(this.centre, Rotation.from(-90, yaw + 180, 0), Vector3.all(scale));
  }

  /** Rebuild as the opacity changes, in hundredths. */
  protected override buildHash(): unknown {
    return hashCombine(Math.trunc(this.opacity * 100));
  }
}
