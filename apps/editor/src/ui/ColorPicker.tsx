import type { JSX, TargetedPointerEvent } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Color } from "@radianengine/engine";
import { EditorPortal } from "./dialog.tsx";
import type { Binding } from "./PropertyEditors.tsx";
import "./color-picker.css";

/** Props for the custom in-editor color picker swatch trigger and popover. */
export interface ColorPickerSwatchProps {
  /** Current engine Color value (0..1 RGBA, or >1 for HDR). */
  color: Color;
  /** Undo/continuous binding for live drag preview and commit. */
  binding: Binding;
  /** Whether editing is disabled. */
  disabled?: boolean;
  /** Whether to show HDR intensity controls (auto-enabled when any RGB channel > 1). */
  hdr?: boolean;
  /** Called with updated Color during drag (continuous=true) or commit (continuous=false). */
  onChange: (next: Color, continuous: boolean) => void;
  /** Optional aria-label for accessibility. */
  ariaLabel?: string;
}

/** Decomposed HSV + alpha + HDR intensity representation used by the picker UI. */
export interface HsvColor {
  /** Hue in degrees [0, 360). */
  h: number;
  /** Saturation in [0, 1]. */
  s: number;
  /** Value (base LDR brightness) in [0, 1]. */
  v: number;
  /** Alpha in [0, 1]. */
  a: number;
  /** HDR intensity multiplier (>= 1; 1 for standard LDR colors). */
  intensity: number;
}

/** Numeric input representation mode for the color channels. */
export type ColorInputMode = "rgb255" | "rgb01" | "hsv";

/** A curated quick-pick color swatch preset. */
export interface CuratedSwatch {
  name: string;
  hex: string;
}

/** Curated lighting, material, and UI preset swatches. */
export const CURATED_SWATCHES: readonly CuratedSwatch[] = [
  { name: "Pure White", hex: "#FFFFFF" },
  { name: "Warm Sun", hex: "#FFE4B5" },
  { name: "Cool Sky", hex: "#9AC8FF" },
  { name: "Neutral Grey", hex: "#808080" },
  { name: "Deep Space", hex: "#141824" },
  { name: "Pitch Black", hex: "#000000" },
  { name: "Amber", hex: "#E5A340" },
  { name: "Crimson", hex: "#E04856" },
  { name: "Emerald", hex: "#3DD68C" },
  { name: "Cyan", hex: "#38D4E8" },
  { name: "Cobalt", hex: "#4F8CFF" },
  { name: "Violet", hex: "#9B6BFF" },
];

const MAX_RECENT_COLORS = 8;
const POPOVER_WIDTH = 272;
const POPOVER_ESTIMATED_HEIGHT = 430;
const POPOVER_GAP = 8;
const VIEWPORT_PAD = 8;
const HDR_DEFAULT_MAX = 8;

/** Module-level MRU list of recent color picks across the editor session. */
let recentColorStore: Color[] = [];

/** Return a shallow copy of the current recent color history (newest first). */
export function getRecentColors(): Color[] {
  return [...recentColorStore];
}

/** Clear the module-level recent colors history (useful in tests). */
export function clearRecentColors(): void {
  recentColorStore = [];
}

/** Push a color to the front of the recent color MRU strip (deduplicated). */
export function pushRecentColor(color: Color): Color[] {
  const filtered = recentColorStore.filter((entry) => !colorsNearlyEqual(entry, color, 0.004));
  recentColorStore = [color, ...filtered].slice(0, MAX_RECENT_COLORS);
  return getRecentColors();
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value))
    return min;
  return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function normalizeHue(hue: number): number {
  if (!Number.isFinite(hue))
    return 0;
  const mod = ((hue % 360) + 360) % 360;
  return mod === 360 ? 0 : mod;
}

function colorsNearlyEqual(a: Color, b: Color, eps = 1e-4): boolean {
  return (
    Math.abs(a.r - b.r) <= eps &&
    Math.abs(a.g - b.g) <= eps &&
    Math.abs(a.b - b.b) <= eps &&
    Math.abs(a.a - b.a) <= eps
  );
}

function ensureColor(value: Color): Color {
  return value instanceof Color ? value : Color.parse(String(value ?? "1,1,1,1"));
}

/** Convert 0..1 RGB channels to HSV (h in [0, 360), s in [0, 1], v in [0, 1]). */
export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const nr = clamp01(r);
  const ng = clamp01(g);
  const nb = clamp01(b);
  const max = Math.max(nr, ng, nb);
  const min = Math.min(nr, ng, nb);
  const delta = max - min;

  let h = 0;
  if (delta > 0) {
    if (max === nr)
      h = 60 * (((ng - nb) / delta) % 6);
    else if (max === ng)
      h = 60 * ((nb - nr) / delta + 2);
    else
      h = 60 * ((nr - ng) / delta + 4);
  }

  return {
    h: normalizeHue(h),
    s: max === 0 ? 0 : delta / max,
    v: max,
  };
}

/** Convert HSV (h in [0, 360), s in [0, 1], v in [0, 1]) to 0..1 RGB channels. */
export function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
  const nh = normalizeHue(h) / 60;
  const ns = clamp01(s);
  const nv = clamp01(v);
  const c = nv * ns;
  const x = c * (1 - Math.abs((nh % 2) - 1));
  const m = nv - c;

  let r = 0;
  let g = 0;
  let b = 0;

  if (nh < 1) [r, g, b] = [c, x, 0];
  else if (nh < 2) [r, g, b] = [x, c, 0];
  else if (nh < 3) [r, g, b] = [0, c, x];
  else if (nh < 4) [r, g, b] = [0, x, c];
  else if (nh < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  return { r: r + m, g: g + m, b: b + m };
}

/** Decompose an engine Color (LDR or HDR) into HSV + alpha + HDR intensity. */
export function colorToHsv(color: Color, fallbackHue = 0, fallbackSat = 0): HsvColor {
  const safeR = Math.max(0, Number.isFinite(color.r) ? color.r : 0);
  const safeG = Math.max(0, Number.isFinite(color.g) ? color.g : 0);
  const safeB = Math.max(0, Number.isFinite(color.b) ? color.b : 0);
  const maxRgb = Math.max(safeR, safeG, safeB);
  const intensity = maxRgb > 1 ? maxRgb : 1;

  const baseR = clamp01(safeR / intensity);
  const baseG = clamp01(safeG / intensity);
  const baseB = clamp01(safeB / intensity);

  const { h, s, v } = rgbToHsv(baseR, baseG, baseB);
  const achromatic = s < 1e-5 || v < 1e-5;
  const preservedH = achromatic ? normalizeHue(fallbackHue) : h;
  const preservedS = v < 1e-5 ? clamp01(fallbackSat) : s;

  return {
    h: preservedH,
    s: preservedS,
    v,
    a: clamp01(color.a),
    intensity,
  };
}

/** Reconstruct an engine Color from HSV + alpha + HDR intensity. */
export function hsvToColor(hsv: HsvColor): Color {
  const { r, g, b } = hsvToRgb(hsv.h, hsv.s, hsv.v);
  const scale = Math.max(1, Number.isFinite(hsv.intensity) ? hsv.intensity : 1);
  return new Color(r * scale, g * scale, b * scale, clamp01(hsv.a));
}

/** Format 0..1 RGB values as uppercase `#RRGGBB`. */
export function formatHexRgb(r: number, g: number, b: number): string {
  const toByte = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, "0").toUpperCase();
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

/** Parse `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`, or bare 6/8-digit hex into 0..1 channels. */
export function parseHexRgb(raw: string): { r: number; g: number; b: number; a?: number } | null {
  const trimmed = raw.trim();
  if (!trimmed)
    return null;

  let hex = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (!/^[0-9a-fA-F]+$/.test(hex))
    return null;

  if (hex.length === 3 || hex.length === 4)
    hex = [...hex].map((ch) => ch + ch).join("");

  if (hex.length !== 6 && hex.length !== 8)
    return null;

  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;

  if (hex.length === 8) {
    const a = parseInt(hex.slice(6, 8), 16) / 255;
    return { r, g, b, a };
  }

  return { r, g, b };
}

function isColorHdr(color: Color): boolean {
  return color.r > 1.0001 || color.g > 1.0001 || color.b > 1.0001;
}

function formatFloat(value: number, decimals = 3): string {
  if (!Number.isFinite(value))
    return "0";
  return String(Number(value.toFixed(decimals)));
}

function cssRgbaFromBase(r: number, g: number, b: number, a: number): string {
  return `rgba(${Math.round(clamp01(r) * 255)}, ${Math.round(clamp01(g) * 255)}, ${Math.round(clamp01(b) * 255)}, ${formatFloat(clamp01(a), 3)})`;
}

interface EyeDropperInstance {
  open(): Promise<{ sRGBHex: string }>;
}

interface EyeDropperCtor {
  new (): EyeDropperInstance;
}

function getEyeDropperCtor(): EyeDropperCtor | null {
  if (typeof window === "undefined" || !("EyeDropper" in window))
    return null;
  const candidate = (window as unknown as { EyeDropper?: unknown }).EyeDropper;
  return typeof candidate === "function" ? (candidate as EyeDropperCtor) : null;
}

/** Compute viewport-clamped popover coordinates anchored to the swatch button. */
function computePopoverPosition(
  anchorRect: DOMRect,
  popWidth: number,
  popHeight: number,
): { left: number; top: number } {
  const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720;

  let left: number;
  let top: number;

  // Prefer placing to the left of the swatch (ideal when inside a right-docked Inspector).
  if (anchorRect.left - POPOVER_GAP - popWidth >= VIEWPORT_PAD) {
    left = anchorRect.left - POPOVER_GAP - popWidth;
    top = anchorRect.top;
  } else if (anchorRect.bottom + POPOVER_GAP + popHeight <= vh - VIEWPORT_PAD) {
    // Next prefer directly below the swatch.
    left = anchorRect.left;
    top = anchorRect.bottom + POPOVER_GAP;
  } else if (anchorRect.top - POPOVER_GAP - popHeight >= VIEWPORT_PAD) {
    // Flip above the swatch if below would clip.
    left = anchorRect.left;
    top = anchorRect.top - POPOVER_GAP - popHeight;
  } else if (anchorRect.right + POPOVER_GAP + popWidth <= vw - VIEWPORT_PAD) {
    // Fall back to the right of the swatch.
    left = anchorRect.right + POPOVER_GAP;
    top = anchorRect.top;
  } else {
    left = anchorRect.left;
    top = anchorRect.bottom + POPOVER_GAP;
  }

  const maxLeft = Math.max(VIEWPORT_PAD, vw - popWidth - VIEWPORT_PAD);
  const maxTop = Math.max(VIEWPORT_PAD, vh - popHeight - VIEWPORT_PAD);

  return {
    left: Math.round(clamp(left, VIEWPORT_PAD, maxLeft)),
    top: Math.round(clamp(top, VIEWPORT_PAD, maxTop)),
  };
}

interface ChannelFieldProps {
  label: string;
  ariaLabel: string;
  value: number;
  display: string;
  min: number;
  max?: number;
  step: number;
  integer?: boolean;
  onCommit: (next: number) => void;
  onScrubStart: () => void;
  onScrub: (next: number) => void;
  onScrubEnd: () => void;
}

/** Compact numeric channel input with ArrowUp/ArrowDown nudging and label horizontal scrub. */
function ChannelField({
  label,
  ariaLabel,
  value,
  display,
  min,
  max,
  step,
  integer = false,
  onCommit,
  onScrubStart,
  onScrub,
  onScrubEnd,
}: ChannelFieldProps) {
  const [text, setText] = useState(display);
  const focusedRef = useRef(false);
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current)
      setText(display);
  }, [display]);

  const clampValue = (v: number) => {
    const upper = max ?? Number.POSITIVE_INFINITY;
    const clamped = clamp(v, min, upper);
    return integer ? Math.round(clamped) : clamped;
  };

  const commitText = (raw: string) => {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && raw.trim() !== "") {
      const next = clampValue(parsed);
      onCommit(next);
      setText(integer ? String(next) : formatFloat(next, 3));
    } else {
      setText(display);
    }
    dirtyRef.current = false;
  };

  const handleLabelPointerDown = (e: TargetedPointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0)
      return;
    e.preventDefault();
    const startX = e.clientX;
    const startVal = value;
    let moved = false;
    onScrubStart();

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 2)
        return;
      moved = true;
      const mult = ev.shiftKey ? 0.25 : 1;
      const next = clampValue(startVal + dx * step * mult);
      onScrub(next);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      onScrubEnd();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  return (
    <div class="cp-channel">
      <input
        class="cp-channel-input"
        type="text"
        inputMode="decimal"
        aria-label={ariaLabel}
        value={text}
        onFocus={(e) => {
          focusedRef.current = true;
          dirtyRef.current = false;
          (e.currentTarget as HTMLInputElement).select();
        }}
        onInput={(e) => {
          dirtyRef.current = true;
          setText((e.currentTarget as HTMLInputElement).value);
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          if (dirtyRef.current)
            commitText((e.currentTarget as HTMLInputElement).value);
          else
            setText(display);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitText((e.currentTarget as HTMLInputElement).value);
            (e.currentTarget as HTMLInputElement).select();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const dir = e.key === "ArrowUp" ? 1 : -1;
            const mult = e.shiftKey ? 10 : 1;
            const next = clampValue(value + dir * step * mult);
            dirtyRef.current = false;
            onCommit(next);
          }
        }}
      />
      <span
        class="cp-channel-label"
        title={`Drag horizontally to scrub ${label}`}
        onPointerDown={handleLabelPointerDown}
      >
        {label}
      </span>
    </div>
  );
}

export interface ColorPickerPopoverProps {
  anchorEl: HTMLElement;
  color: Color;
  initialColor: Color;
  binding: Binding;
  hdrProp: boolean;
  onChange: (next: Color, continuous: boolean) => void;
  onClose: () => void;
}

/** Portaled custom HSV/RGBA/Hex/HDR color picker popover. */
export function ColorPickerPopover({
  anchorEl,
  color,
  initialColor,
  binding,
  hdrProp,
  onChange,
  onClose,
}: ColorPickerPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [hsv, setHsv] = useState<HsvColor>(() => colorToHsv(color));
  const [mode, setMode] = useState<ColorInputMode>("rgb255");
  const [showHdr, setShowHdr] = useState<boolean>(() => hdrProp || isColorHdr(color));
  const [recent, setRecent] = useState<Color[]>(() => getRecentColors());
  const [copied, setCopied] = useState(false);

  const [pos, setPos] = useState<{ left: number; top: number }>(() =>
    computePopoverPosition(anchorEl.getBoundingClientRect(), POPOVER_WIDTH, POPOVER_ESTIMATED_HEIGHT),
  );

  // Refs for stable pointer/keyboard handlers without stale closures.
  const hsvRef = useRef(hsv);
  hsvRef.current = hsv;

  const lastEmittedRef = useRef<Color | null>(color);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const bindingRef = useRef(binding);
  bindingRef.current = binding;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const activeDragRef = useRef<{
    startHsv: HsvColor;
    startColor: Color;
    cleanup: () => void;
  } | null>(null);

  // Sync local HSV state when the external `color` prop changes independently (e.g. undo/redo or external hex edit).
  useEffect(() => {
    if (lastEmittedRef.current && colorsNearlyEqual(color, lastEmittedRef.current))
      return;
    lastEmittedRef.current = color;
    setHsv((prev) => colorToHsv(color, prev.h, prev.s));
    if (isColorHdr(color))
      setShowHdr(true);
  }, [color]);

  // Auto-enable HDR panel if caller toggles `hdr` prop on.
  useEffect(() => {
    if (hdrProp)
      setShowHdr(true);
  }, [hdrProp]);

  const updatePosition = useCallback(() => {
    const anchorRect = anchorEl.getBoundingClientRect();
    const popRect = popoverRef.current?.getBoundingClientRect();
    const width = popRect && popRect.width > 0 ? popRect.width : POPOVER_WIDTH;
    const height = popRect && popRect.height > 0 ? popRect.height : POPOVER_ESTIMATED_HEIGHT;
    setPos(computePopoverPosition(anchorRect, width, height));
  }, [anchorEl]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, showHdr, recent.length]);

  useEffect(() => {
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [updatePosition]);

  const emitHsv = useCallback((nextHsv: HsvColor, continuous: boolean, recordRecent = false) => {
    const nextColor = hsvToColor(nextHsv);
    hsvRef.current = nextHsv;
    lastEmittedRef.current = nextColor;
    setHsv(nextHsv);
    onChangeRef.current(nextColor, continuous);
    if (recordRecent)
      setRecent(pushRecentColor(nextColor));
  }, []);

  const emitColor = useCallback((nextColor: Color, continuous: boolean, recordRecent = false) => {
    const nextHsv = colorToHsv(nextColor, hsvRef.current.h, hsvRef.current.s);
    hsvRef.current = nextHsv;
    lastEmittedRef.current = nextColor;
    setHsv(nextHsv);
    if (isColorHdr(nextColor))
      setShowHdr(true);
    onChangeRef.current(nextColor, continuous);
    if (recordRecent)
      setRecent(pushRecentColor(nextColor));
  }, []);

  const cancelActiveDrag = useCallback(() => {
    const drag = activeDragRef.current;
    if (!drag)
      return false;
    activeDragRef.current = null;
    drag.cleanup();
    hsvRef.current = drag.startHsv;
    lastEmittedRef.current = drag.startColor;
    setHsv(drag.startHsv);
    onChangeRef.current(drag.startColor, true);
    bindingRef.current.end();
    return true;
  }, []);

  // Ensure any active drag finishes cleanly if the popover unmounts mid-drag.
  useEffect(() => {
    return () => {
      const drag = activeDragRef.current;
      if (drag) {
        activeDragRef.current = null;
        drag.cleanup();
        bindingRef.current.end();
      }
    };
  }, []);

  // Outside click & Escape handling.
  useEffect(() => {
    const handleOutsidePointerDown = (e: MouseEvent) => {
      if (activeDragRef.current)
        return;
      const target = e.target as Node | null;
      if (!target)
        return;
      if (popoverRef.current?.contains(target) || anchorEl.contains(target))
        return;
      const currentColor = hsvToColor(hsvRef.current);
      if (!colorsNearlyEqual(currentColor, initialColor, 0.002))
        pushRecentColor(currentColor);
      onCloseRef.current();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape")
        return;
      e.preventDefault();
      e.stopPropagation();
      if (cancelActiveDrag())
        return;
      const currentColor = hsvToColor(hsvRef.current);
      if (!colorsNearlyEqual(currentColor, initialColor, 0.002))
        pushRecentColor(currentColor);
      onCloseRef.current();
    };

    window.addEventListener("mousedown", handleOutsidePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", handleOutsidePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [anchorEl, initialColor, cancelActiveDrag]);

  /** Start a continuous pointer drag on a track or 2D surface with full undo grouping. */
  const startPointerDrag = (
    e: TargetedPointerEvent<HTMLElement>,
    applyAt: (clientX: number, clientY: number, rect: DOMRect) => void,
  ) => {
    if (e.button !== 0)
      return;
    e.preventDefault();

    const target = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      target.setPointerCapture?.(pointerId);
    } catch {
      // Ignored in environments where pointer capture is unavailable (e.g. happy-dom).
    }

    const startHsv = hsvRef.current;
    const startColor = hsvToColor(startHsv);
    bindingRef.current.begin();
    applyAt(e.clientX, e.clientY, target.getBoundingClientRect());

    const onMove = (ev: PointerEvent) => {
      applyAt(ev.clientX, ev.clientY, target.getBoundingClientRect());
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      try {
        target.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore release errors.
      }
    };

    const onEnd = () => {
      if (!activeDragRef.current)
        return;
      activeDragRef.current = null;
      cleanup();
      bindingRef.current.end();
      setRecent(pushRecentColor(hsvToColor(hsvRef.current)));
    };

    activeDragRef.current = { startHsv, startColor, cleanup };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };

  // Derived display colors.
  const baseRgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
  const pureHueRgb = hsvToRgb(hsv.h, 1, 1);
  const pureHueCss = formatHexRgb(pureHueRgb.r, pureHueRgb.g, pureHueRgb.b);
  const baseHex = formatHexRgb(baseRgb.r, baseRgb.g, baseRgb.b);
  const currentColor = hsvToColor(hsv);
  const currentCssRgba = cssRgbaFromBase(baseRgb.r, baseRgb.g, baseRgb.b, hsv.a);

  const initialBase = colorToHsv(initialColor);
  const initialBaseRgb = hsvToRgb(initialBase.h, initialBase.s, initialBase.v);
  const initialCssRgba = cssRgbaFromBase(initialBaseRgb.r, initialBaseRgb.g, initialBaseRgb.b, initialBase.a);
  const initialHex = formatHexRgb(initialBaseRgb.r, initialBaseRgb.g, initialBaseRgb.b);

  const hdrMax = Math.max(HDR_DEFAULT_MAX, Math.ceil(hsv.intensity));
  const hdrRatio = clamp01((hsv.intensity - 1) / Math.max(1, hdrMax - 1));
  const alphaPct = Math.round(hsv.a * 100);

  // Hex input local draft state.
  const [hexDraft, setHexDraft] = useState(baseHex);
  const hexFocusedRef = useRef(false);
  const hexDirtyRef = useRef(false);

  useEffect(() => {
    if (!hexFocusedRef.current)
      setHexDraft(baseHex);
  }, [baseHex]);

  const commitHex = (raw: string) => {
    const parsed = parseHexRgb(raw);
    hexDirtyRef.current = false;
    if (!parsed) {
      setHexDraft(baseHex);
      return;
    }
    const nextBase = rgbToHsv(parsed.r, parsed.g, parsed.b);
    const nextHsv: HsvColor = {
      h: nextBase.s < 1e-5 || nextBase.v < 1e-5 ? hsvRef.current.h : nextBase.h,
      s: nextBase.v < 1e-5 ? hsvRef.current.s : nextBase.s,
      v: nextBase.v,
      a: parsed.a !== undefined ? clamp01(parsed.a) : hsvRef.current.a,
      intensity: hsvRef.current.intensity,
    };
    emitHsv(nextHsv, false, true);
    setHexDraft(formatHexRgb(parsed.r, parsed.g, parsed.b));
  };

  const handleCopyHex = () => {
    try {
      void navigator.clipboard?.writeText(baseHex);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const handleRevert = () => {
    emitColor(initialColor, false, false);
  };

  const eyeDropperCtor = getEyeDropperCtor();
  const handleEyeDropper = async () => {
    if (!eyeDropperCtor)
      return;
    try {
      const result = await new eyeDropperCtor().open();
      const parsed = parseHexRgb(result.sRGBHex);
      if (!parsed)
        return;
      const picked = new Color(
        parsed.r * hsvRef.current.intensity,
        parsed.g * hsvRef.current.intensity,
        parsed.b * hsvRef.current.intensity,
        hsvRef.current.a,
      );
      emitColor(picked, false, true);
    } catch {
      // User cancelled eyedropper.
    }
  };

  const handleSvPointerDown = (e: TargetedPointerEvent<HTMLDivElement>) => {
    startPointerDrag(e, (clientX, clientY, rect) => {
      const s = rect.width > 0 ? clamp01((clientX - rect.left) / rect.width) : hsvRef.current.s;
      const v = rect.height > 0 ? clamp01(1 - (clientY - rect.top) / rect.height) : hsvRef.current.v;
      emitHsv({ ...hsvRef.current, s, v }, true);
    });
  };

  const handleHuePointerDown = (e: TargetedPointerEvent<HTMLDivElement>) => {
    startPointerDrag(e, (clientX, _clientY, rect) => {
      if (rect.width <= 0)
        return;
      const ratio = clamp01((clientX - rect.left) / rect.width);
      // Keep 100% slightly below 360 so the thumb stays cleanly at the right edge if desired, or wrap smoothly.
      const h = ratio >= 1 ? 359.99 : ratio * 360;
      emitHsv({ ...hsvRef.current, h }, true);
    });
  };

  const handleAlphaPointerDown = (e: TargetedPointerEvent<HTMLDivElement>) => {
    startPointerDrag(e, (clientX, _clientY, rect) => {
      if (rect.width <= 0)
        return;
      const a = clamp01((clientX - rect.left) / rect.width);
      emitHsv({ ...hsvRef.current, a }, true);
    });
  };

  const handleHdrPointerDown = (e: TargetedPointerEvent<HTMLDivElement>) => {
    startPointerDrag(e, (clientX, _clientY, rect) => {
      if (rect.width <= 0)
        return;
      const ratio = clamp01((clientX - rect.left) / rect.width);
      const intensity = Number((1 + ratio * (hdrMax - 1)).toFixed(2));
      emitHsv({ ...hsvRef.current, intensity }, true);
    });
  };

  // Helpers for channel input edits.
  const applyRgb255 = (channel: 0 | 1 | 2, byteVal: number, continuous: boolean) => {
    const cur = hsvToRgb(hsvRef.current.h, hsvRef.current.s, hsvRef.current.v);
    const arr = [cur.r, cur.g, cur.b];
    arr[channel] = clamp01(byteVal / 255);
    const nextBase = rgbToHsv(arr[0], arr[1], arr[2]);
    emitHsv(
      {
        h: nextBase.s < 1e-5 || nextBase.v < 1e-5 ? hsvRef.current.h : nextBase.h,
        s: nextBase.v < 1e-5 ? hsvRef.current.s : nextBase.s,
        v: nextBase.v,
        a: hsvRef.current.a,
        intensity: hsvRef.current.intensity,
      },
      continuous,
      !continuous,
    );
  };

  const applyRgb01 = (channel: 0 | 1 | 2, floatVal: number, continuous: boolean) => {
    const cur = hsvToColor(hsvRef.current);
    const arr = [cur.r, cur.g, cur.b];
    arr[channel] = Math.max(0, floatVal);
    emitColor(new Color(arr[0], arr[1], arr[2], hsvRef.current.a), continuous, !continuous);
  };

  const applyHsvChannel = (channel: "h" | "s" | "v", val: number, continuous: boolean) => {
    const cur = hsvRef.current;
    const next: HsvColor = { ...cur };
    if (channel === "h")
      next.h = normalizeHue(val);
    else if (channel === "s")
      next.s = clamp01(val / 100);
    else
      next.v = clamp01(val / 100);
    emitHsv(next, continuous, !continuous);
  };

  const applyAlphaPct = (pct: number, continuous: boolean) => {
    emitHsv({ ...hsvRef.current, a: clamp01(pct / 100) }, continuous, !continuous);
  };

  const handleChannelScrubStart = () => {
    bindingRef.current.begin();
  };

  const handleChannelScrubEnd = () => {
    bindingRef.current.end();
    setRecent(pushRecentColor(hsvToColor(hsvRef.current)));
  };

  return (
    <EditorPortal>
      <div
        ref={popoverRef}
        class="cp-popover"
        role="dialog"
        aria-label="Color Picker"
        style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Header: Before / After Comparison Bar + HDR Toggle + Eyedropper + Close */}
        <div class="cp-header">
          <div class="cp-compare cp-checker">
            <button
              type="button"
              class="cp-compare-before"
              aria-label="Revert to Before Color"
              title={`Before: ${initialHex} (click to revert)`}
              onClick={handleRevert}
            >
              <span class="cp-compare-fill" style={{ background: initialCssRgba }} />
              <span class="cp-compare-tag">Before</span>
            </button>
            <div class="cp-compare-after" title={`Current: ${baseHex}${hsv.intensity > 1.001 ? ` (${hsv.intensity.toFixed(2)}x HDR)` : ""}`}>
              <span class="cp-compare-fill" style={{ background: currentCssRgba }} />
              <span class="cp-compare-tag">
                {hsv.intensity > 1.001 ? `${hsv.intensity.toFixed(1)}x` : "After"}
              </span>
            </div>
          </div>

          <div class="cp-header-actions">
            <button
              type="button"
              class={`cp-hdr-pill${showHdr ? " active" : ""}`}
              aria-pressed={showHdr}
              title="Toggle HDR intensity boost controls"
              onClick={() => setShowHdr((v) => !v)}
            >
              HDR
            </button>
            {eyeDropperCtor && (
              <button
                type="button"
                class="cp-icon-btn"
                aria-label="Pick Color from Screen"
                title="Eyedropper"
                onClick={() => void handleEyeDropper()}
              >
                <span class="icon">colorize</span>
              </button>
            )}
            <button
              type="button"
              class="cp-icon-btn"
              aria-label="Close Color Picker"
              title="Close (Esc)"
              onClick={() => {
                if (!colorsNearlyEqual(currentColor, initialColor, 0.002))
                  pushRecentColor(currentColor);
                onClose();
              }}
            >
              <span class="icon">close</span>
            </button>
          </div>
        </div>

        {/* 2D Saturation / Value Field */}
        <div
          class="cp-sv-field"
          role="slider"
          tabIndex={0}
          aria-label="Saturation and Value"
          aria-valuetext={`Saturation ${Math.round(hsv.s * 100)}%, Value ${Math.round(hsv.v * 100)}%`}
          style={{ backgroundColor: pureHueCss }}
          onPointerDown={handleSvPointerDown}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 0.1 : 0.01;
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              emitHsv({ ...hsvRef.current, s: clamp01(hsvRef.current.s - step) }, false, true);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              emitHsv({ ...hsvRef.current, s: clamp01(hsvRef.current.s + step) }, false, true);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              emitHsv({ ...hsvRef.current, v: clamp01(hsvRef.current.v + step) }, false, true);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              emitHsv({ ...hsvRef.current, v: clamp01(hsvRef.current.v - step) }, false, true);
            }
          }}
        >
          <div class="cp-sv-white" />
          <div class="cp-sv-black" />
          <div
            class="cp-sv-thumb"
            style={{
              left: `${hsv.s * 100}%`,
              top: `${(1 - hsv.v) * 100}%`,
              backgroundColor: baseHex,
            }}
          />
        </div>

        {/* Hue and Alpha Sliders */}
        <div class="cp-sliders">
          <div
            class="cp-slider-track cp-hue-track"
            role="slider"
            tabIndex={0}
            aria-label="Hue"
            aria-valuemin={0}
            aria-valuemax={360}
            aria-valuenow={Math.round(hsv.h)}
            onPointerDown={handleHuePointerDown}
            onKeyDown={(e) => {
              const delta = e.shiftKey ? 15 : 1;
              if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                e.preventDefault();
                emitHsv({ ...hsvRef.current, h: normalizeHue(hsvRef.current.h - delta) }, false, true);
              } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                e.preventDefault();
                emitHsv({ ...hsvRef.current, h: normalizeHue(hsvRef.current.h + delta) }, false, true);
              }
            }}
          >
            <div
              class="cp-slider-thumb"
              style={{
                left: `${(hsv.h / 360) * 100}%`,
                backgroundColor: pureHueCss,
              }}
            />
          </div>

          <div
            class="cp-slider-track cp-alpha-track"
            role="slider"
            tabIndex={0}
            aria-label="Alpha"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={alphaPct}
            onPointerDown={handleAlphaPointerDown}
            onKeyDown={(e) => {
              const delta = e.shiftKey ? 0.1 : 0.01;
              if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                e.preventDefault();
                emitHsv({ ...hsvRef.current, a: clamp01(hsvRef.current.a - delta) }, false, true);
              } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                e.preventDefault();
                emitHsv({ ...hsvRef.current, a: clamp01(hsvRef.current.a + delta) }, false, true);
              }
            }}
          >
            <div class="cp-alpha-bg cp-checker">
              <div
                class="cp-alpha-gradient"
                style={{
                  background: `linear-gradient(to right, ${cssRgbaFromBase(baseRgb.r, baseRgb.g, baseRgb.b, 0)} 0%, ${cssRgbaFromBase(baseRgb.r, baseRgb.g, baseRgb.b, 1)} 100%)`,
                }}
              />
            </div>
            <div
              class="cp-slider-thumb"
              style={{
                left: `${hsv.a * 100}%`,
                backgroundColor: currentCssRgba,
              }}
            />
          </div>
        </div>

        {/* Optional HDR Intensity Slider */}
        {showHdr && (
          <div class="cp-hdr-box">
            <div class="cp-hdr-head">
              <span class="cp-hdr-title">HDR Intensity</span>
              <span class="cp-hdr-meta">
                <span class="cp-hdr-value">{hsv.intensity.toFixed(2)}x</span>
                {hsv.intensity > 1.001 && (
                  <button
                    type="button"
                    class="cp-hdr-reset"
                    title="Reset HDR intensity to 1x"
                    onClick={() => emitHsv({ ...hsvRef.current, intensity: 1 }, false, true)}
                  >
                    1x
                  </button>
                )}
              </span>
            </div>
            <div
              class="cp-slider-track cp-hdr-track"
              role="slider"
              tabIndex={0}
              aria-label="HDR Intensity"
              aria-valuemin={1}
              aria-valuemax={hdrMax}
              aria-valuenow={Number(hsv.intensity.toFixed(2))}
              onPointerDown={handleHdrPointerDown}
              onKeyDown={(e) => {
                const delta = e.shiftKey ? 0.5 : 0.1;
                if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                  e.preventDefault();
                  emitHsv({ ...hsvRef.current, intensity: clamp(hsvRef.current.intensity - delta, 1, hdrMax) }, false, true);
                } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                  e.preventDefault();
                  emitHsv({ ...hsvRef.current, intensity: clamp(hsvRef.current.intensity + delta, 1, hdrMax) }, false, true);
                }
              }}
            >
              <div
                class="cp-slider-thumb"
                style={{
                  left: `${hdrRatio * 100}%`,
                  backgroundColor: "var(--accent-soft, #f3c170)",
                }}
              />
            </div>
          </div>
        )}

        {/* Hex Readout & Copy */}
        <div class="cp-hex-row">
          <div class="cp-hex-wrap">
            <span class="cp-hex-tag">HEX</span>
            <input
              class="cp-hex-input"
              type="text"
              aria-label="Hex Color"
              value={hexDraft}
              spellcheck={false}
              onFocus={(e) => {
                hexFocusedRef.current = true;
                hexDirtyRef.current = false;
                (e.currentTarget as HTMLInputElement).select();
              }}
              onInput={(e) => {
                hexDirtyRef.current = true;
                setHexDraft((e.currentTarget as HTMLInputElement).value);
              }}
              onBlur={(e) => {
                hexFocusedRef.current = false;
                if (hexDirtyRef.current)
                  commitHex((e.currentTarget as HTMLInputElement).value);
                else
                  setHexDraft(baseHex);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitHex((e.currentTarget as HTMLInputElement).value);
                  (e.currentTarget as HTMLInputElement).select();
                }
              }}
            />
          </div>
          <button
            type="button"
            class={`cp-icon-btn${copied ? " copied" : ""}`}
            aria-label="Copy Hex Color"
            title={copied ? "Copied!" : `Copy ${baseHex}`}
            onClick={handleCopyHex}
          >
            <span class="icon">{copied ? "check" : "content_copy"}</span>
          </button>
        </div>

        {/* Segmented Mode Switch */}
        <div class="cp-mode-bar" role="tablist" aria-label="Color Input Mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "rgb255"}
            class={`cp-mode-btn${mode === "rgb255" ? " active" : ""}`}
            onClick={() => setMode("rgb255")}
          >
            RGB 0-255
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "rgb01"}
            class={`cp-mode-btn${mode === "rgb01" ? " active" : ""}`}
            onClick={() => setMode("rgb01")}
          >
            RGB 0-1
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "hsv"}
            class={`cp-mode-btn${mode === "hsv" ? " active" : ""}`}
            onClick={() => setMode("hsv")}
          >
            HSV
          </button>
        </div>

        {/* 4 Compact Numeric Channel Inputs + Alpha % */}
        <div class="cp-channels">
          {mode === "rgb255" && (
            <>
              <ChannelField
                key="r255"
                label="R"
                ariaLabel="Red (0-255)"
                value={Math.round(baseRgb.r * 255)}
                display={String(Math.round(baseRgb.r * 255))}
                min={0}
                max={255}
                step={1}
                integer
                onCommit={(v) => applyRgb255(0, v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyRgb255(0, v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
              <ChannelField
                key="g255"
                label="G"
                ariaLabel="Green (0-255)"
                value={Math.round(baseRgb.g * 255)}
                display={String(Math.round(baseRgb.g * 255))}
                min={0}
                max={255}
                step={1}
                integer
                onCommit={(v) => applyRgb255(1, v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyRgb255(1, v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
              <ChannelField
                key="b255"
                label="B"
                ariaLabel="Blue (0-255)"
                value={Math.round(baseRgb.b * 255)}
                display={String(Math.round(baseRgb.b * 255))}
                min={0}
                max={255}
                step={1}
                integer
                onCommit={(v) => applyRgb255(2, v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyRgb255(2, v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
            </>
          )}

          {mode === "rgb01" && (
            <>
              <ChannelField
                key="r01"
                label="R"
                ariaLabel="Red (0-1)"
                value={currentColor.r}
                display={formatFloat(currentColor.r, 3)}
                min={0}
                max={showHdr ? undefined : 1}
                step={0.01}
                onCommit={(v) => applyRgb01(0, v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyRgb01(0, v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
              <ChannelField
                key="g01"
                label="G"
                ariaLabel="Green (0-1)"
                value={currentColor.g}
                display={formatFloat(currentColor.g, 3)}
                min={0}
                max={showHdr ? undefined : 1}
                step={0.01}
                onCommit={(v) => applyRgb01(1, v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyRgb01(1, v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
              <ChannelField
                key="b01"
                label="B"
                ariaLabel="Blue (0-1)"
                value={currentColor.b}
                display={formatFloat(currentColor.b, 3)}
                min={0}
                max={showHdr ? undefined : 1}
                step={0.01}
                onCommit={(v) => applyRgb01(2, v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyRgb01(2, v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
            </>
          )}

          {mode === "hsv" && (
            <>
              <ChannelField
                key="h"
                label="H"
                ariaLabel="Hue (0-360)"
                value={Math.round(hsv.h)}
                display={String(Math.round(hsv.h))}
                min={0}
                max={360}
                step={1}
                integer
                onCommit={(v) => applyHsvChannel("h", v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyHsvChannel("h", v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
              <ChannelField
                key="s"
                label="S"
                ariaLabel="Saturation (0-100)"
                value={Math.round(hsv.s * 100)}
                display={String(Math.round(hsv.s * 100))}
                min={0}
                max={100}
                step={1}
                integer
                onCommit={(v) => applyHsvChannel("s", v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyHsvChannel("s", v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
              <ChannelField
                key="v"
                label="V"
                ariaLabel="Value (0-100)"
                value={Math.round(hsv.v * 100)}
                display={String(Math.round(hsv.v * 100))}
                min={0}
                max={100}
                step={1}
                integer
                onCommit={(v) => applyHsvChannel("v", v, false)}
                onScrubStart={handleChannelScrubStart}
                onScrub={(v) => applyHsvChannel("v", v, true)}
                onScrubEnd={handleChannelScrubEnd}
              />
            </>
          )}

          <ChannelField
            key="alpha"
            label="A%"
            ariaLabel="Alpha (%)"
            value={alphaPct}
            display={String(alphaPct)}
            min={0}
            max={100}
            step={1}
            integer
            onCommit={(v) => applyAlphaPct(v, false)}
            onScrubStart={handleChannelScrubStart}
            onScrub={(v) => applyAlphaPct(v, true)}
            onScrubEnd={handleChannelScrubEnd}
          />
        </div>

        {/* Curated Quick Swatches */}
        <div class="cp-section">
          <span class="cp-section-label">Swatches</span>
          <div class="cp-swatch-grid">
            {CURATED_SWATCHES.map((preset) => {
              const isActive = preset.hex === baseHex && hsv.intensity <= 1.001;
              return (
                <button
                  key={preset.hex}
                  type="button"
                  class={`cp-chip${isActive ? " active" : ""}`}
                  aria-label={`Preset ${preset.name} (${preset.hex})`}
                  title={`${preset.name} (${preset.hex})`}
                  onClick={() => {
                    const parsed = parseHexRgb(preset.hex);
                    if (!parsed)
                      return;
                    const nextAlpha = hsvRef.current.a <= 0.001 ? 1 : hsvRef.current.a;
                    emitColor(new Color(parsed.r, parsed.g, parsed.b, nextAlpha), false, true);
                  }}
                >
                  <span class="cp-chip-fill" style={{ background: preset.hex }} />
                </button>
              );
            })}
          </div>
        </div>

        {/* Recent Colors Strip */}
        {recent.length > 0 && (
          <div class="cp-section">
            <span class="cp-section-label">Recent</span>
            <div class="cp-recent-grid">
              {recent.map((entry, idx) => {
                const entryHsv = colorToHsv(entry);
                const entryRgb = hsvToRgb(entryHsv.h, entryHsv.s, entryHsv.v);
                const entryHex = formatHexRgb(entryRgb.r, entryRgb.g, entryRgb.b);
                const entryCss = cssRgbaFromBase(entryRgb.r, entryRgb.g, entryRgb.b, entryHsv.a);
                const isActive = colorsNearlyEqual(entry, currentColor, 0.004);
                return (
                  <button
                    key={`${entryHex}-${idx}`}
                    type="button"
                    class={`cp-chip cp-checker${isActive ? " active" : ""}`}
                    aria-label={`Recent Color ${entryHex}`}
                    title={`${entryHex} (${Math.round(entryHsv.a * 100)}% alpha${entryHsv.intensity > 1.001 ? `, ${entryHsv.intensity.toFixed(1)}x HDR` : ""})`}
                    onClick={() => emitColor(entry, false, true)}
                  >
                    <span class="cp-chip-fill" style={{ background: entryCss }} />
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </EditorPortal>
  );
}

/**
 * Crisp split-swatch button that opens the custom in-editor HSV/RGBA/Hex/HDR Color Picker popover.
 * Never delegates to `<input type="color">` or native OS color dialogs.
 */
export function ColorPickerSwatch({
  color,
  binding,
  disabled = false,
  hdr = false,
  onChange,
  ariaLabel = "Color Picker",
}: ColorPickerSwatchProps): JSX.Element {
  const safeColor = ensureColor(color);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [initialColor, setInitialColor] = useState<Color>(safeColor);

  // Close popover if the control becomes disabled while open.
  useEffect(() => {
    if (disabled && open)
      setOpen(false);
  }, [disabled, open]);

  const decomposed = colorToHsv(safeColor);
  const baseRgb = hsvToRgb(decomposed.h, decomposed.s, decomposed.v);
  const opaqueHex = formatHexRgb(baseRgb.r, baseRgb.g, baseRgb.b);
  const alphaRgba = cssRgbaFromBase(baseRgb.r, baseRgb.g, baseRgb.b, decomposed.a);
  const alphaPct = Math.round(decomposed.a * 100);
  const isHdr = decomposed.intensity > 1.001;

  const toggleOpen = () => {
    if (disabled)
      return;
    if (open) {
      setOpen(false);
      return;
    }
    setInitialColor(safeColor);
    setOpen(true);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        class={`cp-swatch-btn cp-checker${open ? " open" : ""}`}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={`${opaqueHex} (Alpha ${alphaPct}%${isHdr ? `, HDR ${decomposed.intensity.toFixed(1)}x` : ""})`}
        onClick={toggleOpen}
      >
        <span class="cp-swatch-split">
          <span class="cp-swatch-half" style={{ background: opaqueHex }} />
          <span class="cp-swatch-half" style={{ background: alphaRgba }} />
        </span>
        {isHdr && <span class="cp-swatch-hdr-dot" />}
      </button>

      {open && triggerRef.current && (
        <ColorPickerPopover
          anchorEl={triggerRef.current}
          color={safeColor}
          initialColor={initialColor}
          binding={binding}
          hdrProp={hdr}
          onChange={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
