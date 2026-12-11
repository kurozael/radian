import {
  AmbientLight,
  Angles,
  AudioPreferences,
  CameraComponent,
  Color,
  Component,
  DirectionalLight,
  GameObject,
  Mixer,
  ModelRenderer,
  ProceduralModels,
  RealTime,
  Rotation,
  Sound,
  SoundEvent,
  SoundIndex,
  SoundHandle,
  SoundPointComponent,
  UiSound,
  Tonemapping,
  TonemappingMode,
  Vector3,
  WebAudioEngine,
  register,
  type Scene,
} from "@radianengine/engine/client";
import { FreeCamera } from "./free-camera.ts";

/** Where the emitter circles. */
const ORBIT_CENTER = new Vector3(0, 0, 120);

/** Seconds a music switch crossfades over (Vast's `Music.CrossfadeSeconds`). */
const CROSSFADE_SECONDS = 3;

/** Circles its GameObject around {@link ORBIT_CENTER} so its sound pans around the camera - demo only. */
@register("Sample.AudioOrbit", { hidden: true })
class AudioOrbit extends Component {
  /** Orbit radius in units. */
  radius = 700;

  /** Seconds per lap. */
  period = 8;

  /** Move along the circle. */
  protected override onUpdate(): void {
    const angle = (RealTime.now / this.period) * Math.PI * 2;
    this.worldPosition = ORBIT_CENTER.add(new Vector3(Math.cos(angle) * this.radius, Math.sin(angle) * this.radius, Math.sin(angle * 2) * 80));
  }
}

/** Element shorthand. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className)
    element.className = className;

  if (text)
    element.textContent = text;

  return element;
}

/** A labelled 0-1 slider. */
function slider(label: string, value: number, onInput: (value: number) => void): HTMLElement {
  const row = el("label", "audio-demo__row");
  const input = el("input");
  input.type = "range";
  input.min = "0";
  input.max = "1";
  input.step = "0.01";
  input.value = String(value);
  const readout = el("span", "audio-demo__value", value.toFixed(2));
  input.addEventListener("input", () => {
    onInput(Number(input.value));
    readout.textContent = Number(input.value).toFixed(2);
  });
  row.append(el("span", "audio-demo__label", label), input, readout);
  return row;
}

/** The page's styles. */
const STYLE = `
.audio-demo { position: absolute; top: 8px; right: 8px; bottom: 8px; width: 420px; overflow: auto; pointer-events: auto;
  padding: 10px 12px; background: rgba(8, 10, 14, 0.86); border: 1px solid #2a3240; border-radius: 6px; font: 12px/1.45 system-ui, "Segoe UI", sans-serif; }
.audio-demo h2 { margin: 10px 0 4px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: #f4ce86; }
.audio-demo__status { font: 11px/1.5 ui-monospace, Consolas, monospace; white-space: pre; color: #9fb0c3; }
.audio-demo__row { display: flex; align-items: center; gap: 6px; margin: 2px 0; }
.audio-demo__label { width: 92px; flex: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.audio-demo__value { width: 34px; text-align: right; color: #9fb0c3; }
.audio-demo__row input[type=range] { flex: 1; }
.audio-demo button { padding: 1px 7px; background: #1b222d; color: #d8dee9; border: 1px solid #36404f; border-radius: 3px; cursor: pointer; font: inherit; }
.audio-demo button:hover { border-color: #f4ce86; }
.audio-demo button.is-playing { background: #4a3a16; border-color: #f4ce86; }
.audio-demo__meter { flex: 1; height: 8px; background: #141922; border-radius: 2px; overflow: hidden; }
.audio-demo__meter > div { height: 100%; width: 0; background: linear-gradient(90deg, #5fbf7f, #f4ce86 75%, #e06c5a); }
.audio-demo__event { display: flex; align-items: center; gap: 4px; margin: 1px 0; }
.audio-demo__event span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.audio-demo__hint { margin: 6px 0; padding: 6px 8px; background: #3a2c10; border-radius: 4px; color: #f4ce86; }
`;

/**
 * The engine's audio sample (`?audio`): every sound event of the project, playable in 2D or at a moving emitter in 3D,
 * a looping Sound Point orbiting the camera, a crossfading music player like Vast's `Music`, the mixer tree with live
 * levels and volume sliders, and the backend's node counters. Fly with the right mouse button and WASD to hear the
 * spatialization and falloff change.
 */
export async function buildAudioDemo(scene: Scene, ui: HTMLElement): Promise<void> {
  const cameraObject = new GameObject(true, "Camera", scene);
  cameraObject.worldPosition = new Vector3(-1200, 0, 320);
  const camera = cameraObject.addComponent(CameraComponent);
  camera.fieldOfView = 80;
  camera.zNear = 4;
  camera.backgroundColor = new Color(0.04, 0.05, 0.07, 1);
  const tonemapping = cameraObject.addComponent(Tonemapping);
  tonemapping.mode = TonemappingMode.ACES;
  tonemapping.autoExposureEnabled = false;
  cameraObject.addComponent(FreeCamera).lookAt(ORBIT_CENTER);

  const sun = new GameObject(true, "Sun", scene);
  sun.worldRotation = Rotation.from(new Angles(50, 130, 0));
  sun.addComponent(DirectionalLight).lightColor = new Color(1.6, 1.5, 1.3, 1);
  new GameObject(true, "Ambient", scene).addComponent(AmbientLight).color = new Color(0.14, 0.15, 0.18, 1);

  const floor = new GameObject(true, "Floor", scene);
  floor.worldScale = new Vector3(60, 60, 1);
  const floorRenderer = floor.addComponent(ModelRenderer);
  floorRenderer.model = ProceduralModels.plane;
  floorRenderer.tint = new Color(0.2, 0.22, 0.26, 1);

  // The listener's head, for reference.
  const centre = new GameObject(true, "Centre", scene);
  centre.worldPosition = ORBIT_CENTER;
  centre.worldScale = new Vector3(0.4, 0.4, 0.4);
  const centreRenderer = centre.addComponent(ModelRenderer);
  centreRenderer.model = ProceduralModels.cube;
  centreRenderer.tint = new Color(0.3, 0.35, 0.45, 1);

  const emitter = new GameObject(true, "Emitter", scene);
  const emitterRenderer = emitter.addComponent(ModelRenderer);
  emitterRenderer.model = ProceduralModels.sphere;
  emitterRenderer.tint = new Color(1, 0.75, 0.3, 1);
  const orbit = emitter.addComponent(AudioOrbit);

  const engine = WebAudioEngine.current;
  if (engine)
    engine.metering = true;

  await SoundIndex.load();

  // A looping Sound Point on the emitter (the engine component, registered as Sandbox.SoundPointComponent).
  const point = emitter.addComponent(SoundPointComponent);
  point.playOnStart = false;
  point.enabled = false;
  const spinning = SoundIndex.eventPath("gate.spinning");
  if (spinning)
    point.soundEvent = await SoundEvent.load(spinning).ready;

  // For poking at from the console (and automated checks).
  Object.assign(globalThis, { vastAudio: { engine, scene, emitter, point, orbit, Sound, SoundHandle, SoundIndex, Mixer, AudioPreferences, UiSound, Vector3 } });

  const style = el("style");
  style.textContent = STYLE;
  const panel = el("div", "audio-demo");
  ui.append(style, panel);

  const hint = el("div", "audio-demo__hint", "Click anywhere to enable audio (browser autoplay rules).");
  const status = el("div", "audio-demo__status");
  panel.append(el("h2", "", "Audio"), hint, status);

  // Player preferences and Vast's music level.
  panel.append(el("h2", "", "Preferences"));
  panel.append(slider("Master", AudioPreferences.masterVolume, (v) => (Sound.masterVolume = v)));
  panel.append(slider("Music (pref)", AudioPreferences.musicVolume, (v) => (AudioPreferences.musicVolume = v)));
  panel.append(slider("Game (pref)", AudioPreferences.gameVolume, (v) => (AudioPreferences.gameVolume = v)));
  let musicLevel = 0.4;
  panel.append(slider("Vast music", musicLevel, (v) => (musicLevel = v)));

  // The mixer tree: volume, mute, level and voices.
  panel.append(el("h2", "", "Mixers"));
  const meters: Array<{ mixer: Mixer; bar: HTMLDivElement; voices: HTMLSpanElement }> = [];
  const addMixer = (mixer: Mixer, depth: number) => {
    const row = el("div", "audio-demo__row");
    const name = el("span", "audio-demo__label", mixer.name);
    name.style.paddingLeft = `${depth * 10}px`;
    const volume = el("input");
    volume.type = "range";
    volume.min = "0";
    volume.max = "1";
    volume.step = "0.01";
    volume.value = String(mixer.volume);
    volume.style.width = "70px";
    volume.addEventListener("input", () => (mixer.volume = Number(volume.value)));
    const mute = el("input");
    mute.type = "checkbox";
    mute.title = "Mute";
    mute.addEventListener("change", () => (mixer.mute = mute.checked));
    const meter = el("div", "audio-demo__meter");
    const bar = el("div");
    meter.append(bar);
    const voices = el("span", "audio-demo__value", "0");
    row.append(name, volume, mute, meter, voices);
    panel.append(row);
    meters.push({ mixer, bar, voices });
    for (const child of mixer.getChildren())
      addMixer(child, depth + 1);
  };
  addMixer(Mixer.master, 0);

  // The orbiting emitter.
  panel.append(el("h2", "", "3D Emitter"));
  const pointRow = el("div", "audio-demo__row");
  const pointButton = el("button", "", "Sound Point: gate.spinning");
  pointButton.addEventListener("click", () => {
    point.enabled = !point.enabled;
    if (point.enabled)
      point.startSound();
  });
  pointRow.append(pointButton);
  panel.append(pointRow);
  panel.append(slider("Orbit radius", orbit.radius / 4000, (v) => (orbit.radius = Math.max(50, v * 4000))));

  // Music, crossfaded like Vast's Music.Begin / ApplyVolume.
  panel.append(el("h2", "", "Music"));
  const tracks = [...SoundIndex.events.entries()].filter(([, path]) => path.includes("/music/")).map(([name]) => name).sort();
  let current: SoundHandle | null = null;
  let previous: SoundHandle | null = null;
  let crossfadeStart = 0;
  const musicRow = el("div", "audio-demo__row");
  for (const track of tracks) {
    const button = el("button", "", track.replace(/_loop$/, ""));
    button.addEventListener("click", () => {
      previous?.stop(0.2);
      previous = current;
      current = Sound.play(track);
      if (current)
        current.volume = 0;

      crossfadeStart = RealTime.now;
    });
    musicRow.append(button);
  }

  const stopMusic = el("button", "", "Stop");
  stopMusic.addEventListener("click", () => {
    current?.stop(0.5);
    previous?.stop(0.5);
    current = previous = null;
  });
  musicRow.style.flexWrap = "wrap";
  musicRow.append(stopMusic);
  panel.append(musicRow);

  // Every sound event.
  const events = [...SoundIndex.events.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const playing = new Map<string, SoundHandle>();
  const buttons: Array<{ key: string; button: HTMLButtonElement }> = [];
  let group = "";
  const stopAll = el("button", "", "Stop All");
  stopAll.addEventListener("click", () => Sound.stopAll(0.2));
  panel.append(el("h2", "", "Sound Events"), stopAll);
  for (const [name, path] of events) {
    const folder = path.split("/").slice(1, -1).join("/") || "sound";
    if (folder !== group) {
      group = folder;
      panel.append(el("div", "audio-demo__status", folder));
    }

    const row = el("div", "audio-demo__event");
    row.append(el("span", "", name));
    for (const mode of ["2D", "3D"] as const) {
      const key = `${name}:${mode}`;
      const button = el("button", "", mode);
      button.title = mode === "2D" ? "Play at the listener" : "Play at the orbiting emitter";
      button.addEventListener("click", () => {
        const existing = playing.get(key);
        if (existing?.isPlaying) {
          existing.stop(0.1);
          playing.delete(key);
          return;
        }

        const handle = mode === "2D" ? Sound.play(name) : Sound.play(name, emitter.worldPosition);
        if (!handle)
          return;

        if (mode === "2D")
          handle.listenLocal = true;
        else {
          // Positional: keep it on the emitter like a muzzle sound (UI events get their falloff back too).
          handle.listenLocal = false;
          handle.distanceAttenuation = true;
          handle.parent = emitter;
          handle.followParent = true;
        }

        playing.set(key, handle);
      });
      row.append(button);
      buttons.push({ key, button });
    }

    panel.append(row);
  }

  // Refresh the readouts and drive the music crossfade every frame.
  const refresh = () => {
    const now = RealTime.now;
    const t = Math.min(1, Math.max(0, (now - crossfadeStart) / CROSSFADE_SECONDS));
    if (current)
      current.volume = musicLevel * t;

    if (previous) {
      previous.volume = musicLevel * (1 - t);
      if (t >= 1 || previous.isStopped) {
        previous.stop(0.1);
        previous = null;
      }
    }

    if (current?.isStopped)
      current = null;

    const state = engine?.state ?? "unavailable";
    hint.style.display = state === "locked" || state === "suspended" ? "" : "none";
    const s = engine?.stats;
    const l = Sound.listenerState;
    status.textContent = s
      ? `state ${state}  handles ${countHandles()}  voices ${s.voices}  limited ${s.limited}\n` +
        `sources ${s.sourcesCreated} made / ${s.sourcesEnded} ended  chains ${s.chainsCreated} made / ${s.chainsPooled} pooled\n` +
        `streams ${s.mediaCreated}  decoded ${s.buffersDecoded}  failed ${s.buffersFailed}  dropped ${s.droppedLocked}\n` +
        `listener ${l.x.toFixed(0)} ${l.y.toFixed(0)} ${l.z.toFixed(0)}  emitter ${emitter.worldPosition.distance(new Vector3(l.x, l.y, l.z)).toFixed(0)} away`
      : "No Web Audio in this browser.";

    for (const meter of meters) {
      const frame = meter.mixer.meter.current;
      meter.bar.style.width = `${Math.min(100, frame.maxLevel * 100).toFixed(1)}%`;
      meter.voices.textContent = String(frame.voiceCount);
    }

    for (const { key, button } of buttons)
      button.classList.toggle("is-playing", !!playing.get(key)?.isPlaying);

    pointButton.classList.toggle("is-playing", point.enabled);
    requestAnimationFrame(refresh);
  };

  requestAnimationFrame(refresh);
}

/** Scratch list for {@link SoundHandle.getActive}. */
const activeHandles: SoundHandle[] = [];

/** Handles playing right now. */
function countHandles(): number {
  activeHandles.length = 0;
  SoundHandle.getActive(activeHandles);
  return activeHandles.length;
}
