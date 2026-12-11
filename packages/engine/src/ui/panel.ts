import { Vector2 } from "../math/vector2.ts";
import { Rect } from "../math/rect.ts";
import { Log } from "../core/log.ts";
import { RealTime } from "../core/time.ts";
import { Language } from "../core/language.ts";
import { TypeLibrary } from "../core/type-library.ts";
import { MathX } from "../math/mathx.ts";
import { PanelInputType } from "../input/input.ts";
import type { GameObject } from "../core/gameobject.ts";
import type { Scene } from "../core/scene.ts";
import { PanelStyle } from "./panel-style.ts";
import { ButtonEvent, DragEvent, MousePanelEvent, PanelEvent } from "./events.ts";
import { RenderTree } from "./render-tree.ts";
import type { Child, ComponentProps, RenderFragment } from "./jsx-runtime.ts";
import type { Button } from "./controls/button.ts";
import type { IconPanel } from "./controls/icon-panel.ts";
import type { Image } from "./controls/image.ts";
import type { Label } from "./controls/label.ts";
import type { TextEntry } from "./controls/text-entry.ts";
import { UISystem, bindPanelClass, isActiveUiTransition } from "./ui-system.ts";

/** Panel state flags the stylesheet sees as pseudo-classes (engine `PseudoClass`). */
export enum PseudoClass {
  /** No state. */
  None = 0,
  /** The cursor is over the panel or a child. */
  Hover = 1,
  /** A mouse button was pressed on the panel or a child and is still held. */
  Active = 2,
  /** The panel has keyboard focus. */
  Focus = 4,
  /** The panel was created this frame (`:intro`). */
  Intro = 8,
  /** The panel is being deleted and playing its outro (`:outro`). */
  Outro = 16,
  /** The panel has no children (`:empty`). */
  Empty = 32,
}

/** The class the runtime toggles for each pseudo-class (see `css/panel-css.ts`). */
const PSEUDO_CLASS_NAMES: ReadonlyArray<[PseudoClass, string]> = [
  [PseudoClass.Hover, "sb-hover"],
  [PseudoClass.Active, "sb-active"],
  [PseudoClass.Focus, "sb-focus"],
  [PseudoClass.Intro, "sb-intro"],
  [PseudoClass.Outro, "sb-outro"],
  [PseudoClass.Empty, "sb-empty"],
];

/** Property on a DOM element pointing back at its panel. */
const PANEL_KEY: unique symbol = Symbol("vast.ui.panel");

/** Internal bit flags, kept in one number to keep panels small. */
const enum Flags {
  /** The render tree must be rebuilt next tick (engine `razorTreeDirty`). */
  Dirty = 1,
  /** Parameters changed; `onParametersSet` is pending. */
  ParametersChanged = 2,
  /** The parent changed; `onParentChanged` is pending. */
  ParentChanged = 4,
  /** `delete()` was called and the outro is playing. */
  Deleting = 8,
  /** Fully deleted. */
  Deleted = 16,
  /** A tooltip panel created by the tooltip system. */
  Tooltip = 32,
  /** The panel accepts keyboard focus. */
  AcceptsFocus = 64,
  /** The previous build hash has been computed at least once. */
  HashKnown = 128,
}

/** A panel class with a no-argument constructor, as tags and `addChild` take. */
export type PanelType<T extends Panel = Panel> = new () => T;

/** Panel classes for element names (engine `[Library]` names and `[Alias]`es on controls). */
const elementTypes = new Map<string, PanelType>();

/** Element name per panel class, cached (registered TypeLibrary name, else the class name), lowercase. */
const classElementNames = new WeakMap<Function, string>();

/** Element name for the panel being constructed by {@link PanelLibrary.create}, read once by the constructor. */
let pendingElementName: string | null = null;

/** Panel classes replaced by a re-registration under the same name (a code reload re-ran their module), old to new. */
const replacedTypes = new Map<PanelType, PanelType>();

/** Built-in element names that are always plain panels (the engine's `div`, `p`, `span` special case). */
const PLAIN_ELEMENTS = new Set(["div", "p", "span"]);

/**
 * Element names to panel classes, so markup like `<label>` or `<textentry>` creates the right control. Controls
 * register themselves; unknown names create a plain {@link Panel} with that element name.
 */
export const PanelLibrary = {
  /** Map each of `names` (case-insensitive) to `type`. */
  register(type: PanelType, ...names: string[]): void {
    for (const name of names) {
      const key = name.toLowerCase();
      const previous = elementTypes.get(key);
      if (previous && previous !== type && previous.name === type.name)
        replacedTypes.set(previous, type);

      elementTypes.set(key, type);
    }
  },

  /**
   * The class that replaced `type` in a code reload, following repeated reloads, or null when it is current: a
   * class registered again under the same element name, or a TypeLibrary type registered again under its name.
   */
  replacementFor(type: PanelType): PanelType | null {
    let current: PanelType = type;
    for (let i = 0; i < 64; i++) {
      let next = replacedTypes.get(current);
      if (!next && TypeLibrary.isRetired(current)) {
        const info = TypeLibrary.get(current);
        if (info && info.ctor !== current)
          next = info.ctor as PanelType;
      }

      if (!next)
        break;

      current = next;
    }

    return current === type ? null : current;
  },

  /** The class registered for `name`, if any. */
  get(name: string): PanelType | undefined {
    return elementTypes.get(name.toLowerCase());
  },

  /** Create the panel for an element name (engine `FindOrCreateElement`), with its element name set. */
  create(name: string): Panel {
    const lower = name.toLowerCase();
    const type = PLAIN_ELEMENTS.has(lower) ? undefined : elementTypes.get(lower);
    if (!type)
      return new Panel(null, null, lower);

    pendingElementName = lower;
    try {
      return new type();
    } finally {
      pendingElementName = null;
    }
  },
};

/**
 * The default element name for a panel class: its own static `elementTag` (controls), else its registered
 * TypeLibrary short name (minification-safe), else its class name; lowercased.
 */
function elementNameOf(type: Function): string {
  let name = classElementNames.get(type);
  if (name === undefined) {
    const own = Object.prototype.hasOwnProperty.call(type, "elementTag") ? (type as { elementTag?: string }).elementTag : undefined;
    name = (own ?? TypeLibrary.get(type)?.className ?? (type.name || "panel")).toLowerCase();
    classElementNames.set(type, name);
  }

  return name;
}

/** A valid DOM tag for an element name (letters, digits and dashes; starting with a letter). */
function tagFor(name: string): string {
  const tag = name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return /^[a-z]/.test(tag) ? tag : `x-${tag}`;
}

/** The screen-space boxes of a panel (engine `Box`), measured from the DOM. */
export class Box {
  /** The border box, in screen pixels. */
  readonly rect: Rect;

  /** The content box (inside padding and borders), in screen pixels. */
  readonly rectInner: Rect;

  /** The margin box, in screen pixels. */
  readonly rectOuter: Rect;

  /** Boxes from a measured border rect and the element's computed padding, border and margin. */
  constructor(rect: Rect, inner: Rect, outer: Rect) {
    this.rect = rect;
    this.rectInner = inner;
    this.rectOuter = outer;
  }

  /** Left edge of {@link rect}. */
  get left(): number {
    return this.rect.left;
  }

  /** Top edge of {@link rect}. */
  get top(): number {
    return this.rect.top;
  }

  /** Right edge of {@link rect}. */
  get right(): number {
    return this.rect.right;
  }

  /** Bottom edge of {@link rect}. */
  get bottom(): number {
    return this.rect.bottom;
  }

  /** The visible area after ancestors' clipping; the border box here. */
  get clipRect(): Rect {
    return this.rect;
  }

  /** An empty box, for panels with no element in the document. */
  static readonly empty = new Box(Rect.zero, Rect.zero, Rect.zero);
}

/** One registered event listener. */
interface Listener {
  /** Lowercase event name. */
  readonly name: string;
  /** The handler; called with the event. */
  readonly handler: (event: PanelEvent) => unknown;
  /** Added by a render tree attribute (replaced on rebuild). */
  readonly fromTree: boolean;
}

/** Shared empty child list. */
const NO_CHILDREN: readonly Panel[] = Object.freeze([]) as readonly Panel[];

/** Shared empty class list. */
const NO_CLASSES: readonly string[] = Object.freeze([]) as readonly string[];

/**
 * A UI element (engine `Sandbox.UI.Panel`), backed by one DOM element. Panels form a tree; markup builds them through
 * {@link render} (a ported Razor file's `BuildRenderTree`), code builds them with `new`, {@link addChild} and
 * {@link add}. Every frame the UI system ticks each panel: its render tree rebuilds when {@link buildHash} changes, a
 * parameter changes, a mouse event reached it or {@link stateHasChanged} was called; then children tick; then
 * {@link tick}.
 *
 * Ported Razor panels subclass this and implement {@link render}:
 *
 * ```tsx
 * class Credits extends Panel {
 *   amount = 0;
 *   override render() { return <root class="credits"><label>{this.amount}</label></root>; }
 *   protected override buildHash() { return this.amount; }
 * }
 * ```
 */
export class Panel {
  /**
   * Attribute types for this class when used as a tag (`<MyPanel value={1}/>`): its public fields are parameters.
   * Type-only; never set at runtime.
   */
  declare readonly $props: ComponentProps<this>;

  /** The DOM element this panel draws with. */
  readonly element: HTMLElement;

  /** The element name stylesheet type selectors match (`label`, `itemicon`). Lowercase. */
  elementName: string;

  /**
   * The GameObject this panel belongs to (engine `Panel.GameObject`): the one set on it (a PanelComponent's panel, a
   * ScreenPanel's or WorldPanel's root), else its parent's. Null for a tree no component owns.
   */
  get gameObject(): GameObject | null {
    for (let p: Panel | null = this; p; p = p.parentPanel) {
      if (p.ownGameObject)
        return p.ownGameObject;
    }

    return null;
  }

  set gameObject(value: GameObject | null) {
    this.ownGameObject = value;
  }

  /**
   * The scene this panel belongs to (engine `Panel.Scene`): its {@link gameObject}'s scene. A panel inside a ScenePanel
   * still belongs to the game's scene; the ScenePanel's own scene is its `renderScene`.
   */
  get scene(): Scene | null {
    return this.gameObject?.scene ?? null;
  }

  /**
   * Whether a press and drag on this panel scrolls it when its content overflows with `overflow: scroll`, the way
   * Engine drags scroll panels like a touch screen (engine `CanDragScroll`). Windows and canvases that use dragging
   * themselves switch it off.
   */
  canDragScroll = true;

  /** Razor `ChildContent`: markup passed between this panel's tags, rendered where its own markup places it. */
  childContent: RenderFragment = null;

  /** Text shown in a tooltip while hovering (engine `Tooltip`). */
  tooltip: string | null = null;

  /** Extra class for the tooltip panel. */
  tooltipClass: string | null = null;

  /** Builds a richer tooltip: called with the tooltip panel as it is about to show. */
  onTooltip: ((tooltip: Panel) => void) | null = null;

  /** Set for generated text labels (Razor text content outside a `<label>`). */
  isGeneratedText = false;

  /** See {@link styleSheet}; created on first use. */
  private styleSheets: StyleSheetCollection | null = null;

  /** The GameObject set on this panel itself (see {@link gameObject}). */
  private ownGameObject: GameObject | null = null;

  /** Scroll speed left from a drag scroll, in design pixels per 60th of a second (engine `ScrollVelocity`). */
  private scrollVelocity: { x: number; y: number; vx: { velocity: number }; vy: { velocity: number } } | null = null;

  /** True while the user drags this panel's content (engine `IsDragScrolling`). */
  isDragScrolling = false;

  /** Internal state bits. */
  private flags = Flags.Dirty | Flags.ParametersChanged;

  /** The parent panel. */
  private parentPanel: Panel | null = null;

  /** Child panels in order, or null when there are none yet. */
  private childList: Panel[] | null = null;

  /** Classes, lowercase. */
  private classSet: Set<string> | null = null;

  /** Classes set by the last `class` attribute, removed when it changes (engine `previousPropertyClass`). */
  private propertyClass: string | null = null;

  /** Current pseudo-class flags. */
  private pseudo = PseudoClass.Intro | PseudoClass.Empty;

  /** The inline style, created on first use. */
  private styleObject: PanelStyle | null = null;

  /** This panel's render tree, created on its first build. */
  private tree: RenderTree | null = null;

  /** The last {@link buildHash} value. */
  private previousHash: unknown = undefined;

  /** Registered event listeners. */
  private listeners: Listener[] | null = null;

  /** Events waiting for this panel's tick (engine `PendingEvents`). */
  private pendingEvents: PanelEvent[] | null = null;

  /** Attribute values set by {@link setAttribute}. */
  private attributes: Map<string, string> | null = null;

  /** Classes bound to conditions, re-evaluated each tick (engine `BindClass`). */
  private classBinds: Array<{ name: string; condition: () => boolean }> | null = null;

  /** Pending named invokes, by name, holding their timer handles. */
  private invokes: Map<string, ReturnType<typeof setTimeout>> | null = null;

  /** The measured box and the UI frame it was measured in. */
  private boxCache: Box | null = null;

  /** {@link UISystem.frameNumber} when {@link boxCache} was measured. */
  private boxFrame = -1;

  /** Last `--sb-sound-in` / `--sb-sound-out` values seen, for sound rule changes. */
  soundState: { in: string; out: string } | null = null;

  /** Screen-pixel offset the last {@link onLayout} moved the panel by (applied as a CSS translate). */
  layoutOffsetX = 0;

  /** See {@link layoutOffsetX}. */
  layoutOffsetY = 0;

  /**
   * A panel, optionally added to `parent` with `classes`. `elementName` overrides the element name (and DOM tag)
   * that defaults to the class name.
   */
  constructor(parent: Panel | null = null, classes: string | null = null, elementName?: string) {
    this.elementName = elementName ?? pendingElementName ?? elementNameOf(new.target);
    pendingElementName = null;
    this.element = this.createElement(tagFor(this.elementName));
    (this.element as unknown as Record<symbol, Panel>)[PANEL_KEY] = this;
    this.element.classList.add("sb-intro", "sb-empty");
    UISystem.panelCreated(this);
    if (this.onLayout !== Panel.prototype.onLayout)
      UISystem.trackLayout(this);

    if (parent)
      this.parent = parent;

    if (classes)
      this.addClass(classes);
  }

  /** Create the DOM element. Controls override it to use a different element (Image uses `<img>`). */
  protected createElement(tag: string): HTMLElement {
    return document.createElement(tag);
  }

  /** The panel that owns `element` or its nearest ancestor element with one. */
  static fromElement(element: Element | EventTarget | null): Panel | null {
    for (let e = element as Element | null; e; e = e.parentElement) {
      const panel = (e as unknown as Record<symbol, Panel | undefined>)[PANEL_KEY];
      if (panel)
        return panel;
    }

    return null;
  }

  /** Element id, for `#id` selectors. */
  get id(): string {
    return this.element.id;
  }

  set id(value: string | null | undefined) {
    const next = value ? value.toLowerCase() : "";
    if (this.element.id === next)
      return;
    this.element.id = next;
    UISystem.markMouseInputDirty();
  }

  /** Whether the panel still exists (not deleted). */
  get isValid(): boolean {
    return (this.flags & Flags.Deleted) === 0;
  }

  /** Whether {@link delete} was called (it may still be playing its outro). */
  get isDeleting(): boolean {
    return (this.flags & (Flags.Deleting | Flags.Deleted)) !== 0;
  }

  /** The inline style (engine `Style`). */
  get style(): PanelStyle {
    return (this.styleObject ??= new PanelStyle(this));
  }

  /** The parent panel. Setting it moves the panel (null detaches it). */
  get parent(): Panel | null {
    return this.parentPanel;
  }

  set parent(value: Panel | null) {
    if (value === this.parentPanel)
      return;

    if (value === this)
      throw new Error("A panel cannot be its own parent");

    const old = this.parentPanel;
    if (old)
      old.removeChildInternal(this);

    this.parentPanel = value;
    if (value)
      value.addChildInternal(this);
    else
      this.element.remove();

    this.flags |= Flags.ParentChanged;
    UISystem.parentChanged(this, old, value);
  }

  /** Child panels, in order. Do not modify; use {@link addChild}, `parent` and {@link setChildIndex}. */
  get children(): readonly Panel[] {
    return this.childList ?? NO_CHILDREN;
  }

  /** Number of children. */
  get childrenCount(): number {
    return this.childList?.length ?? 0;
  }

  /** Whether there is at least one child. */
  get hasChildren(): boolean {
    return (this.childList?.length ?? 0) > 0;
  }

  /** The child at `index`, or null. */
  getChild(index: number): Panel | null {
    return this.childList?.[index] ?? null;
  }

  /** The index of `child`, or -1. */
  getChildIndex(child: Panel): number {
    return this.childList?.indexOf(child) ?? -1;
  }

  /** This panel's index among its siblings. */
  get siblingIndex(): number {
    return this.parentPanel?.getChildIndex(this) ?? 0;
  }

  /** Add `child` (a panel, or a panel class to construct) as the last child and return it. */
  addChild<T extends Panel>(child: T | PanelType<T>, classes?: string): T {
    const panel = typeof child === "function" ? new child() : child;
    panel.parent = this;
    if (classes)
      panel.addClass(classes);

    return panel;
  }

  /** Move `child` to `index` among this panel's children (engine `SetChildIndex`). */
  setChildIndex(child: Panel, index: number): void {
    const list = this.childList;
    if (!list)
      return;

    const current = list.indexOf(child);
    if (current < 0)
      return;

    index = Math.max(0, Math.min(index, list.length - 1));
    if (current === index)
      return;

    list.splice(current, 1);
    list.splice(index, 0, child);
    const next = list[index + 1];
    this.element.insertBefore(child.element, next ? next.element : null);
  }

  /** Delete every child (engine `DeleteChildren`). */
  deleteChildren(immediate = false): void {
    const list = this.childList;
    if (!list)
      return;

    for (let i = list.length - 1; i >= 0; i--)
      list[i]?.delete(immediate);
  }

  /** Called when a child is added. */
  protected onChildAdded(_child: Panel): void {}

  /** Called when a child is removed. */
  protected onChildRemoved(_child: Panel): void {}

  /** Append a child to the list and the DOM. */
  private addChildInternal(child: Panel): void {
    (this.childList ??= []).push(child);
    this.element.appendChild(child.element);
    if (this.childList.length === 1)
      this.switch(PseudoClass.Empty, false);

    this.onChildAdded(child);
  }

  /** Remove a child from the list (its element is moved or removed by the caller). */
  private removeChildInternal(child: Panel): void {
    const list = this.childList;
    if (!list)
      return;

    const index = list.indexOf(child);
    if (index < 0)
      return;

    list.splice(index, 1);
    if (list.length === 0)
      this.switch(PseudoClass.Empty, true);

    this.onChildRemoved(child);
  }

  /** Ancestors, nearest first. */
  *ancestors(): IterableIterator<Panel> {
    for (let p = this.parentPanel; p; p = p.parentPanel)
      yield p;
  }

  /** This panel then its ancestors. */
  *ancestorsAndSelf(): IterableIterator<Panel> {
    for (let p: Panel | null = this; p; p = p.parentPanel)
      yield p;
  }

  /** Every descendant, depth first. */
  *descendants(): IterableIterator<Panel> {
    const list = this.childList;
    if (!list)
      return;

    for (const child of [...list]) {
      yield child;
      yield* child.descendants();
    }
  }

  /** Whether `panel` is this panel or one of its ancestors (engine `IsAncestor`). */
  isAncestor(panel: Panel | null): boolean {
    for (let p: Panel | null = this; p; p = p.parentPanel)
      if (p === panel)
        return true;

    return false;
  }

  /**
   * The topmost panel of this tree under a screen point that takes the mouse (engine `IPanel.GetPanelAt` with
   * `visibleOnly` and `needsPointerEvents`), hit tested by the browser the same way input is: stacking order,
   * clipping and `pointer-events` decide. Null when the point is over nothing of this tree.
   */
  getPanelAt(position: Vector2): Panel | null {
    if (typeof document === "undefined" || typeof document.elementFromPoint !== "function")
      return null;

    const panel = Panel.fromElement(document.elementFromPoint(position.x, position.y));
    return panel && panel.isAncestor(this) ? panel : null;
  }

  /** The first ancestor (or self) of type `type`. */
  ancestorOfType<T extends Panel>(type: abstract new (...args: never[]) => T): T | null {
    for (let p: Panel | null = this; p; p = p.parentPanel)
      if (p instanceof type)
        return p as T;

    return null;
  }

  /** The root of this panel's tree (engine `FindRootPanel`): a ScreenPanel's or WorldPanel's root, or the topmost. */
  findRootPanel(): Panel | null {
    let p: Panel = this;
    while (p.parentPanel)
      p = p.parentPanel;

    return p;
  }

  /** Where popups for this panel go (engine `FindPopupPanel`): the root. */
  findPopupPanel(): Panel | null {
    return this.findRootPanel();
  }

  /** All classes as one space separated string (engine `Classes`). Setting replaces them all. */
  get classes(): string {
    return this.classSet ? [...this.classSet].join(" ") : "";
  }

  set classes(value: string) {
    if (this.classSet)
      for (const name of [...this.classSet])
        this.removeClass(name);

    this.addClass(value);
  }

  /** The classes (engine `Class`). */
  get class(): Iterable<string> {
    return this.classSet ?? NO_CLASSES;
  }

  /** Add one or more space separated classes. Classes are lowercase, like the engine. */
  addClass(classes: string | null | undefined): void {
    if (!classes)
      return;

    if (classes.indexOf(" ") >= 0) {
      for (const name of classes.split(" "))
        if (name) this.addClass(name);
      return;
    }

    const name = classes.toLowerCase();
    const set = (this.classSet ??= new Set());
    if (set.has(name))
      return;

    set.add(name);
    this.element.classList.add(name);
    UISystem.stateChanged(this);
  }

  /** Remove one or more space separated classes. */
  removeClass(classes: string | null | undefined): void {
    if (!classes || !this.classSet)
      return;

    if (classes.indexOf(" ") >= 0) {
      for (const name of classes.split(" "))
        if (name) this.removeClass(name);
      return;
    }

    const name = classes.toLowerCase();
    if (!this.classSet.delete(name))
      return;

    this.element.classList.remove(name);
    UISystem.stateChanged(this);
  }

  /** Add or remove a class. */
  setClass(name: string, active: boolean): void {
    if (active)
      this.addClass(name);
    else
      this.removeClass(name);
  }

  /** Whether the panel has a class (case-insensitive). */
  hasClass(name: string): boolean {
    if (!this.classSet || !name)
      return false;

    return this.classSet.has(name) || this.classSet.has(name.toLowerCase());
  }

  /** Add the class if missing, remove it if present. */
  toggleClass(name: string): void {
    this.setClass(name, !this.hasClass(name));
  }

  /** Add a class for `seconds`, restarting the timer when called again (engine `FlashClass`). */
  flashClass(name: string, seconds: number): void {
    this.addClass(name);
    this.invokeOnce(`flash:${name}`, seconds, () => this.removeClass(name));
  }

  /** Keep `name` set while `condition` returns true, re-checked every tick (engine `BindClass`). */
  bindClass(name: string, condition: () => boolean): void {
    (this.classBinds ??= []).push({ name, condition });
  }

  /** Current pseudo-class flags. */
  get pseudoClass(): PseudoClass {
    return this.pseudo;
  }

  /** Whether the panel has `:focus`. */
  get hasFocus(): boolean {
    return (this.pseudo & PseudoClass.Focus) !== 0;
  }

  /** Whether the panel has `:active` (pressed). */
  get hasActive(): boolean {
    return (this.pseudo & PseudoClass.Active) !== 0;
  }

  /** Whether the panel has `:hover`. */
  get hasHovered(): boolean {
    return (this.pseudo & PseudoClass.Hover) !== 0;
  }

  /** Whether the panel has `:intro` (its first frame). */
  get hasIntro(): boolean {
    return (this.pseudo & PseudoClass.Intro) !== 0;
  }

  /** Whether the panel has `:outro` (deleting). */
  get hasOutro(): boolean {
    return (this.pseudo & PseudoClass.Outro) !== 0;
  }

  /** Turn a pseudo-class on or off; returns whether it changed (engine `Switch`). */
  switch(flag: PseudoClass, state: boolean): boolean {
    if (state === ((this.pseudo & flag) !== 0))
      return false;

    this.pseudo = state ? this.pseudo | flag : this.pseudo & ~flag;
    for (const [bit, name] of PSEUDO_CLASS_NAMES) {
      if (bit === flag) {
        this.element.classList.toggle(name, state);
        break;
      }
    }

    if (flag !== PseudoClass.Empty)
      UISystem.stateChanged(this);

    return true;
  }

  /** Whether a click focuses this panel when it accepts focus (engine `FocusOnClick`; buttons say no). */
  focusOnClick = true;

  /** Whether the panel takes keyboard focus. */
  get acceptsFocus(): boolean {
    return (this.flags & Flags.AcceptsFocus) !== 0;
  }

  set acceptsFocus(value: boolean) {
    this.flags = value ? this.flags | Flags.AcceptsFocus : this.flags & ~Flags.AcceptsFocus;
  }

  /** Give this panel keyboard focus; returns false when it does not accept focus. */
  focus(): boolean {
    if (!this.acceptsFocus)
      return false;

    UISystem.setFocus(this);
    return true;
  }

  /** Take focus away from this panel (or its focused descendant). */
  blur(): void {
    const focused = UISystem.focused;
    if (focused && focused.isAncestor(this))
      UISystem.setFocus(null);
  }

  /**
   * Where this panel's button input goes (engine `Panel.ButtonInput`). UI, the default, keeps a press on the panel and
   * the keys typed while it has focus away from the game; Game sends them to the game's Input as well.
   */
  buttonInput: PanelInputType = PanelInputType.UI;

  /** Whether the panel takes the mouse: its `pointer-events` is not none (engine `IPanel.WantsPointerEvents`). */
  get wantsPointerEvents(): boolean {
    if (!this.isValid || typeof getComputedStyle === "undefined")
      return false;

    return getComputedStyle(this.element).pointerEvents !== "none";
  }

  /**
   * Whether this panel or anything in it is shown and takes the mouse, so the cursor should be (engine
   * `Panel.WantsMouseInput`). Stops at the first panel that does.
   */
  wantsMouseInput(): boolean {
    if (!this.isVisibleSelf || typeof getComputedStyle === "undefined")
      return false;

    const style = getComputedStyle(this.element);
    if (style.display === "none")
      return false;

    if (style.pointerEvents !== "none")
      return true;

    const children = this.children;
    for (let i = 0; i < children.length; i++) {
      if (children[i].wantsMouseInput())
        return true;
    }

    return false;
  }

  /**
   * Capture the mouse while `capture` is true (engine `Panel.SetMouseCapture`): the cursor is locked in place and its
   * movement goes to `Mouse.delta` and the game's `Input.mouseDelta`, for a panel that turns a drag into rotation.
   * Call it from `onButtonEvent` or a mouse handler, while the browser still counts the click as a user gesture.
   */
  setMouseCapture(capture: boolean): void {
    UISystem.setMouseCapture(this, capture);
  }

  /** Whether this panel is capturing the mouse (engine `Panel.HasMouseCapture`). */
  get hasMouseCapture(): boolean {
    return UISystem.mouseCapture === this;
  }

  /** Called by the UI system when focus arrives; the DOM focus side lives in controls that need it. */
  protected onFocusChanged(_focused: boolean): void {}

  /** @internal Focus moved onto (true) or off (false) this panel. */
  _setFocused(focused: boolean): void {
    this.switch(PseudoClass.Focus, focused);
    this.onFocusChanged(focused);
    this.createEvent(new PanelEvent(focused ? "onfocus" : "onblur", this));
  }

  /** Whether the panel is drawn: in the document, not deleted, and not `display: none` on itself or an ancestor. */
  get isVisible(): boolean {
    if (!this.isValid || !this.element.isConnected)
      return false;

    return this.element.getClientRects().length > 0 || getComputedStyle(this.element).display === "contents";
  }

  /** Whether this panel itself is drawn (ignoring ancestors). */
  get isVisibleSelf(): boolean {
    return this.isValid && this.element.style.display !== "none";
  }

  /**
   * The panel's boxes in screen pixels (engine `Box`), measured from the DOM once per UI frame. Reading it can force a
   * layout if the DOM changed since the last one.
   */
  get box(): Box {
    const frame = UISystem.frameNumber;
    if (this.boxCache && this.boxFrame === frame)
      return this.boxCache;

    this.boxFrame = frame;
    this.boxCache = measureBox(this.element, this.scaleToScreen || 1);
    return this.boxCache;
  }

  /** Invalidate the same-frame cached box measurement after programmatic geometry changes. */
  invalidateBoxCache(): void {
    this.boxFrame = -1;
  }

  /** @internal Invalidate a cached {@link PanelStyle} property after a direct `element.style` mutation. */
  _invalidateStyleCache(property: string): void {
    this.styleObject?._invalidate(property);
  }

  /** @internal Called by {@link PanelStyle} when `display` or `pointer-events` changes. */
  _onStyleMouseInputChanged(): void {
    UISystem.markMouseInputDirty();
  }

  /** @internal Whether {@link UISystem.runLayouts} should measure and call {@link onLayout} this frame. */
  get _needsLayout(): boolean {
    return !this.hasRenderTree || this.childrenCount > 0;
  }

  /**
   * @internal The laid out border box in screen pixels that {@link onLayout} is handed (engine `LayoutTree.LayoutRect`
   * plus its offset): without the panel's own transform and without last frame's onLayout shift, so neither a
   * `:intro` scale nor a running transition feeds back into where onLayout puts the panel. Null with no box.
   */
  _layoutRect(): Rect | null {
    const element = this.element;
    const r = element.getBoundingClientRect();
    if (r.width === 0 && r.height === 0 && element.getClientRects().length === 0)
      return null;

    const rect = untransform(r, getComputedStyle(element), this.scaleToScreen || 1);
    return this.layoutOffsetX === 0 && this.layoutOffsetY === 0 ? rect : new Rect(rect.x - this.layoutOffsetX, rect.y - this.layoutOffsetY, rect.width, rect.height);
  }

  /**
   * @internal Shift the panel by the screen pixels its {@link onLayout} moved its rect, through the CSS `translate`
   * property. engine moves the layout rect itself, which no transition sees, so the shift lands this frame even under
   * a `transition: all` (ItemPopup's): a translate transition it starts is finished at once.
   */
  _setLayoutOffset(dx: number, dy: number): void {
    // Measurement noise moves an onLayout clamp by tiny fractions every frame; nothing under a hundredth of a pixel
    // is worth a style write.
    if (Math.abs(dx - this.layoutOffsetX) < 0.01 && Math.abs(dy - this.layoutOffsetY) < 0.01)
      return;

    this.layoutOffsetX = dx;
    this.layoutOffsetY = dy;
    const element = this.element;
    const scale = this.scaleToScreen || 1;
    element.style.translate = dx === 0 && dy === 0 ? "" : `${dx / scale}px ${dy / scale}px`;
    if (typeof element.getAnimations !== "function" || typeof CSSTransition === "undefined")
      return;

    for (const animation of element.getAnimations()) {
      if (animation instanceof CSSTransition && animation.transitionProperty === "translate")
        animation.finish();
    }
  }

  /** UI scale of this panel's root: screen pixels per design pixel (engine `ScaleToScreen`). */
  get scaleToScreen(): number {
    const root = this.findRootPanel() as (Panel & { scale?: number }) | null;
    return root?.scale ?? 1;
  }

  /** Design pixels per screen pixel (engine `ScaleFromScreen`). */
  get scaleFromScreen(): number {
    return 1 / this.scaleToScreen;
  }

  /** The cursor relative to this panel's top left, in screen pixels (engine `MousePosition`). */
  get mousePosition(): Vector2 {
    return this.screenPositionToPanelPosition(UISystem.mouse.position);
  }

  /** A screen point relative to this panel's top left (engine `ScreenPositionToPanelPosition`). */
  screenPositionToPanelPosition(position: Vector2): Vector2 {
    const rect = this.box.rect;
    return new Vector2(position.x - rect.left, position.y - rect.top);
  }

  /** A screen point as a 0-1 fraction of this panel's size (engine `ScreenPositionToPanelDelta`). */
  screenPositionToPanelDelta(position: Vector2): Vector2 {
    const rect = this.box.rect;
    const local = this.screenPositionToPanelPosition(position);
    return new Vector2(rect.width === 0 ? 0 : local.x / rect.width, rect.height === 0 ? 0 : local.y / rect.height);
  }

  /** A point relative to this panel's top left, in screen pixels (engine `PanelPositionToScreenPosition`). */
  panelPositionToScreenPosition(position: Vector2): Vector2 {
    const rect = this.box.rect;
    return new Vector2(position.x + rect.left, position.y + rect.top);
  }

  /** Scroll position of this panel's content, in design pixels (engine `ScrollOffset`). */
  get scrollOffset(): Vector2 {
    return new Vector2(this.element.scrollLeft, this.element.scrollTop);
  }

  set scrollOffset(value: Vector2) {
    this.element.scrollLeft = value.x;
    this.element.scrollTop = value.y;
  }

  /** How far the content can scroll, in design pixels (engine `ScrollSize`). */
  get scrollSize(): Vector2 {
    const e = this.element;
    return new Vector2(Math.max(0, e.scrollWidth - e.clientWidth), Math.max(0, e.scrollHeight - e.clientHeight));
  }

  /** Whether the content is scrolled to the bottom. */
  get isScrollAtBottom(): boolean {
    const e = this.element;
    return e.scrollTop >= e.scrollHeight - e.clientHeight - 1;
  }

  /** Backing field for {@link preferScrollToBottom}. */
  private _preferScrollToBottom = false;

  /** Whether {@link preferScrollToBottom} is currently pinned to the bottom (false while scrolled up). */
  private _scrollPinnedToBottom = true;

  /** Last observed scrollTop for {@link preferScrollToBottom}; -1 until the first sync after enabling. */
  private _lastAutoScrollTop = -1;

  /** Whether a scroll, resize, or DOM mutation happened since the last {@link _syncPreferScrollToBottom} pass. */
  private _scrollSyncDirty = true;

  /** True when native scroll/resize/mutation observers drive {@link _scrollSyncDirty} (avoids per-frame reflows). */
  private _scrollSyncObserved = false;

  /** Disposer for the native observers attached by {@link preferScrollToBottom}. */
  private _scrollPinCleanup: (() => void) | null = null;

  /**
   * Keep the content pinned to the bottom as it grows (chat logs; engine `PreferScrollToBottom`).
   * Unpins automatically when the user scrolls up to read history, and re-pins once they scroll back to the bottom
   * (or {@link tryScrollToBottom} is called). Re-assigning `true` while already enabled preserves the user's current
   * scroll position across tree rebuilds.
   */
  get preferScrollToBottom(): boolean {
    return this._preferScrollToBottom;
  }

  set preferScrollToBottom(value: boolean) {
    if (this._preferScrollToBottom === value)
      return;
    this._preferScrollToBottom = value;
    UISystem._setScrollPin(this, value);
    if (value) {
      this._scrollPinnedToBottom = true;
      this._lastAutoScrollTop = -1;
      this._scrollSyncDirty = true;
      this.attachScrollPinObservers();
      this._syncPreferScrollToBottom();
    } else {
      this.detachScrollPinObservers();
    }
  }

  /** Attach passive scroll, resize, and mutation observers on real DOM scrollers so idle frames never read `clientHeight`. */
  private attachScrollPinObservers(): void {
    this.detachScrollPinObservers();
    const e = this.element;
    // Tests that mock `scrollHeight` as an own property getter fall back to per-frame polling.
    if (Object.getOwnPropertyDescriptor(e, "scrollHeight") != null || typeof MutationObserver !== "function" || typeof ResizeObserver !== "function") {
      this._scrollSyncObserved = false;
      return;
    }
    const markDirty = () => { this._scrollSyncDirty = true; };
    e.addEventListener("scroll", markDirty, { passive: true });
    const mo = new MutationObserver(markDirty);
    mo.observe(e, { childList: true, subtree: true, characterData: true });
    const ro = new ResizeObserver(markDirty);
    ro.observe(e);
    this._scrollSyncObserved = true;
    this._scrollPinCleanup = () => {
      e.removeEventListener("scroll", markDirty);
      mo.disconnect();
      ro.disconnect();
      this._scrollSyncObserved = false;
    };
  }

  /** Disconnect native observers attached for {@link preferScrollToBottom}. */
  private detachScrollPinObservers(): void {
    this._scrollPinCleanup?.();
    this._scrollPinCleanup = null;
  }

  /** Snap the vertical scroll position to the bottom and re-pin {@link preferScrollToBottom} if enabled. */
  tryScrollToBottom(): void {
    const e = this.element;
    const maxScroll = Math.max(0, e.scrollHeight - e.clientHeight);
    this._scrollPinnedToBottom = true;
    this._scrollSyncDirty = false;
    if (maxScroll > 0) {
      e.scrollTop = maxScroll;
      this._lastAutoScrollTop = e.scrollTop;
    } else {
      this._lastAutoScrollTop = -1;
    }
  }

  /**
   * @internal Maintain {@link preferScrollToBottom} without fighting user scrolling: unpin as soon as `scrollTop`
   * moves upward away from the bottom, re-pin once the user returns to the bottom, and keep snapping to the bottom
   * while pinned. Invoked by {@link UISystem} at the start of each frame before input mutates hover classes, and
   * gated on native scroll/resize/mutation observers so idle frames perform zero DOM layout reads.
   */
  _syncPreferScrollToBottom(): void {
    if (this._scrollSyncObserved && !this._scrollSyncDirty)
      return;
    this._scrollSyncDirty = false;
    const e = this.element;
    const maxScroll = Math.max(0, e.scrollHeight - e.clientHeight);
    const current = e.scrollTop;
    const atBottom = current >= maxScroll - 2;

    if (this._lastAutoScrollTop >= 0) {
      if (this._scrollPinnedToBottom) {
        if (current < this._lastAutoScrollTop - 2 && !atBottom) {
          this._scrollPinnedToBottom = false;
          this._lastAutoScrollTop = current;
          return;
        }
      } else {
        if (atBottom && maxScroll > 0) {
          this._scrollPinnedToBottom = true;
          this._lastAutoScrollTop = current;
          return;
        }
        if (maxScroll === 0) {
          this._scrollPinnedToBottom = true;
          this._lastAutoScrollTop = 0;
          return;
        }
        this._lastAutoScrollTop = current;
        return;
      }
    }

    if (this._scrollPinnedToBottom) {
      if (maxScroll > 0 && current < maxScroll)
        e.scrollTop = maxScroll;
      this._lastAutoScrollTop = e.scrollTop;
    }
  }

  /** Scroll by a wheel delta; returns whether this panel can scroll on either axis (engine `TryScroll`). */
  tryScroll(value: Vector2): boolean {
    const e = this.element;
    const canX = e.scrollWidth > e.clientWidth;
    const canY = e.scrollHeight > e.clientHeight;
    if (canX)
      e.scrollLeft -= value.x * 20;
    if (canY)
      e.scrollTop += value.y * 20;

    return canX || canY;
  }

  /**
   * Whether this panel takes drag events (engine `WantsDrag`): by default, when dragging scrolls it and its content
   * overflows. Override to receive {@link onDragStart} / {@link onDrag} / {@link onDragEnd} for other reasons.
   */
  get wantsDrag(): boolean {
    const e = this.element;
    if (e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight)
      return false;

    return this.wantsDragScrolling;
  }

  /** Whether dragging scrolls this panel (engine `WantsDragScrolling`): {@link canDragScroll} and `overflow: scroll`. */
  protected get wantsDragScrolling(): boolean {
    if (!this.canDragScroll || typeof getComputedStyle === "undefined")
      return false;

    const style = getComputedStyle(this.element);
    return isScrollOverflow(style.overflowX) || isScrollOverflow(style.overflowY);
  }

  /** @internal This panel or the nearest ancestor that wants drag events (engine `FindDragTarget`). */
  findDragTarget(): Panel | null {
    for (let p: Panel | null = this; p; p = p.parentPanel) {
      if (p.wantsDrag)
        return p;
    }

    return null;
  }

  /** A drag began on this panel (engine `OnDragStart`); scroll panels start drag scrolling. */
  protected onDragStart(event: DragEvent): void {
    if (event.target !== this || !this.wantsDrag)
      return;

    this.stopScrollVelocity();
    event.stopPropagation();
    this.isDragScrolling = true;
  }

  /** The cursor moved during a drag that began on this panel (engine `OnDrag`); scroll panels follow it. */
  protected onDrag(event: DragEvent): void {
    if (event.target !== this || !this.isDragScrolling)
      return;

    event.stopPropagation();
    const style = getComputedStyle(this.element);
    const scale = this.scaleFromScreen;
    // The content under the grab point stays under the cursor (engine: LocalGrabPosition - LocalPosition).
    const e = this.element;
    if (isScrollOverflow(style.overflowX))
      e.scrollLeft += (event.localGrabPosition.x - event.localPosition.x) * scale;
    if (isScrollOverflow(style.overflowY))
      e.scrollTop += (event.localGrabPosition.y - event.localPosition.y) * scale;
  }

  /** A drag that began on this panel ended (engine `OnDragEnd`); scroll panels keep moving with the cursor's speed. */
  protected onDragEnd(event: DragEvent): void {
    const wasScrolling = this.isDragScrolling;
    this.isDragScrolling = false;
    if (event.target !== this || !wasScrolling)
      return;

    const scale = this.scaleFromScreen;
    const velocity = UISystem.mouse.velocity;
    const e = this.element;
    const x = e.scrollWidth > e.clientWidth ? velocity.x * -6 * scale : 0;
    const y = e.scrollHeight > e.clientHeight ? velocity.y * -6 * scale : 0;
    if (x !== 0 || y !== 0) {
      const state = (this.scrollVelocity ??= { x: 0, y: 0, vx: { velocity: 0 }, vy: { velocity: 0 } });
      state.x += x;
      state.y += y;
      state.vx.velocity = 0;
      state.vy.velocity = 0;
      UISystem.trackScrollVelocity(this);
    }

    event.stopPropagation();
  }

  /** The drag was called off before it ended (engine `OnDragCancel`): nothing is dropped. */
  protected onDragCancel(_event: DragEvent): void {
    this.isDragScrolling = false;
  }

  /** Stop scrolling left over from a drag (engine `StopScrollVelocity`). */
  stopScrollVelocity(): void {
    if (this.scrollVelocity) {
      this.scrollVelocity.x = 0;
      this.scrollVelocity.y = 0;
    }
  }

  /**
   * @internal Move by the scroll velocity left from a drag and slow it down (engine `AddScrollVelocity`); false once it
   * has stopped.
   */
  _stepScrollVelocity(delta: number): boolean {
    const state = this.scrollVelocity;
    if (!state || !this.isValid || (Math.abs(state.x) < 0.01 && Math.abs(state.y) < 0.01))
      return false;

    const e = this.element;
    e.scrollLeft += state.x * delta * 60;
    e.scrollTop += state.y * delta * 60;
    state.x = MathX.smoothDamp(state.x, 0, state.vx, 0.5, delta);
    state.y = MathX.smoothDamp(state.y, 0, state.vy, 0.5, delta);
    // Stop at the ends instead of pressing against them.
    if ((state.x < 0 && e.scrollLeft <= 0) || (state.x > 0 && e.scrollLeft >= e.scrollWidth - e.clientWidth))
      state.x = 0;
    if ((state.y < 0 && e.scrollTop <= 0) || (state.y > 0 && e.scrollTop >= e.scrollHeight - e.clientHeight))
      state.y = 0;

    return Math.abs(state.x) >= 0.01 || Math.abs(state.y) >= 0.01;
  }

  /**
   * The stylesheets loaded onto this panel (engine `Panel.StyleSheet`). The browser bundles stylesheets at build time:
   * a module imports every sheet its panels load (the porting tool adds the import for `StyleSheet.Load` calls), so a
   * load at run time only records the path.
   */
  get styleSheet(): StyleSheetCollection {
    return (this.styleSheets ??= new StyleSheetCollection());
  }

  /** Whether text in children can be drag-selected (engine `AllowChildSelection`). */
  get allowChildSelection(): boolean {
    return this.element.style.userSelect === "text";
  }

  set allowChildSelection(value: boolean) {
    this.element.style.userSelect = value ? "text" : "";
  }

  /** Store an attribute string (engine `SetAttribute`). */
  setAttribute(name: string, value: string): void {
    if (name)
      (this.attributes ??= new Map()).set(name, value);
  }

  /** An attribute set with {@link setAttribute}, or the default. */
  getAttribute(name: string, fallback: string | null = null): string | null {
    return this.attributes?.get(name) ?? fallback;
  }

  /**
   * Set a named property from markup (engine `SetProperty`): `class`, `style`, `id`, `tooltip`, or a field of this
   * panel's class (`placeholder` sets `placeholder`). Controls override it for their own attributes.
   */
  setProperty(name: string, value: unknown): void {
    switch (name) {
      case "id":
        this.id = value == null ? null : String(value);
        return;
      case "class":
      case "classname":
        this.setPropertyClass(value == null || value === false ? null : String(value));
        return;
      case "style":
        if (value != null && value !== false)
          this.style.set(String(value));
        return;
      case "tooltip":
        this.tooltip = value == null ? null : String(value);
        return;
      case "tooltipclass":
        this.tooltipClass = value == null ? null : String(value);
        return;
    }

    this.setAttribute(name, value == null ? "" : String(value));
    const target = this as unknown as Record<string, unknown>;
    if (name in target && typeof target[name] !== "function")
      target[name] = coerce(value, target[name]);
  }

  /** Replace the classes the `class` attribute set last time (the engine's `previousPropertyClass`). */
  setPropertyClass(value: string | null): void {
    if (this.propertyClass)
      this.removeClass(this.propertyClass);

    this.propertyClass = value;
    if (value)
      this.addClass(value);
  }

  /** Text content between the element's tags (engine `SetContent`); labels show it, panels ignore it. */
  setContent(_value: string): void {}

  /**
   * This panel's markup (a Razor file's `BuildRenderTree`). Return a `<root>` element to style the panel itself, or
   * any markup to become its children. The default renders {@link childContent}.
   */
  render(): Child {
    return renderFragment(this.childContent);
  }

  /**
   * Values the markup depends on beyond parameters; when the result changes the tree rebuilds (engine `BuildHash`).
   * Return a primitive, or combine several with {@link hashCombine} rather than allocating an array per frame.
   */
  protected buildHash(): unknown {
    return 0;
  }

  /** Rebuild the render tree next tick (engine `StateHasChanged`). */
  stateHasChanged(): void {
    this.flags |= Flags.Dirty;
  }

  /** Called after the render tree has been built; `firstTime` on the first build (engine `OnAfterTreeRender`). */
  protected onAfterTreeRender(_firstTime: boolean): void {}

  /** Called after parameters set by the parent's markup changed, before the rebuild (engine `OnParametersSet`). */
  protected onParametersSet(): void {}

  /** Async counterpart of {@link onParametersSet}; awaited first (engine `OnParametersSetAsync`). */
  protected onParametersSetAsync(): Promise<void> | void {}

  /** Called every frame while the panel is in a ticking tree (engine `Tick`). */
  tick(): void {}

  /** Called on the next tick after the parent changed (engine `OnParentChanged`). */
  onParentChanged(): void {}

  /** Called when the panel is deleted, after its children (engine `OnDeleted`). */
  onDeleted(): void {}

  /**
   * Called every frame after layout with the panel's laid out box in screen pixels (engine `OnLayout( ref Rect )`;
   * the `ref` is a `{ value }` holder like every ported ref parameter). Assigning a moved rect moves the panel and
   * its children for this frame's paint, so a window can centre or clamp itself on the frame it appears; size
   * changes are ignored. Only classes that override it are visited.
   */
  onLayout(_layoutRect: { value: Rect }): void {}

  /**
   * Called when the language changes: tokenized labels update themselves, and every panel rebuilds its render tree
   * so text composed in code (`Lang.get`, tooltips, formatted values) is resolved again in the new language.
   */
  languageChanged(): void {
    this.flags |= Flags.Dirty;
    const list = this.childList;
    if (list)
      for (let i = 0; i < list.length; i++)
        list[i].languageChanged();
  }

  /** @internal Parameters were set by a parent's render tree (engine `ParametersChanged`). */
  _parametersChanged(): void {
    this.flags |= Flags.ParametersChanged;
  }

  /** @internal Child content changed: rebuild this panel and the panels between it and `upTo`. */
  _renderFragmentChanged(upTo: Panel | null): void {
    for (let p: Panel | null = this; p && p !== upTo; p = p.parentPanel)
      p.flags |= Flags.Dirty;
  }

  /** Whether this class renders markup (overrides {@link render}) or has child content to render. */
  get hasRenderTree(): boolean {
    return this.render !== Panel.prototype.render || this.childContent != null;
  }

  /**
   * @internal One frame of this panel and its subtree (engine `TickInternal`): rebuild the tree if needed, tick
   * children, `onAfterTreeRender`, pending events, then {@link tick}.
   */
  _tickInternal(): void {
    const flags = this.flags;
    if (flags & (Flags.Deleting | Flags.Deleted))
      return;

    try {
      if (flags & Flags.ParentChanged) {
        this.flags &= ~Flags.ParentChanged;
        this.onParentChanged();
      }

      let built = false;
      let firstBuild = false;
      const hasTree = this.hasRenderTree;
      if ((flags & Flags.ParametersChanged) || hasTree) {
        this.checkBuildHash();

        if (this.flags & Flags.ParametersChanged) {
          this.flags &= ~Flags.ParametersChanged;
          this.flags |= Flags.Dirty;
          this.runParametersSet();
        }

        if ((this.flags & Flags.Dirty) && hasTree) {
          firstBuild = this.tree === null;
          this.buildTree();
          built = true;
        }
      }

      const list = this.childList;
      if (list) {
        for (let i = list.length - 1; i >= 0; i--) {
          const child = list[i];
          if (child)
            child._tickInternal();
        }
      }

      if (built)
        this.onAfterTreeRender(firstBuild);

      this.runPendingEvents();
      if (this.flags & Flags.Deleted)
        return;

      this.tick();
      this.runPendingEvents();
      this.runClassBinds();
    } catch (error) {
      Log.error(`${this.constructor.name} tick failed`, error);
    }
  }

  /** Compare {@link buildHash} with last frame's and mark the tree dirty when it changed. */
  private checkBuildHash(): void {
    let hash: unknown;
    try {
      hash = this.buildHash();
    } catch (error) {
      Log.warning(`Error calculating hash on ${this.constructor.name}`, error);
      return;
    }

    if ((this.flags & Flags.HashKnown) === 0 || !Object.is(hash, this.previousHash)) {
      this.flags |= Flags.HashKnown;
      if (this.tree !== null)
        this.flags |= Flags.Dirty;
      this.previousHash = hash;
    }
  }

  /** Run the parameter callbacks, logging failures like the engine. */
  private runParametersSet(): void {
    try {
      const pending = this.onParametersSetAsync();
      if (pending instanceof Promise) {
        void pending
          .then(() => {
            if (!this.isValid)
              return;
            this.onParametersSet();
            this.stateHasChanged();
          })
          .catch((error) => Log.warning(`Exception in onParametersSetAsync: ${error}`, error));
        return;
      }
    } catch (error) {
      Log.warning(`Exception in onParametersSetAsync on ${this.constructor.name}`, error);
    }

    try {
      this.onParametersSet();
    } catch (error) {
      Log.warning(`Exception in onParametersSet on ${this.constructor.name}`, error);
    }
  }

  /** Build (or rebuild) the render tree from {@link render}. */
  private buildTree(): void {
    this.flags &= ~Flags.Dirty;
    const tree = (this.tree ??= new RenderTree(this));
    try {
      tree.build(this.render());
    } catch (error) {
      Log.warning(`Error when building render tree on ${this.constructor.name}`, error);
    }
  }

  /** Re-evaluate {@link bindClass} conditions. */
  private runClassBinds(): void {
    const binds = this.classBinds;
    if (!binds)
      return;

    for (let i = 0; i < binds.length; i++) {
      const bind = binds[i];
      try {
        this.setClass(bind.name, bind.condition());
      } catch (error) {
        Log.warning(`BindClass ${bind.name} failed`, error);
        binds.splice(i--, 1);
      }
    }
  }

  /** Listen for an event by name (`onclick`); the handler gets the {@link PanelEvent}. */
  addEventListener(name: string, handler: ((event: PanelEvent) => unknown) | (() => unknown)): void {
    (this.listeners ??= []).push({ name: name.toLowerCase(), handler: handler as (event: PanelEvent) => unknown, fromTree: false });
  }

  /** Remove every listener for `name`. */
  removeEventListener(name: string): void {
    const lower = name.toLowerCase();
    if (this.listeners)
      this.listeners = this.listeners.filter((l) => l.name !== lower);
  }

  /** @internal Replace the render tree's listener for `name` (an `onclick={...}` attribute). */
  _setTreeListener(name: string, handler: ((event: PanelEvent) => unknown) | null): void {
    const list = this.listeners;
    if (list) {
      for (let i = 0; i < list.length; i++) {
        if (list[i].fromTree && list[i].name === name) {
          if (handler)
            list[i] = { name, handler, fromTree: true };
          else
            list.splice(i, 1);
          return;
        }
      }
    }

    if (handler)
      (this.listeners ??= []).push({ name, handler, fromTree: true });
  }

  /**
   * Queue an event for this panel's next tick (engine `CreateEvent`). With a name, an existing pending event of that
   * name is updated instead, and `debounce` delays it by seconds.
   */
  createEvent(event: PanelEvent | string, value: unknown = null, debounce?: number): void {
    const pending = (this.pendingEvents ??= []);
    if (typeof event !== "string") {
      pending.push(event);
      return;
    }

    let existing = pending.find((e) => e.name === event) ?? null;
    if (!existing) {
      existing = new PanelEvent(event, this);
      pending.push(existing);
    }

    existing.value = value;
    if (debounce !== undefined)
      existing.time = RealTime.now + debounce;
  }

  /** Run queued events whose time has come. */
  private runPendingEvents(): void {
    const pending = this.pendingEvents;
    if (!pending || pending.length === 0)
      return;

    const now = RealTime.now;
    for (let i = 0; i < pending.length; i++) {
      const event = pending[i];
      if (event.time > now)
        continue;

      pending.splice(i--, 1);
      try {
        this.onEvent(event);
      } catch (error) {
        Log.error(`"${error}" when running panel event "${event.name}"`, error);
      }
    }
  }

  /** Dispatch an event right now instead of queueing it. */
  dispatchEvent(event: PanelEvent): void {
    this.onEvent(event);
  }

  /**
   * Handle an event and pass it to the parent (engine `OnEvent`): calls the matching `on*` method, then the
   * listeners, then bubbles unless stopped. Mouse events other than moves mark each panel they pass for a rebuild,
   * which is why Razor click handlers need no `StateHasChanged`.
   */
  protected onEvent(event: PanelEvent): void {
    event.this = this;

    if (event instanceof MousePanelEvent) {
      switch (event.name) {
        case "onclick": this.onClick(event); break;
        case "onmiddleclick": this.onMiddleClick(event); break;
        case "onrightclick": this.onRightClick(event); break;
        case "onmousedown": this.onMouseDown(event); break;
        case "onmouseup": this.onMouseUp(event); break;
        case "ondoubleclick": this.onDoubleClick(event); break;
        case "onmousemove": this.onMouseMove(event); break;
        case "onmouseover": this.onMouseOver(event); break;
        case "onmouseout": this.onMouseOut(event); break;
      }

      if (event.name !== "onmousemove")
        this.flags |= Flags.Dirty;
    } else if (event instanceof DragEvent) {
      switch (event.name) {
        case "ondragstart": this.onDragStart(event); break;
        case "ondrag": this.onDrag(event); break;
        case "ondragend": this.onDragEnd(event); break;
        case "ondragcancel": this.onDragCancel(event); break;
      }
    }

    switch (event.name) {
      case "onfocus": this.onFocus(event); break;
      case "onblur": this.onBlur(event); break;
      case "onescape": this.onEscape(event); break;
      case "onback": this.onBack(event); break;
      case "onforward": this.onForward(event); break;
    }

    if (!event.propagate)
      return;

    const list = this.listeners;
    if (list) {
      for (let i = 0; i < list.length; i++) {
        const listener = list[i];
        if (listener.name !== event.name)
          continue;

        const result = listener.handler(event);
        if (result instanceof Promise)
          void result.then(() => this.stateHasChanged(), (error) => Log.error(`Async ${event.name} handler failed`, error));
      }
    }

    if (!event.propagate)
      return;

    this.parentPanel?.onEvent(event);
  }

  /** Left button released over the panel it was pressed on. */
  protected onClick(_event: MousePanelEvent): void {}

  /** Middle button released over the panel it was pressed on. */
  protected onMiddleClick(_event: MousePanelEvent): void {}

  /** Right button released over the panel it was pressed on. */
  protected onRightClick(_event: MousePanelEvent): void {}

  /** A mouse button went down over this panel. */
  protected onMouseDown(_event: MousePanelEvent): void {}

  /** A mouse button came up after a press on this panel. */
  protected onMouseUp(_event: MousePanelEvent): void {}

  /** Left button double clicked. */
  protected onDoubleClick(_event: MousePanelEvent): void {}

  /** The cursor moved over this panel (or anywhere, while it is pressed). */
  protected onMouseMove(_event: MousePanelEvent): void {}

  /** The cursor entered this panel or a child. */
  protected onMouseOver(_event: MousePanelEvent): void {}

  /** The cursor left this panel or a child. */
  protected onMouseOut(_event: MousePanelEvent): void {}

  /** Focus arrived. */
  protected onFocus(_event: PanelEvent): void {}

  /** Focus left. */
  protected onBlur(_event: PanelEvent): void {}

  /** Escape pressed while focused: blurs by default. */
  protected onEscape(_event: PanelEvent): void {
    if (this.hasFocus)
      this.blur();
  }

  /** The back mouse button. */
  protected onBack(_event: PanelEvent): void {}

  /** The forward mouse button. */
  protected onForward(_event: PanelEvent): void {}

  /**
   * The wheel turned over this panel (engine `OnMouseWheel`; positive y scrolls down, one notch is about 1). The
   * browser scrolls overflow panels natively; overriding this takes the wheel instead.
   */
  onMouseWheel(value: Vector2): void {
    this.parentPanel?.onMouseWheel(value);
  }

  /** A key or mouse button went down or up while this panel had focus or the press (engine `OnButtonEvent`). */
  onButtonEvent(event: ButtonEvent): void {
    if (!event.stopPropagation)
      this.parentPanel?.onButtonEvent(event);
  }

  /** A key was typed while this panel had focus (engine `OnButtonTyped`). */
  onButtonTyped(event: ButtonEvent): void {
    if (!event.stopPropagation)
      this.parentPanel?.onButtonTyped(event);
  }

  /** Whether hovering shows a tooltip (engine `HasTooltip`). */
  get hasTooltip(): boolean {
    return (this.tooltip != null && this.tooltip.trim() !== "") || this.onTooltip !== null;
  }

  /** Build the tooltip panel (engine `CreateTooltipPanel`): a `.tooltip` panel with the text, in this panel's root. */
  createTooltipPanel(): Panel | null {
    if ((this.tooltip == null || this.tooltip.trim() === "") && !this.onTooltip)
      return null;

    const tooltip = new Panel(null, "tooltip");
    tooltip.flags |= Flags.Tooltip;
    if (this.tooltipClass)
      tooltip.addClass(this.tooltipClass);

    tooltip.style.set("position: absolute; pointer-events: none; z-index: 10000;");
    if (this.tooltip && this.tooltip.trim() !== "") {
      const text = PanelLibrary.create("label");
      text.setProperty("text", this.tooltip);
      text.parent = tooltip;
    }

    this.onTooltip?.(tooltip);
    tooltip.parent = this.findRootPanel();
    return tooltip;
  }

  /** Refresh a plain text tooltip's text while it is up (engine `UpdateTooltip`). */
  updateTooltip(tooltip: Panel): void {
    if (this.onTooltip || tooltip.childrenCount !== 1)
      return;

    tooltip.children[0].setProperty("text", this.tooltip ?? "");
  }

  /** Place this panel at a screen point, on the side `alignment` says (engine `SetAbsolutePosition`). */
  setAbsolutePosition(alignLeft: boolean, alignTop: boolean, position: Vector2, offset: number): void {
    const size = UISystem.screenSize;
    const scale = this.scaleFromScreen;
    const style = this.style;
    style.left = null;
    style.right = null;
    style.top = null;
    style.bottom = null;
    if (alignLeft)
      style.right = (size.x - position.x + offset) * scale;
    else
      style.left = (offset + position.x) * scale;

    if (alignTop)
      style.bottom = (size.y - position.y + offset) * scale;
    else
      style.top = (offset + position.y) * scale;
  }

  /** Play a sound event (engine `PlaySound`), through {@link UISystem.playSound}. */
  playSound(sound: string): void {
    if (sound)
      UISystem.playSound(sound, this);
  }

  /** Run `action` after `seconds` unless the panel is deleted first (engine `Invoke`). */
  invoke(seconds: number, action: () => void): void {
    setTimeout(() => {
      if (this.isValid)
        action();
    }, seconds * 1000);
  }

  /** Like {@link invoke}, but a later call with the same `name` replaces a pending one (engine `InvokeOnce`). */
  invokeOnce(name: string, seconds: number, action: () => void): void {
    this.cancelInvoke(name);
    const handle = setTimeout(() => {
      this.invokes?.delete(name);
      if (this.isValid)
        action();
    }, seconds * 1000);
    (this.invokes ??= new Map()).set(name, handle);
  }

  /** Cancel a pending {@link invokeOnce}. */
  cancelInvoke(name: string): void {
    const handle = this.invokes?.get(name);
    if (handle !== undefined) {
      clearTimeout(handle);
      this.invokes!.delete(name);
    }
  }

  /** Jump any running transitions to their end (engine `SkipTransitions`). */
  skipTransitions(): void {
    for (const animation of this.element.getAnimations())
      if (typeof CSSTransition !== "undefined" && animation instanceof CSSTransition)
        animation.finish();
  }

  /** Whether CSS transitions are running on this panel (engine `HasActiveTransitions`). */
  get hasActiveTransitions(): boolean {
    if (typeof this.element.getAnimations !== "function")
      return false;

    for (const animation of this.element.getAnimations())
      if (isActiveUiTransition(animation))
        return true;

    return false;
  }

  /**
   * Delete the panel (engine `Delete`). Normally it gains `:outro` and stays until its transitions finish;
   * `immediate` removes it now.
   */
  delete(immediate = false): void {
    if (this.flags & Flags.Deleted)
      return;

    if (immediate) {
      this.parent = null;
      this.element.remove();
      this.flags |= Flags.Deleting;
      this.deleteRecursive();
      return;
    }

    if (this.flags & Flags.Deleting)
      return;

    this.flags |= Flags.Deleting;
    this.switch(PseudoClass.Intro, false);
    this.switch(PseudoClass.Outro, true);
    UISystem.deferDeletion(this);
  }

  /** Mark this panel and its subtree deleted and notify them (engine `OnDeleteRecursive`). */
  private deleteRecursive(): void {
    if (this.flags & Flags.Deleted)
      return;

    this.flags |= Flags.Deleted;
    try {
      this.tree?.clear(true);
      this.tree = null;

      const list = this.childList;
      if (list)
        for (const child of [...list])
          child.deleteRecursive();

      if (this.invokes) {
        for (const handle of this.invokes.values())
          clearTimeout(handle);
        this.invokes = null;
      }

      this.detachScrollPinObservers();

      try {
        this.onDeleted();
      } catch (error) {
        Log.error("Error when calling onDeleted", error);
      }

      UISystem.panelDeleted(this);
    } catch (error) {
      Log.error("Panel delete failed", error);
    }
  }

  /**
   * @internal Hotload: move this panel onto its class's reloaded version if it has one (see
   * {@link PanelLibrary.replacementFor} and {@link Panel.adoptClass}), then rebuild on the next tick. Render trees are
   * kept, and their next build moves the panels they made onto reloaded classes matched by name.
   */
  _hotloaded(): void {
    const replacement = PanelLibrary.replacementFor(this.constructor as PanelType);
    if (replacement)
      Panel.adoptClass(this, replacement);

    this.flags |= Flags.Dirty;
    const list = this.childList;
    if (list)
      for (const child of list)
        child._hotloaded();
  }

  /**
   * Move a live panel onto a reloaded version of its class (engine hotload keeps panels alive across a code reload):
   * the instance keeps its identity, DOM element, children and field values and gains the new methods, and fields
   * the new class added get their initial values from a throwaway instance. Returns whether it changed class.
   */
  static adoptClass(panel: Panel, type: PanelType): boolean {
    if (panel.constructor === type)
      return false;

    Object.setPrototypeOf(panel, type.prototype);
    let template: Panel | null = null;
    try {
      UISystem.constructingTemplate = true;
      template = new type();
    } catch (error) {
      Log.warning(`Hotload: ${type.name} could not be constructed to initialise new fields`, error);
    } finally {
      UISystem.constructingTemplate = false;
    }

    if (template) {
      const target = panel as unknown as Record<string, unknown>;
      for (const key of Object.keys(template))
        if (!(key in target))
          target[key] = (template as unknown as Record<string, unknown>)[key];

      // Delete it properly so constructor side effects (scenes, subscriptions) are released.
      try {
        template.delete(true);
      } catch {
        UISystem.panelDeleted(template);
      }
    }

    panel.flags |= Flags.Dirty;
    return true;
  }

  /** A short description for logs. */
  toString(): string {
    const classes = this.classes;
    return classes ? `${this.elementName}.${classes.replace(/ /g, ".")}` : this.elementName;
  }

  /** Helpers for building children in code (engine `Panel.Add`). */
  get add(): PanelCreator {
    return new PanelCreator(this);
  }
}

/**
 * Builds children in code (engine `PanelCreator`, reached through `panel.add`):
 * `panel.add.label("Hello", "title")`.
 */
export class PanelCreator {
  /** The panel children are added to. */
  readonly target: Panel;

  /** A creator adding to `target`. */
  constructor(target: Panel) {
    this.target = target;
  }

  /** A plain child panel with `classes` (engine `Add.Panel`). */
  panel(classes?: string | null): Panel {
    return new Panel(this.target, classes ?? null);
  }

  /** Same as {@link panel}. */
  panelChild(classes?: string | null): Panel {
    return this.panel(classes);
  }

  /** A label with `text` and `classes` (engine `Add.Label`). */
  label(text?: string | null, classes?: string | null): Label {
    const label = PanelLibrary.create("label");
    label.setProperty("text", text ?? "");
    if (classes)
      label.addClass(classes);

    label.parent = this.target;
    return label as Label;
  }

  /** An icon (Material Icons glyph name) with `classes` (engine `Add.Icon`). */
  icon(icon: string, classes?: string | null): IconPanel {
    const panel = PanelLibrary.create("iconpanel");
    panel.setProperty("text", icon);
    if (classes)
      panel.addClass(classes);

    panel.parent = this.target;
    return panel as IconPanel;
  }

  /** An image showing `src` with `classes` (engine `Add.Image`). */
  image(src?: string | null, classes?: string | null): Image {
    const panel = PanelLibrary.create("image");
    if (src)
      panel.setProperty("src", src);
    if (classes)
      panel.addClass(classes);

    panel.parent = this.target;
    return panel as Image;
  }

  /** A button with `text`, optional icon, classes and click action (engine `Add.Button`). */
  button(text: string | null, icon?: string | null, classes?: string | null, onClick?: () => void): Button {
    const panel = PanelLibrary.create("button");
    if (text)
      panel.setProperty("text", text);
    if (icon)
      panel.setProperty("icon", icon);
    if (classes)
      panel.addClass(classes);
    if (onClick)
      panel.addEventListener("onclick", onClick);

    panel.parent = this.target;
    return panel as Button;
  }

  /** A text entry with an initial value (engine `Add.TextEntry`). */
  textEntry(value?: string | null, classes?: string | null): TextEntry {
    const panel = PanelLibrary.create("textentry");
    if (value)
      panel.setProperty("text", value);
    if (classes)
      panel.addClass(classes);

    panel.parent = this.target;
    return panel as TextEntry;
  }
}

/**
 * The stylesheets loaded onto a panel (engine `StyleSheetCollection`). Sheets reach the browser through module imports
 * at build time (see {@link Panel.styleSheet}), so this keeps the loaded paths for inspection and nothing more.
 */
export class StyleSheetCollection {
  /** the engine paths loaded so far, in order. */
  readonly loaded: string[] = [];

  /** Load a stylesheet by its engine path (`"/ui/tooltip.scss"`); the module importing it already applied it. */
  load(filename: string, _inheritVariables = true, _failSilently = false): void {
    if (!this.loaded.includes(filename))
      this.loaded.push(filename);
  }
}

/** Whether a computed `overflow` value scrolls (engine `OverflowMode.Scroll`; `auto` from hand-written styles too). */
function isScrollOverflow(value: string): boolean {
  return value === "scroll" || value === "auto";
}

/**
 * Measure an element's border, content and margin boxes in screen pixels, without the element's own transform (engine
 * keeps transforms out of `Box`); an onLayout shift stays in, as it does in the engine. `rootScale` is the root's screen
 * pixels per CSS pixel.
 */
function measureBox(element: HTMLElement, rootScale: number): Box {
  if (!element.isConnected)
    return Box.empty;

  const style = getComputedStyle(element);
  const rect = untransform(element.getBoundingClientRect(), style, rootScale);
  // The box is in screen pixels; the computed paddings are in the element's own (unscaled) pixels.
  const scale = element.offsetWidth > 0 ? rect.width / element.offsetWidth : 1;
  const px = (value: string) => (parseFloat(value) || 0) * scale;
  const { x, y, width, height } = rect;
  const insetLeft = px(style.borderLeftWidth) + px(style.paddingLeft);
  const insetTop = px(style.borderTopWidth) + px(style.paddingTop);
  const marginLeft = px(style.marginLeft);
  const marginTop = px(style.marginTop);
  // Engine floors every box after layout (FinalLayout's `Box.Rect.Floor()`: position and size). It also keeps the
  // sub-pixel noise of a DOM measurement out of positions code derives from it every tick, which would otherwise
  // restart their CSS transitions each frame (a popup placed from its own height then never settles).
  return new Box(
    floorRect(x, y, width, height),
    floorRect(x + insetLeft, y + insetTop, width - insetLeft - px(style.borderRightWidth) - px(style.paddingRight), height - insetTop - px(style.borderBottomWidth) - px(style.paddingBottom)),
    floorRect(x - marginLeft, y - marginTop, width + marginLeft + px(style.marginRight), height + marginTop + px(style.marginBottom)),
  );
}

/** A rect with its position and size floored, as the engine's `Rect.Floor()`. */
function floorRect(x: number, y: number, width: number, height: number): Rect {
  return new Rect(Math.floor(x), Math.floor(y), Math.floor(width), Math.floor(height));
}

/** The numbers in a computed `matrix(...)` or `matrix3d(...)` value. */
const MATRIX = /^matrix(3d)?\(([^)]*)\)$/;

/**
 * Undo an element's own `transform` and `scale` on its measured box `r`, the way the engine's `Box.Rect` never includes
 * them (a `:intro { transform: scale(0.97) }` then does not shrink the box code positions against). Only axis-aligned
 * transforms are undone; with a rotation or skew the measured box stands. The `translate` property is the engine's
 * onLayout shift and is left in. `rootScale` is the root's screen pixels per CSS pixel.
 */
function untransform(r: DOMRect, style: CSSStyleDeclaration, rootScale: number): Rect {
  const transform = style.transform;
  const scaleProperty = style.scale;
  const hasTransform = !!transform && transform !== "none";
  const hasScale = !!scaleProperty && scaleProperty !== "none";
  if (!hasTransform && !hasScale)
    return new Rect(r.left, r.top, r.width, r.height);

  // The local mapping is x' = origin + sx * (a * (x - origin) + e): transform first, then the scale property.
  let a = 1;
  let d = 1;
  let e = 0;
  let f = 0;
  if (hasTransform) {
    const match = MATRIX.exec(transform);
    if (!match)
      return new Rect(r.left, r.top, r.width, r.height);

    const m = match[2].split(",").map(Number);
    const is3d = match[1] === "3d";
    const b = m[1];
    const c = is3d ? m[4] : m[2];
    a = m[0];
    d = is3d ? m[5] : m[3];
    e = is3d ? m[12] : m[4];
    f = is3d ? m[13] : m[5];
    if (b !== 0 || c !== 0 || !(a > 0) || !(d > 0) || !Number.isFinite(e) || !Number.isFinite(f))
      return new Rect(r.left, r.top, r.width, r.height);
  }

  let sx = 1;
  let sy = 1;
  if (hasScale) {
    const parts = scaleProperty.split(" ").map(Number);
    sx = parts[0];
    sy = parts.length > 1 ? parts[1] : parts[0];
    if (!(sx > 0) || !(sy > 0))
      return new Rect(r.left, r.top, r.width, r.height);
  }

  const origin = style.transformOrigin.split(" ");
  const ox = parseFloat(origin[0]) || 0;
  const oy = parseFloat(origin[1]) || 0;
  const scaleX = sx * a;
  const scaleY = sy * d;
  const left = r.left - rootScale * (ox * (1 - scaleX) + sx * e);
  const top = r.top - rootScale * (oy * (1 - scaleY) + sy * f);
  return new Rect(left, top, r.width / scaleX, r.height / scaleY);
}

/** Coerce a markup attribute string to the type of the field it sets (the engine's `Translation.TryConvert`). */
function coerce(value: unknown, current: unknown): unknown {
  if (typeof value !== "string")
    return value;

  if (typeof current === "number") {
    const n = Number(value);
    return Number.isNaN(n) ? current : n;
  }

  if (typeof current === "boolean")
    return value === "" || value === "true" || value === "1";

  return value;
}

/** Evaluate a render fragment: call it when it is a function, otherwise it is the markup itself. */
export function renderFragment(fragment: RenderFragment): Child {
  return typeof fragment === "function" ? (fragment as () => Child)() : fragment;
}

/**
 * Combine up to eight values into one number for {@link Panel.buildHash} without allocating (C#
 * `HashCode.Combine`). Numbers, strings, booleans, null and objects (by identity, or their `getHashCode`) are
 * accepted; for more values, nest calls.
 */
export function hashCombine(a: unknown, b?: unknown, c?: unknown, d?: unknown, e?: unknown, f?: unknown, g?: unknown, h?: unknown): number {
  let hash = (Math.imul(17, 31) + hashValue(a)) | 0;
  hash = (Math.imul(hash, 31) + hashValue(b)) | 0;
  hash = (Math.imul(hash, 31) + hashValue(c)) | 0;
  hash = (Math.imul(hash, 31) + hashValue(d)) | 0;
  hash = (Math.imul(hash, 31) + hashValue(e)) | 0;
  hash = (Math.imul(hash, 31) + hashValue(f)) | 0;
  hash = (Math.imul(hash, 31) + hashValue(g)) | 0;
  return (Math.imul(hash, 31) + hashValue(h)) | 0;
}

/** Object identities for {@link hashValue}. */
const objectIds = new WeakMap<object, number>();

/** Next identity handed out by {@link hashValue}. */
let nextObjectId = 1;

/** Scratch views for zero-allocation IEEE-754 double hashing in {@link hashValue}. */
const FLOAT_HASH_F64 = new Float64Array(1);
const FLOAT_HASH_I32 = new Int32Array(FLOAT_HASH_F64.buffer);

/** A 32-bit hash of one value. */
function hashValue(value: unknown): number {
  switch (typeof value) {
    case "number": {
      if (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647)
        return value | 0;
      if (Number.isNaN(value))
        return 0x7ff80000;
      FLOAT_HASH_F64[0] = value === 0 ? 0 : value;
      return (Math.imul(FLOAT_HASH_I32[0], 31) ^ FLOAT_HASH_I32[1]) | 0;
    }
    case "string":
      return hashString(value);
    case "boolean":
      return value ? 1 : 2;
    case "bigint":
      return Number(value & 0xffffffffn) | 0;
    case "undefined":
      return 0;
    case "object":
    case "function": {
      if (value === null)
        return 0;

      const equatable = value as { getHashCode?: () => number };
      if (typeof equatable.getHashCode === "function")
        return equatable.getHashCode();

      let id = objectIds.get(value as object);
      if (id === undefined) {
        id = nextObjectId++;
        objectIds.set(value as object, id);
      }

      return id;
    }
    default:
      return 0;
  }
}

/** FNV-1a hash of a string. */
function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash | 0;
}

bindPanelClass((element) => Panel.fromElement(element), Panel.prototype);

/** Re-apply tokenized label text when the language changes. */
if (typeof window !== "undefined")
  Language.onChanged(() => UISystem.languageChanged());
