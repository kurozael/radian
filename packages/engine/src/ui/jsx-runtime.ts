/**
 * The JSX runtime for engine-style UI: TSX ported from Razor compiles against this, not Preact, so every element
 * becomes a {@link Panel} the way Razor's render tree builder makes one. A file opts in with a leading
 * `jsxImportSource` pragma naming `@radianengine/engine` (see docs/ui-runtime.md).
 *
 * The runtime only builds plain descriptors ({@link PanelNode}); the owning panel's render tree turns them into
 * panels (see `render-tree.ts`). It has no DOM dependency so it can be imported anywhere.
 */
import type { Panel } from "./panel.ts";
import type { MousePanelEvent, PanelEvent } from "./events.ts";
import type { Label } from "./controls/label.ts";
import type { Button } from "./controls/button.ts";
import type { Image } from "./controls/image.ts";
import type { IconPanel } from "./controls/icon-panel.ts";
import type { TextEntry } from "./controls/text-entry.ts";
import type { SvgPanel } from "./controls/svg-panel.ts";

/** Marks a fragment (`<>...</>`): its children join the parent's child list in place. */
export const Fragment: unique symbol = Symbol.for("vast.ui.fragment");

/** A panel class usable as a tag (`<ItemIcon/>`): any Panel subclass with a no-argument constructor. */
export type PanelClass<T extends Panel = Panel> = new () => T;

/** A function used as a tag: called with its props, returns markup (a Razor `RenderFragment` helper). */
export type FunctionComponent<P = Record<string, unknown>> = (props: P) => Child;

/** What a node can be: an element name (`"div"`), a panel class, a function, or a fragment. */
export type NodeType = string | PanelClass | FunctionComponent<any> | typeof Fragment;

/** One element of markup, as produced by the JSX transform. Immutable once built. */
export interface PanelNode {
  /** The element name, panel class, function or fragment. */
  readonly type: NodeType;
  /** Attributes and parameters, with `children` holding the child markup. */
  readonly props: Readonly<Record<string, unknown>>;
  /** The `key` attribute (Razor `@key`), or undefined. */
  readonly key: unknown;
}

/** Anything that can appear as a child in markup. Booleans, null and undefined render nothing. */
export type Child = PanelNode | string | number | bigint | boolean | null | undefined | readonly Child[];

/** A Razor `RenderFragment`: deferred markup, usually `children` (Razor `ChildContent`). */
export type RenderFragment = Child | (() => Child);

/**
 * A `ref` target (Razor `@ref`): a callback, or an object whose `current` is set. The callback is declared as a
 * method so a subclass's ref still accepts its base class's (bivariant), keeping panel subclasses assignable.
 */
export type Ref<T> = { bivariant(value: T | null): void }["bivariant"] | { current: T | null };

/** A handler for a panel event attribute (`onclick={...}`): with or without the event argument. */
export type PanelEventHandler<E extends PanelEvent = PanelEvent> = ((event: E) => unknown) | (() => unknown);

/**
 * Build a node. The automatic JSX transform calls this for every element; `key` arrives separately from the
 * other attributes. Also exported as `jsxs` and `jsxDEV`.
 */
export function jsx(type: NodeType, props: Record<string, unknown> | null, key?: unknown): PanelNode {
  return { type, props: props ?? EMPTY_PROPS, key: key ?? (props as { key?: unknown } | null)?.key };
}

/** Static-children variant of {@link jsx}; identical here. */
export const jsxs = jsx;

/** Development variant of {@link jsx}; the source location arguments are ignored. */
export function jsxDEV(type: NodeType, props: Record<string, unknown> | null, key?: unknown): PanelNode {
  return jsx(type, props, key);
}

/** Shared props object for elements written without attributes. */
const EMPTY_PROPS: Readonly<Record<string, unknown>> = Object.freeze({});

/** True when `value` is a node built by {@link jsx}. */
export function isPanelNode(value: unknown): value is PanelNode {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "type" in value && "props" in value;
}

/** Mouse event attributes, in the Razor spelling (`onclick`) and the camelCase one (`onClick`). */
export interface MouseEventAttributes {
  /** Left button released over the panel it was pressed on. */
  onclick?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onclick}. */
  onClick?: PanelEventHandler<MousePanelEvent>;
  /** Right button released over the panel it was pressed on. */
  onrightclick?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onrightclick}. */
  onRightClick?: PanelEventHandler<MousePanelEvent>;
  /** Middle button released over the panel it was pressed on. */
  onmiddleclick?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onmiddleclick}. */
  onMiddleClick?: PanelEventHandler<MousePanelEvent>;
  /** A mouse button went down over the panel. */
  onmousedown?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onmousedown}. */
  onMouseDown?: PanelEventHandler<MousePanelEvent>;
  /** A mouse button came up after a press on the panel. */
  onmouseup?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onmouseup}. */
  onMouseUp?: PanelEventHandler<MousePanelEvent>;
  /** The cursor moved over (or, while pressed, after pressing) the panel. */
  onmousemove?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onmousemove}. */
  onMouseMove?: PanelEventHandler<MousePanelEvent>;
  /** The cursor entered the panel or one of its children. */
  onmouseover?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onmouseover}. */
  onMouseOver?: PanelEventHandler<MousePanelEvent>;
  /** The cursor left the panel or one of its children. */
  onmouseout?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link onmouseout}. */
  onMouseOut?: PanelEventHandler<MousePanelEvent>;
  /** Two left clicks in quick succession. */
  ondoubleclick?: PanelEventHandler<MousePanelEvent>;
  /** Alias of {@link ondoubleclick}. */
  onDoubleClick?: PanelEventHandler<MousePanelEvent>;
}

/** Attributes every element accepts (engine `Panel.SetProperty` plus the Razor specials). */
export interface PanelAttributes<T extends Panel = Panel> extends MouseEventAttributes {
  /** Identity among siblings (Razor `@key`). */
  key?: unknown;
  /** Receives the created panel (Razor `@ref`); cleared with null when the element goes away. */
  ref?: Ref<T>;
  /** Space separated classes. Replaces the classes this attribute set last time; others are kept. */
  class?: string | null | false;
  /** Alias of {@link class}. */
  className?: string | null | false;
  /** Inline style declarations, `"width: 10px; color: red"`. */
  style?: string | null | false;
  /** Element id for `#id` selectors. */
  id?: string;
  /** Text shown in a tooltip while hovering. */
  tooltip?: string | null;
  /** Extra class for the tooltip panel. */
  tooltipClass?: string;
  /** Child markup (Razor `ChildContent`). */
  children?: Child;
  /** Focus gained. */
  onfocus?: PanelEventHandler;
  /** Focus lost. */
  onblur?: PanelEventHandler;
  /** Any other attribute is passed to `Panel.setProperty`, like the engine. */
  [attribute: string]: unknown;
}

/** Writable public fields of a panel class (its `[Parameter]` properties), all optional as attributes. */
export type ParametersOf<T> = { [K in Exclude<keyof T, keyof Panel>]?: T[K] };

/** Attributes for a panel class used as a tag: its parameters plus the common element attributes. */
export type ComponentProps<T extends Panel> = ParametersOf<T> & PanelAttributes<T>;

/** The JSX type namespace TypeScript reads for files using this runtime. */
export namespace JSX {
  /** The result of an element expression. */
  export type Element = PanelNode;

  /** What a class tag's instances must be. */
  export type ElementClass = Panel;

  /** Valid tag types: element names, panel classes and render functions. */
  export type ElementType = string | (abstract new (...args: any[]) => Panel) | ((props: any) => Child);

  /** Class tags take their attributes from the instance's `$props` declaration. */
  export interface ElementAttributesProperty {
    /** See `Panel.$props`. */
    $props: {};
  }

  /** Children are passed as the `children` attribute. */
  export interface ElementChildrenAttribute {
    /** See {@link PanelAttributes.children}. */
    children: {};
  }

  /** Attributes valid on every tag. */
  export interface IntrinsicAttributes {
    /** Identity among siblings (Razor `@key`). */
    key?: unknown;
  }

  /** Attributes valid on every class tag. */
  export interface IntrinsicClassAttributes<T> {
    /** Receives the created panel (Razor `@ref`). */
    ref?: Ref<T>;
  }

  /** The built-in element names and the panel each creates (engine `[Library]` names and aliases). */
  export interface IntrinsicElements {
    /** The panel's own root: attributes apply to the rendering panel itself. */
    root: PanelAttributes;
    /** A plain {@link Panel}. */
    div: PanelAttributes;
    /** A plain {@link Panel} named `span`. */
    span: PanelAttributes;
    /** A plain {@link Panel} named `p`. */
    p: PanelAttributes;
    /** A plain {@link Panel} named `strong`. */
    strong: PanelAttributes;
    /** A plain {@link Panel} named `b`. */
    b: PanelAttributes;
    /** A plain {@link Panel} named `em`. */
    em: PanelAttributes;
    /** A plain {@link Panel} named `panel`. */
    panel: PanelAttributes;
    /** A {@link Label}; its text content becomes the label text. */
    label: PanelAttributes<Label> & { text?: string | number | null };
    /** Alias of `label`. */
    text: PanelAttributes<Label> & { text?: string | number | null };
    /** A {@link Button}. */
    button: PanelAttributes<Button> & { text?: string; icon?: string; active?: boolean; disabled?: boolean };
    /** An {@link Image}. */
    img: PanelAttributes<Image> & { src?: string | null };
    /** Alias of `img`. */
    image: PanelAttributes<Image> & { src?: string | null };
    /** An {@link IconPanel}: a Material Icons glyph named by its text. */
    i: PanelAttributes<IconPanel>;
    /** Alias of `i`. */
    icon: PanelAttributes<IconPanel>;
    /** Alias of `i`. */
    iconpanel: PanelAttributes<IconPanel>;
    /** A {@link TextEntry}. */
    textentry: PanelAttributes<TextEntry>;
    /** An {@link SvgPanel}. */
    svg: PanelAttributes<SvgPanel> & { src?: string | null; color?: string | null; content?: string | null };
    /** Any other element name creates a plain panel with that name (or a registered control of that name). */
    [element: string]: PanelAttributes;
  }
}
