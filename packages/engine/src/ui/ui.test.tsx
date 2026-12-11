// @vitest-environment happy-dom
/** @jsxImportSource @radianengine/engine */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Language } from "../core/language.ts";
import { Scene } from "../core/scene.ts";
import { register } from "../core/type-library.ts";
import { Vector2 } from "../math/vector2.ts";
import { ElementSize } from "../render/element-size.ts";
import {
  Button,
  DisplayMode,
  GameRootPanel,
  Label,
  Length,
  MousePanelEvent,
  Panel,
  PanelComponent,
  RootPanel,
  Screen,
  ScreenPanel,
  TextEntry,
  UISystem,
  hashCombine,
} from "./index.ts";
import { Input } from "../input/input.ts";
import type { Child } from "./jsx-runtime.ts";

/** A root mounted in the document, ticked by hand. */
let root: RootPanel;

beforeEach(() => {
  UISystem.autoTick = false;
  document.body.innerHTML = "";
  root = new RootPanel();
  root.mount(document.body);
});

afterEach(() => {
  root.delete(true);
});

/** Run `count` UI frames. */
function frames(count = 1): void {
  for (let i = 0; i < count; i++)
    UISystem.frame();
}

/** Dispatch a pointer event at a panel's element (the UI system listens on the window). */
function pointer(panel: Panel, type: "pointermove" | "pointerdown" | "pointerup", button = 0): void {
  panel.element.dispatchEvent(new PointerEvent(type, { bubbles: true, button, clientX: 5, clientY: 5 }));
}

describe("Panel tree, classes and style", () => {
  it("keeps children, DOM order and the empty state in sync", () => {
    const a = root.addChild(new Panel(null, "a"));
    const b = new Panel(root, "b");
    expect(root.children).toEqual([a, b]);
    expect([...root.element.children]).toEqual([a.element, b.element]);
    expect(root.element.classList.contains("sb-empty")).toBe(false);
    expect(a.element.classList.contains("sb-empty")).toBe(true);

    root.setChildIndex(b, 0);
    expect(root.children).toEqual([b, a]);
    expect(root.element.firstElementChild).toBe(b.element);

    a.parent = null;
    expect(root.children).toEqual([b]);
    expect(a.element.isConnected).toBe(false);
  });

  it("lowercases classes like the engine and keeps them out of the runtime's own", () => {
    const panel = new Panel(root, "Toast  Warning");
    expect(panel.hasClass("toast")).toBe(true);
    expect(panel.hasClass("WARNING")).toBe(true);
    expect(panel.element.classList.contains("toast")).toBe(true);
    expect(panel.classes).toBe("toast warning");

    panel.setClass("selected", true);
    panel.toggleClass("toast");
    expect(panel.classes).toBe("warning selected");
    expect(panel.element.classList.contains("sb-intro")).toBe(true);
  });

  it("writes inline styles from lengths, numbers and engine declarations", () => {
    const panel = new Panel(root);
    panel.style.left = 10;
    panel.style.width = Length.percent(50);
    panel.style.display = DisplayMode.None;
    panel.style.set("font-color: red; max-height: 64vh");
    // happy-dom drops `round()`, which pixel offsets are written with (screen pixel rounding, tested below).
    expect(panel.element.style.width).toBe("50%");
    expect(panel.element.style.display).toBe("none");
    expect(panel.element.style.color).toBe("red");
    expect(panel.element.style.getPropertyValue("max-height")).toContain("--sb-vh");
    expect(panel.style.left?.toString()).toBe("10px");

    panel.style.left = null;
    expect(panel.element.style.left).toBe("");
  });

  it("rounds typed pixel lengths up to whole screen pixels as the engine's Length.Scale does", () => {
    const panel = new Panel(root);
    const written = new Map<string, string>();
    const setProperty = panel.element.style.setProperty.bind(panel.element.style);
    panel.element.style.setProperty = (name: string, value: string | null, priority?: string) => {
      written.set(name, value ?? "");
      setProperty(name, value, priority);
    };
    panel.style.left = 10;
    panel.style.paddingTop = 12;
    panel.style.gap = 3;
    panel.style.fontSize = 12;
    panel.style.width = Length.percent(50);
    panel.style.set("margin-left: 4px");
    expect(written.get("left")).toBe("round(up, 10px, var(--sb-px, 1px))");
    expect(written.get("padding-top")).toBe("round(up, 12px, var(--sb-px, 1px))");
    expect(written.get("gap")).toBe("round(up, 3px, var(--sb-px, 1px))");
    expect(written.get("margin-left")).toBe("round(up, 4px, var(--sb-px, 1px))");
    expect(written.get("font-size")).toBe("12px");
    expect(written.get("width")).toBe("50%");
    expect(panel.style.left?.toString()).toBe("10px");
  });

  it("writes one screen pixel in layout pixels on screen roots, counting the device pixel ratio", () => {
    const screen = new GameRootPanel();
    const ratio = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 1.5, configurable: true });
    try {
      screen.manualScale = 0.5;
      screen.autoScale = false;
      screen._beforeTick();
      expect(screen.screenPixelScale).toBeCloseTo(0.75);
      expect(screen.element.style.getPropertyValue("--sb-px")).toBe(`${1 / 0.75}px`);
    }
    finally {
      Object.defineProperty(window, "devicePixelRatio", { value: ratio, configurable: true });
      screen.delete();
    }
  });

  it("ElementSize reads an element's client size again only after a resize, an observed resize or attaching", () => {
    const element = document.createElement("div");
    let reads = 0;
    let width = 800;
    Object.defineProperty(element, "clientWidth", { configurable: true, get: () => (reads++, width) });
    Object.defineProperty(element, "clientHeight", { configurable: true, get: () => 600 });
    const size = new ElementSize();
    try {
      expect(size.read(element).width).toBe(800);
      size.read(element);
      expect(reads).toBe(1);
      // Attached: read again, since a detached element measures nothing.
      document.body.append(element);
      size.read(element);
      expect(reads).toBe(2);
      width = 1024;
      expect(size.read(element).width).toBe(800);
      window.dispatchEvent(new Event("resize"));
      expect(size.read(element).width).toBe(1024);
      expect(size.read(element).height).toBe(600);
      expect(reads).toBe(3);
    }
    finally {
      size.dispose();
      element.remove();
    }
  });

  it("reads its host's size (a forced layout) only after a resize, and a window resize within the same frame", () => {
    const host = document.createElement("div");
    document.body.append(host);
    let reads = 0;
    let width = 1920;
    Object.defineProperty(host, "clientWidth", { configurable: true, get: () => (reads++, width) });
    Object.defineProperty(host, "clientHeight", { configurable: true, get: () => 1080 });
    const screen = new GameRootPanel();
    screen.mount(host);
    try {
      screen._beforeTick();
      screen._beforeTick();
      screen._beforeTick();
      expect(reads).toBe(1);
      expect(screen.scale).toBeCloseTo(1);
      expect(screen.element.style.width).toBe("1920px");

      // The window's resize event comes before the frame's callbacks: the next tick reads the new size.
      width = 1280;
      window.dispatchEvent(new Event("resize"));
      screen._beforeTick();
      expect(reads).toBe(2);
      expect(screen.element.style.width).toBe("1280px");
      screen._beforeTick();
      expect(reads).toBe(2);
    }
    finally {
      screen.delete();
      host.remove();
    }
  });

  it("writes base.css's engine layout flags with typed style setters", () => {
    const panel = new Panel(root);
    panel.style.width = 120;
    panel.style.left = Length.percent(50);
    panel.style.set("position: absolute; flex-direction: column; flex: 1");
    panel.style.flexBasis = 40;
    const css = panel.element.style;
    expect(css.getPropertyValue("--sb-wlen")).toBe("1");
    expect(css.getPropertyValue("--sb-wpct")).toBe("0");
    expect(css.getPropertyValue("--sb-l")).toBe("1");
    expect(css.getPropertyValue("--sb-abs")).toBe("1");
    expect(css.getPropertyValue("--sb-col")).toBe("1");
    expect(css.getPropertyValue("flex-basis")).toBe("var(--sb-fb, 40px)");
    expect(panel.style.flexBasis?.toString()).toBe("40px");

    panel.style.width = null;
    panel.style.left = null;
    expect(css.getPropertyValue("--sb-wlen")).toBe("");
    expect(css.getPropertyValue("--sb-l")).toBe("");
  });

  it("parses and prints lengths", () => {
    expect(Length.parse("12px")?.value).toBe(12);
    expect(Length.parse("50%")?.toCss()).toBe("50%");
    expect(Length.parse("auto")).toBe(Length.auto);
    expect(Length.parse("nonsense")).toBeNull();
    expect(Length.pixels(3).getPixels(100)).toBe(3);
    expect(Length.percent(25).getPixels(200)).toBe(50);
  });

  it("combines hashes without allocating arrays and stably", () => {
    expect(hashCombine(1, "a", true)).toBe(hashCombine(1, "a", true));
    expect(hashCombine(1, "a")).not.toBe(hashCombine(1, "b"));
    expect(hashCombine(1.25)).toBe(hashCombine(1.25));
    expect(hashCombine(1.25)).not.toBe(hashCombine(1.5));
    expect(hashCombine(-0)).toBe(hashCombine(0));
    expect(hashCombine(Number.NaN)).toBe(hashCombine(Number.NaN));
    expect(hashCombine(5_000_000_000)).not.toBe(hashCombine(5_000_000_001));
    const object = {};
    expect(hashCombine(object)).toBe(hashCombine(object));
    expect(hashCombine({})).not.toBe(hashCombine(object));
  });
});

/** A Razor-style panel used by the render tree tests. */
class Counter extends Panel {
  /** Items rendered as keyed rows. */
  items: string[] = [];
  /** Shown in the header. */
  title = "Title";
  /** Toggles a middle element. */
  showMiddle = true;
  /** Builds counted. */
  builds = 0;
  /** onAfterTreeRender calls, true for the first. */
  rendered: boolean[] = [];
  /** Hash input outside parameters. */
  external = 0;
  /** The header label, bound with ref. */
  header: Label | null = null;

  /** Markup. */
  override render(): Child {
    this.builds++;
    return (
      <root class="counter">
        <label class="header" ref={(p: Label | null) => (this.header = p)}>{this.title}</label>
        {this.showMiddle && <div class="middle">Middle {this.external}</div>}
        <div class="rows">
          {this.items.map((item) => <div key={item} class="row">{item}</div>)}
        </div>
        <span class="tail">tail</span>
      </root>
    );
  }

  /** Rebuild when `external` changes. */
  protected override buildHash(): unknown {
    return this.external;
  }

  /** Record tree renders. */
  protected override onAfterTreeRender(firstTime: boolean): void {
    this.rendered.push(firstTime);
  }
}

describe("render tree", () => {
  it("styles the panel itself from <root> and builds children as panels", () => {
    const counter = root.addChild(new Counter());
    frames();
    expect(counter.hasClass("counter")).toBe(true);
    expect(counter.elementName).toBe("counter");
    const header = counter.children[0];
    expect(header).toBeInstanceOf(Label);
    expect((header as Label).text).toBe("Title");
    expect(counter.header).toBe(header);

    const middle = counter.children[1];
    expect(middle.elementName).toBe("div");
    expect(middle.children[0]).toBeInstanceOf(Label);
    expect((middle.children[0] as Label).isGeneratedText).toBe(true);
    expect((middle.children[0] as Label).text).toBe("Middle 0");
    expect(counter.children[3].element.tagName.toLowerCase()).toBe("span");
    expect(counter.rendered).toEqual([true]);
  });

  it("places elements by markup index and leaves generated text where the engine's FlushContent appends it", () => {
    /** A sort header like Vast's: button text, then an arrow span; a plain div with text before and after an element. */
    class SortHeader extends Panel {
      /** Arrow text, empty on the first build. */
      arrow = "";
      /** Text shown before the middle span once set. */
      lead = "";

      /** Markup. */
      override render(): Child {
        return (
          <root>
            <button class="sort-key">Rarity<span class="sort-arrow">{this.arrow}</span></button>
            <div class="plain">Before<span class="mid">x</span>After</div>
            <div class="late">{this.lead}<span class="mid">y</span></div>
          </root>
        );
      }
    }

    const header = root.addChild(new SortHeader());
    frames();
    const names = (panel: Panel) => panel.children.map((c) => c.isGeneratedText ? `"${(c as Label).text}"` : c.element.className.split(" ").filter((name) => !name.startsWith("sb-")).join(" "));
    const [button, plain, late] = header.children;
    // Engine builds a Button's icon and text column first; the arrow takes markup index 1 and the text label stays last.
    expect(names(button)).toEqual(["label iconpanel icon", "sort-arrow", "button-right-column", "\"Rarity\""]);
    expect(names(plain)).toEqual(["\"Before\"", "mid", "\"After\""]);
    expect(names(late)).toEqual(["mid"]);

    header.lead = "Now";
    header.stateHasChanged();
    frames();
    // Text that first appears in a later build is appended, then the element moves to its index after it.
    expect(names(late)).toEqual(["\"Now\"", "mid"]);
  });

  it("rebuilds only when the hash changes, after stateHasChanged, or after a mouse event", () => {
    const counter = root.addChild(new Counter());
    frames(3);
    expect(counter.builds).toBe(1);

    counter.external = 5;
    frames();
    expect(counter.builds).toBe(2);
    expect((counter.children[1].children[0] as Label).text).toBe("Middle 5");
    frames(2);
    expect(counter.builds).toBe(2);

    counter.title = "Changed";
    frames();
    expect(counter.builds).toBe(2);
    counter.stateHasChanged();
    frames();
    expect(counter.builds).toBe(3);
    expect((counter.children[0] as Label).text).toBe("Changed");

    counter.children[0].createEvent(new MousePanelEvent("onclick", counter.children[0], "mouseleft"));
    frames(2);
    expect(counter.builds).toBe(4);
    expect(counter.rendered).toEqual([true, false, false, false]);
  });

  it("drops a click handler the markup no longer has when an element is reused", () => {
    const clicks: string[] = [];
    /** A slot that is an empty "create" tile until it is filled, like the character screen's cards. */
    class Slot extends Panel {
      filled = false;
      override render(): Child {
        return <root>{this.filled ? <div class="card" /> : <div class="empty" onclick={() => clicks.push("create")} />}</root>;
      }
    }
    const slot = root.addChild(new Slot());
    frames();
    const tile = slot.children[0];
    tile.createEvent(new MousePanelEvent("onclick", tile, "mouseleft"));
    frames();
    expect(clicks).toEqual(["create"]);

    slot.filled = true;
    slot.stateHasChanged();
    frames();
    const card = slot.children[0];
    expect(card.hasClass("card")).toBe(true);
    card.createEvent(new MousePanelEvent("onclick", card, "mouseleft"));
    frames();
    expect(clicks).toEqual(["create"]);
  });

  it("drops an inline style the markup no longer has when an element is reused, keeping styles set from code", () => {
    /** A container that is a sized grid or a list whose first child is an unstyled sort bar, like the cargo hold. */
    class Hold extends Panel {
      list = false;
      override render(): Child {
        return (
          <root>
            {this.list ? (
              <div class="list-view" style="width: 532px; height: 324px;">
                <div class="list-sort" />
                <div class="list-rows" />
              </div>
            ) : (
              <div class="grid-scroll">
                <div class="inventory-grid" style="width: 532px; height: 324px;" />
              </div>
            )}
          </root>
        );
      }
    }
    const hold = root.addChild(new Hold());
    frames();
    /** The inline style text of a panel's element (the test DOM keeps only the helper variables of a `round()` width or height). */
    const inline = (panel: Panel) => panel.element!.getAttribute("style") ?? "";
    const grid = hold.children[0].children[0];
    expect(inline(grid)).toMatch(/--sb-wlen/);
    grid.style.set("opacity", "0.5");

    hold.list = true;
    hold.stateHasChanged();
    frames();
    const sort = hold.children[0].children[0];
    expect(sort.hasClass("list-sort")).toBe(true);
    expect(inline(sort)).not.toMatch(/width|height|--sb-wlen|--sb-hlen/);
    expect(inline(sort)).toMatch(/opacity/);
    expect(inline(hold.children[0])).toMatch(/--sb-wlen/);
  });

  it("keeps panels across rebuilds: conditionals hold their slot, keyed rows move", () => {
    const counter = root.addChild(new Counter());
    counter.items = ["a", "b", "c"];
    frames();
    const rows = counter.children[2];
    const [a, b, c] = rows.children;
    const tail = counter.children[3];

    counter.items = ["c", "a", "b"];
    counter.showMiddle = false;
    counter.stateHasChanged();
    frames();
    expect(rows.children.filter((p) => !p.isDeleting)).toEqual([c, a, b]);
    expect(counter.children.filter((p) => !p.isDeleting)).toContain(tail);
    expect(counter.children.some((p) => p.hasClass("middle") && !p.isDeleting)).toBe(false);
  });

  it("deletes removed panels through :outro and clears refs", () => {
    const counter = root.addChild(new Counter());
    counter.items = ["a"];
    frames();
    const row = counter.children[2].children[0];

    counter.items = [];
    counter.stateHasChanged();
    frames();
    expect(row.hasOutro || !row.isValid).toBe(true);
    frames(2);
    expect(row.isValid).toBe(false);
    expect(row.element.isConnected).toBe(false);

    counter.delete(true);
    expect(counter.header).toBeNull();
  });

  it("ignores engine-internal z-index and --sb-* transitions and batches deferred deletions in one frame", () => {
    /** A stand-in for CSSTransition carrying transitionProperty and playState. */
    class FakeTransition {
      /** Running by default. */
      playState = "running";
      /** A transition of `transitionProperty`. */
      constructor(readonly transitionProperty: string) {}
    }

    vi.stubGlobal("CSSTransition", FakeTransition);
    try {
      const counter = root.addChild(new Counter());
      counter.items = ["a", "b", "c", "d", "e"];
      frames();
      const rows = counter.children[2];
      const oldRows = [...rows.children];
      expect(oldRows).toHaveLength(5);

      // Simulate Chromium starting a z-index transition on later siblings whenever an earlier sibling is removed,
      // plus an internal --sb-* layout flag transition.
      const order: string[] = [];
      let removals = 0;
      for (let i = 0; i < oldRows.length; i++) {
        const panel = oldRows[i];
        const origRemove = panel.element.remove.bind(panel.element);
        vi.spyOn(panel.element, "remove").mockImplementation(() => {
          removals++;
          order.push(`remove:${i}`);
          origRemove();
        });
        Object.defineProperty(panel.element, "getAnimations", {
          value: () => {
            order.push(`read:${i}`);
            return removals > 0 ? [new FakeTransition("z-index"), new FakeTransition("--sb-z")] : [new FakeTransition("--sb-wlen")];
          },
        });
      }

      counter.items = ["x", "y"];
      counter.stateHasChanged();
      frames();

      // All 5 old rows must be checked before any DOM removal and deleted on the very same frame.
      expect(oldRows.every((r) => !r.isValid && !r.element.isConnected)).toBe(true);
      expect(rows.children).toHaveLength(2);
      const lastRead = order.lastIndexOf("read:4");
      const firstRemove = order.indexOf("remove:0");
      expect(lastRead).toBeGreaterThanOrEqual(0);
      expect(firstRemove).toBeGreaterThan(lastRead);

      // A real author transition (e.g. opacity on :outro) still keeps a panel alive until it ends.
      const fading = rows.children[0];
      const opacity = new FakeTransition("opacity");
      Object.defineProperty(fading.element, "getAnimations", { value: () => [opacity] });
      fading.delete(false);
      frames();
      expect(fading.isValid).toBe(true);
      expect(fading.hasOutro).toBe(true);
      opacity.playState = "finished";
      frames();
      expect(fading.isValid).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("removes :intro after the first frame", () => {
    const panel = new Panel(root);
    expect(panel.hasIntro).toBe(true);
    frames(2);
    expect(panel.hasIntro).toBe(false);
    expect(panel.element.classList.contains("sb-intro")).toBe(false);
  });
});

/** A child component with parameters. */
class Child1 extends Panel {
  /** A parameter. */
  value = 0;
  /** A callback parameter. */
  onPick: ((value: number) => void) | null = null;
  /** onParametersSet calls. */
  sets = 0;
  /** Builds. */
  builds = 0;

  /** Count parameter sets. */
  protected override onParametersSet(): void {
    this.sets++;
  }

  /** Markup. */
  override render(): Child {
    this.builds++;
    return <root class="child"><label>{this.value}</label>{this.childContent as Child}</root>;
  }
}

/** A parent passing parameters to {@link Child1}. */
class Parent1 extends Panel {
  /** Passed down. */
  value = 1;
  /** The child, bound with ref. */
  child: Child1 | null = null;

  /** Markup. */
  override render(): Child {
    return (
      <root>
        <Child1 value={this.value} onPick={(v: number) => (this.value = v)} ref={(c: Child1 | null) => (this.child = c)}>
          <span class="inner">inside</span>
        </Child1>
      </root>
    );
  }
}

describe("parameters", () => {
  it("sets parameters, calls onParametersSet and rebuilds the child only when they change", () => {
    const parent = root.addChild(new Parent1());
    frames();
    const child = parent.child!;
    expect(child).toBeInstanceOf(Child1);
    expect(child.value).toBe(1);
    expect(child.sets).toBe(1);
    expect(child.builds).toBe(1);
    expect(child.children.some((p) => p.hasClass("inner"))).toBe(true);

    parent.stateHasChanged();
    frames();
    expect(child.sets).toBe(1);

    child.onPick?.(7);
    parent.stateHasChanged();
    frames();
    expect(child.value).toBe(7);
    expect(child.sets).toBe(2);
    expect((child.children[0] as Label).text).toBe("7");
  });
});

describe("events and input", () => {
  it("clicks on the pressed panel, bubbles to parents, and marks :hover and :active", () => {
    const clicked: string[] = [];
    const outer = new Panel(root, "outer");
    outer.style.set("pointer-events: all");
    outer.addEventListener("onclick", (e) => clicked.push(`outer:${e.target === inner}`));
    const inner = new Panel(outer, "inner");
    inner.addEventListener("onclick", () => clicked.push("inner"));
    frames();

    pointer(inner, "pointermove");
    frames();
    expect(inner.hasHovered && outer.hasHovered).toBe(true);
    expect(outer.element.classList.contains("sb-hover")).toBe(true);

    pointer(inner, "pointerdown");
    frames();
    expect(inner.hasActive).toBe(true);
    pointer(inner, "pointerup");
    frames();
    expect(inner.hasActive).toBe(false);
    expect(clicked).toEqual(["inner", "outer:true"]);
  });

  it("never hits a panel engine does not draw (opacity 0) or its children, until it draws again", () => {
    const below = new Panel(root, "below");
    below.style.set("pointer-events: all");
    const faded = new Panel(root, "faded");
    faded.style.set("opacity: 0");
    const card = new Panel(faded, "card");
    card.style.set("pointer-events: all");
    frames();
    const fromPoint = vi.spyOn(document, "elementFromPoint").mockImplementation(() => below.element);

    pointer(card, "pointermove");
    frames();
    expect(faded.element.classList.contains("sb-invisible")).toBe(true);
    expect(card.hasHovered).toBe(false);
    expect(below.hasHovered).toBe(true);

    faded.style.set("opacity: 1");
    frames();
    expect(faded.element.classList.contains("sb-invisible")).toBe(false);
    fromPoint.mockRestore();
  });

  it("does not click when released over another panel, and stops propagation", () => {
    const clicked: string[] = [];
    const a = new Panel(root, "a");
    const b = new Panel(root, "b");
    a.addEventListener("onclick", () => clicked.push("a"));
    root.addEventListener("onclick", () => clicked.push("root"));
    b.addEventListener("onclick", (e) => {
      clicked.push("b");
      e.stopPropagation();
    });
    frames();

    pointer(a, "pointerdown");
    pointer(b, "pointerup");
    frames();
    expect(clicked).toEqual([]);

    pointer(b, "pointerdown");
    pointer(b, "pointerup");
    frames();
    expect(clicked).toEqual(["b"]);
  });

  it("runs render tree handlers with the latest closure", () => {
    let last = "";
    class Clicky extends Panel {
      /** Captured by the handler. */
      label = "first";
      /** Markup. */
      override render(): Child {
        const label = this.label;
        return <root><button class="go" onclick={() => (last = label)}>Go</button></root>;
      }
    }

    const clicky = root.addChild(new Clicky());
    frames();
    const button = clicky.children[0];
    expect(button).toBeInstanceOf(Button);
    clicky.label = "second";
    clicky.stateHasChanged();
    frames();
    pointer(button, "pointerdown");
    pointer(button, "pointerup");
    frames();
    expect(last).toBe("second");
  });

  it("shows a tooltip in the root while hovering a panel that has one", () => {
    const panel = new Panel(root);
    panel.tooltip = "Hello";
    frames();
    pointer(panel, "pointermove");
    frames();
    const tooltip = UISystem.currentTooltip;
    expect(tooltip?.hasClass("tooltip")).toBe(true);
    expect(tooltip?.parent).toBe(root);
    expect((tooltip?.children[0] as Label).text).toBe("Hello");
  });
});

describe("controls", () => {
  it("label resolves #tokens and updates on language change", () => {
    Language.setPhrases("en", { "ui.hello": "Hello" });
    const label = new Label("#ui.hello");
    expect(label.text).toBe("Hello");
    expect(label.element.textContent).toBe("Hello");
    expect(label.hasClass("label")).toBe(true);
  });

  it("label text sits in one run a pixel wider than the label, as the engine lays text out at width + 1", () => {
    const label = root.addChild(new Label("Reaver Autocannon, Rocket Launcher"));
    label.text = "Reaver Autocannon";
    const runs = label.element.querySelectorAll(":scope > sb-text");
    expect(runs.length).toBe(1);
    expect(runs[0].textContent).toBe("Reaver Autocannon");
    label.isRich = true;
    label.text = "<b>Hi</b>";
    expect(label.element.querySelectorAll(":scope > sb-text").length).toBe(1);
    expect(runs[0].querySelector("b")?.textContent).toBe("Hi");
    // The width rule itself is checked in base-css.test.ts, which runs with Node's file access.
  });

  it("label text changes edit the run's text node in place, leaving the same DOM as a fresh write", () => {
    const label = root.addChild(new Label("120 m"));
    const run = label.element.querySelector(":scope > sb-text")!;
    const node = run.firstChild;
    label.text = "118 m";
    label.text = "4.2 km";
    expect(run.firstChild).toBe(node);
    expect(run.childNodes.length).toBe(1);
    expect(run.textContent).toBe("4.2 km");
    // Empty text leaves no node, as textContent does; the next text makes one again.
    label.text = "";
    expect(run.childNodes.length).toBe(0);
    label.text = "3 km";
    expect(run.childNodes.length).toBe(1);
    expect(run.textContent).toBe("3 km");
    // Rich text replaces the node; plain text after it is written whole.
    label.isRich = true;
    label.text = "<b>Hi</b>";
    label.isRich = false;
    label.text = "Plain";
    expect(run.childNodes.length).toBe(1);
    expect(run.textContent).toBe("Plain");
    expect(run.querySelector("b")).toBeNull();
  });

  it("text entry reports edits and submits on enter", () => {
    const entry = root.addChild(new TextEntry());
    const edits: string[] = [];
    const submits: unknown[] = [];
    entry.onTextEdited = (text) => edits.push(text);
    entry.addEventListener("onsubmit", (e) => submits.push(e.value));
    const input = entry.element.querySelector("input")!;
    input.value = "abc";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    frames();
    expect(edits).toEqual(["abc"]);
    expect(submits).toEqual(["abc"]);
    expect(entry.text).toBe("abc");
  });

  it("button text and icon parts are created when set", () => {
    const button = root.addChild(new Button("Undock", "rocket"));
    expect(button.hasClass("button")).toBe(true);
    expect(button.element.querySelector(".button-label")?.textContent).toBe("Undock");
    expect(button.element.querySelector(".iconpanel")?.textContent).toBe("rocket");
  });
});

describe("PanelComponent and ScreenPanel", () => {
  it("renders a component into its ScreenPanel's root", () => {
    @register("Test.HudReadout")
    class HudReadout extends PanelComponent {
      /** Shown value. */
      credits = 10;
      /** Markup. */
      protected override render(): Child {
        return <root class="readout"><label class="value">{this.credits}</label></root>;
      }
      /** Rebuild on credit changes. */
      protected override buildHash(): unknown {
        return this.credits;
      }
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    ScreenPanel.hostElement = host;
    const scene = new Scene({ activate: false, createSystems: false });
    const go = scene.createObject(true, "Hud");
    go.addComponent(ScreenPanel);
    const readout = go.addComponent(HudReadout);
    scene.tick(0.016);
    frames();

    const panel = readout.panel!;
    expect(panel.elementName).toBe("hudreadout");
    expect(panel.element.parentElement?.classList.contains("vast-ui-root")).toBe(true);
    expect(host.querySelector(".readout .value")?.textContent).toBe("10");

    readout.credits = 25;
    frames();
    expect(host.querySelector(".readout .value")?.textContent).toBe("25");

    readout.enabled = false;
    expect(readout.panel).toBeNull();
    expect(host.querySelector(".readout")).toBeNull();
    ScreenPanel.hostElement = null;
    scene.destroyImmediate();
  });
});

describe("scene, focus and drag scrolling", () => {
  /** Dispatch a pointer event at a panel's element at a screen point. */
  function pointerAt(panel: Panel, type: "pointermove" | "pointerdown" | "pointerup", x: number, y: number): void {
    panel.element.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));
  }

  /** A panel whose content overflows vertically by 400 pixels (happy-dom has no layout). */
  function overflowing(parent: Panel): Panel {
    const scroller = new Panel(parent, "scroller");
    scroller.style.set("overflow-y: scroll; pointer-events: all");
    Object.defineProperty(scroller.element, "scrollHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(scroller.element, "clientHeight", { configurable: true, get: () => 100 });
    let top = 0;
    Object.defineProperty(scroller.element, "scrollTop", { configurable: true, get: () => top, set: (v: number) => (top = Math.max(0, Math.min(400, v))) });
    return scroller;
  }

  it("panels belong to their owner's GameObject and scene, through their parents", () => {
    const scene = new Scene({ activate: false, createSystems: false });
    const go = scene.createObject(true, "Owner");
    const owned = new Panel(root);
    owned.gameObject = go;
    const child = new Panel(owned);
    const grandchild = new Panel(child);
    expect(grandchild.gameObject).toBe(go);
    expect(grandchild.scene).toBe(scene);
    expect(new Panel(root).scene).toBeNull();
    scene.destroyImmediate();
  });

  it("InputFocus sets focus on the nearest panel that accepts it and clears it", async () => {
    const { InputFocus } = await import("./index.ts");
    const field = new Panel(root, "field");
    field.acceptsFocus = true;
    const inner = new Panel(field, "inner");
    expect(InputFocus.set(inner)).toBe(true);
    expect(InputFocus.current).toBe(field);
    expect(field.hasFocus).toBe(true);
    expect(InputFocus.clear()).toBe(true);
    expect(InputFocus.current).toBeNull();
    expect(InputFocus.clear()).toBe(false);
    expect(InputFocus.set(new Panel(root))).toBe(false);
  });

  it("dragging an overflowing scroll panel scrolls it and turns the press into a mouseup without a click", () => {
    const scroller = overflowing(root);
    const item = new Panel(scroller, "item");
    const events: string[] = [];
    item.addEventListener("onmousedown", () => events.push("down"));
    item.addEventListener("onmouseup", () => events.push("up"));
    item.addEventListener("onclick", () => events.push("click"));
    frames();

    pointerAt(item, "pointermove", 5, 60);
    pointerAt(item, "pointerdown", 5, 60);
    frames();
    pointerAt(item, "pointermove", 5, 30);
    frames();
    expect(scroller.isDragScrolling).toBe(true);
    expect(scroller.element.scrollTop).toBe(30);
    pointerAt(item, "pointerup", 5, 30);
    frames();
    expect(events).toEqual(["down", "up"]);
    expect(scroller.isDragScrolling).toBe(false);
  });

  it("does not drag scroll with canDragScroll off or when the press was stopped", () => {
    const scroller = overflowing(root);
    scroller.canDragScroll = false;
    const item = new Panel(scroller, "item");
    let clicks = 0;
    item.addEventListener("onclick", () => clicks++);
    frames();

    pointerAt(item, "pointerdown", 5, 60);
    frames();
    pointerAt(item, "pointermove", 5, 59);
    pointerAt(item, "pointermove", 5, 30);
    frames();
    pointerAt(item, "pointerup", 5, 60);
    frames();
    expect(scroller.element.scrollTop).toBe(0);

    scroller.canDragScroll = true;
    item.addEventListener("onmousedown", (e) => e.stopPropagation());
    pointerAt(item, "pointerdown", 5, 60);
    frames();
    pointerAt(item, "pointermove", 5, 20);
    frames();
    pointerAt(item, "pointerup", 5, 60);
    frames();
    expect(scroller.element.scrollTop).toBe(0);
    expect(clicks).toBe(2);
  });
});

describe("screen positions", () => {
  it("converts screen points into panel space", () => {
    const panel = new Panel(root);
    vi.spyOn(panel.element, "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, right: 300, bottom: 150, width: 200, height: 100, x: 100, y: 50, toJSON: () => ({}) } as DOMRect);
    frames();
    expect(panel.screenPositionToPanelPosition(new Vector2(150, 75))).toEqual(new Vector2(50, 25));
    expect(panel.screenPositionToPanelDelta(new Vector2(200, 100))).toEqual(new Vector2(0.5, 0.5));
    expect(panel.box.rect.right).toBe(300);
  });
});

describe("slider and drop-down", () => {
  it("slider clamps its value and places the fill and thumb", async () => {
    const { SliderControl } = await import("./index.ts");
    const slider = root.addChild(new SliderControl());
    slider.min = 0;
    slider.max = 10;
    slider.value = 25;
    expect(slider.value).toBe(10);
    slider.value = 5;
    expect(slider.element.querySelector<HTMLElement>(".thumb")?.style.left).toBe("50%");
    expect(slider.element.querySelector<HTMLElement>(".track-active")?.style.width).toBe("50%");
  });

  it("drop-down selects by value and shows the option's title", async () => {
    const { DropDown } = await import("./index.ts");
    const dropDown = root.addChild(new DropDown());
    dropDown.options = [{ title: "Mule", value: 1 }, { title: "Navigator", value: 2 }];
    dropDown.value = 2;
    expect(dropDown.value).toBe(2);
    expect(dropDown.text).toBe("Navigator");
    expect(dropDown.hasClass("dropdown")).toBe(true);
  });
});

describe("onLayout", () => {
  it("moves the panel by how far onLayout moved its rect, in the panel's own pixels", async () => {
    const { Rect } = await import("../math/rect.ts");

    /** Centres itself horizontally on its left edge, like Vast's DraggableWindow.AutoCenterHorizontal. */
    class Centred extends Panel {
      /** Rects seen. */
      seen: number[] = [];
      /** Pull left by half the width. */
      override onLayout(layoutRect: { value: InstanceType<typeof Rect> }): void {
        this.seen.push(layoutRect.value.x);
        layoutRect.value = layoutRect.value.translate(new Vector2(-layoutRect.value.width / 2, 0));
      }
    }

    const panel = root.addChild(new Centred());
    let left = 400;
    vi.spyOn(panel.element, "getBoundingClientRect").mockImplementation(() => ({ left, top: 10, right: left + 200, bottom: 60, width: 200, height: 50, x: left, y: 10, toJSON: () => ({}) }) as DOMRect);
    frames();
    expect(panel.element.style.translate).toBe("-100px 0px");

    // The measured box now includes the translate; the rect handed to onLayout is still the laid out one.
    left = 300;
    frames();
    expect(panel.seen).toEqual([400, 400]);
    expect(panel.element.style.translate).toBe("-100px 0px");
  });

  it("lands the onLayout shift at once even under a transition, as the engine moves the layout rect itself", async () => {
    const { Rect } = await import("../math/rect.ts");

    /** A stand-in for the browser's CSSTransition, which happy-dom lacks. */
    class FakeTransition {
      /** Finish calls. */
      finished = 0;
      /** A transition of `transitionProperty`. */
      constructor(readonly transitionProperty: string) {}
      /** Jump to the end. */
      finish(): void {
        this.finished++;
      }
    }

    /** Clamps itself 50 pixels left, like ItemPopup's screen-edge clamp. */
    class Clamped extends Panel {
      /** Pull left by 50. */
      override onLayout(layoutRect: { value: InstanceType<typeof Rect> }): void {
        layoutRect.value = layoutRect.value.translate(new Vector2(-50, 0));
      }
    }

    vi.stubGlobal("CSSTransition", FakeTransition);
    try {
      const panel = root.addChild(new Clamped());
      const translate = new FakeTransition("translate");
      const opacity = new FakeTransition("opacity");
      vi.spyOn(panel.element, "getBoundingClientRect").mockReturnValue({ left: 400, top: 10, right: 600, bottom: 60, width: 200, height: 50, x: 400, y: 10, toJSON: () => ({}) } as DOMRect);
      Object.defineProperty(panel.element, "getAnimations", { value: () => [translate, opacity] });
      frames();
      expect(panel.element.style.translate).toBe("-50px 0px");
      // A `transition: all` (ItemPopup's) must not animate the shift; the panel's other transitions keep running.
      expect(translate.finished).toBe(1);
      expect(opacity.finished).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("measures the laid out box without the panel's own transform, floored like the engine's Box.Rect", async () => {
    const { Rect } = await import("../math/rect.ts");

    /** Records the rect onLayout is handed. */
    class Watched extends Panel {
      /** Rects seen. */
      seen: InstanceType<typeof Rect>[] = [];
      /** Record it. */
      override onLayout(layoutRect: { value: InstanceType<typeof Rect> }): void {
        this.seen.push(layoutRect.value);
      }
    }

    const panel = root.addChild(new Watched());
    // Laid out at (100.4, 50.2) 200 by 100, drawn at half size about its centre (an `:intro { transform: scale(...) }`).
    vi.spyOn(panel.element, "getBoundingClientRect").mockReturnValue({ left: 150.4, top: 75.2, right: 250.4, bottom: 125.2, width: 100, height: 50, x: 150.4, y: 75.2, toJSON: () => ({}) } as DOMRect);
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => element === panel.element
      ? ({ transform: "matrix(0.5, 0, 0, 0.5, 0, 0)", scale: "none", transformOrigin: "100px 50px", borderLeftWidth: "0px", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", paddingLeft: "0px", paddingTop: "0px", paddingRight: "0px", paddingBottom: "0px", marginLeft: "0px", marginTop: "0px", marginRight: "0px", marginBottom: "0px" } as CSSStyleDeclaration)
      : computed(element, pseudo));
    frames();
    const seen = panel.seen[0];
    expect([seen.x, seen.y, seen.width, seen.height].map((v) => Math.round(v * 1000) / 1000)).toEqual([100.4, 50.2, 200, 100]);
    const rect = panel.box.rect;
    expect([rect.x, rect.y, rect.width, rect.height]).toEqual([100, 50, 200, 100]);
  });

  it("only measures panels that override onLayout", () => {
    const plain = root.addChild(new Panel());
    const measure = vi.spyOn(plain.element, "getBoundingClientRect");
    frames();
    expect(measure).not.toHaveBeenCalled();
  });
});

describe("rich text", () => {
  it("keeps inline formatting and links, drops scripts, handlers and unsafe URLs", async () => {
    const { sanitizeRichText } = await import("./index.ts");
    const host = document.createElement("div");
    host.appendChild(sanitizeRichText(`<b class="Hot">Bold</b> <a href="https://example.com" onclick="x()">link</a> <a href="javascript:alert(1)">bad</a><script>alert(2)</script><blink>kept text</blink><font color="red">red</font>`));
    expect(host.querySelector("b")?.className).toBe("hot");
    const links = host.querySelectorAll("a");
    expect(links[0].getAttribute("href")).toBe("https://example.com");
    expect(links[0].getAttribute("target")).toBe("_blank");
    expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
    expect(links[0].hasAttribute("onclick")).toBe(false);
    expect(links[1].hasAttribute("href")).toBe(false);
    expect(links[1].hasAttribute("target")).toBe(false);
    expect(host.querySelector("script")).toBeNull();
    expect(host.textContent).not.toContain("alert(2)");
    expect(host.textContent).toContain("kept text");
    expect(host.querySelector("span")?.style.color).toBe("red");
  });

  it("prevents native navigation on custom rich links and never double-opens http(s) anchors", () => {
    const label = root.addChild(new Label(`<a href="https://example.com">Web</a> <a href="lore:haven">Lore</a>`));
    label.isRich = true;
    const [webAnchor, loreAnchor] = [...label.element.querySelectorAll("a")];
    expect(webAnchor.getAttribute("target")).toBe("_blank");
    expect(webAnchor.getAttribute("rel")).toBe("noopener noreferrer");
    expect(loreAnchor.hasAttribute("target")).toBe(false);

    // Custom scheme without onNodeClicked still prevents browser navigation.
    const loreClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    loreAnchor.dispatchEvent(loreClick);
    expect(loreClick.defaultPrevented).toBe(true);

    // When onNodeClicked is set, even http(s) anchors prevent native navigation so the handler owns the click.
    label.onNodeClicked = () => {};
    const intercepted = new MouseEvent("click", { bubbles: true, cancelable: true });
    webAnchor.dispatchEvent(intercepted);
    expect(intercepted.defaultPrevented).toBe(true);

    // Without onNodeClicked, plain http(s) anchors rely on native target="_blank" rel="noopener noreferrer" (no duplicate window.open).
    label.onNodeClicked = null;
    const origOpen = window.open;
    let openCalls = 0;
    window.open = (() => {
      openCalls++;
      return null;
    }) as typeof window.open;
    try {
      const nativeClick = new MouseEvent("click", { bubbles: true, cancelable: true });
      webAnchor.dispatchEvent(nativeClick);
      expect(nativeClick.defaultPrevented).toBe(false);
      const afterNativeClick = openCalls;
      webAnchor.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
      webAnchor.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
      UISystem.frame();
      expect(openCalls).toBe(afterNativeClick);
    } finally {
      window.open = origOpen;
    }
  });

  it("labels render markup only when rich", () => {
    const label = root.addChild(new Label("<b>Hi</b>"));
    expect(label.element.querySelector("b")).toBeNull();
    expect(label.element.textContent).toBe("<b>Hi</b>");
    label.isRich = true;
    expect(label.element.querySelector("b")?.textContent).toBe("Hi");
    expect(label.hasClass("sb-rich")).toBe(false);
    expect(label.element.classList.contains("sb-rich")).toBe(true);
  });
});

describe("popup placement", () => {
  it("anchors below, flips above when there is no room, and clamps into the bounds", async () => {
    const { anchorPosition, PopupPositionMode } = await import("./index.ts");
    const { Rect } = await import("../math/rect.ts");
    const bounds = new Rect(0, 0, 1000, 600);
    const size = new Vector2(200, 150);

    expect(anchorPosition(new Rect(100, 100, 50, 20), size, bounds, PopupPositionMode.BelowLeft, 4)).toEqual(new Vector2(100, 124));
    expect(anchorPosition(new Rect(100, 520, 50, 20), size, bounds, PopupPositionMode.BelowLeft, 4)).toEqual(new Vector2(100, 366));
    expect(anchorPosition(new Rect(100, 300, 50, 20), size, bounds, PopupPositionMode.AboveLeft, 4)).toEqual(new Vector2(100, 146));
    expect(anchorPosition(new Rect(900, 100, 50, 20), size, bounds, PopupPositionMode.BelowLeft, 4)).toEqual(new Vector2(800, 124));
    expect(anchorPosition(new Rect(850, 100, 50, 20), size, bounds, PopupPositionMode.RightTop, 4)).toEqual(new Vector2(646, 100));
  });
});

describe("hotload", () => {
  /** A panel class named `Gauge` whose behaviour depends on `version`, as a re-run module would define it. */
  function makeGauge(version: number) {
    return class Gauge extends Panel {
      /** State the user changed. */
      level = 0;
      /** Which code this instance runs. */
      describe(): string {
        return `v${version} at ${this.level}`;
      }
    };
  }

  it("moves live panels onto a class registered again under the same name, keeping state and DOM", async () => {
    const { PanelLibrary } = await import("./index.ts");
    const First = makeGauge(1);
    PanelLibrary.register(First, "test-gauge");
    const gauge = root.addChild(new First());
    gauge.level = 7;
    const element = gauge.element;

    /** The reloaded class adds a field. */
    const Second = class Gauge extends makeGauge(2) {
      /** Added by the edit. */
      added = "fresh";
    };
    PanelLibrary.register(Second, "test-gauge");
    UISystem.hotloaded();

    expect(gauge).toBeInstanceOf(Second);
    expect(gauge.describe()).toBe("v2 at 7");
    expect((gauge as InstanceType<typeof Second>).added).toBe("fresh");
    expect(gauge.element).toBe(element);
    expect(root.children).toContain(gauge);
  });

  it("render trees keep their panels when the class they render is reloaded", () => {
    let Inner = makeGauge(1);

    /** Renders whichever Inner is current. */
    class Outer extends Panel {
      /** Markup. */
      override render(): Child {
        const Type = Inner;
        return <root><Type class="inner" /></root>;
      }
    }

    const outer = root.addChild(new Outer());
    frames();
    const inner = outer.children[0] as InstanceType<typeof Inner>;
    inner.level = 3;
    expect(inner.describe()).toBe("v1 at 3");

    Inner = makeGauge(2);
    UISystem.hotloaded();
    frames();

    expect(outer.children[0]).toBe(inner);
    expect(inner).toBeInstanceOf(Inner);
    expect(inner.describe()).toBe("v2 at 3");
    expect(inner.hasClass("inner")).toBe(true);
  });

  it("an unrelated class with another name still replaces the panel", () => {
    let Type: typeof Panel = makeGauge(1);

    /** Renders whichever type is current. */
    class Outer extends Panel {
      /** Markup. */
      override render(): Child {
        const Current = Type;
        return <root><Current /></root>;
      }
    }

    const outer = root.addChild(new Outer());
    frames();
    const first = outer.children[0];
    Type = class Dial extends Panel {};
    UISystem.hotloaded();
    frames();
    expect(outer.children[0]).not.toBe(first);
    expect(outer.children[0]).toBeInstanceOf(Type);
  });
});

describe("preferScrollToBottom", () => {
  /** Mock scrollable metrics on a panel's element so scrollTop clamps like a real browser. */
  function makeScrollable(panel: Panel, initialScrollHeight: number, clientHeight: number) {
    let scrollHeight = initialScrollHeight;
    let scrollTop = 0;
    Object.defineProperty(panel.element, "clientHeight", { get: () => clientHeight, configurable: true });
    Object.defineProperty(panel.element, "scrollHeight", { get: () => scrollHeight, configurable: true });
    Object.defineProperty(panel.element, "scrollTop", {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), v));
      },
      configurable: true,
    });
    return {
      setScrollHeight: (h: number) => {
        scrollHeight = h;
        scrollTop = Math.min(scrollTop, Math.max(0, scrollHeight - clientHeight));
      },
      getScrollTop: () => scrollTop,
    };
  }

  it("pins to the bottom as content grows, unpins when the user scrolls up, and re-pins at the bottom", () => {
    const scroller = new Panel(root);
    const metrics = makeScrollable(scroller, 600, 200);
    scroller.preferScrollToBottom = true;

    // Enabling immediately snaps to the bottom (600 - 200 = 400).
    expect(metrics.getScrollTop()).toBe(400);

    // New messages arrive while pinned -> stays pinned to the new bottom.
    metrics.setScrollHeight(720);
    frames();
    expect(metrics.getScrollTop()).toBe(520);

    // User scrolls up to read older chat history.
    scroller.element.scrollTop = 260;
    frames();
    expect(metrics.getScrollTop()).toBe(260);

    // Periodic tree rebuilds re-assigning preferScrollToBottom = true and incoming messages must NOT yank them down.
    scroller.preferScrollToBottom = true;
    metrics.setScrollHeight(840);
    frames();
    expect(metrics.getScrollTop()).toBe(260);

    // Scrolling back down to the bottom re-pins auto-scroll for future messages.
    scroller.element.scrollTop = 640;
    frames();
    metrics.setScrollHeight(900);
    frames();
    expect(metrics.getScrollTop()).toBe(700);
  });

  it("stays pinned when content shrinks while at the bottom and jumps down on tryScrollToBottom", () => {
    const scroller = new Panel(root);
    const metrics = makeScrollable(scroller, 600, 200);
    scroller.preferScrollToBottom = true;
    frames();
    expect(metrics.getScrollTop()).toBe(400);

    // Window widens so content shrinks while still at the bottom -> remains pinned.
    metrics.setScrollHeight(480);
    frames();
    expect(metrics.getScrollTop()).toBe(280);
    metrics.setScrollHeight(540);
    frames();
    expect(metrics.getScrollTop()).toBe(340);

    // Scroll up, then explicitly jump back to bottom (e.g. switching channel or sending a message).
    scroller.element.scrollTop = 80;
    frames();
    expect(metrics.getScrollTop()).toBe(80);
    scroller.tryScrollToBottom();
    expect(metrics.getScrollTop()).toBe(340);
    metrics.setScrollHeight(600);
    frames();
    expect(metrics.getScrollTop()).toBe(400);
  });
});

describe("PanelStyle cache, wantsMouseInput invalidation and Screen metrics", () => {
  it("keeps layoutFlags coherent between setProperty() and write()", () => {
    const p = new Panel(root);
    p.style.set("left: 20px");
    expect(p.element.style.getPropertyValue("--sb-l")).toBe("1");

    // Typed setter clearing `left` removes `--sb-l` and must sync `written` so setProperty restores it.
    p.style.left = null;
    expect(p.element.style.getPropertyValue("--sb-l")).toBe("");

    p.style.set("left: 20px");
    expect(p.element.style.getPropertyValue("--sb-l")).toBe("1");
  });

  it("does not skip CSS shorthands after longhand overrides or leave stale longhand cache entries", () => {
    const p = new Panel(root);
    // Frame 1: shorthand + longhand override.
    p.style.set("border: 1px solid red; border-color: blue");
    expect(p.element.style.borderColor).toBe("blue");

    // Frame 2: longhand dropped, same shorthand re-applied -> must overwrite border-color back to red.
    p.style.set("border: 1px solid red");
    expect(p.element.style.borderColor).toBe("red");

    // Frame 3: longhand re-applied with same value -> must not be skipped by stale cached "blue".
    p.style.set("border: 1px solid red; border-color: blue");
    expect(p.element.style.borderColor).toBe("blue");

    // Margin shorthand vs typed marginLeft longhand (verify shorthand is re-applied and not skipped by written cache).
    p.style.set("margin: 10%");
    p.style.marginLeft = Length.pixels(0);
    expect(p.element.style.marginLeft).toBe("0px");
    const setPropSpy = vi.spyOn(p.element.style, "setProperty");
    p.style.set("margin: 10%");
    expect(setPropSpy).toHaveBeenCalledWith("margin", "10%", "");
    expect(p.element.style.marginLeft).toBe("10%");
    setPropSpy.mockRestore();
  });

  it("keeps PanelStyle.written coherent for backgroundTint, transformOrigin and ScreenPanel display", () => {
    const p = new Panel(root);
    p.style.backgroundColor = "red";
    expect(p.element.style.backgroundColor).toBe("red");
    p.style.backgroundTint = "blue";
    expect(p.element.style.backgroundColor).toBe("blue");
    // Re-applying original backgroundColor must not be skipped by a stale cache entry.
    p.style.backgroundColor = "red";
    expect(p.element.style.backgroundColor).toBe("red");

    p.style.set("transform-origin: 0% 0%");
    expect(p.element.style.transformOrigin).toBe("0% 0%");
    p.style.transformOriginX = Length.percent(100);
    expect(p.element.style.transformOrigin).toBe("100% 50%");
    p.style.set("transform-origin: 0% 0%");
    expect(p.element.style.transformOrigin).toBe("0% 0%");

    // ScreenPanel.onDisabled / onEnabled invalidate root.style display cache and wantsMouseInput.
    const scene = new Scene({ activate: false, createSystems: false });
    try {
      const go = scene.createObject(true, "HUD");
      const sp = go.addComponent(ScreenPanel);
      scene.tick(0.016);
      const spRoot = sp.getPanel()!;
      spRoot.style.display = DisplayMode.Flex;
      expect(spRoot.element.style.display).toBe("flex");

      sp.enabled = false;
      scene.tick(0.016);
      expect(spRoot.element.style.display).toBe("none");

      // Re-writing Flex after ScreenPanel directly hid the root must take effect.
      spRoot.style.display = DisplayMode.Flex;
      expect(spRoot.element.style.display).toBe("flex");
    } finally {
      scene.destroyImmediate();
    }
  });

  it("invalidates cached UISystem.wantsMouseInput on ScreenPanel toggle, Panel.id and TextEntry", () => {
    const prevVis = Input.mouseVisibility;
    Input.mouseVisibility = 0;
    const scene = new Scene({ activate: false, createSystems: false });
    try {
      const go = scene.createObject(true, "InteractiveLayer");
      const sp = go.addComponent(ScreenPanel);
      scene.tick(0.016);
      const spRoot = sp.getPanel()!;
      const btn = new Panel(spRoot);
      btn.element.style.pointerEvents = "all";
      UISystem.markMouseInputDirty();

      // Establish cached wantsMouseInput = true after initial :intro settles.
      const rootSpy = vi.spyOn(root, "wantsMouseInput").mockReturnValue(false);
      frames(2);
      const spy = vi.spyOn(spRoot, "wantsMouseInput").mockReturnValue(true);
      UISystem.markMouseInputDirty();
      frames();
      expect(spy).toHaveBeenCalledTimes(1);

      // Steady frame hits cache without re-walking.
      frames();
      expect(spy).toHaveBeenCalledTimes(1);

      // Disabling ScreenPanel invalidates cache.
      sp.enabled = false;
      scene.tick(0.016);
      frames();
      expect(spy).toHaveBeenCalledTimes(2);

      // Enabling ScreenPanel invalidates cache.
      sp.enabled = true;
      scene.tick(0.016);
      frames();
      expect(spy).toHaveBeenCalledTimes(3);

      // Changing Panel.id invalidates cache (no-op same id does not).
      btn.id = "menu-button";
      frames();
      expect(spy).toHaveBeenCalledTimes(4);
      btn.id = "menu-button";
      frames();
      expect(spy).toHaveBeenCalledTimes(4);

      // Changing TextEntry placeholder visibility invalidates cache.
      const entry = new TextEntry();
      entry.placeholder = "Search";
      spRoot.addChild(entry);
      frames(2);
      const callsBeforeText = spy.mock.calls.length;
      entry.text = "hello";
      frames();
      expect(spy.mock.calls.length).toBeGreaterThan(callsBeforeText);

      rootSpy.mockRestore();
      spy.mockRestore();
    } finally {
      scene.destroyImmediate();
      Input.mouseVisibility = prevVis;
    }
  });

  it("refreshes Screen metrics on fullscreenchange and Screen.refresh() including matchMedia", () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    const origMatchMedia = window.matchMedia;
    try {
      Object.defineProperty(window, "innerWidth", { value: 1920, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: 1080, configurable: true });
      window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
      Screen.refresh();
      expect(Screen.width).toBe(1920);
      expect(Screen.height).toBe(1080);
      expect(Screen.isMobile).toBe(false);
      expect(Screen.isTouch).toBe(false);

      // Mutate viewport and dispatch fullscreenchange without resize.
      Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
      window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
      document.dispatchEvent(new Event("fullscreenchange"));
      expect(Screen.width).toBe(390);
      expect(Screen.height).toBe(844);
      expect(Screen.isMobile).toBe(true);
      expect(Screen.isPortrait).toBe(true);
      expect(Screen.isTouch).toBe(true);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: origWidth, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: origHeight, configurable: true });
      window.matchMedia = origMatchMedia;
      Screen.refresh();
    }
  });
});
