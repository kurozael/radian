import { Log } from "../core/log.ts";
import { Panel, PanelLibrary } from "./panel.ts";
import { Fragment, isPanelNode, type Child, type FunctionComponent, type PanelNode, type Ref } from "./jsx-runtime.ts";
import type { PanelEvent } from "./events.ts";
import { UISystem } from "./ui-system.ts";

/** What a block holds. */
const enum BlockKind {
  /** An element: one panel, with its own child blocks. */
  Element,
  /** A run of text: a generated label (or, inside a label, nothing; the label shows the text). */
  Text,
  /** An array, fragment or function result: child blocks spliced into the parent's list. */
  Group,
}

/** Marker type for array groups (an array has no node type of its own). */
const ARRAY_GROUP = Symbol("array");

/** Marker type for text blocks. */
const TEXT = Symbol("text");

/**
 * One piece of rendered markup and what it created (the engine's render tree `Block`). Blocks persist across rebuilds;
 * matching a new node to an old block (same position or `key`, same type) keeps the panel.
 */
class Block {
  /** What this block holds. */
  readonly kind: BlockKind;
  /** The node type (element name, class, function, fragment) or a marker; replaced when hotload reloads a class. */
  type: unknown;
  /** The node's `key`, or undefined for positional identity. */
  readonly key: unknown;
  /** The panel this block created (elements, generated labels). */
  panel: Panel | null = null;
  /** Child blocks: an element's children, or a group's items, aligned to positions. */
  children: Array<Block | null> | null = null;
  /** Attribute values applied last build, so unchanged ones are skipped (engine `CheckCacheValue`). */
  attributes: Map<string, unknown> | null = null;
  /** Current event handlers by lowercase event name; the panel's listeners call through these. */
  handlers: Map<string, Function> | null = null;
  /** The `ref` to clear when the block goes away. */
  ref: Ref<Panel> | null = null;
  /** Text shown by a text block. */
  text: string | null = null;
  /** The build this block was last seen in. */
  stamp = 0;

  /** A block of `kind` for nodes of `type` with `key`. */
  constructor(kind: BlockKind, type: unknown, key: unknown) {
    this.kind = kind;
    this.type = type;
    this.key = key;
  }
}

/** Counter identifying each build, for marking blocks seen. */
let buildStamp = 0;

/** True during the first build after a code hotload: classes and functions then also match by name. */
let hotloadMatching = false;

/** How each property name of each panel class takes a markup attribute, cached. */
const attributeKinds = new WeakMap<Function, Map<string, AttributeKind>>();

/** How a component tag's attribute is applied. */
const enum AttributeKind {
  /** A field or accessor of the class: a Razor `[Parameter]`. */
  Parameter,
  /** An `on*` event listener. */
  Event,
  /** Anything else: `Panel.setProperty`. */
  Property,
}

/** Attribute names the render tree handles itself. */
const RESERVED = new Set(["children", "key", "ref", "class", "classname", "style"]);

/**
 * Builds a panel's children from markup and keeps them in sync across rebuilds (engine `PanelRenderTreeBuilder`).
 * Nodes are matched to the previous build's blocks by position (or `key`) and type, so panels persist, unchanged
 * attributes are not reapplied and only what changed touches the DOM. Text between tags becomes the content of a
 * `<label>`, or a generated label elsewhere. Removed panels are deleted with their outro.
 */
export class RenderTree {
  /** The panel whose markup this is. */
  readonly owner: Panel;

  /** Blocks for the owner's rendered children. */
  private blocks: Array<Block | null> | null = null;

  /** Attribute state for the owner's own `<root>` element. */
  private readonly rootBlock = new Block(BlockKind.Element, "root", undefined);

  /** {@link UISystem.hotloadGeneration} as of the last build. */
  private builtGeneration = UISystem.hotloadGeneration;

  /** A render tree for `owner`. */
  constructor(owner: Panel) {
    this.owner = owner;
    this.rootBlock.panel = owner;
  }

  /** Apply `markup`: a `<root>` element styles the owner itself; anything else becomes its children. */
  build(markup: Child): void {
    const stamp = ++buildStamp;
    let content: Child = markup;
    hotloadMatching = this.builtGeneration !== UISystem.hotloadGeneration;
    this.builtGeneration = UISystem.hotloadGeneration;

    try {
      const root = topLevelRoot(markup);
      if (root) {
        applyAttributes(this.rootBlock, this.owner, root.props, false, this.owner, true);
        content = root.props.children as Child;
      }

      this.blocks = reconcileChildren(this.owner, this.blocks, content, stamp, this.owner);
    } finally {
      hotloadMatching = false;
    }
  }

  /** Remove everything this tree created; `immediate` skips outros (the owner is being deleted). */
  clear(immediate = false): void {
    if (this.blocks)
      for (const block of this.blocks)
        if (block) destroyBlock(block, immediate, true);

    this.blocks = null;
  }
}

/** The `<root>` node when markup is one (possibly inside a single-child fragment). */
function topLevelRoot(markup: Child): PanelNode | null {
  if (!isPanelNode(markup))
    return null;

  if (markup.type === "root")
    return markup;

  if (markup.type === Fragment) {
    const children = markup.props.children as Child;
    return isPanelNode(children) && children.type === "root" ? children : null;
  }

  return null;
}

/** Whether a panel takes text content directly (a Label) instead of generated label children. */
function takesTextContent(panel: Panel): boolean {
  return (panel as Panel & { readonly _takesTextContent?: boolean })._takesTextContent === true;
}

/**
 * Reconcile the markup inside `container` (an element's children) against its previous blocks, then put the
 * rendered panels in markup order.
 */
function reconcileChildren(container: Panel, old: Array<Block | null> | null, content: Child, stamp: number, owner: Panel): Array<Block | null> | null {
  if (takesTextContent(container)) {
    const text = collectText(content);
    if (text !== null)
      container.setContent(text);
  }

  if (content === null || content === undefined || typeof content === "boolean") {
    destroyUnseen(old, stamp);
    return null;
  }

  const ordered: Panel[] = [];
  const items: readonly Child[] = Array.isArray(content) ? content : [content];
  const blocks = reconcileList(container, old, items, stamp, ordered, owner);
  placeInOrder(container, ordered);
  return blocks;
}

/** All text in markup concatenated (for labels), or null when there is none. */
function collectText(content: Child): string | null {
  if (content === null || content === undefined || typeof content === "boolean")
    return null;

  if (typeof content === "string")
    return content;

  if (typeof content === "number" || typeof content === "bigint")
    return String(content);

  if (Array.isArray(content)) {
    let text: string | null = null;
    for (const item of content) {
      const piece = collectText(item);
      if (piece !== null)
        text = text === null ? piece : text + piece;
    }

    return text;
  }

  return null;
}

/** Reconcile one list of items (an element's children, or a group's) into blocks aligned by position. */
function reconcileList(container: Panel, old: Array<Block | null> | null, items: readonly Child[], stamp: number, ordered: Panel[], owner: Panel): Array<Block | null> {
  const result: Array<Block | null> = new Array(items.length).fill(null);
  let keyed: Map<unknown, Block> | null = null;
  if (old) {
    for (const block of old) {
      if (block && block.key !== undefined) {
        keyed ??= new Map();
        keyed.set(block.key, block);
      }
    }
  }

  const labelContainer = takesTextContent(container);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === null || item === undefined || typeof item === "boolean")
      continue;

    if (typeof item === "string" || typeof item === "number" || typeof item === "bigint") {
      // A run of adjacent text is one label, like Razor's content builder.
      let text = String(item);
      let end = i;
      while (end + 1 < items.length && isText(items[end + 1]))
        text += String(items[++end]);

      // Empty text renders nothing, as Razor's content builder flushes nothing for it.
      if (!labelContainer && text !== "")
        result[i] = textBlock(container, positional(old, i, BlockKind.Text, TEXT, stamp), text, stamp, ordered);

      i = end;
      continue;
    }

    if (Array.isArray(item)) {
      const block = positional(old, i, BlockKind.Group, ARRAY_GROUP, stamp) ?? new Block(BlockKind.Group, ARRAY_GROUP, undefined);
      block.stamp = stamp;
      block.children = reconcileList(container, block.children, item, stamp, ordered, owner);
      result[i] = block;
      continue;
    }

    if (!isPanelNode(item)) {
      Log.warning(`Unsupported markup child ${String(item)} in ${container}`);
      continue;
    }

    const node = item;
    const key = node.key ?? undefined;
    const type = node.type;

    if (type === Fragment || (typeof type === "function" && !isPanelClass(type))) {
      let block = key !== undefined ? claimKeyed(keyed, key, BlockKind.Group, type, stamp) : positional(old, i, BlockKind.Group, type, stamp);
      block ??= new Block(BlockKind.Group, type, key);
      block.stamp = stamp;

      let content: Child;
      if (type === Fragment) {
        content = node.props.children as Child;
      } else {
        try {
          content = (type as FunctionComponent<Record<string, unknown>>)(node.props as Record<string, unknown>);
        } catch (error) {
          Log.warning(`Render function ${(type as Function).name} threw`, error);
          content = null;
        }
      }

      const list: readonly Child[] = Array.isArray(content) ? content : [content];
      block.children = reconcileList(container, block.children, list, stamp, ordered, owner);
      result[i] = block;
      continue;
    }

    let block = key !== undefined ? claimKeyed(keyed, key, BlockKind.Element, type, stamp) : positional(old, i, BlockKind.Element, type, stamp);
    if (block && block.panel && !block.panel.isValid)
      block = null;

    if (!block) {
      block = new Block(BlockKind.Element, type, key);
      block.panel = createPanel(type);
      block.panel.parent = container;
    } else if (block.panel!.parent !== container) {
      block.panel!.parent = container;
    }

    block.stamp = stamp;
    const panel = block.panel!;
    const isComponent = typeof type === "function";
    applyAttributes(block, panel, node.props, isComponent, owner, false);

    if (!isComponent)
      block.children = reconcileChildren(panel, block.children, node.props.children as Child, stamp, owner);

    ordered.push(panel);
    result[i] = block;
  }

  destroyUnseen(old, stamp);
  return result;
}

/** Whether a child is text. */
function isText(item: Child): boolean {
  return typeof item === "string" || typeof item === "number" || typeof item === "bigint";
}

/** Whether a function is a Panel class (as opposed to a render function). */
function isPanelClass(type: Function): boolean {
  return type === Panel || type.prototype instanceof Panel;
}

/** The unclaimed, unkeyed block at position `i` of the old list if it has the same kind and type. */
function positional(old: Array<Block | null> | null, i: number, kind: BlockKind, type: unknown, stamp: number): Block | null {
  const block = old && i < old.length ? old[i] : null;
  if (!block || block.key !== undefined || block.kind !== kind || !sameType(block, type) || block.stamp === stamp)
    return null;

  return block;
}

/** The unclaimed old block with `key` if it has the same kind and type. */
function claimKeyed(keyed: Map<unknown, Block> | null, key: unknown, kind: BlockKind, type: unknown, stamp: number): Block | null {
  const block = keyed?.get(key);
  if (!block || block.kind !== kind || !sameType(block, type) || block.stamp === stamp)
    return null;

  return block;
}

/**
 * Whether a block was built from `type`. Right after a code hotload a class or function reloaded under the same name
 * also matches: its panel moves onto the new class in place, keeping its state (engine keeps panels across hotload).
 */
function sameType(block: Block, type: unknown): boolean {
  if (block.type === type)
    return true;

  if (!hotloadMatching || typeof type !== "function" || typeof block.type !== "function" || !type.name || block.type.name !== type.name)
    return false;

  if (block.panel && isPanelClass(type))
    Panel.adoptClass(block.panel, type as new () => Panel);

  block.type = type;
  return true;
}

/** Create the panel for an element type: a registered element name, or a panel class. */
function createPanel(type: unknown): Panel {
  if (typeof type === "string")
    return PanelLibrary.create(type);

  return new (type as new () => Panel)();
}

/** Reuse or create the generated label for a text run. */
function textBlock(container: Panel, block: Block | null, text: string, stamp: number, ordered: Panel[]): Block {
  if (!block || !block.panel || !block.panel.isValid) {
    block = new Block(BlockKind.Text, TEXT, undefined);
    const label = PanelLibrary.create("label");
    label.isGeneratedText = true;
    label.parent = container;
    block.panel = label;
  }

  block.stamp = stamp;
  if (block.text !== text) {
    block.text = text;
    block.panel!.setContent(text);
  }

  ordered.push(block.panel!);
  return block;
}

/**
 * Move rendered elements to their markup index, as the engine's `OpenElement` does (`SetChildIndex( element, childIndex )`,
 * the index counting text runs too). A generated text label stays where it was created, appended after the
 * container's children (`FlushContent` never moves it), so text before an element in a container with children of its
 * own (a Button's hidden parts) or text that appears in a later build lands after the elements, as in the engine. Children
 * added in code keep their place after the elements.
 */
function placeInOrder(container: Panel, ordered: Panel[]): void {
  const children = container.children;
  let j = 0;
  for (let i = 0; i < ordered.length; i++) {
    const panel = ordered[i];
    while (j < children.length && children[j] !== panel && children[j].isDeleting)
      j++;

    if (children[j] !== panel && !panel.isGeneratedText)
      container.setChildIndex(panel, j);

    j++;
  }
}

/** Destroy old blocks not seen in this build. */
function destroyUnseen(old: Array<Block | null> | null, stamp: number): void {
  if (!old)
    return;

  for (const block of old)
    if (block && block.stamp !== stamp)
      destroyBlock(block, false, true);
}

/**
 * Remove a block: its ref is cleared and, at the top of the removed markup, its panel deleted with its outro.
 * Nested panels go with their removed ancestor (engine keeps them alive until the ancestor's outro ends).
 */
function destroyBlock(block: Block, immediate: boolean, top: boolean): void {
  if (block.children)
    for (const child of block.children)
      if (child) destroyBlock(child, immediate, top && block.kind === BlockKind.Group);

  block.children = null;
  clearRef(block);

  if (top && block.panel && block.panel.isValid)
    block.panel.delete(immediate);

  block.panel = null;
}

/** Clear a block's ref (Razor's reference clearer). */
function clearRef(block: Block): void {
  const ref = block.ref;
  if (!ref)
    return;

  block.ref = null;
  try {
    if (typeof ref === "function")
      ref(null);
    else if (ref.current === block.panel)
      ref.current = null;
  } catch {
    // The field may no longer exist; engine ignores this too.
  }
}

/** Whether two attribute values count as equal, by value for engine value types (C# structs) and by identity otherwise. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b))
    return true;

  if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || a.constructor !== b.constructor)
    return false;

  const equatable = a as { equals?: (other: unknown) => boolean };
  return typeof equatable.equals === "function" && equatable.equals(b) === true;
}

/** How `name` applies to panels of class `ctor`: parameter, event or plain property. Cached per class. */
function attributeKind(panel: Panel, name: string): AttributeKind {
  const ctor = panel.constructor;
  let kinds = attributeKinds.get(ctor);
  if (!kinds) {
    kinds = new Map();
    attributeKinds.set(ctor, kinds);
  }

  let kind = kinds.get(name);
  if (kind !== undefined)
    return kind;

  kind = AttributeKind.Property;
  if (Object.prototype.hasOwnProperty.call(panel, name)) {
    kind = AttributeKind.Parameter;
  } else {
    for (let proto = Object.getPrototypeOf(panel); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (!descriptor)
        continue;

      kind = descriptor.set ? AttributeKind.Parameter : typeof descriptor.value === "function" && /^on/i.test(name) ? AttributeKind.Event : AttributeKind.Property;
      break;
    }

    if (kind === AttributeKind.Property && /^on[a-z]/i.test(name) && !(name in panel))
      kind = AttributeKind.Event;
  }

  kinds.set(name, kind);
  return kind;
}

/**
 * Apply a node's attributes to its panel, skipping values unchanged since the last build. On component tags,
 * fields and accessors of the class are parameters (setting a changed one queues `onParametersSet` and a rebuild);
 * `children` becomes its {@link Panel.childContent}. `on*` attributes become event listeners; everything else goes
 * through `Panel.setProperty`.
 */
function applyAttributes(block: Block, panel: Panel, props: Readonly<Record<string, unknown>>, isComponent: boolean, owner: Panel, isRoot: boolean): void {
  const cache = (block.attributes ??= new Map());

  for (const name in props) {
    const value = props[name];

    if (name === "children") {
      if (isComponent && !isRoot) {
        // Child content is fresh markup every build, so it always applies (engine `SetRenderFragment`).
        if (value !== undefined || panel.childContent != null) {
          panel.childContent = value as Child;
          panel._renderFragmentChanged(owner);
        }
      }
      continue;
    }

    if (name === "key")
      continue;

    if (name === "ref") {
      applyRef(block, panel, value as Ref<Panel> | null | undefined);
      continue;
    }

    if (name === "class" || name === "className") {
      if (!cache.has("class") || cache.get("class") !== value) {
        cache.set("class", value);
        panel.setProperty("class", value);
      }
      continue;
    }

    if (name === "style") {
      if (!cache.has("style") || cache.get("style") !== value) {
        const previous = cache.get("style");
        cache.set("style", value);
        if (value != null && value !== false)
          panel.style.set(String(value));
        else
          removeMarkupStyle(panel, previous);
      }
      continue;
    }

    const kind = isComponent && !RESERVED.has(name) ? attributeKind(panel, name) : /^on[a-z]/i.test(name) && (typeof value === "function" || value == null) ? AttributeKind.Event : AttributeKind.Property;

    if (kind === AttributeKind.Event) {
      applyHandler(block, panel, name.toLowerCase(), value as Function | null | undefined);
      continue;
    }

    if (kind === AttributeKind.Parameter) {
      const target = panel as unknown as Record<string, unknown>;
      if (typeof value === "function") {
        // Handlers are fresh closures every build: always take the latest, but do not count it as a change.
        target[name] = value;
        continue;
      }

      if (cache.has(name) && sameValue(cache.get(name), value))
        continue;

      cache.set(name, value);
      target[name] = value;
      panel._parametersChanged();
      continue;
    }

    if (cache.has(name) && sameValue(cache.get(name), value))
      continue;

    cache.set(name, value);
    panel.setProperty(name.toLowerCase() === "tooltip" ? "tooltip" : name, value);
  }

  // A style attribute the markup no longer has comes off too. A reused element (a list view's sort bar built from
  // the grid that was there before) would otherwise keep the old element's inline width and height.
  if (cache.has("style") && !("style" in props)) {
    removeMarkupStyle(panel, cache.get("style"));
    cache.delete("style");
  }

  // An event attribute the markup no longer has comes off the panel, as Razor removes it. A reused element (an empty
  // "create" slot that becomes a filled card) would otherwise keep running the old handler. Map iteration in JS is
  // safe under deletion, so we avoid copying keys into a temporary array on every rebuild.
  if (block.handlers && block.handlers.size > 0) {
    for (const event of block.handlers.keys()) {
      if (!hasEventAttribute(props, event))
        applyHandler(block, panel, event, null);
    }
  }
}

/**
 * Remove the declarations a markup `style` attribute set on `panel`, when the markup stops setting one. Only those:
 * styles set from code on the same panel stay.
 */
function removeMarkupStyle(panel: Panel, previous: unknown): void {
  if (typeof previous === "string" && previous !== "")
    panel.style.remove(previous);
}

/** Whether `props` carries the event attribute `event` (lowercase), in either spelling (`onclick`, `onClick`). */
function hasEventAttribute(props: Readonly<Record<string, unknown>>, event: string): boolean {
  if (props[event] != null)
    return true;

  for (const name in props) {
    if (name.length === event.length && name.toLowerCase() === event && props[name] != null)
      return true;
  }

  return false;
}

/** Bind a `ref` the first time a block's panel exists (Razor sets `@ref` once per element). */
function applyRef(block: Block, panel: Panel, ref: Ref<Panel> | null | undefined): void {
  if (!ref) {
    clearRef(block);
    return;
  }

  if (block.ref === ref)
    return;

  const first = block.ref === null;
  block.ref = ref;
  if (typeof ref === "function") {
    if (first)
      ref(panel);
  } else {
    ref.current = panel;
  }
}

/** Point a panel's listener for `event` at the latest handler from markup. */
function applyHandler(block: Block, panel: Panel, event: string, handler: Function | null | undefined): void {
  const handlers = (block.handlers ??= new Map());
  const had = handlers.has(event);
  if (!handler) {
    if (had) {
      handlers.delete(event);
      panel._setTreeListener(event, null);
    }
    return;
  }

  handlers.set(event, handler);
  if (!had)
    panel._setTreeListener(event, (e: PanelEvent) => (handlers.get(event) as ((e: PanelEvent) => unknown) | undefined)?.(e));
}
