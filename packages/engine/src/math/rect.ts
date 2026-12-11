import { Vector2 } from "./vector2.ts";
import { formatNumber } from "./format.ts";

/**
 * Immutable axis-aligned rectangle (engine `Rect`): a position and a size, with y growing downward like screen
 * space. UI boxes ({@link import("../ui/panel.ts").Panel.box}) are Rects in screen pixels.
 */
export class Rect {
  /** Left edge. */
  readonly x: number;

  /** Top edge. */
  readonly y: number;

  /** Width; negative widths are allowed, as in the engine. */
  readonly width: number;

  /** Height; negative heights are allowed, as in the engine. */
  readonly height: number;

  /** A rect at `x, y` of `width` by `height`. */
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
  }

  /** The empty rect at the origin. */
  static readonly zero = new Rect();

  /** A rect from a position and a size (engine `new Rect( position, size )`). */
  static fromPositionAndSize(position: Vector2, size: Vector2): Rect {
    return new Rect(position.x, position.y, size.x, size.y);
  }

  /** A rect from its four edges. */
  static fromEdges(left: number, top: number, right: number, bottom: number): Rect {
    return new Rect(left, top, right - left, bottom - top);
  }

  /** The smallest rect containing both points (engine `Rect.FromPoints`). */
  static fromPoints(a: Vector2, b: Vector2): Rect {
    const left = Math.min(a.x, b.x);
    const top = Math.min(a.y, b.y);
    return new Rect(left, top, Math.max(a.x, b.x) - left, Math.max(a.y, b.y) - top);
  }

  /** Left edge (same as {@link x}). */
  get left(): number {
    return this.x;
  }

  /** Top edge (same as {@link y}). */
  get top(): number {
    return this.y;
  }

  /** Right edge. */
  get right(): number {
    return this.x + this.width;
  }

  /** Bottom edge. */
  get bottom(): number {
    return this.y + this.height;
  }

  /** Top left corner. */
  get position(): Vector2 {
    return new Vector2(this.x, this.y);
  }

  /** Width and height. */
  get size(): Vector2 {
    return new Vector2(this.width, this.height);
  }

  /** Middle point. */
  get center(): Vector2 {
    return new Vector2(this.x + this.width * 0.5, this.y + this.height * 0.5);
  }

  /** Top left corner. */
  get topLeft(): Vector2 {
    return new Vector2(this.left, this.top);
  }

  /** Top right corner. */
  get topRight(): Vector2 {
    return new Vector2(this.right, this.top);
  }

  /** Bottom left corner. */
  get bottomLeft(): Vector2 {
    return new Vector2(this.left, this.bottom);
  }

  /** Bottom right corner. */
  get bottomRight(): Vector2 {
    return new Vector2(this.right, this.bottom);
  }

  /** Width times height. */
  get area(): number {
    return this.width * this.height;
  }

  /**
   * Whether a point lies inside (edges included), or with a Rect, whether it overlaps this one, or with
   * `fullyInside` lies entirely within it (engine `Rect.IsInside`).
   */
  isInside(value: Vector2 | Rect, fullyInside = false): boolean {
    if (value instanceof Vector2)
      return value.x >= this.left && value.x <= this.right && value.y >= this.top && value.y <= this.bottom;

    if (fullyInside)
      return value.left >= this.left && value.right <= this.right && value.top >= this.top && value.bottom <= this.bottom;

    return value.right >= this.left && value.left <= this.right && value.bottom >= this.top && value.top <= this.bottom;
  }

  /** Shrink every edge inward by `amount`, or each edge by its own amount. */
  shrink(left: number, top = left, right = left, bottom = top): Rect {
    return Rect.fromEdges(this.left + left, this.top + top, this.right - right, this.bottom - bottom);
  }

  /** Grow every edge outward by `amount`, or each edge by its own amount. */
  grow(left: number, top = left, right = left, bottom = top): Rect {
    return Rect.fromEdges(this.left - left, this.top - top, this.right + right, this.bottom + bottom);
  }

  /** The same rect moved by `offset`. */
  translate(offset: Vector2): Rect {
    return new Rect(this.x + offset.x, this.y + offset.y, this.width, this.height);
  }

  /** The smallest rect containing this one and `other`. */
  add(other: Rect | Vector2): Rect {
    if (other instanceof Vector2)
      return Rect.fromEdges(Math.min(this.left, other.x), Math.min(this.top, other.y), Math.max(this.right, other.x), Math.max(this.bottom, other.y));

    return Rect.fromEdges(Math.min(this.left, other.left), Math.min(this.top, other.top), Math.max(this.right, other.right), Math.max(this.bottom, other.bottom));
  }

  /** Position and size scaled by a number, or per axis by a vector (engine `Rect * float`, `Rect * Vector2`). */
  mul(scale: number | Vector2): Rect {
    if (typeof scale === "number")
      return new Rect(this.x * scale, this.y * scale, this.width * scale, this.height * scale);

    return new Rect(this.x * scale.x, this.y * scale.y, this.width * scale.x, this.height * scale.y);
  }

  /** Edges rounded down to whole pixels (engine `Rect.Floor`). */
  floor(): Rect {
    return new Rect(Math.floor(this.x), Math.floor(this.y), Math.floor(this.width), Math.floor(this.height));
  }

  /** A copy with a new position. */
  withPosition(position: Vector2): Rect {
    return new Rect(position.x, position.y, this.width, this.height);
  }

  /** A copy with a new size. */
  withSize(size: Vector2): Rect {
    return new Rect(this.x, this.y, size.x, size.y);
  }

  /** A copy with the left edge moved and the right edge kept (C# `rect.Left = value`). */
  withLeft(left: number): Rect {
    return Rect.fromEdges(left, this.top, this.right, this.bottom);
  }

  /** A copy with the top edge moved and the bottom edge kept (C# `rect.Top = value`). */
  withTop(top: number): Rect {
    return Rect.fromEdges(this.left, top, this.right, this.bottom);
  }

  /** A copy with the right edge moved (C# `rect.Right = value`). */
  withRight(right: number): Rect {
    return Rect.fromEdges(this.left, this.top, right, this.bottom);
  }

  /** A copy with the bottom edge moved (C# `rect.Bottom = value`). */
  withBottom(bottom: number): Rect {
    return Rect.fromEdges(this.left, this.top, this.right, bottom);
  }

  /** A copy with a new width, keeping the left edge (C# `rect.Width = value`). */
  withWidth(width: number): Rect {
    return new Rect(this.x, this.y, width, this.height);
  }

  /** A copy with a new height, keeping the top edge (C# `rect.Height = value`). */
  withHeight(height: number): Rect {
    return new Rect(this.x, this.y, this.width, height);
  }

  /** Value equality. */
  equals(other: Rect): boolean {
    return this.x === other.x && this.y === other.y && this.width === other.width && this.height === other.height;
  }

  /** `x,y,width,height`, as the engine prints it. */
  toString(): string {
    return `${formatNumber(this.x)},${formatNumber(this.y)},${formatNumber(this.width)},${formatNumber(this.height)}`;
  }
}
