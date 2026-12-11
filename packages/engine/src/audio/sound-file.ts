import { Json } from "../core/json.ts";
import { Resource, ResourceLibrary, type AssetProvider } from "../resources/resource-library.ts";
import { SoundIndex } from "./sound-index.ts";

/** Compressed files at least this big stream through a media element instead of decoding into memory up front. */
export const STREAM_COMPRESSED_BYTES = 4 * 1024 * 1024;

/** Uncompressed (WAV) files at least this big stream too. */
export const STREAM_PCM_BYTES = 16 * 1024 * 1024;

/** What a WAV header says (see {@link readWavInfo}). */
export interface WavInfo {
  /** Format tag: 1 PCM, 3 IEEE float, 2 MS ADPCM, 0xFFFE extensible. */
  format: number;
  /** Channel count. */
  channels: number;
  /** Samples per second. */
  sampleRate: number;
  /** Bits per sample. */
  bitsPerSample: number;
  /** Loop start in samples from the `cue ` chunk, or -1 when the file declares no loop. */
  loopStart: number;
  /** Loop end in samples (from a `LIST` `mark` label), or 0 for the end of the file. */
  loopEnd: number;
}

/** Four ASCII bytes at `offset`. */
function tag(view: DataView, offset: number): string {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

/**
 * Read a WAV file's format and declared loop without decoding it, following engine `SoundData.FromWav` (upstream engine
 * `engine/Sandbox.Engine/Resources/Sound/SoundData.cs`, MIT): the first `cue ` point is the loop start, and a following
 * `LIST` chunk labelled `mark` gives its length. Returns null for anything that is not a RIFF WAVE with a format chunk.
 */
export function readWavInfo(bytes: ArrayBuffer): WavInfo | null {
  if (bytes.byteLength < 12)
    return null;

  const view = new DataView(bytes);
  if (tag(view, 0) !== "RIFF" || tag(view, 8) !== "WAVE")
    return null;

  let info: WavInfo | null = null;
  let cueStart = -1;
  let listStart = -1;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(view, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (body + size > bytes.byteLength && id !== "data")
      break;

    if (id === "fmt " && size >= 16) {
      info = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
        loopStart: -1,
        loopEnd: 0,
      };
    } else if (id === "cue " && cueStart < 0) {
      cueStart = offset;
    } else if (id === "LIST" && cueStart >= 0 && listStart < 0) {
      listStart = offset;
    }

    offset = body + size + (size & 1);
  }

  if (!info)
    return null;

  if (cueStart >= 0 && cueStart + 36 <= bytes.byteLength) {
    const loopStart = view.getInt32(cueStart + 32, true);
    if (loopStart >= 0) {
      info.loopStart = loopStart;
      if (listStart >= 0 && listStart + 32 <= bytes.byteLength && tag(view, listStart + 28) === "mark")
        info.loopEnd = loopStart + view.getInt32(listStart + 24, true);
    }
  }

  return info;
}

/** The import settings engine keeps beside an audio file (`x.wav.meta`) that matter for playback. */
interface AudioMetaJson {
  /** Loop the sound. */
  loop?: unknown;
  /** Loop region start, in seconds. */
  start?: unknown;
  /** Loop region end in seconds; 0 is the end of the file. */
  end?: unknown;
  /** Sample rate the sound compiles at. */
  rate?: unknown;
}

/**
 * An audio file a sound event plays (engine `SoundFile`, the compiled `.vsnd`): the `.wav` / `.mp3` / `.ogg` the
 * importer copied, plus its import settings from the `.meta` sidecar the importer writes when the engine's meta set any
 * (looping). As a resource it loads only that small metadata, on the server too; the browser backend fetches and
 * decodes the audio itself and keeps the result in {@link _data}. A WAV without loop settings loops as its own `cue `
 * chunk declares, as the engine does.
 */
export class SoundFile extends Resource {
  /** Whether the sound loops (from the `.meta`; a WAV `cue ` chunk can also turn it on once decoded). */
  loop = false;

  /** Whether {@link loop} came from the `.meta` (then the file's own cue points are ignored). */
  loopFromMeta = false;

  /** Loop region start in seconds. */
  loopStart = 0;

  /** Loop region end in seconds; 0 loops at the end of the file. */
  loopEnd = 0;

  /** Length in seconds, once the backend has decoded or opened it (0 until then). */
  duration = 0;

  /** Sample rate of the source file, once known (0 until then). */
  sampleRate = 0;

  /** @internal Backend-owned decoded audio (an AudioBuffer in browsers), or null. */
  _data: unknown = null;

  /** @internal Backend-owned pending decode. */
  _decoding: Promise<unknown> | null = null;

  /** @internal True when the backend could not decode the file. */
  _failed = false;

  /** The cached file for `path` (engine `SoundFile.Load`). */
  static load(path: string): SoundFile {
    return ResourceLibrary.get(SoundFile, path);
  }

  /** Path of the import settings sidecar. */
  get metaPath(): string {
    return `${this.path}.meta`;
  }

  /** Compressed size in bytes from the manifest, or 0 when unknown. */
  get size(): number {
    return SoundIndex.size(this.path);
  }

  /** True for compressed formats (mp3, ogg), which decode to many times their size. */
  get compressed(): boolean {
    return /\.(mp3|ogg|opus|m4a|aac|webm)$/.test(this.path);
  }

  /** Whether the browser plays it by streaming (long music) rather than from a decoded buffer. */
  get stream(): boolean {
    const size = this.size;
    return this.compressed ? size >= STREAM_COMPRESSED_BYTES : size >= STREAM_PCM_BYTES;
  }

  /** Apply the WAV header's cue loop when the `.meta` did not decide looping. */
  applyWavInfo(info: WavInfo | null): void {
    if (!info)
      return;

    this.sampleRate = info.sampleRate;
    if (this.loopFromMeta || info.loopStart < 0 || info.sampleRate <= 0)
      return;

    this.loop = true;
    this.loopStart = info.loopStart / info.sampleRate;
    this.loopEnd = info.loopEnd > info.loopStart ? info.loopEnd / info.sampleRate : 0;
  }

  /** Read the `.meta` synchronously (dedicated server, tools). */
  protected override loadSync(provider: AssetProvider): boolean {
    const text = provider.readTextSync?.(this.metaPath);
    if (text != null)
      this.parse(Json.parse(text));

    return true;
  }

  /** Read the `.meta` when the manifest lists one (so a missing sidecar costs no failed request). */
  protected override async loadAsync(provider: AssetProvider): Promise<void> {
    await SoundIndex.load();
    if (SoundIndex.has(this.metaPath))
      this.parse(Json.parse(await provider.readText(this.metaPath)));
  }

  /** Fill from the `.meta` JSON. */
  protected parse(json: unknown): void {
    const meta = (json && typeof json === "object" ? json : {}) as AudioMetaJson;
    if (typeof meta.loop === "boolean") {
      this.loop = meta.loop;
      this.loopFromMeta = true;
    }

    this.loopStart = typeof meta.start === "number" && meta.start > 0 ? meta.start : 0;
    this.loopEnd = typeof meta.end === "number" && meta.end > this.loopStart ? meta.end : 0;
  }
}
