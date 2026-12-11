import { Log } from "../core/log.ts";
import { Mixer } from "../audio/mixer.ts";
import { Sound } from "../audio/sound.ts";
import { UISystem } from "./ui-system.ts";
import type { Panel } from "./panel.ts";

/**
 * UI sounds (what `sound-in` / `sound-out` and `Panel.playSound` play): engine `Panel.PlaySound` semantics through the
 * engine audio, `Sound.play( "ui.hover" )` resolving the event by name or path, played at the listener on the UI mixer.
 * Installed as the {@link UISystem.soundPlayer} by {@link UiSound.install}; replace that player to route UI sounds
 * elsewhere.
 */
export const UiSound = {
  /** Master volume for UI sounds, 0-1. */
  volume: 1,

  /** Make this the UI system's sound player. */
  install(): void {
    UISystem.soundPlayer = (sound: string, _panel: Panel) => void UiSound.play(sound);
  },

  /** Play a sound event by name (`ui.hover`) or path (`sound/ui/ui.hover.sound`). */
  async play(sound: string): Promise<void> {
    if (!sound || UiSound.volume <= 0)
      return;

    try {
      const handle = Sound.play(sound);
      if (!handle || !handle.isValid)
        return;

      handle.targetMixer = Mixer.findMixerByName("UI");
      handle.listenLocal = true;
      handle.volume *= UiSound.volume;
    } catch (error) {
      Log.warning(`UI sound ${sound} failed`, error);
    }
  },
};
