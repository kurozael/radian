import { ResourceLibrary } from "../../resources/resource-library.ts";

/** One frame of a sheet sequence: how long it shows and its rectangle (u0, v0, u1, v1) in the texture. */
interface SheetFrame {
  duration: number;
  rect: [number, number, number, number];
}

/** One sheet sequence. */
interface SheetSequence {
  clamp: boolean;
  duration: number;
  frames: SheetFrame[];
}

/** A texture's sprite sheet, as the importer writes it next to the texture (`<name>.sheet.json`). */
export interface SpriteSheet {
  sequences: SheetSequence[];
  /** Mips the compiled texture had; 1 means engine always samples the full-resolution image. */
  mips?: number;
}

/** Where {@link sampleSheet} writes: two frame rectangles and the blend between them. */
export interface SheetSample {
  /** Frame 0 rectangle. */
  a0: number;
  a1: number;
  a2: number;
  a3: number;
  /** Frame 1 rectangle. */
  b0: number;
  b1: number;
  b2: number;
  b3: number;
  /** 0 shows frame 0, 1 shows frame 1. */
  blend: number;
}

/**
 * The sprite sheets of particle textures (engine `Texture.SequenceData`). The importer decodes a compiled texture's
 * sheet and mip count into a `.sheet.json` sidecar; this loads them on demand. A texture without one has no sheet.
 */
export class SpriteSheetCache {
  private readonly sheets = new Map<string, SpriteSheet | null | "loading">();
  private manifest: Set<string> | null = null;

  /** The sheet for `texturePath`, or null while it loads or when the texture has none. */
  get(texturePath: string): SpriteSheet | null {
    const info = this.info(texturePath);
    return info && info.sequences.length ? info : null;
  }

  /**
   * True when the compiled texture had no mips, so engine samples it at full resolution even when minified (edge-on
   * sprites stay bright and sharp). The web texture cache always builds mips, so these sample mip 0 only.
   */
  isSingleMip(texturePath: string): boolean {
    return this.info(texturePath)?.mips === 1;
  }

  /** The sidecar for `texturePath`, loading it on first use; null while loading or when there is none. */
  private info(texturePath: string): SpriteSheet | null {
    const entry = this.sheets.get(texturePath);
    if (entry !== undefined)
      return entry === "loading" ? null : entry;

    const sheetPath = texturePath.replace(/\.[^./]+$/, "") + ".sheet.json";
    if (!this.manifest && ResourceLibrary.manifest.length)
      this.manifest = new Set(ResourceLibrary.manifest);

    const provider = ResourceLibrary.provider;
    if (!provider || (this.manifest && !this.manifest.has(sheetPath))) {
      this.sheets.set(texturePath, null);
      return null;
    }

    this.sheets.set(texturePath, "loading");
    provider.readText(sheetPath)
      .then((text) => {
        const json = JSON.parse(text) as SpriteSheet;
        this.sheets.set(texturePath, { sequences: Array.isArray(json.sequences) ? json.sequences : [], mips: json.mips });
      })
      .catch(() => this.sheets.set(texturePath, null));

    return null;
  }

  /** Forget everything (editor hot reload). */
  clear(): void {
    this.sheets.clear();
    this.manifest = null;
  }
}

/**
 * Pick the frames of `sheet` at `time` (one loop per unit) in `sequence` (engine `Sheet::Blended`): frame 0, the
 * next frame and how far between them. Clamped sequences don't blend their last frame into the first.
 */
export function sampleSheet(sheet: SpriteSheet, sequence: number, time: number, out: SheetSample): SheetSample {
  const count = sheet.sequences.length;
  const seq = sheet.sequences[((Math.trunc(sequence) % count) + count) % count];
  const frames = seq.frames;
  const n = frames.length;

  // One unit of time is one pass through the sequence. Particles add their authored SequenceTime (default 1) to the
  // accumulated time, so the position wraps for every sequence, as it does in the engine; a clamped sequence only stops
  // its last frame blending back into the first.
  let t = time - Math.floor(time);
  t *= seq.duration;

  let index = 0;
  let start = 0;
  while (index < n - 1 && start + frames[index].duration <= t) {
    start += frames[index].duration;
    index++;
  }

  const duration = frames[index].duration;
  let blend = duration > 0 ? (t - start) / duration : 0;
  blend = blend < 0 ? 0 : blend > 1 ? 1 : blend;

  let next = index + 1;
  if (next >= n)
    next = seq.clamp ? n - 1 : 0;

  const a = frames[index].rect, b = frames[next].rect;
  out.a0 = a[0];
  out.a1 = a[1];
  out.a2 = a[2];
  out.a3 = a[3];
  out.b0 = b[0];
  out.b1 = b[1];
  out.b2 = b[2];
  out.b3 = b[3];
  out.blend = blend;
  return out;
}
