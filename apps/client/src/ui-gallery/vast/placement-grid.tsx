/** @jsxImportSource @radianengine/engine */
import { Language, PanelComponent, hashCombine, register, type Child } from "@radianengine/engine/client";
import "./placement-grid.razor.scss";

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

/** Ring radii in world units (Vast's `Structures.PlacementRings`). */
const PLACEMENT_RINGS = [1000, 1500, 2000, 5000, 10000];

/** Fraction of the panel the outer ring fills (Vast's `Structures.GridRingFill`). */
export const GRID_RING_FILL = 0.88;

/** Placement reach in world units (Vast's `Structures.PlacementRange`, 100 km). */
export const PLACEMENT_RANGE = 10000;

/**
 * Hand port of Vast's `Code/ui/PlacementGrid.razor` (gallery fixture): the structure placement range rings, hosted
 * on a WorldPanel laid flat on the build plane. {@link range} stands in for `StructurePlacement.ActiveRange`.
 */
@register("Gallery.PlacementGrid", { hidden: true })
export class PlacementGrid extends PanelComponent {
  /** The active session's reach, world units. */
  range = PLACEMENT_RANGE;

  /** The rings that fit inside the reach, scaled so the outer one fills {@link GRID_RING_FILL} of the panel. */
  private rings(): Ring[] {
    const range = this.range;
    const rings: Ring[] = [];
    for (const radius of PLACEMENT_RINGS) {
      if (radius > range * 1.001)
        continue;

      const pct = (radius / range) * GRID_RING_FILL * 100;
      rings.push({ pct, inset: (100 - pct) * 0.5, outer: radius >= range - 1, label: Language.getPhrase("ui.placement.ring_distance", { Value: (radius / 100).toFixed(0) }) });
    }

    return rings;
  }

  /** Markup. */
  protected override render(): Child {
    return (
      <root class="placement-grid">
        {this.rings().map((ring) => (
          <div class={`ring ${ring.outer ? "outer" : ""}`} style={`width: ${ring.pct}%; height: ${ring.pct}%; left: ${ring.inset}%; top: ${ring.inset}%;`}>
            <label class="ring-label">{ring.label}</label>
          </div>
        ))}
      </root>
    );
  }

  /** Rebuild when the reach changes. */
  protected override buildHash(): unknown {
    return hashCombine(this.range);
  }
}
