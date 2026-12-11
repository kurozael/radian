import { useEffect, useRef, useState } from "preact/hooks";
import {
  Angles,
  BBox,
  Color,
  Component,
  Curve,
  CurveHandleMode,
  GameObject,
  Gradient,
  GradientBlendMode,
  Mixer,
  MixerHandle,
  ParticleFloat,
  ParticleFloatEvaluation,
  ParticleFloatType,
  ParticleGradient,
  ParticleGradientEvaluation,
  ParticleGradientType,
  ParticleVector3,
  RenderOptions,
  Resource,
  ResourceLibrary,
  Rotation,
  Sprite,
  TagSet,
  Transform,
  TypeLibrary,
  Vector2,
  Vector3,
  readValue,
  type CurveFrame,
  type CurveJson,
  type PropertyOptions,
  type SceneVolumeJson,
} from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import { ASSET_DRAG } from "./Hierarchy.tsx";
import { showAssetPicker } from "./AssetPicker.tsx";
import { assetColor, assetIcon, componentIcon, objectIcon } from "./icons.ts";
import { revealAsset } from "./actions.tsx";
import { closePopup, showPopup } from "./popup.tsx";
import { ColorPickerSwatch } from "./ColorPicker.tsx";
import "./property-editors.css";

/** How an editor reads and writes one value, so the same widgets edit components, transforms and arrays. */
export interface Binding {
  get(): unknown;
  /** Write a value. `continuous` writes skip undo; wrap them in begin/end. */
  set(value: unknown, continuous?: boolean): void;
  begin(): void;
  end(): void;
}

/** "fieldOfView" -> "Field Of View". */
export function humanize(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase());
}

const RESOURCE_EXTENSIONS: Record<string, string[]> = {
  model: [".model"],
  material: [".mat"],
  texture: [".png", ".jpg", ".jpeg"],
  sound: [".sound"],
  prefab: [".prefab"],
  scene: [".scene"],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;

  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Clean human-readable numeric formatting when a field is not focused. */
export function formatDisplayNumber(value: number, int: boolean, maxDecimals = 2): string {
  if (!Number.isFinite(value))
    return String(value);

  if (int)
    return String(Math.trunc(value));

  const normalized = Math.abs(value) < 1e-9 ? 0 : value;
  if (normalized === 0)
    return "0";

  const abs = Math.abs(normalized);
  const decimals = abs < 0.01 ? Math.max(maxDecimals, 4) : abs < 0.1 ? Math.max(maxDecimals, 3) : maxDecimals;
  return String(Number(normalized.toFixed(decimals)));
}

/** Exact numeric formatting shown while a number field is focused for editing. */
export function formatEditNumber(value: number, int: boolean): string {
  if (!Number.isFinite(value))
    return String(value);

  if (int)
    return String(Math.trunc(value));

  const normalized = Math.abs(value) < 1e-9 ? 0 : value;
  return String(Number(normalized.toFixed(6)));
}

/** Compact human-readable extent formatting for bounds readouts (e.g. 60000 -> "60k"). */
export function formatCompactExtent(value: number): string {
  if (!Number.isFinite(value))
    return String(value);

  const abs = Math.abs(value);
  if (abs >= 1_000_000)
    return `${Number((abs / 1_000_000).toFixed(1))}M`;
  if (abs >= 1000)
    return `${Number((abs / 1000).toFixed(1))}k`;
  return formatDisplayNumber(abs, false, 1);
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Options for {@link startNumberScrub}. */
export interface NumberScrubOptions {
  /** Starting numeric value when the pointer goes down. */
  value: number;
  /** Undo/continuous binding for the edited field. */
  binding: Binding;
  /** Whether values round to integers. */
  int?: boolean;
  /** Base increment per dragged pixel. */
  step?: number;
  /** Optional minimum clamp. */
  min?: number;
  /** Optional maximum clamp. */
  max?: number;
  /** Callback receiving each updated numeric value. */
  onChange: (value: number, continuous: boolean) => void;
  /** Optional callback notified when active scrubbing begins or ends. */
  onScrubStateChange?: (scrubbing: boolean) => void;
}

/** Clamp and optionally round a numeric property value. */
function clampNumber(value: number, int: boolean, min?: number, max?: number): number {
  return Math.min(max ?? Infinity, Math.max(min ?? -Infinity, int ? Math.round(value) : value));
}

/**
 * Begin horizontal drag-scrubbing on a label or axis badge; handles both pointerup and pointercancel
 * so listeners never leak and continuous undo steps always close cleanly.
 * Shift slows scrubbing for fine adjustment; Alt or Ctrl speeds it up for coarse adjustment.
 */
export function startNumberScrub(e: PointerEvent, options: NumberScrubOptions): void {
  if (e.button !== 0)
    return;

  e.preventDefault();
  const target = e.currentTarget as HTMLElement;
  target.setPointerCapture?.(e.pointerId);
  const startX = e.clientX;
  const startValue = Number.isFinite(options.value) ? options.value : 0;
  const int = options.int ?? false;
  const unit = options.step ?? (int ? 1 : Math.max(0.01, Math.abs(startValue) * 0.01 || 0.1));
  let moved = false;
  let prevCursor = "";

  const onMove = (ev: PointerEvent) => {
    const dx = ev.clientX - startX;
    if (!moved && Math.abs(dx) < 2)
      return;

    if (!moved) {
      moved = true;
      prevCursor = document.body.style.cursor;
      document.body.style.cursor = "ew-resize";
      options.onScrubStateChange?.(true);
      options.binding.begin();
    }

    const scale = ev.shiftKey ? 0.1 : ev.altKey || ev.ctrlKey ? 10 : 1;
    options.onChange(clampNumber(startValue + dx * unit * scale, int, options.min, options.max), true);
  };

  const finish = () => {
    target.removeEventListener("pointermove", onMove);
    target.removeEventListener("pointerup", finish);
    target.removeEventListener("pointercancel", finish);
    if (moved) {
      document.body.style.cursor = prevCursor;
      options.onScrubStateChange?.(false);
      options.binding.end();
    }
  };

  target.addEventListener("pointermove", onMove);
  target.addEventListener("pointerup", finish);
  target.addEventListener("pointercancel", finish);
}

/** A number box whose label (or axis letter) scrubs the value when dragged. */
export function NumberInput({
  value,
  onChange,
  binding,
  int = false,
  step,
  min,
  max,
  disabled = false,
  scrubLabel,
  unit,
  displayDecimals,
  onScrubStateChange,
  className,
  ariaLabel,
}: {
  value: number;
  onChange: (value: number, continuous: boolean) => void;
  binding: Binding;
  int?: boolean;
  step?: number;
  min?: number;
  max?: number;
  disabled?: boolean;
  scrubLabel?: preact.ComponentChildren;
  unit?: string;
  displayDecimals?: number;
  onScrubStateChange?: (scrubbing: boolean) => void;
  className?: string;
  ariaLabel?: string;
}) {
  const decimals = displayDecimals ?? (step !== undefined && step > 0 && step < 0.01 ? 3 : 2);
  const [text, setText] = useState(formatDisplayNumber(value, int, decimals));
  const focused = useRef(false);
  const dirty = useRef(false);
  const cancelled = useRef(false);

  useEffect(() => {
    if (!focused.current)
      setText(formatDisplayNumber(value, int, decimals));
  }, [value, int, decimals]);

  const clamp = (v: number) => clampNumber(v, int, min, max);

  const commit = (raw: string) => {
    let cleaned = raw.trim();
    if (unit && cleaned.endsWith(unit))
      cleaned = cleaned.slice(0, -unit.length).trim();

    // Allow simple maths in number fields, like the engine inspector.
    let parsed = Number(cleaned);
    if (Number.isNaN(parsed) && /^[\d\s+\-*/().]+$/.test(cleaned)) {
      try {
        parsed = Number(Function(`"use strict"; return (${cleaned});`)());
      } catch {
        parsed = NaN;
      }
    }

    if (!Number.isNaN(parsed) && Number.isFinite(parsed) && parsed !== value) {
      const next = clamp(parsed);
      setText(formatDisplayNumber(next, int, decimals));
      onChange(next, false);
    } else {
      setText(formatDisplayNumber(value, int, decimals));
    }
  };

  const input = (
    <input
      class={className ?? (scrubLabel ? undefined : "field num-field")}
      value={text}
      disabled={disabled}
      aria-label={ariaLabel}
      onFocus={(e) => {
        focused.current = true;
        dirty.current = false;
        cancelled.current = false;
        const exact = formatEditNumber(value, int);
        const el = e.currentTarget as HTMLInputElement;
        el.value = exact;
        setText(exact);
        el.select();
      }}
      onInput={(e) => {
        dirty.current = true;
        setText((e.currentTarget as HTMLInputElement).value);
      }}
      onBlur={(e) => {
        if (!focused.current)
          return;
        focused.current = false;
        if (cancelled.current || !dirty.current) {
          cancelled.current = false;
          dirty.current = false;
          setText(formatDisplayNumber(value, int, decimals));
          return;
        }
        dirty.current = false;
        commit((e.currentTarget as HTMLInputElement).value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          (e.currentTarget as HTMLInputElement).blur();
        } else if (e.key === "Escape") {
          cancelled.current = true;
          dirty.current = false;
          setText(formatDisplayNumber(value, int, decimals));
          (e.currentTarget as HTMLInputElement).blur();
        } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !disabled) {
          e.preventDefault();
          const base = step ?? (int ? 1 : 0.1);
          const scale = e.shiftKey ? 0.1 : e.altKey || e.ctrlKey ? 10 : 1;
          const dir = e.key === "ArrowUp" ? 1 : -1;
          const current = Number(text);
          const next = clamp((Number.isFinite(current) ? current : value) + dir * base * scale);
          dirty.current = true;
          setText(focused.current ? formatEditNumber(next, int) : formatDisplayNumber(next, int, decimals));
          onChange(next, false);
        }
        e.stopPropagation();
      }}
    />
  );

  if (!scrubLabel) {
    if (!unit)
      return input;
    return (
      <div class="num-unit-wrap">
        {input}
        <span class="axis-unit" aria-hidden="true">
          {unit}
        </span>
      </div>
    );
  }

  return (
    <>
      <span
        class="axis-chip"
        title="Drag to scrub (Shift: fine, Alt/Ctrl: coarse)"
        onPointerDown={
          disabled
            ? undefined
            : (e) => startNumberScrub(e, { value, binding, int, step, min, max, onChange, onScrubStateChange })
        }
      >
        {scrubLabel}
      </span>
      {input}
      {unit && (
        <span class="axis-unit" aria-hidden="true">
          {unit}
        </span>
      )}
    </>
  );
}

/** Buffered string input that preserves local typing across play-mode revision ticks. */
function BufferedStringField({
  value,
  placeholder,
  disabled,
  textArea,
  onCommit,
}: {
  value: string;
  placeholder?: string;
  disabled?: boolean;
  textArea?: boolean;
  onCommit: (next: string) => void;
}) {
  const [text, setText] = useState(value);
  const focused = useRef(false);
  const cancelled = useRef(false);

  useEffect(() => {
    if (!focused.current)
      setText(value);
  }, [value]);

  const common = {
    class: "field",
    value: text,
    placeholder,
    disabled,
    onFocus: () => {
      focused.current = true;
      cancelled.current = false;
    },
    onInput: (e: Event) => setText((e.currentTarget as HTMLInputElement | HTMLTextAreaElement).value),
    onBlur: (e: Event) => {
      focused.current = false;
      if (cancelled.current) {
        cancelled.current = false;
        setText(value);
        return;
      }
      const next = (e.currentTarget as HTMLInputElement | HTMLTextAreaElement).value;
      if (next !== value)
        onCommit(next);
    },
    onKeyDown: (e: KeyboardEvent) => {
      e.stopPropagation();
      if (!textArea && e.key === "Enter") {
        (e.currentTarget as HTMLInputElement).blur();
      } else if (e.key === "Escape") {
        cancelled.current = true;
        setText(value);
        (e.currentTarget as HTMLElement).blur();
      }
    },
  };

  return textArea ? <textarea {...common} /> : <input {...common} />;
}

const AXIS_CLASSES = ["x", "y", "z", "w"] as const;

/** Multi-axis vector editor with color-coded scrubbable chips (X/Y/Z/W or P/Y/R). */
export function VectorInput({
  values,
  labels,
  binding,
  build,
  min,
  max,
  step,
  unit,
  displayDecimals,
  disabled = false,
  ariaPrefix,
  onAxisChange,
}: {
  values: number[];
  labels: string[];
  binding: Binding;
  build: (values: number[]) => unknown;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  displayDecimals?: number;
  disabled?: boolean;
  ariaPrefix?: string;
  onAxisChange?: (index: number, next: number, continuous: boolean) => void;
}) {
  const [scrubbingIdx, setScrubbingIdx] = useState<number | null>(null);

  return (
    <div class={`vector n${values.length}`}>
      {values.map((v, i) => (
        <div
          class={`axis ${AXIS_CLASSES[i] ?? "w"}${disabled ? " disabled" : ""}${scrubbingIdx === i ? " scrubbing" : ""}`}
          key={i}
        >
          <NumberInput
            value={v}
            binding={binding}
            scrubLabel={labels[i]}
            min={min}
            max={max}
            step={step}
            unit={unit}
            displayDecimals={displayDecimals}
            disabled={disabled}
            ariaLabel={ariaPrefix ? `${ariaPrefix} ${labels[i]}` : labels[i]}
            onScrubStateChange={(active) => setScrubbingIdx(active ? i : null)}
            onChange={(next, continuous) => {
              if (onAxisChange) {
                onAxisChange(i, next, continuous);
                return;
              }
              const copy = values.slice();
              copy[i] = next;
              binding.set(build(copy), continuous);
            }}
          />
        </div>
      ))}
    </div>
  );
}

/* ==========================================================================
   BBox Parsing, Serialization & Editor
   ========================================================================== */

/** Recognized runtime shapes for an axis-aligned bounding box property. */
export type BBoxShape = "instance" | "pascalString" | "camelString" | "camelVector" | "pascalVector";

/** Parsed representation of a BBox value along with its original serialization shape. */
export interface ParsedBBox {
  mins: Vector3;
  maxs: Vector3;
  shape: BBoxShape;
  original: unknown;
}

function parseVector3Like(raw: unknown): Vector3 | null {
  if (raw instanceof Vector3)
    return raw;

  if (typeof raw === "string") {
    const parts = raw.split(",").map((p) => Number(p.trim()));
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite))
      return new Vector3(parts[0], parts[1], parts[2]);
    return null;
  }

  if (isPlainRecord(raw)) {
    const x = raw.x ?? raw.X;
    const y = raw.y ?? raw.Y;
    const z = raw.z ?? raw.Z;
    if (typeof x === "number" && typeof y === "number" && typeof z === "number")
      return new Vector3(x, y, z);
  }

  return null;
}

/** True when `value` is a `BBox` instance or a serialized `{ Mins, Maxs }` / `{ mins, maxs }` box. */
export function isBBoxLike(value: unknown): boolean {
  return parseBBoxValue(value) !== null;
}

/** Parse a `BBox` instance or `{ Mins, Maxs }` / `{ mins, maxs }` object into vectors and its shape tag. */
export function parseBBoxValue(value: unknown): ParsedBBox | null {
  if (value instanceof BBox)
    return { mins: value.mins, maxs: value.maxs, shape: "instance", original: value };

  if (!isPlainRecord(value))
    return null;

  // Exclude SceneVolumeJson which carries Box alongside Type/Sphere/Capsule.
  if ("Type" in value || "Sphere" in value || "Capsule" in value)
    return null;

  if ("Mins" in value && "Maxs" in value) {
    const mins = parseVector3Like(value.Mins);
    const maxs = parseVector3Like(value.Maxs);
    if (!mins || !maxs)
      return null;
    const shape: BBoxShape = typeof value.Mins === "string" || typeof value.Maxs === "string" ? "pascalString" : "pascalVector";
    return { mins, maxs, shape, original: value };
  }

  if ("mins" in value && "maxs" in value) {
    const mins = parseVector3Like(value.mins);
    const maxs = parseVector3Like(value.maxs);
    if (!mins || !maxs)
      return null;
    const shape: BBoxShape = typeof value.mins === "string" || typeof value.maxs === "string" ? "camelString" : "camelVector";
    return { mins, maxs, shape, original: value };
  }

  return null;
}

/** Emit a BBox back in the exact shape the component property expects. */
export function serializeBBoxValue(mins: Vector3, maxs: Vector3, shape: BBoxShape, original?: unknown): unknown {
  const base = isPlainRecord(original) ? original : {};
  switch (shape) {
    case "instance":
      return new BBox(mins, maxs);
    case "pascalString":
      return { ...base, Mins: mins.toString(), Maxs: maxs.toString() };
    case "camelString":
      return { ...base, mins: mins.toString(), maxs: maxs.toString() };
    case "camelVector":
      return { ...base, mins, maxs };
    case "pascalVector":
      return { ...base, Mins: mins, Maxs: maxs };
  }
}

/** Convert Min/Max corners to Center and Size vectors. */
export function bboxToCenterSize(mins: Vector3, maxs: Vector3): { center: Vector3; size: Vector3 } {
  return {
    center: mins.add(maxs).mul(0.5),
    size: maxs.sub(mins),
  };
}

/** Convert Center and Size vectors to Min/Max corners. */
export function centerSizeToBBox(center: Vector3, size: Vector3): { mins: Vector3; maxs: Vector3 } {
  const half = size.mul(0.5);
  return {
    mins: center.sub(half),
    maxs: center.add(half),
  };
}

/** Tactile two-row BBox editor with Center/Size (default) and Min/Max modes, origin centering, and uniform size lock. */
export function BBoxEditor({
  value,
  binding,
  disabled = false,
}: {
  value: unknown;
  binding: Binding;
  disabled?: boolean;
}) {
  const [mode, setMode] = useState<"centersize" | "minmax">("centersize");
  const [uniformSize, setUniformSize] = useState(false);
  const sizeAnchorRef = useRef<Vector3 | null>(null);
  const parsed = parseBBoxValue(value) ?? {
    mins: Vector3.zero,
    maxs: Vector3.zero,
    shape: "instance" as BBoxShape,
    original: value,
  };

  const { mins, maxs, shape, original } = parsed;
  const { center, size } = bboxToCenterSize(mins, maxs);

  const emit = (nextMins: Vector3, nextMaxs: Vector3, continuous = false) => {
    binding.set(serializeBBoxValue(nextMins, nextMaxs, shape, original), continuous);
  };

  const makeRowBinding = (apply: (v: Vector3, continuous?: boolean) => void, onBegin?: () => void, onEnd?: () => void): Binding => ({
    get: () => parsed,
    set: (next, continuous) => apply(next as Vector3, continuous),
    begin: () => {
      onBegin?.();
      binding.begin();
    },
    end: () => {
      onEnd?.();
      binding.end();
    },
  });

  const minBinding = makeRowBinding((nextMins, continuous) => emit(nextMins, maxs, continuous));
  const maxBinding = makeRowBinding((nextMaxs, continuous) => emit(mins, nextMaxs, continuous));
  const centerBinding = makeRowBinding((nextCenter, continuous) => {
    const next = centerSizeToBBox(nextCenter, size);
    emit(next.mins, next.maxs, continuous);
  });
  const sizeBinding = makeRowBinding(
    (nextSize, continuous) => {
      const clamped = new Vector3(Math.max(0, nextSize.x), Math.max(0, nextSize.y), Math.max(0, nextSize.z));
      const next = centerSizeToBBox(center, clamped);
      emit(next.mins, next.maxs, continuous);
    },
    () => {
      sizeAnchorRef.current = new Vector3(size.x, size.y, size.z);
    },
    () => {
      sizeAnchorRef.current = null;
    },
  );

  const onSizeAxisChange = (index: number, nextVal: number, continuous: boolean) => {
    const clampedVal = Math.max(0, nextVal);
    if (!uniformSize) {
      const copy = [size.x, size.y, size.z];
      copy[index] = clampedVal;
      sizeBinding.set(new Vector3(copy[0], copy[1], copy[2]), continuous);
      return;
    }

    const base = sizeAnchorRef.current ?? size;
    const baseAxis = index === 0 ? base.x : index === 1 ? base.y : base.z;
    const isUniformBase = Math.abs(base.x - base.y) < 1e-4 && Math.abs(base.y - base.z) < 1e-4;
    if (isUniformBase || Math.abs(baseAxis) < 1e-5) {
      sizeBinding.set(new Vector3(clampedVal, clampedVal, clampedVal), continuous);
      return;
    }

    const ratio = clampedVal / baseAxis;
    sizeBinding.set(
      new Vector3(
        index === 0 ? clampedVal : Math.max(0, base.x * ratio),
        index === 1 ? clampedVal : Math.max(0, base.y * ratio),
        index === 2 ? clampedVal : Math.max(0, base.z * ratio),
      ),
      continuous,
    );
  };

  const isCentered = Math.abs(center.x) < 1e-5 && Math.abs(center.y) < 1e-5 && Math.abs(center.z) < 1e-5;
  const centerAtOrigin = () => {
    const next = centerSizeToBBox(Vector3.zero, size);
    emit(next.mins, next.maxs, false);
  };

  const sizeCompact = `${formatCompactExtent(size.x)} x ${formatCompactExtent(size.y)} x ${formatCompactExtent(size.z)}`;
  const sizeExact = `${formatDisplayNumber(Math.abs(size.x), false)} x ${formatDisplayNumber(Math.abs(size.y), false)} x ${formatDisplayNumber(Math.abs(size.z), false)}`;

  return (
    <div class="pe-bbox">
      <div class="pe-bbox-head">
        <span class="pe-bbox-meta" title={`Extent: ${sizeExact}`}>
          {sizeCompact}
        </span>
        <div class="pe-bbox-actions">
          <button
            type="button"
            class="pe-bbox-action-btn"
            aria-label="Center at Origin"
            title="Center bounds at origin (0, 0, 0)"
            disabled={disabled || isCentered}
            onClick={centerAtOrigin}
          >
            <span class="icon">filter_center_focus</span>
          </button>
          <div class="pe-segmented" role="group" aria-label="Bounds Edit Mode">
            <button
              type="button"
              class={`pe-seg-btn${mode === "centersize" ? " active" : ""}`}
              onClick={() => setMode("centersize")}
            >
              Center / Size
            </button>
            <button
              type="button"
              class={`pe-seg-btn${mode === "minmax" ? " active" : ""}`}
              onClick={() => setMode("minmax")}
            >
              Min / Max
            </button>
          </div>
        </div>
      </div>
      <div class="pe-bbox-grid">
        {mode === "centersize" ? (
          <>
            <div class="pe-bbox-row" key="center">
              <span class="pe-bbox-label">Center</span>
              <VectorInput
                values={[center.x, center.y, center.z]}
                labels={["X", "Y", "Z"]}
                binding={centerBinding}
                disabled={disabled}
                ariaPrefix="Center"
                build={(a) => new Vector3(a[0], a[1], a[2])}
              />
            </div>
            <div class="pe-bbox-row" key="size">
              <div class="pe-bbox-label-wrap">
                <span class="pe-bbox-label">Size</span>
                <button
                  type="button"
                  class={`pe-lock-btn${uniformSize ? " active" : ""}`}
                  aria-pressed={uniformSize}
                  aria-label={uniformSize ? "Unlock uniform size" : "Lock uniform size"}
                  title={uniformSize ? "Uniform size locked (click to unlock)" : "Lock uniform cube / proportional size"}
                  disabled={disabled}
                  onClick={() => setUniformSize(!uniformSize)}
                >
                  <span class="icon">{uniformSize ? "link" : "link_off"}</span>
                </button>
              </div>
              <VectorInput
                values={[size.x, size.y, size.z]}
                labels={["X", "Y", "Z"]}
                binding={sizeBinding}
                min={0}
                disabled={disabled}
                ariaPrefix="Size"
                onAxisChange={onSizeAxisChange}
                build={(a) => new Vector3(a[0], a[1], a[2])}
              />
            </div>
          </>
        ) : (
          <>
            <div class="pe-bbox-row" key="min">
              <span class="pe-bbox-label">Min</span>
              <VectorInput
                values={[mins.x, mins.y, mins.z]}
                labels={["X", "Y", "Z"]}
                binding={minBinding}
                disabled={disabled}
                ariaPrefix="Min"
                build={(a) => new Vector3(a[0], a[1], a[2])}
              />
            </div>
            <div class="pe-bbox-row" key="max">
              <span class="pe-bbox-label">Max</span>
              <VectorInput
                values={[maxs.x, maxs.y, maxs.z]}
                labels={["X", "Y", "Z"]}
                binding={maxBinding}
                disabled={disabled}
                ariaPrefix="Max"
                build={(a) => new Vector3(a[0], a[1], a[2])}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ==========================================================================
   Color Parsing, Formatting & Editor
   ========================================================================== */

/** Format a Color's RGB channels as uppercase `#RRGGBB` (clamped to displayable 0-1 range). */
export function formatColorHex(color: Color): string {
  const byte = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, "0").toUpperCase();
  return `#${byte(color.r)}${byte(color.g)}${byte(color.b)}`;
}

/** True when any RGB channel exceeds 1.0 (HDR color). */
export function isHdrColor(color: Color): boolean {
  return color.r > 1 || color.g > 1 || color.b > 1;
}

/**
 * Parse user color input (`#RGB`, `#RRGGBB`, `#RRGGBBAA`, bare `RRGGBB`, or engine `"r,g,b[,a]"`).
 * Preserves `fallbackAlpha` when the input does not specify an alpha channel.
 */
export function parseColorInput(raw: string, fallbackAlpha = 1): Color | null {
  const trimmed = raw.trim();
  if (!trimmed)
    return null;

  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) {
    const parsed = Color.tryParse(`#${trimmed}`);
    return parsed ? parsed.withAlpha(fallbackAlpha) : null;
  }

  if (/^[0-9a-fA-F]{8}$/.test(trimmed))
    return Color.tryParse(`#${trimmed}`);

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    const parsed = Color.tryParse(trimmed);
    if (!parsed)
      return null;
    const hasAlpha = hex.length === 4 || hex.length === 8;
    return hasAlpha ? parsed : parsed.withAlpha(fallbackAlpha);
  }

  const parts = trimmed.split(",").map((s) => Number(s.trim()));
  if (parts.length >= 3 && parts.every(Number.isFinite))
    return new Color(parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : fallbackAlpha);

  return null;
}

/** Polished Color editor with split opaque/alpha swatch, clean `#RRGGBB` hex input, and scrubbable Alpha (%). */
export function ColorInput({
  value,
  binding,
  disabled = false,
}: {
  value: Color;
  binding: Binding;
  disabled?: boolean;
}) {
  const color = value instanceof Color ? value : Color.parse(String(value ?? "1,1,1,1"));
  const hex = formatColorHex(color);
  const alphaPct = Math.round(clamp01(color.a) * 100);
  const hdr = isHdrColor(color);

  const [hexText, setHexText] = useState(hex);
  const focused = useRef(false);
  const cancelled = useRef(false);

  useEffect(() => {
    if (!focused.current)
      setHexText(hex);
  }, [hex]);

  const commitHex = (raw: string) => {
    const parsed = parseColorInput(raw, color.a);
    if (parsed) {
      binding.set(parsed, false);
      setHexText(formatColorHex(parsed));
    } else {
      setHexText(hex);
    }
  };

  const setAlpha = (pct: number, continuous: boolean) => {
    const clamped = Math.min(100, Math.max(0, Math.round(pct)));
    binding.set(new Color(color.r, color.g, color.b, clamped / 100), continuous);
  };

  const alphaBinding: Binding = {
    get: () => alphaPct,
    set: (v, continuous) => setAlpha(Number(v), !!continuous),
    begin: binding.begin,
    end: binding.end,
  };

  return (
    <div class="pe-color">
      <ColorPickerSwatch
        color={color}
        binding={binding}
        disabled={disabled}
        hdr={hdr}
        ariaLabel="Color Picker"
        onChange={(next, continuous) => binding.set(next, continuous)}
      />
      <input
        class="field mono pe-color-hex"
        aria-label="Color Hex"
        value={hexText}
        disabled={disabled}
        title="Hex color (#RRGGBB, #RRGGBBAA, or r,g,b,a)"
        onFocus={(e) => {
          focused.current = true;
          cancelled.current = false;
          (e.currentTarget as HTMLInputElement).select();
        }}
        onInput={(e) => setHexText((e.currentTarget as HTMLInputElement).value)}
        onBlur={(e) => {
          focused.current = false;
          if (cancelled.current) {
            cancelled.current = false;
            setHexText(hex);
            return;
          }
          commitHex((e.currentTarget as HTMLInputElement).value);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            (e.currentTarget as HTMLInputElement).blur();
          } else if (e.key === "Escape") {
            cancelled.current = true;
            setHexText(hex);
            (e.currentTarget as HTMLInputElement).blur();
          }
        }}
      />
      <div class="pe-color-alpha" title="Alpha opacity (0 to 100%)">
        <span
          class="pe-color-alpha-label"
          title="Drag to scrub Alpha (Shift: fine, Alt/Ctrl: coarse)"
          onPointerDown={
            disabled
              ? undefined
              : (e) =>
                  startNumberScrub(e, {
                    value: alphaPct,
                    binding: alphaBinding,
                    int: true,
                    step: 1,
                    min: 0,
                    max: 100,
                    onChange: (next, continuous) => setAlpha(next, continuous),
                  })
          }
        >
          A
        </span>
        <NumberInput
          value={alphaPct}
          binding={alphaBinding}
          int
          step={1}
          min={0}
          max={100}
          disabled={disabled}
          className="pe-color-alpha-input"
          ariaLabel="Color Alpha"
          onChange={(next, continuous) => setAlpha(next, continuous)}
        />
        <span class="pe-color-alpha-unit">%</span>
      </div>
      {hdr && (
        <span class="pe-hdr-badge" title={`HDR float RGB: ${color.toString()}`}>
          HDR
        </span>
      )}
    </div>
  );
}

/* ==========================================================================
   TagSet Chip Editor
   ========================================================================== */

/** Parse a `TagSet`, comma-separated string, or string array into deduplicated lowercase tags. */
export function parseTagList(value: unknown): string[] {
  const raw =
    value instanceof TagSet
      ? [...value]
      : Array.isArray(value)
        ? value.map(String)
        : typeof value === "string"
          ? value.split(",")
          : [];

  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const tag = item.trim().toLowerCase();
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      result.push(tag);
    }
  }

  return result;
}

/** Build a `TagSet` from a list of tag strings. */
export function buildTagSet(tags: readonly string[]): TagSet {
  return new TagSet(tags);
}

/** Removable tag chips with an inline input to add tags on Enter or comma. */
export function TagSetEditor({
  value,
  onChange,
  placeholder = "Add tag...",
  disabled = false,
}: {
  value: unknown;
  onChange: (tags: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const tags = parseTagList(value);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const addFromText = (raw: string) => {
    const pieces = raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (pieces.length === 0) {
      setDraft("");
      return;
    }

    const next = [...tags];
    let changed = false;
    for (const tag of pieces) {
      if (!next.includes(tag)) {
        next.push(tag);
        changed = true;
      }
    }

    setDraft("");
    if (changed)
      onChange(next);
  };

  const removeTag = (tag: string) => {
    onChange(tags.filter((t) => t !== tag));
  };

  return (
    <div
      class="pe-tags"
      onClick={() => {
        if (!disabled)
          inputRef.current?.focus();
      }}
    >
      {tags.map((tag) => (
        <span class="pe-tag-chip" key={tag}>
          <span class="pe-tag-text" title={tag}>
            {tag}
          </span>
          {!disabled && (
            <button
              type="button"
              class="pe-tag-remove"
              title={`Remove tag ${tag}`}
              aria-label={`Remove tag ${tag}`}
              onClick={(e) => {
                e.stopPropagation();
                removeTag(tag);
              }}
            >
              <span class="icon">close</span>
            </button>
          )}
        </span>
      ))}
      {!disabled && (
        <input
          ref={inputRef}
          class="pe-tag-input"
          value={draft}
          placeholder={tags.length === 0 ? placeholder : "+ tag"}
          aria-label="Add Tag"
          onInput={(e) => {
            const val = (e.currentTarget as HTMLInputElement).value;
            if (val.includes(","))
              addFromText(val);
            else
              setDraft(val);
          }}
          onBlur={(e) => {
            const val = (e.currentTarget as HTMLInputElement).value;
            if (val.trim())
              addFromText(val);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            const el = e.currentTarget as HTMLInputElement;
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              addFromText(el.value);
            } else if (e.key === "Backspace" && !el.value && tags.length > 0) {
              removeTag(tags[tags.length - 1]);
            } else if (e.key === "Escape") {
              setDraft("");
              el.blur();
            }
          }}
        />
      )}
    </div>
  );
}

/* ==========================================================================
   Resource & Reference Editors
   ========================================================================== */

function basenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function ResourceInput({
  value,
  kind,
  binding,
  disabled = false,
}: {
  value: unknown;
  kind: string;
  binding: Binding;
  disabled?: boolean;
}) {
  const [over, setOver] = useState(false);
  const [editingPath, setEditingPath] = useState(false);
  const path = value instanceof Resource ? value.path : typeof value === "string" ? value : "";
  const extensions = RESOURCE_EXTENSIONS[kind] ?? [];

  const assign = (newPath: string | null) => {
    if (newPath === null) {
      binding.set(null);
      return;
    }

    readValue(newPath, { kind: "resource", resource: kind }, value, null, (v) => binding.set(v));
  };

  if (editingPath && !disabled) {
    return (
      <div class="pe-pill-field">
        <input
          class="field mono"
          style={{ border: 0, height: "20px", boxShadow: "none", padding: "0 2px" }}
          value={path}
          placeholder="assets/..."
          ref={(el) => el?.focus()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              const text = (e.currentTarget as HTMLInputElement).value.trim();
              assign(text ? ResourceLibrary.normalizePath(text) : null);
              setEditingPath(false);
            } else if (e.key === "Escape") {
              setEditingPath(false);
            }
          }}
          onBlur={(e) => {
            const text = (e.currentTarget as HTMLInputElement).value.trim();
            const normalized = text ? ResourceLibrary.normalizePath(text) : null;
            if ((normalized ?? "") !== path)
              assign(normalized);
            setEditingPath(false);
          }}
        />
      </div>
    );
  }

  const label = path ? basenameOf(path) : `None (${kind || "Asset"})`;
  const icon = path ? assetIcon(path) : "draft";
  const color = path ? assetColor(path) : "var(--text-faint)";

  return (
    <div
      class={`pe-pill-field${over ? " drop-target" : ""}`}
      title={path || "Click to browse or drop an asset"}
      onDragOver={(e) => {
        if (disabled)
          return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (disabled)
          return;
        e.preventDefault();
        setOver(false);
        const dropped = e.dataTransfer?.getData(ASSET_DRAG);
        if (dropped && (extensions.length === 0 || extensions.some((ext) => dropped.toLowerCase().endsWith(ext))))
          assign(dropped);
      }}
    >
      <button
        type="button"
        class="pe-pill-main"
        disabled={disabled}
        onClick={() => showAssetPicker(extensions, (picked) => assign(picked))}
        onDblClick={(e) => {
          e.stopPropagation();
          if (!disabled)
            setEditingPath(true);
        }}
      >
        <span class="icon" style={{ color }}>
          {icon}
        </span>
        <span class={`pe-pill-name${path ? "" : " empty"}`}>{label}</span>
      </button>
      <div class="pe-pill-actions">
        {path && (
          <button type="button" class="pe-mini-btn" title="Reveal in Asset Browser" onClick={() => revealAsset(path)}>
            <span class="icon">my_location</span>
          </button>
        )}
        {!disabled && (
          <button
            type="button"
            class="pe-mini-btn"
            title="Browse Assets"
            onClick={() => showAssetPicker(extensions, (picked) => assign(picked))}
          >
            <span class="icon">folder_open</span>
          </button>
        )}
        {path && !disabled && (
          <button type="button" class="pe-mini-btn danger" title="Clear Asset" onClick={() => assign(null)}>
            <span class="icon">close</span>
          </button>
        )}
      </div>
    </div>
  );
}

/** Collect all GameObjects in the active scene in hierarchy order. */
function collectSceneObjects(root: readonly GameObject[]): GameObject[] {
  const list: GameObject[] = [];
  const walk = (nodes: readonly GameObject[]) => {
    for (const node of nodes) {
      list.push(node);
      if (node.children.length)
        walk(node.children);
    }
  };
  walk(root);
  return list;
}

/** Searchable popup to pick a scene GameObject or Component reference. */
function ReferencePickerPopup({
  kind,
  baseType,
  onPick,
}: {
  kind: "gameobject" | "component";
  baseType?: PropertyOptions["baseType"];
  onPick: (target: GameObject | Component | null) => void;
}) {
  const [query, setQuery] = useState("");
  const doc = editor.active.value;
  const objects = doc ? collectSceneObjects(doc.scene.children) : [];
  const lower = query.trim().toLowerCase();

  const entries: Array<{ key: string; label: string; hint: string; icon: string; color: string; value: GameObject | Component }> = [];
  if (kind === "gameobject") {
    for (const go of objects) {
      if (lower && !go.name.toLowerCase().includes(lower))
        continue;
      const spec = objectIcon(go);
      entries.push({ key: go.id, label: go.name, hint: go.parent ? go.parent.name : "Root", icon: spec.icon, color: spec.color, value: go });
    }
  } else {
    for (const go of objects) {
      for (const comp of go.components) {
        if (baseType && !(comp instanceof baseType))
          continue;
        const typeName = TypeLibrary.get(comp.constructor)?.className ?? comp.constructor.name;
        const haystack = `${go.name} ${typeName}`.toLowerCase();
        if (lower && !haystack.includes(lower))
          continue;
        const spec = componentIcon(comp);
        entries.push({ key: comp.id, label: go.name, hint: typeName, icon: spec.icon, color: spec.color, value: comp });
      }
    }
  }

  return (
    <div class="pe-ref-picker">
      <div class="search-field">
        <span class="icon">search</span>
        <input
          placeholder={kind === "gameobject" ? "Search objects..." : "Search components..."}
          value={query}
          ref={(el) => el?.focus()}
          onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") closePopup();
            if (e.key === "Enter" && entries[0]) {
              onPick(entries[0].value);
              closePopup();
            }
          }}
        />
      </div>
      <div class="pe-ref-list">
        <div
          class="menu-item"
          onClick={() => {
            onPick(null);
            closePopup();
          }}
        >
          <span class="icon">block</span>
          <span class="label">None</span>
        </div>
        {entries.slice(0, 200).map((entry) => (
          <div
            key={entry.key}
            class="menu-item"
            onClick={() => {
              onPick(entry.value);
              closePopup();
            }}
          >
            <span class="icon" style={{ color: entry.color }}>
              {entry.icon}
            </span>
            <span class="label">{entry.label}</span>
            <span class="hint">{entry.hint}</span>
          </div>
        ))}
        {entries.length === 0 && <div class="empty-hint">No matching {kind === "gameobject" ? "objects" : "components"}</div>}
      </div>
    </div>
  );
}

function ReferenceInput({
  value,
  kind,
  baseType,
  binding,
  disabled = false,
}: {
  value: unknown;
  kind: "gameobject" | "component";
  baseType?: PropertyOptions["baseType"];
  binding: Binding;
  disabled?: boolean;
}) {
  const [over, setOver] = useState(false);
  const doc = editor.active.value;
  const go = value instanceof GameObject ? value : value instanceof Component ? value.gameObject : null;
  const compType = value instanceof Component ? TypeLibrary.get(value.constructor)?.className ?? value.constructor.name : null;
  const spec = value instanceof Component ? componentIcon(value) : go ? objectIcon(go) : null;

  const openPicker = (anchor: HTMLElement) => {
    if (disabled)
      return;
    const rect = anchor.getBoundingClientRect();
    showPopup(
      rect.left,
      rect.bottom + 4,
      <ReferencePickerPopup kind={kind} baseType={baseType} onPick={(picked) => binding.set(picked)} />,
      { anchor, key: `ref-picker:${kind}` },
    );
  };

  return (
    <div
      class={`pe-pill-field${over ? " drop-target" : ""}`}
      title={go ? (compType ? `${go.name} (${compType})` : go.name) : "Click to pick or drag from Hierarchy"}
      onDragOver={(e) => {
        if (disabled)
          return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (disabled)
          return;
        e.preventDefault();
        setOver(false);
        const ids = e.dataTransfer?.getData("application/x-vast-objects");
        const target = ids ? doc?.scene.findObject(ids.split(",")[0]) : null;
        if (!target)
          return;

        if (kind === "gameobject") {
          binding.set(target);
        } else {
          const match = baseType ? target.components.find((c) => c instanceof baseType) : target.components[0];
          binding.set(match ?? null);
        }
      }}
    >
      <button type="button" class="pe-pill-main" disabled={disabled} onClick={(e) => openPicker(e.currentTarget)}>
        <span class="icon" style={{ color: spec?.color ?? "var(--text-faint)" }}>
          {spec?.icon ?? (kind === "gameobject" ? "deployed_code" : "extension")}
        </span>
        <span class={`pe-pill-name${go ? "" : " empty"}`}>{go ? go.name : `None (${kind === "gameobject" ? "Object" : "Component"})`}</span>
        {compType && <span class="pe-pill-badge">{compType}</span>}
      </button>
      <div class="pe-pill-actions">
        {go && (
          <button type="button" class="pe-mini-btn" title="Select in Hierarchy" onClick={() => doc?.select([go])}>
            <span class="icon">my_location</span>
          </button>
        )}
        {!disabled && (
          <button type="button" class="pe-mini-btn" title="Pick from Scene" onClick={(e) => openPicker(e.currentTarget)}>
            <span class="icon">ads_click</span>
          </button>
        )}
        {value != null && !disabled && (
          <button type="button" class="pe-mini-btn danger" title="Clear Reference" onClick={() => binding.set(null)}>
            <span class="icon">close</span>
          </button>
        )}
      </div>
    </div>
  );
}

/* ==========================================================================
   RangedFloat, Curve, Gradient & Particle Value Editors
   ========================================================================== */

interface RangedFloatShape {
  min: number;
  max: number;
  fixed?: boolean;
  pascal: boolean;
  hasFixedKey: boolean;
  original: Record<string, unknown>;
}

function parseRangedFloatLike(value: unknown): RangedFloatShape | null {
  if (!isPlainRecord(value))
    return null;

  const keys = Object.keys(value);
  if (keys.length < 2 || keys.length > 3)
    return null;

  const allowed = new Set(["min", "max", "fixed", "Min", "Max", "Fixed"]);
  if (!keys.every((k) => allowed.has(k)))
    return null;

  if (typeof value.min === "number" && typeof value.max === "number") {
    return {
      min: value.min,
      max: value.max,
      fixed: typeof value.fixed === "boolean" ? value.fixed : undefined,
      pascal: false,
      hasFixedKey: "fixed" in value,
      original: value,
    };
  }

  if (typeof value.Min === "number" && typeof value.Max === "number") {
    return {
      min: value.Min,
      max: value.Max,
      fixed: typeof value.Fixed === "boolean" ? value.Fixed : undefined,
      pascal: true,
      hasFixedKey: "Fixed" in value,
      original: value,
    };
  }

  return null;
}

/** RangedFloat editor with Fixed / Range mode toggle and Min / Max scrubbable numbers. */
export function RangedFloatEditor({
  value,
  binding,
  disabled = false,
}: {
  value: unknown;
  binding: Binding;
  disabled?: boolean;
}) {
  const parsed = parseRangedFloatLike(value);
  const [isRange, setIsRange] = useState(() => (parsed ? (parsed.fixed !== undefined ? !parsed.fixed : parsed.min !== parsed.max) : true));
  if (!parsed)
    return null;

  const emit = (min: number, max: number, rangeMode: boolean, continuous = false) => {
    const next: Record<string, unknown> = { ...parsed.original };
    if (parsed.pascal) {
      next.Min = min;
      next.Max = rangeMode ? max : min;
      if (parsed.hasFixedKey) next.Fixed = !rangeMode;
    } else {
      next.min = min;
      next.max = rangeMode ? max : min;
      if (parsed.hasFixedKey) next.fixed = !rangeMode;
    }
    binding.set(next, continuous);
  };

  return (
    <div class="pe-card">
      <div class="pe-card-header">
        <span class="pe-card-title">Range</span>
        <div class="pe-segmented">
          <button
            type="button"
            class={`pe-seg-btn${!isRange ? " active" : ""}`}
            onClick={() => {
              setIsRange(false);
              emit(parsed.min, parsed.min, false);
            }}
          >
            Fixed
          </button>
          <button
            type="button"
            class={`pe-seg-btn${isRange ? " active" : ""}`}
            onClick={() => {
              setIsRange(true);
              emit(parsed.min, parsed.max, true);
            }}
          >
            Range
          </button>
        </div>
      </div>
      {isRange ? (
        <div class="pe-range-pair">
          <div class="pe-labeled-num">
            <NumberInput
              value={parsed.min}
              binding={binding}
              scrubLabel="Min"
              disabled={disabled}
              ariaLabel="Range Min"
              onChange={(next, continuous) => emit(next, parsed.max, true, continuous)}
            />
          </div>
          <div class="pe-labeled-num">
            <NumberInput
              value={parsed.max}
              binding={binding}
              scrubLabel="Max"
              disabled={disabled}
              ariaLabel="Range Max"
              onChange={(next, continuous) => emit(parsed.min, next, true, continuous)}
            />
          </div>
        </div>
      ) : (
        <NumberInput
          value={parsed.min}
          binding={binding}
          disabled={disabled}
          ariaLabel="Fixed Value"
          onChange={(next, continuous) => emit(next, next, false, continuous)}
        />
      )}
    </div>
  );
}

function isCurveFrameLike(value: unknown): boolean {
  if (!isPlainRecord(value))
    return false;
  return typeof value.x === "number" && typeof value.y === "number";
}

function isCurveJson(value: unknown): value is CurveJson {
  if (Array.isArray(value))
    return value.length > 0 && value.every(isCurveFrameLike);

  if (isPlainRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0)
      return false;
    const allowed = new Set(["rangex", "rangey", "frames"]);
    if (!keys.every((k) => allowed.has(k)))
      return false;
    if ("frames" in value && (!Array.isArray(value.frames) || !value.frames.every(isCurveFrameLike)))
      return false;
    return "frames" in value || "rangex" in value || "rangey" in value;
  }

  return false;
}

const CURVE_MODES: Array<[string, CurveHandleMode]> = [
  ["Mirrored", CurveHandleMode.Mirrored],
  ["Split", CurveHandleMode.Split],
  ["Flat", CurveHandleMode.Flat],
  ["Linear", CurveHandleMode.Linear],
  ["Stepped", CurveHandleMode.Stepped],
];

/** Visual SVG curve preview with expandable inline keyframe editor and quick presets. */
export function CurveEditor({
  value,
  binding,
  asJson = false,
  disabled = false,
}: {
  value: Curve | CurveJson;
  binding: Binding;
  asJson?: boolean;
  disabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const curve = value instanceof Curve ? value : Curve.from(value as CurveJson);

  const emitCurve = (next: Curve, continuous = false) => {
    binding.set(asJson ? next.toJson() : next, continuous);
  };

  // Sample 32 points along normalized [0, 1] for the SVG preview.
  const samples = 32;
  const pts: string[] = [];
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const y = clamp01(curve.evaluateDelta(t));
    const px = 4 + t * 112;
    const py = 32 - y * 28;
    pts.push(`${px.toFixed(1)},${py.toFixed(1)}`);
  }

  const updateFrames = (nextFrames: CurveFrame[], continuous = false) => {
    const sorted = [...nextFrames].sort((a, b) => a.time - b.time);
    emitCurve(new Curve(sorted, curve.timeRange, curve.valueRange), continuous);
  };

  const applyPreset = (frames: CurveFrame[]) => {
    emitCurve(new Curve(frames, curve.timeRange, curve.valueRange));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "5px", minWidth: 0 }}>
      <button
        type="button"
        class={`pe-curve-preview${expanded ? " open" : ""}`}
        title="Click to edit curve keyframes"
        onClick={() => setExpanded(!expanded)}
      >
        <svg viewBox="0 0 120 36" preserveAspectRatio="none">
          <line x1="4" y1="18" x2="116" y2="18" stroke="rgba(255,255,255,0.08)" stroke-width="1" />
          <line x1="60" y1="4" x2="60" y2="32" stroke="rgba(255,255,255,0.06)" stroke-width="1" />
          <polyline fill="none" stroke="var(--accent, #e5a340)" stroke-width="1.6" stroke-linejoin="round" points={pts.join(" ")} />
          {curve.frames.map((f, idx) => (
            <circle
              key={idx}
              cx={4 + clamp01(f.time) * 112}
              cy={32 - clamp01(f.value) * 28}
              r="2.4"
              fill="var(--accent-soft, #f3c170)"
              stroke="#0b0c10"
              stroke-width="0.9"
            />
          ))}
        </svg>
        <span class="pe-curve-badge">{curve.frames.length} keys</span>
      </button>
      {expanded && (
        <div class="pe-card">
          <div class="pe-curve-presets">
            <button type="button" class="pe-preset-btn" disabled={disabled} onClick={() => applyPreset([Curve.frame(0, 1, 0, 0, CurveHandleMode.Linear), Curve.frame(1, 1, 0, 0, CurveHandleMode.Linear)])}>
              Flat
            </button>
            <button type="button" class="pe-preset-btn" disabled={disabled} onClick={() => applyPreset([Curve.frame(0, 0, 0, 0, CurveHandleMode.Linear), Curve.frame(1, 1, 0, 0, CurveHandleMode.Linear)])}>
              Ramp Up
            </button>
            <button type="button" class="pe-preset-btn" disabled={disabled} onClick={() => applyPreset([Curve.frame(0, 1, 0, 0, CurveHandleMode.Linear), Curve.frame(1, 0, 0, 0, CurveHandleMode.Linear)])}>
              Ramp Down
            </button>
            <button type="button" class="pe-preset-btn" disabled={disabled} onClick={() => applyPreset([Curve.frame(0, 0, 0, 0, CurveHandleMode.Flat), Curve.frame(1, 1, 0, 0, CurveHandleMode.Flat)])}>
              Ease
            </button>
          </div>
          <div class="pe-range-pair">
            <div class="pe-labeled-num">
              <NumberInput
                value={curve.valueRange.x}
                binding={binding}
                scrubLabel="Y0"
                disabled={disabled}
                onChange={(next, continuous) => emitCurve(new Curve(curve.frames, curve.timeRange, new Vector2(next, curve.valueRange.y)), continuous)}
              />
            </div>
            <div class="pe-labeled-num">
              <NumberInput
                value={curve.valueRange.y}
                binding={binding}
                scrubLabel="Y1"
                disabled={disabled}
                onChange={(next, continuous) => emitCurve(new Curve(curve.frames, curve.timeRange, new Vector2(curve.valueRange.x, next)), continuous)}
              />
            </div>
          </div>
          {curve.frames.map((frame, i) => (
            <div class="pe-keyframe-row" key={i}>
              <div class="pe-labeled-num">
                <NumberInput
                  value={frame.time}
                  binding={binding}
                  scrubLabel="T"
                  min={0}
                  max={1}
                  step={0.01}
                  disabled={disabled}
                  onChange={(next, continuous) => {
                    const copy = curve.frames.slice();
                    copy[i] = { ...frame, time: next };
                    updateFrames(copy, continuous);
                  }}
                />
              </div>
              <div class="pe-labeled-num">
                <NumberInput
                  value={frame.value}
                  binding={binding}
                  scrubLabel="V"
                  step={0.01}
                  disabled={disabled}
                  onChange={(next, continuous) => {
                    const copy = curve.frames.slice();
                    copy[i] = { ...frame, value: next };
                    updateFrames(copy, continuous);
                  }}
                />
              </div>
              <select
                class="pe-eval-select"
                value={String(frame.mode)}
                disabled={disabled}
                onChange={(e) => {
                  const copy = curve.frames.slice();
                  copy[i] = { ...frame, mode: Number((e.currentTarget as HTMLSelectElement).value) as CurveHandleMode };
                  updateFrames(copy);
                }}
              >
                {CURVE_MODES.map(([label, m]) => (
                  <option key={label} value={String(m)}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                class="pe-mini-btn danger"
                title="Remove Keyframe"
                disabled={disabled || curve.frames.length <= 1}
                onClick={() => updateFrames(curve.frames.filter((_, j) => j !== i))}
              >
                <span class="icon">close</span>
              </button>
            </div>
          ))}
          {!disabled && (
            <button
              type="button"
              class="pe-array-add"
              onClick={() => {
                const last = curve.frames[curve.frames.length - 1];
                const t = last ? clamp01((last.time + 1) * 0.5) : 0.5;
                updateFrames([...curve.frames, Curve.frame(t, curve.evaluateDelta(t), 0, 0, CurveHandleMode.Linear)]);
              }}
            >
              <span class="icon">add</span> Add Keyframe
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Build a CSS `linear-gradient(...)` preview string from an engine `Gradient`. */
function gradientCss(gradient: Gradient): string {
  const stops: string[] = [];
  const count = 12;
  for (let i = 0; i <= count; i++) {
    const t = i / count;
    const c = gradient.evaluate(t);
    stops.push(`${c.rgba} ${(t * 100).toFixed(1)}%`);
  }
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

/** Live gradient bar preview with expandable color and alpha stop editor. */
export function GradientEditor({
  value,
  binding,
  disabled = false,
}: {
  value: Gradient;
  binding: Binding;
  disabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const gradient = value instanceof Gradient ? value : Gradient.fromColor(Color.white);

  const emit = (colors = gradient.colors, alphas = gradient.alphas, blending = gradient.blending, continuous = false) => {
    const sortedColors = [...colors].sort((a, b) => a.time - b.time);
    const sortedAlphas = [...alphas].sort((a, b) => a.time - b.time);
    binding.set(new Gradient(sortedColors, sortedAlphas, blending), continuous);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "5px", minWidth: 0 }}>
      <button
        type="button"
        class={`pe-gradient-bar${expanded ? " open" : ""}`}
        title="Click to edit gradient stops"
        onClick={() => setExpanded(!expanded)}
      >
        <span class="pe-gradient-fill" style={{ background: gradientCss(gradient) }} />
      </button>
      {expanded && (
        <div class="pe-card">
          <div class="pe-card-header">
            <span class="pe-card-title">Stops ({gradient.colors.length})</span>
            <div class="pe-segmented">
              <button
                type="button"
                class={`pe-seg-btn${gradient.blending === GradientBlendMode.Linear ? " active" : ""}`}
                disabled={disabled}
                onClick={() => emit(gradient.colors, gradient.alphas, GradientBlendMode.Linear)}
              >
                Linear
              </button>
              <button
                type="button"
                class={`pe-seg-btn${gradient.blending === GradientBlendMode.Stepped ? " active" : ""}`}
                disabled={disabled}
                onClick={() => emit(gradient.colors, gradient.alphas, GradientBlendMode.Stepped)}
              >
                Stepped
              </button>
            </div>
          </div>
          {gradient.colors.map((stop, i) => {
            const stopColorBinding: Binding = {
              get: () => stop.value,
              set: (c, continuous) => {
                const copy = gradient.colors.slice();
                copy[i] = { ...stop, value: c as Color };
                emit(copy, gradient.alphas, gradient.blending, continuous);
              },
              begin: binding.begin,
              end: binding.end,
            };

            return (
              <div class="pe-stop-row" key={i}>
                <div class="pe-labeled-num">
                  <NumberInput
                    value={stop.time}
                    binding={binding}
                    scrubLabel="T"
                    min={0}
                    max={1}
                    step={0.01}
                    disabled={disabled}
                    onChange={(next, continuous) => {
                      const copy = gradient.colors.slice();
                      copy[i] = { ...stop, time: next };
                      emit(copy, gradient.alphas, gradient.blending, continuous);
                    }}
                  />
                </div>
                <ColorInput value={stop.value} binding={stopColorBinding} disabled={disabled} />
                <button
                  type="button"
                  class="pe-mini-btn danger"
                  title="Remove Stop"
                  disabled={disabled || gradient.colors.length <= 1}
                  onClick={() => emit(gradient.colors.filter((_, j) => j !== i))}
                >
                  <span class="icon">close</span>
                </button>
              </div>
            );
          })}
          {!disabled && (
            <button
              type="button"
              class="pe-array-add"
              onClick={() => {
                const nextT = gradient.colors.length === 0 ? 0 : gradient.colors.length === 1 ? 1 : 0.5;
                emit([...gradient.colors, { time: nextT, value: gradient.evaluate(nextT) }]);
              }}
            >
              <span class="icon">add</span> Add Color Stop
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** First-class editor for engine `ParticleFloat` (Constant, Range, Curve, CurveRange). */
function ParticleFloatEditor({
  value,
  binding,
  disabled = false,
}: {
  value: ParticleFloat;
  binding: Binding;
  disabled?: boolean;
}) {
  const emit = (
    type: ParticleFloatType,
    evaluation: ParticleFloatEvaluation,
    a: number,
    b: number,
    curveA: Curve | null,
    curveB: Curve | null,
    continuous = false,
  ) => {
    binding.set(
      new ParticleFloat(type, evaluation, [a, b, value.constantC, value.constantD], curveA, curveB),
      continuous,
    );
  };

  const setMode = (mode: ParticleFloatType) => {
    const defaultCurve = new Curve([Curve.frame(0, value.constantA || 1), Curve.frame(1, value.constantA || 1)]);
    emit(
      mode,
      value.evaluation,
      value.constantA,
      mode === ParticleFloatType.Range && value.constantB === 0 ? value.constantA : value.constantB,
      mode === ParticleFloatType.Curve || mode === ParticleFloatType.CurveRange ? (value.curveA ?? defaultCurve) : value.curveA,
      mode === ParticleFloatType.CurveRange ? (value.curveB ?? defaultCurve) : value.curveB,
    );
  };

  const makeCurveBinding = (slot: "A" | "B"): Binding => ({
    get: () => (slot === "A" ? value.curveA : value.curveB),
    set: (next, continuous) => {
      const nextCurve = next as Curve;
      emit(
        value.type,
        value.evaluation,
        value.constantA,
        value.constantB,
        slot === "A" ? nextCurve : value.curveA,
        slot === "B" ? nextCurve : value.curveB,
        continuous,
      );
    },
    begin: binding.begin,
    end: binding.end,
  });

  if (value.type === ParticleFloatType.Constant) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: "4px", minWidth: 0 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <NumberInput
            value={value.constantA}
            binding={binding}
            disabled={disabled}
            onChange={(next, continuous) => emit(ParticleFloatType.Constant, value.evaluation, next, value.constantB, value.curveA, value.curveB, continuous)}
          />
        </div>
        {!disabled && (
          <div class="pe-segmented" title="Value Mode">
            <button type="button" class="pe-seg-btn active" onClick={() => setMode(ParticleFloatType.Constant)}>
              Const
            </button>
            <button type="button" class="pe-seg-btn" onClick={() => setMode(ParticleFloatType.Range)}>
              Range
            </button>
            <button type="button" class="pe-seg-btn" onClick={() => setMode(ParticleFloatType.Curve)}>
              Curve
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div class="pe-card">
      <div class="pe-card-header">
        <div class="pe-segmented">
          <button type="button" class="pe-seg-btn" disabled={disabled} onClick={() => setMode(ParticleFloatType.Constant)}>
            Const
          </button>
          <button
            type="button"
            class={`pe-seg-btn${value.type === ParticleFloatType.Range ? " active" : ""}`}
            disabled={disabled}
            onClick={() => setMode(ParticleFloatType.Range)}
          >
            Range
          </button>
          <button
            type="button"
            class={`pe-seg-btn${value.type === ParticleFloatType.Curve ? " active" : ""}`}
            disabled={disabled}
            onClick={() => setMode(ParticleFloatType.Curve)}
          >
            Curve
          </button>
          <button
            type="button"
            class={`pe-seg-btn${value.type === ParticleFloatType.CurveRange ? " active" : ""}`}
            disabled={disabled}
            onClick={() => setMode(ParticleFloatType.CurveRange)}
          >
            C-Rng
          </button>
        </div>
        <select
          class="pe-eval-select"
          value={String(value.evaluation)}
          disabled={disabled}
          title="Evaluation Driver"
          onChange={(e) =>
            emit(
              value.type,
              Number((e.currentTarget as HTMLSelectElement).value) as ParticleFloatEvaluation,
              value.constantA,
              value.constantB,
              value.curveA,
              value.curveB,
            )
          }
        >
          <option value={String(ParticleFloatEvaluation.Life)}>Life</option>
          <option value={String(ParticleFloatEvaluation.Frame)}>Frame</option>
          <option value={String(ParticleFloatEvaluation.Seed)}>Seed</option>
        </select>
      </div>
      {value.type === ParticleFloatType.Range && (
        <div class="pe-range-pair">
          <div class="pe-labeled-num">
            <NumberInput
              value={value.constantA}
              binding={binding}
              scrubLabel="Min"
              disabled={disabled}
              onChange={(next, continuous) => emit(value.type, value.evaluation, next, value.constantB, value.curveA, value.curveB, continuous)}
            />
          </div>
          <div class="pe-labeled-num">
            <NumberInput
              value={value.constantB}
              binding={binding}
              scrubLabel="Max"
              disabled={disabled}
              onChange={(next, continuous) => emit(value.type, value.evaluation, value.constantA, next, value.curveA, value.curveB, continuous)}
            />
          </div>
        </div>
      )}
      {(value.type === ParticleFloatType.Curve || value.type === ParticleFloatType.CurveRange) && (
        <CurveEditor value={value.curveA ?? new Curve([Curve.frame(0, 1), Curve.frame(1, 1)])} binding={makeCurveBinding("A")} disabled={disabled} />
      )}
      {value.type === ParticleFloatType.CurveRange && (
        <CurveEditor value={value.curveB ?? new Curve([Curve.frame(0, 0), Curve.frame(1, 0)])} binding={makeCurveBinding("B")} disabled={disabled} />
      )}
    </div>
  );
}

/** First-class editor for engine `ParticleVector3`. */
function ParticleVector3Editor({
  value,
  binding,
  disabled = false,
}: {
  value: ParticleVector3;
  binding: Binding;
  disabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(!value.isConstant);

  if (!expanded && value.isConstant) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: "4px", minWidth: 0 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <VectorInput
            values={[value.x.constantA, value.y.constantA, value.z.constantA]}
            labels={["X", "Y", "Z"]}
            binding={binding}
            disabled={disabled}
            build={(a) => ParticleVector3.fromVector(new Vector3(a[0], a[1], a[2]))}
          />
        </div>
        <button type="button" class="pe-mini-btn" title="Expand per-axis curve/range modes" onClick={() => setExpanded(true)}>
          <span class="icon">tune</span>
        </button>
      </div>
    );
  }

  const axisBinding = (axis: "x" | "y" | "z"): Binding => ({
    get: () => value[axis],
    set: (next, continuous) => {
      const f = next as ParticleFloat;
      binding.set(
        new ParticleVector3(axis === "x" ? f : value.x, axis === "y" ? f : value.y, axis === "z" ? f : value.z),
        continuous,
      );
    },
    begin: binding.begin,
    end: binding.end,
  });

  return (
    <div class="pe-card">
      <div class="pe-card-header">
        <span class="pe-card-title">Dynamic Vector3</span>
        {value.isConstant && (
          <button type="button" class="pe-preset-btn" onClick={() => setExpanded(false)}>
            Compact
          </button>
        )}
      </div>
      <div class="pe-subrow">
        <span class="pe-sublabel" style={{ color: "var(--axis-x)" }}>X</span>
        <ParticleFloatEditor value={value.x} binding={axisBinding("x")} disabled={disabled} />
      </div>
      <div class="pe-subrow">
        <span class="pe-sublabel" style={{ color: "var(--axis-y)" }}>Y</span>
        <ParticleFloatEditor value={value.y} binding={axisBinding("y")} disabled={disabled} />
      </div>
      <div class="pe-subrow">
        <span class="pe-sublabel" style={{ color: "var(--axis-z)" }}>Z</span>
        <ParticleFloatEditor value={value.z} binding={axisBinding("z")} disabled={disabled} />
      </div>
    </div>
  );
}

/** First-class editor for engine `ParticleGradient`. */
function ParticleGradientEditor({
  value,
  binding,
  disabled = false,
}: {
  value: ParticleGradient;
  binding: Binding;
  disabled?: boolean;
}) {
  const emit = (
    type: ParticleGradientType,
    evaluation: ParticleGradientEvaluation,
    a: Color,
    b: Color,
    gradA: Gradient,
    gradB: Gradient,
    continuous = false,
  ) => {
    binding.set(new ParticleGradient(type, evaluation, a, b, gradA, gradB), continuous);
  };

  const colorBinding = (slot: "A" | "B"): Binding => ({
    get: () => (slot === "A" ? value.constantA : value.constantB),
    set: (c, continuous) =>
      emit(
        value.type,
        value.evaluation,
        slot === "A" ? (c as Color) : value.constantA,
        slot === "B" ? (c as Color) : value.constantB,
        value.gradientA,
        value.gradientB,
        continuous,
      ),
    begin: binding.begin,
    end: binding.end,
  });

  const gradBinding: Binding = {
    get: () => value.gradientA,
    set: (g, continuous) =>
      emit(value.type, value.evaluation, value.constantA, value.constantB, g as Gradient, value.gradientB, continuous),
    begin: binding.begin,
    end: binding.end,
  };

  return (
    <div class="pe-card">
      <div class="pe-card-header">
        <div class="pe-segmented">
          <button
            type="button"
            class={`pe-seg-btn${value.type === ParticleGradientType.Constant ? " active" : ""}`}
            disabled={disabled}
            onClick={() => emit(ParticleGradientType.Constant, value.evaluation, value.constantA, value.constantB, value.gradientA, value.gradientB)}
          >
            Const
          </button>
          <button
            type="button"
            class={`pe-seg-btn${value.type === ParticleGradientType.Range ? " active" : ""}`}
            disabled={disabled}
            onClick={() => emit(ParticleGradientType.Range, value.evaluation, value.constantA, value.constantB, value.gradientA, value.gradientB)}
          >
            Range
          </button>
          <button
            type="button"
            class={`pe-seg-btn${value.type === ParticleGradientType.Gradient ? " active" : ""}`}
            disabled={disabled}
            onClick={() => emit(ParticleGradientType.Gradient, value.evaluation, value.constantA, value.constantB, value.gradientA, value.gradientB)}
          >
            Gradient
          </button>
        </div>
        {value.type !== ParticleGradientType.Constant && (
          <select
            class="pe-eval-select"
            value={String(value.evaluation)}
            disabled={disabled}
            onChange={(e) =>
              emit(
                value.type,
                Number((e.currentTarget as HTMLSelectElement).value) as ParticleGradientEvaluation,
                value.constantA,
                value.constantB,
                value.gradientA,
                value.gradientB,
              )
            }
          >
            <option value={String(ParticleGradientEvaluation.Life)}>Life</option>
            <option value={String(ParticleGradientEvaluation.Frame)}>Frame</option>
            <option value={String(ParticleGradientEvaluation.Particle)}>Particle</option>
          </select>
        )}
      </div>
      {value.type === ParticleGradientType.Constant && <ColorInput value={value.constantA} binding={colorBinding("A")} disabled={disabled} />}
      {value.type === ParticleGradientType.Range && (
        <>
          <div class="pe-subrow">
            <span class="pe-sublabel">From</span>
            <ColorInput value={value.constantA} binding={colorBinding("A")} disabled={disabled} />
          </div>
          <div class="pe-subrow">
            <span class="pe-sublabel">To</span>
            <ColorInput value={value.constantB} binding={colorBinding("B")} disabled={disabled} />
          </div>
        </>
      )}
      {value.type === ParticleGradientType.Gradient && <GradientEditor value={value.gradientA} binding={gradBinding} disabled={disabled} />}
    </div>
  );
}

/* ==========================================================================
   Engine Struct Editors: RenderOptions, MixerHandle, Sprite, SceneVolume, PhysicsLock, Transform
   ========================================================================== */

function RenderOptionsEditor({
  value,
  binding,
  disabled = false,
}: {
  value: RenderOptions;
  binding: Binding;
  disabled?: boolean;
}) {
  const toggle = (key: "game" | "overlay" | "bloom" | "afterUI") => {
    const next = RenderOptions.fromJson(value.toJson());
    next[key] = !next[key];
    binding.set(next);
  };

  const items: Array<[string, "game" | "overlay" | "bloom" | "afterUI"]> = [
    ["Game", "game"],
    ["Overlay", "overlay"],
    ["Bloom", "bloom"],
    ["After UI", "afterUI"],
  ];

  return (
    <div class="pe-chip-grid">
      {items.map(([label, key]) => (
        <button
          key={key}
          type="button"
          class={`pe-toggle-chip${value[key] ? " active" : ""}`}
          disabled={disabled}
          onClick={() => toggle(key)}
        >
          <span class="icon">{value[key] ? "check_box" : "check_box_outline_blank"}</span>
          {label}
        </button>
      ))}
    </div>
  );
}

function collectMixerNames(): string[] {
  const names: string[] = [];
  const walk = (mixer: Mixer | null | undefined) => {
    if (!mixer)
      return;
    names.push(mixer.name);
    for (const child of mixer.getChildren())
      walk(child);
  };
  walk(Mixer.master);
  return names;
}

function MixerHandleEditor({
  value,
  binding,
  disabled = false,
}: {
  value: MixerHandle;
  binding: Binding;
  disabled?: boolean;
}) {
  const current = value instanceof MixerHandle ? value.name : "";
  const names = collectMixerNames();
  const options = Array.from(new Set(["unknown", ...names, ...(current ? [current] : [])]));

  return (
    <select
      class="field"
      value={current || "unknown"}
      disabled={disabled}
      onChange={(e) => {
        const picked = (e.currentTarget as HTMLSelectElement).value;
        binding.set(picked === "unknown" ? MixerHandle.none : MixerHandle.from(picked));
      }}
    >
      {options.map((name) => (
        <option key={name} value={name}>
          {name === "unknown" ? "Default Mixer" : humanize(name)}
        </option>
      ))}
    </select>
  );
}

function SpriteEditor({
  value,
  binding,
  disabled = false,
}: {
  value: Sprite | null;
  binding: Binding;
  disabled?: boolean;
}) {
  const firstTex = value?.animations[0]?.frames[0]?.texture ?? "";
  const animCount = value?.animations.length ?? 0;

  return (
    <div class="pe-pill-field" title={firstTex || "Select sprite texture"}>
      <button
        type="button"
        class="pe-pill-main"
        disabled={disabled}
        onClick={() => showAssetPicker([".png", ".jpg", ".jpeg"], (picked) => binding.set(Sprite.fromTexture(picked)))}
      >
        <span class="icon" style={{ color: firstTex ? assetColor(firstTex) : "var(--text-faint)" }}>
          image
        </span>
        <span class={`pe-pill-name${firstTex ? "" : " empty"}`}>{firstTex ? basenameOf(firstTex) : "None (Sprite)"}</span>
        {animCount > 1 && <span class="pe-pill-badge">{animCount} anims</span>}
      </button>
      <div class="pe-pill-actions">
        {!disabled && (
          <button
            type="button"
            class="pe-mini-btn"
            title="Pick Texture"
            onClick={() => showAssetPicker([".png", ".jpg", ".jpeg"], (picked) => binding.set(Sprite.fromTexture(picked)))}
          >
            <span class="icon">folder_open</span>
          </button>
        )}
        {value && !disabled && (
          <button type="button" class="pe-mini-btn danger" title="Clear Sprite" onClick={() => binding.set(null)}>
            <span class="icon">close</span>
          </button>
        )}
      </div>
    </div>
  );
}

function isSceneVolumeJson(value: unknown): value is SceneVolumeJson {
  if (!isPlainRecord(value))
    return false;
  const type = value.Type;
  if (typeof type !== "string" || !["Box", "Sphere", "Capsule", "Infinite"].includes(type))
    return false;
  return "Box" in value || "Sphere" in value || "Capsule" in value;
}

function SceneVolumeEditor({
  value,
  binding,
  disabled = false,
}: {
  value: SceneVolumeJson;
  binding: Binding;
  disabled?: boolean;
}) {
  const type = value.Type ?? "Box";
  const patch = (changes: Partial<SceneVolumeJson>, continuous = false) => {
    binding.set({ ...value, ...changes }, continuous);
  };

  const boxBinding: Binding = {
    get: () => value.Box ?? { Mins: "-50,-50,-50", Maxs: "50,50,50" },
    set: (next, continuous) => patch({ Box: next as SceneVolumeJson["Box"] }, continuous),
    begin: binding.begin,
    end: binding.end,
  };

  const sphereCenter = Vector3.parse(value.Sphere?.Center ?? "0,0,0");
  const sphereRadius = value.Sphere?.Radius ?? 10;
  const capA = Vector3.parse(value.Capsule?.CenterA ?? "0,0,10");
  const capB = Vector3.parse(value.Capsule?.CenterB ?? "0,0,90");
  const capRadius = value.Capsule?.Radius ?? 10;

  return (
    <div class="pe-card">
      <div class="pe-card-header">
        <span class="pe-card-title">Shape</span>
        <div class="pe-segmented">
          {(["Box", "Sphere", "Capsule", "Infinite"] as const).map((shape) => (
            <button
              key={shape}
              type="button"
              class={`pe-seg-btn${type === shape ? " active" : ""}`}
              disabled={disabled}
              onClick={() => patch({ Type: shape })}
            >
              {shape}
            </button>
          ))}
        </div>
      </div>
      {type === "Box" && <BBoxEditor value={value.Box ?? { Mins: "-50,-50,-50", Maxs: "50,50,50" }} binding={boxBinding} disabled={disabled} />}
      {type === "Sphere" && (
        <>
          <div class="pe-subrow">
            <span class="pe-sublabel">Center</span>
            <VectorInput
              values={[sphereCenter.x, sphereCenter.y, sphereCenter.z]}
              labels={["X", "Y", "Z"]}
              disabled={disabled}
              binding={{
                ...binding,
                set: (v, c) => patch({ Sphere: { ...value.Sphere, Center: (v as Vector3).toString(), Radius: sphereRadius } }, c),
              }}
              build={(a) => new Vector3(a[0], a[1], a[2])}
            />
          </div>
          <div class="pe-subrow">
            <span class="pe-sublabel">Radius</span>
            <NumberInput
              value={sphereRadius}
              binding={binding}
              min={0}
              disabled={disabled}
              onChange={(next, continuous) => patch({ Sphere: { ...value.Sphere, Center: sphereCenter.toString(), Radius: next } }, continuous)}
            />
          </div>
        </>
      )}
      {type === "Capsule" && (
        <>
          <div class="pe-subrow">
            <span class="pe-sublabel">End A</span>
            <VectorInput
              values={[capA.x, capA.y, capA.z]}
              labels={["X", "Y", "Z"]}
              disabled={disabled}
              binding={{
                ...binding,
                set: (v, c) => patch({ Capsule: { ...value.Capsule, CenterA: (v as Vector3).toString(), CenterB: capB.toString(), Radius: capRadius } }, c),
              }}
              build={(a) => new Vector3(a[0], a[1], a[2])}
            />
          </div>
          <div class="pe-subrow">
            <span class="pe-sublabel">End B</span>
            <VectorInput
              values={[capB.x, capB.y, capB.z]}
              labels={["X", "Y", "Z"]}
              disabled={disabled}
              binding={{
                ...binding,
                set: (v, c) => patch({ Capsule: { ...value.Capsule, CenterA: capA.toString(), CenterB: (v as Vector3).toString(), Radius: capRadius } }, c),
              }}
              build={(a) => new Vector3(a[0], a[1], a[2])}
            />
          </div>
          <div class="pe-subrow">
            <span class="pe-sublabel">Radius</span>
            <NumberInput
              value={capRadius}
              binding={binding}
              min={0}
              disabled={disabled}
              onChange={(next, continuous) => patch({ Capsule: { ...value.Capsule, CenterA: capA.toString(), CenterB: capB.toString(), Radius: next } }, continuous)}
            />
          </div>
        </>
      )}
      {type === "Infinite" && <span class="pe-bbox-meta">Applies everywhere in the scene</span>}
    </div>
  );
}

const PHYSICS_LOCK_KEYS = new Set(["X", "Y", "Z", "Pitch", "Yaw", "Roll"]);

function isPhysicsLock(value: unknown, options?: PropertyOptions): boolean {
  if (!isPlainRecord(value))
    return false;
  const keys = Object.keys(value);
  if (keys.length === 0)
    return options?.serializedName === "Locking" || options?.title === "Locking";
  return keys.every((k) => PHYSICS_LOCK_KEYS.has(k) && typeof value[k] === "boolean");
}

function PhysicsLockEditor({
  value,
  binding,
  disabled = false,
}: {
  value: Record<string, boolean | undefined>;
  binding: Binding;
  disabled?: boolean;
}) {
  const toggle = (key: string) => {
    binding.set({ ...value, [key]: !value[key] });
  };

  return (
    <div class="pe-card">
      <div class="pe-subrow">
        <span class="pe-sublabel">Pos</span>
        <div class="pe-chip-grid">
          {(["X", "Y", "Z"] as const).map((k, idx) => (
            <button
              key={k}
              type="button"
              class={`pe-toggle-chip axis-${AXIS_CLASSES[idx]}${value[k] ? " active" : ""}`}
              disabled={disabled}
              onClick={() => toggle(k)}
            >
              {k}
            </button>
          ))}
        </div>
      </div>
      <div class="pe-subrow">
        <span class="pe-sublabel">Rot</span>
        <div class="pe-chip-grid">
          {(
            [
              ["Pitch", "P", "x"],
              ["Yaw", "Y", "y"],
              ["Roll", "R", "z"],
            ] as const
          ).map(([k, label, axis]) => (
            <button
              key={k}
              type="button"
              class={`pe-toggle-chip axis-${axis}${value[k] ? " active" : ""}`}
              disabled={disabled}
              onClick={() => toggle(k)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function isVector4Like(value: unknown): value is { x: number; y: number; z: number; w: number } {
  if (!isPlainRecord(value))
    return false;
  const keys = Object.keys(value);
  return keys.length === 4 && typeof value.x === "number" && typeof value.y === "number" && typeof value.z === "number" && typeof value.w === "number";
}

function TransformEditor({
  value,
  binding,
  disabled = false,
}: {
  value: Transform;
  binding: Binding;
  disabled?: boolean;
}) {
  const posBinding: Binding = {
    get: () => value.position,
    set: (v, c) => binding.set(new Transform(v as Vector3, value.rotation, value.scale), c),
    begin: binding.begin,
    end: binding.end,
  };
  const rotBinding: Binding = {
    get: () => value.rotation,
    set: (v, c) => binding.set(new Transform(value.position, v as Rotation, value.scale), c),
    begin: binding.begin,
    end: binding.end,
  };
  const scaleBinding: Binding = {
    get: () => value.scale,
    set: (v, c) => binding.set(new Transform(value.position, value.rotation, v as Vector3), c),
    begin: binding.begin,
    end: binding.end,
  };
  const angles = value.rotation.angles();

  return (
    <div class="pe-card">
      <div class="pe-subrow">
        <span class="pe-sublabel">Pos</span>
        <VectorInput values={[value.position.x, value.position.y, value.position.z]} labels={["X", "Y", "Z"]} binding={posBinding} disabled={disabled} build={(a) => new Vector3(a[0], a[1], a[2])} />
      </div>
      <div class="pe-subrow">
        <span class="pe-sublabel">Rot</span>
        <VectorInput values={[angles.pitch, angles.yaw, angles.roll]} labels={["P", "Y", "R"]} unit="°" binding={rotBinding} disabled={disabled} build={(a) => Rotation.from(a[0], a[1], a[2])} />
      </div>
      <div class="pe-subrow">
        <span class="pe-sublabel">Scale</span>
        <VectorInput values={[value.scale.x, value.scale.y, value.scale.z]} labels={["X", "Y", "Z"]} binding={scaleBinding} disabled={disabled} build={(a) => new Vector3(a[0], a[1], a[2])} />
      </div>
    </div>
  );
}

/** Flat structured object like `LineRenderer.texturing`: every entry is primitive or null. */
function isFlatStructObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value))
    return false;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 12)
    return false;
  return entries.every(([, v]) => v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string");
}

function FlatStructEditor({
  value,
  binding,
  disabled = false,
}: {
  value: Record<string, unknown>;
  binding: Binding;
  disabled?: boolean;
}) {
  const entries = Object.entries(value);
  return (
    <div class="pe-card">
      {entries.map(([key, item]) => {
        const subBinding: Binding = {
          get: () => item,
          set: (next, continuous) => binding.set({ ...value, [key]: next }, continuous),
          begin: binding.begin,
          end: binding.end,
        };

        const lowerKey = key.toLowerCase();
        let subOptions: PropertyOptions;
        if (lowerKey === "material")
          subOptions = { kind: "resource", resource: "material", readOnly: disabled };
        else if (lowerKey === "texture")
          subOptions = { kind: "resource", resource: "texture", readOnly: disabled };
        else if (typeof item === "boolean")
          subOptions = { kind: "boolean", readOnly: disabled };
        else if (typeof item === "number")
          subOptions = { kind: "number", readOnly: disabled };
        else
          subOptions = { kind: "string", readOnly: disabled };

        return (
          <div class="pe-subrow wide-label" key={key}>
            <span class="pe-sublabel" title={key}>
              {humanize(key)}
            </span>
            <ValueEditor options={subOptions} value={item} binding={subBinding} />
          </div>
        );
      })}
    </div>
  );
}

/* ==========================================================================
   Collapsible Fallback JSON Editor (Only for truly unknown custom objects)
   ========================================================================== */

function summarizeJson(value: unknown): string {
  if (value === null)
    return "null";
  if (value === undefined)
    return "undefined";
  if (Array.isArray(value))
    return `[ ${value.length} item${value.length === 1 ? "" : "s"} ]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length === 0)
      return "{ empty }";
    const preview = keys.slice(0, 3).join(", ");
    return keys.length > 3 ? `{ ${preview}, +${keys.length - 3} }` : `{ ${preview} }`;
  }
  return String(value);
}

/** Collapsible JSON fallback editor with live validation for truly unknown custom objects. */
export function JsonInput({
  value,
  binding,
  disabled = false,
}: {
  value: unknown;
  binding: Binding;
  disabled?: boolean;
}) {
  const serialized = JSON.stringify(value, null, 2) ?? "null";
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState(serialized);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(serialized);
    setError(null);
  }, [serialized]);

  const dirty = draft !== serialized;

  const apply = () => {
    try {
      const parsed = JSON.parse(draft);
      setError(null);
      binding.set(parsed);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };

  return (
    <div class="pe-json">
      <button
        type="button"
        class="pe-json-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span class="icon">{expanded ? "expand_more" : "chevron_right"}</span>
        <span class="icon">data_object</span>
        <span class="pe-json-summary">{summarizeJson(value)}</span>
      </button>
      {expanded && (
        <div class="pe-json-editor">
          <textarea
            class="field mono"
            value={draft}
            disabled={disabled}
            onKeyDown={(e) => {
              e.stopPropagation();
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !disabled) {
                e.preventDefault();
                apply();
              }
            }}
            onInput={(e) => {
              const next = (e.currentTarget as HTMLTextAreaElement).value;
              setDraft(next);
              try {
                JSON.parse(next);
                setError(null);
              } catch (err) {
                setError(err instanceof Error ? err.message : "Invalid JSON");
              }
            }}
          />
          {!disabled && (
            <div class="pe-json-actions">
              <span class={`pe-json-status${error ? " error" : ""}`}>
                {error ? "Invalid JSON" : dirty ? "Unsaved edits" : "Valid JSON"}
              </span>
              <div class="pe-json-btns">
                {dirty && (
                  <button
                    type="button"
                    class="pe-preset-btn"
                    onClick={() => {
                      setDraft(serialized);
                      setError(null);
                    }}
                  >
                    Revert
                  </button>
                )}
                <button type="button" class="pe-preset-btn" disabled={!dirty || !!error} onClick={apply}>
                  Apply
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
   Enum, Type & Array Editors
   ========================================================================== */

function enumEntries(enumObject: Record<string, string | number>): Array<[string, string | number]> {
  return Object.entries(enumObject).filter(([key]) => Number.isNaN(Number(key)));
}

/** Monotonic counter for stable datalist ids in {@link TypeInput}. */
let nextTypeListId = 1;

/** Type selector input with a stable datalist id so play-mode re-renders do not disrupt autocomplete. */
function TypeInput({
  value,
  baseType,
  binding,
  disabled = false,
}: {
  value: unknown;
  baseType?: PropertyOptions["baseType"];
  binding: Binding;
  disabled?: boolean;
}) {
  const listId = useRef(`types-${nextTypeListId++}`).current;
  const name = typeof value === "function" ? TypeLibrary.nameOf(value) ?? "" : String(value ?? "");
  const candidates = baseType ? TypeLibrary.getTypes(baseType) : [];

  return (
    <div style={{ display: "flex", alignItems: "center", gap: "4px", minWidth: 0 }}>
      <input
        class="field mono"
        list={listId}
        value={name}
        disabled={disabled}
        placeholder="None"
        onKeyDown={(e) => e.stopPropagation()}
        onChange={(e) => {
          const text = (e.currentTarget as HTMLInputElement).value.trim();
          binding.set(text ? TypeLibrary.get(text)?.ctor ?? text : null);
        }}
      />
      {name && !disabled && (
        <button type="button" class="pe-mini-btn danger" title="Clear Type" onClick={() => binding.set(null)}>
          <span class="icon">close</span>
        </button>
      )}
      <datalist id={listId}>
        {candidates.map((t) => (
          <option key={t.name} value={t.name} />
        ))}
      </datalist>
    </div>
  );
}

/** Array/list editor with count badge, row indices, up/down reorder, remove, and add controls. */
function ArrayEditor({
  value,
  options,
  binding,
  disabled = false,
}: {
  value: unknown[];
  options: PropertyOptions;
  binding: Binding;
  disabled?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const element: PropertyOptions = typeof options.of === "string" ? { kind: options.of, readOnly: disabled } : { ...(options.of ?? { kind: "json" }), readOnly: disabled };
  const defaults: Record<string, unknown> = {
    number: 0,
    int: 0,
    boolean: false,
    string: "",
    vector3: Vector3.zero,
    vector2: Vector2.zero,
    color: Color.white,
    angles: Angles.zero,
    rotation: Rotation.identity,
    tags: new TagSet(),
  };

  const move = (from: number, to: number) => {
    if (to < 0 || to >= value.length)
      return;
    const copy = value.slice();
    const [item] = copy.splice(from, 1);
    copy.splice(to, 0, item);
    binding.set(copy);
  };

  return (
    <div class="pe-array">
      <div class="pe-array-head" onClick={() => setCollapsed(!collapsed)}>
        <span class="icon">{collapsed ? "chevron_right" : "expand_more"}</span>
        <span class="pe-card-title">Items</span>
        <span class="pe-array-count">{value.length}</span>
      </div>
      {!collapsed && (
        <>
          <div class="pe-array-rows">
            {value.map((item, i) => {
              const itemBinding: Binding = {
                get: () => item,
                set: (v, continuous) => {
                  const copy = value.slice();
                  copy[i] = v;
                  binding.set(copy, continuous);
                },
                begin: binding.begin,
                end: binding.end,
              };

              return (
                <div class="pe-array-row" key={i}>
                  <span class="pe-array-idx">{i}</span>
                  <div class="pe-array-item">
                    <ValueEditor options={element} value={item} binding={itemBinding} />
                  </div>
                  {!disabled && (
                    <div class="pe-array-controls">
                      <button
                        type="button"
                        class="pe-mini-btn"
                        title="Move Up"
                        disabled={i === 0}
                        onClick={() => move(i, i - 1)}
                      >
                        <span class="icon">arrow_upward</span>
                      </button>
                      <button
                        type="button"
                        class="pe-mini-btn"
                        title="Move Down"
                        disabled={i === value.length - 1}
                        onClick={() => move(i, i + 1)}
                      >
                        <span class="icon">arrow_downward</span>
                      </button>
                      <button
                        type="button"
                        class="pe-mini-btn danger"
                        title="Remove Item"
                        onClick={() => binding.set(value.filter((_, j) => j !== i))}
                      >
                        <span class="icon">close</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {!disabled && (
            <button
              type="button"
              class="pe-array-add"
              onClick={() => binding.set([...value, defaults[element.kind ?? ""] ?? null])}
            >
              <span class="icon">add</span> Add Item
            </button>
          )}
        </>
      )}
    </div>
  );
}

/* ==========================================================================
   Main ValueEditor Dispatcher & Layout Hint
   ========================================================================== */

/** True when the value renders as a multi-row card that benefits from full-width stacked layout in Inspector. */
export function isBlockEditor(options: PropertyOptions, value: unknown): boolean {
  if (isBBoxLike(value))
    return true;
  if (value instanceof Transform || value instanceof Curve || value instanceof Gradient || value instanceof ParticleGradient)
    return true;
  if (value instanceof ParticleFloat && !value.isConstant)
    return true;
  if (value instanceof ParticleVector3 && !value.isConstant)
    return true;
  if (value instanceof RenderOptions)
    return true;
  if (options.kind === "array" || options.kind === "flags" || options.textArea)
    return true;
  if (options.kind === "json" || options.kind === "object" || !options.kind) {
    if (isSceneVolumeJson(value) || isPhysicsLock(value, options) || isCurveJson(value) || parseRangedFloatLike(value) !== null || isFlatStructObject(value))
      return true;
  }
  return false;
}

/** The widget for one value of a given kind. */
export function ValueEditor({ options, value, binding }: { options: PropertyOptions; value: unknown; binding: Binding }) {
  const disabled = !!options.readOnly;

  // Direct rich engine instances regardless of declared kind.
  if (value instanceof BBox)
    return <BBoxEditor value={value} binding={binding} disabled={disabled} />;
  if (value instanceof Transform)
    return <TransformEditor value={value} binding={binding} disabled={disabled} />;

  switch (options.kind) {
    case "number":
    case "int": {
      const range = options.range;
      const numeric = Number(value);
      const safe = Number.isFinite(numeric) ? numeric : 0;
      if (range && !disabled) {
        const span = Math.max(1e-9, range.max - range.min);
        const pct = Math.min(100, Math.max(0, ((safe - range.min) / span) * 100));
        return (
          <div class="range-field">
            <input
              type="range"
              min={range.min}
              max={range.max}
              step={range.step ?? (options.kind === "int" ? 1 : (range.max - range.min) / 200)}
              value={safe}
              style={{ "--pct": `${pct}%` }}
              onPointerDown={() => binding.begin()}
              onInput={(e) => binding.set(Number((e.currentTarget as HTMLInputElement).value), true)}
              onChange={() => binding.end()}
            />
            <div class="range-number">
              <NumberInput
                value={safe}
                binding={binding}
                int={options.kind === "int"}
                step={range.step}
                min={range.min}
                max={range.max}
                onChange={(v, c) => binding.set(v, c)}
              />
            </div>
          </div>
        );
      }

      return (
        <NumberInput
          value={safe}
          binding={binding}
          int={options.kind === "int"}
          step={range?.step}
          min={range?.min}
          max={range?.max}
          disabled={disabled}
          onChange={(v, c) => binding.set(v, c)}
        />
      );
    }

    case "boolean":
      return (
        <input
          type="checkbox"
          class="checkbox"
          checked={!!value}
          disabled={disabled}
          onChange={(e) => binding.set((e.currentTarget as HTMLInputElement).checked)}
        />
      );

    case "string":
      return (
        <BufferedStringField
          value={String(value ?? "")}
          placeholder={options.placeholder}
          disabled={disabled}
          textArea={options.textArea}
          onCommit={(next) => binding.set(next)}
        />
      );

    case "vector3": {
      const v = value instanceof Vector3 ? value : parseVector3Like(value) ?? Vector3.zero;
      return (
        <VectorInput
          values={[v.x, v.y, v.z]}
          labels={["X", "Y", "Z"]}
          binding={binding}
          disabled={disabled}
          build={(a) => new Vector3(a[0], a[1], a[2])}
        />
      );
    }

    case "vector2": {
      const v = value instanceof Vector2 ? value : Vector2.zero;
      return (
        <VectorInput
          values={[v.x, v.y]}
          labels={["X", "Y"]}
          binding={binding}
          disabled={disabled}
          build={(a) => new Vector2(a[0], a[1])}
        />
      );
    }

    case "angles": {
      const a = value instanceof Angles ? value : Angles.zero;
      return (
        <VectorInput
          values={[a.pitch, a.yaw, a.roll]}
          labels={["P", "Y", "R"]}
          unit="°"
          binding={binding}
          disabled={disabled}
          build={(v) => new Angles(v[0], v[1], v[2])}
        />
      );
    }

    case "rotation": {
      const a = (value instanceof Rotation ? value : Rotation.identity).angles();
      return (
        <VectorInput
          values={[a.pitch, a.yaw, a.roll]}
          labels={["P", "Y", "R"]}
          unit="°"
          binding={binding}
          disabled={disabled}
          build={(v) => Rotation.from(v[0], v[1], v[2])}
        />
      );
    }

    case "color":
      return <ColorInput value={(value as Color) ?? Color.white} binding={binding} disabled={disabled} />;

    case "enum": {
      const entries = options.enum ? enumEntries(options.enum) : [];
      return (
        <select
          class="field"
          value={String(value)}
          disabled={disabled}
          onChange={(e) => {
            const raw = (e.currentTarget as HTMLSelectElement).value;
            const match = entries.find(([, v]) => String(v) === raw);
            binding.set(match ? match[1] : raw);
          }}
        >
          {entries.map(([name, v]) => (
            <option key={name} value={String(v)}>
              {humanize(name)}
            </option>
          ))}
        </select>
      );
    }

    case "flags": {
      const current = Number(value) || 0;
      const entries = options.enum ? enumEntries(options.enum).filter(([, v]) => typeof v === "number" && v !== 0) : [];
      return (
        <div class="pe-chip-grid">
          {entries.map(([name, bit]) => {
            const active = (current & (bit as number)) === bit;
            return (
              <button
                key={name}
                type="button"
                class={`pe-toggle-chip${active ? " active" : ""}`}
                disabled={disabled}
                onClick={() => binding.set(active ? current & ~(bit as number) : current | (bit as number))}
              >
                <span class="icon">{active ? "check_box" : "check_box_outline_blank"}</span>
                {humanize(name)}
              </button>
            );
          })}
        </div>
      );
    }

    case "resource":
      return <ResourceInput value={value} kind={options.resource ?? ""} binding={binding} disabled={disabled} />;

    case "gameobject":
    case "component":
      return <ReferenceInput value={value} kind={options.kind} baseType={options.baseType} binding={binding} disabled={disabled} />;

    case "type":
      return <TypeInput value={value} baseType={options.baseType} binding={binding} disabled={disabled} />;

    case "tags":
      return <TagSetEditor value={value} disabled={disabled} onChange={(tags) => binding.set(buildTagSet(tags))} />;

    case "array":
      return <ArrayEditor value={Array.isArray(value) ? value : []} options={options} binding={binding} disabled={disabled} />;

    case "value": {
      if (value instanceof ParticleFloat)
        return <ParticleFloatEditor value={value} binding={binding} disabled={disabled} />;
      if (value instanceof ParticleVector3)
        return <ParticleVector3Editor value={value} binding={binding} disabled={disabled} />;
      if (value instanceof ParticleGradient)
        return <ParticleGradientEditor value={value} binding={binding} disabled={disabled} />;
      if (value instanceof Gradient)
        return <GradientEditor value={value} binding={binding} disabled={disabled} />;
      if (value instanceof Curve)
        return <CurveEditor value={value} binding={binding} disabled={disabled} />;
      if (value instanceof RenderOptions)
        return <RenderOptionsEditor value={value} binding={binding} disabled={disabled} />;
      if (value instanceof MixerHandle)
        return <MixerHandleEditor value={value} binding={binding} disabled={disabled} />;
      if (value instanceof Sprite || options.codec === Sprite.codec)
        return <SpriteEditor value={value instanceof Sprite ? value : null} binding={binding} disabled={disabled} />;

      const codec = options.codec;
      if (!codec)
        return <JsonInput value={value} binding={binding} disabled={disabled} />;

      const json = codec.write(value);
      return (
        <JsonInput
          value={json}
          disabled={disabled}
          binding={{ ...binding, get: () => json, set: (v, continuous) => binding.set(codec.read(v, value), continuous) }}
        />
      );
    }

    default: {
      if (isBBoxLike(value))
        return <BBoxEditor value={value} binding={binding} disabled={disabled} />;
      if (isVector4Like(value)) {
        return (
          <VectorInput
            values={[value.x, value.y, value.z, value.w]}
            labels={["X", "Y", "Z", "W"]}
            binding={binding}
            disabled={disabled}
            build={(a) => ({ x: a[0], y: a[1], z: a[2], w: a[3] })}
          />
        );
      }
      if (isSceneVolumeJson(value))
        return <SceneVolumeEditor value={value} binding={binding} disabled={disabled} />;
      if (isPhysicsLock(value, options))
        return <PhysicsLockEditor value={value as Record<string, boolean | undefined>} binding={binding} disabled={disabled} />;
      if (isCurveJson(value))
        return <CurveEditor value={value} binding={binding} asJson disabled={disabled} />;
      if (parseRangedFloatLike(value) !== null)
        return <RangedFloatEditor value={value} binding={binding} disabled={disabled} />;
      if (isFlatStructObject(value))
        return <FlatStructEditor value={value} binding={binding} disabled={disabled} />;

      return <JsonInput value={value} binding={binding} disabled={disabled} />;
    }
  }
}
