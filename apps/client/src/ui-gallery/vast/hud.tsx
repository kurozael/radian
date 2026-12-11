/** @jsxImportSource @radianengine/engine */
import { Language, PanelComponent, hashCombine, register, type Child } from "@radianengine/engine/client";
import "./hud.razor.scss";

/** The security tier colours (port of `GalaxyMap.DangerColorOf`). */
const DANGER_COLORS = {
  safe: "rgb(120, 220, 160)",
  low: "rgb(180, 214, 120)",
  medium: "rgb(245, 205, 110)",
  high: "rgb(240, 150, 85)",
  deep: "rgb(232, 92, 92)",
  dark: "rgb(150, 120, 180)",
} as const;

/**
 * Gallery stand-in for the local player's state the HUD reads (`PlayerEntity.Local`): what the reference capture
 * `reference captures` shows.
 */
export const GalleryPilot = {
  /** Wallet. */
  credits: 2000,
  /** Current system. */
  system: "Haven",
  /** Current sector. */
  sector: "Driftwake Shoals",
  /** Whether the location is a safe zone. */
  safeZone: true,
};

/** `long.ToString( "n0" )`: thousands separators, no decimals. */
function formatN0(value: number): string {
  return Math.trunc(value).toLocaleString("en-US");
}

/**
 * Hand port of the in-flight top-left readouts and the safe-zone status line of Vast's `Code/ui/HUD.razor`
 * (gallery fixture), styled by Vast's own `HUD.razor.scss`. Only this fragment of the 2,000-line HUD is ported:
 * enough to compare the real stylesheet, fonts and icons against the engine capture.
 */
@register("Gallery.HUD", { hidden: true })
export class HUD extends PanelComponent {
  /** Markup. */
  protected override render(): Child {
    const pilot = GalleryPilot;
    const danger = DANGER_COLORS.safe;
    const dangerLabel = pilot.safeZone ? Language.getPhrase("ui.map.safe_zone") : Language.getPhrase("ui.map.danger_low");
    return (
      <root>
        <div class="hud-top-left">
          <div class="credits-readout">
            <div class="credit-line">
              <label class="coin">paid</label>
              <label class="value">{formatN0(pilot.credits)}</label>
              <label class="unit">#common.credits_short</label>
            </div>
          </div>

          {(pilot.system !== "") && (
            <div class="location-readout">
              <div class="loc-system">
                <label class="loc-glyph">public</label>
                <div class="loc-text">
                  <label class="loc-name">{pilot.system}</label>
                  {pilot.sector !== "" && <label class="loc-sub">{pilot.sector}</label>}
                </div>
                <label class="danger-badge" style={`color: ${danger}; border-color: ${danger};`}>{dangerLabel}</label>
              </div>
            </div>
          )}
        </div>

        <div class="status-stack">
          {pilot.safeZone && (
            <div class="safezone">
              <span class="value">#ui.hud.safe_zone</span>
            </div>
          )}
        </div>
      </root>
    );
  }

  /** Rebuild when the readouts change. */
  protected override buildHash(): unknown {
    const pilot = GalleryPilot;
    return hashCombine(pilot.credits, pilot.system, pilot.sector, pilot.safeZone);
  }
}
