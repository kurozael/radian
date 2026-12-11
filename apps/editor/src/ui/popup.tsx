import { computed, signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { EditorPortal } from "./dialog.tsx";

/** One entry in a context menu. */
export interface MenuItem {
  /** Text shown for the item. */
  label?: string;
  /** Material Symbols icon name. */
  icon?: string;
  /** Icon colour (any CSS colour). */
  iconColor?: string;
  /** Shortcut or note shown on the right. */
  hint?: string;
  /** Greyed out and not clickable. */
  disabled?: boolean;
  /** A toggle item: shows a check mark when true. */
  checked?: boolean;
  /** Draw a divider instead of an item. */
  separator?: boolean;
  /** Run when the item is clicked. */
  action?: () => void;
}

/** Where a popup opens and what it shows. */
interface PopupState {
  /** Left edge in client pixels. */
  x: number;
  /** Top edge in client pixels. */
  y: number;
  /** The popup's contents. */
  content: ComponentChildren;
  /** The element that opened the popup; clicks on it do not count as outside clicks, so it can toggle. */
  anchor: Element | null;
  /** Identifies who opened the popup (a menu bar title, a panel button), so they can show an open state. */
  key: string | null;
  /** Line the popup's right edge up with `x` instead of its left edge. */
  alignRight: boolean;
}

/** Options for {@link showPopup}. */
export interface PopupOptions {
  /** The element that opened the popup. */
  anchor?: Element | null;
  /** Identifies who opened the popup. */
  key?: string;
  /** Line the popup's right edge up with `x` instead of its left edge. */
  alignRight?: boolean;
}

/** The popup currently shown, if any. */
const popup = signal<PopupState | null>(null);

/** The key of the open popup, or null. */
export const popupKey = computed(() => popup.value?.key ?? null);

/** Show arbitrary popup content at a screen position (closes on outside click or Escape). */
export function showPopup(x: number, y: number, content: ComponentChildren, options: PopupOptions = {}): void {
  popup.value = { x, y, content, anchor: options.anchor ?? null, key: options.key ?? null, alignRight: options.alignRight ?? false };
}

/** Close the open popup. */
export function closePopup(): void {
  popup.value = null;
}

/** Open a context menu at the mouse position. */
export function showContextMenu(event: MouseEvent, items: MenuItem[]): void {
  event.preventDefault();
  event.stopPropagation();
  showPopup(event.clientX, event.clientY, <MenuList items={items} />);
}

/** Open a menu under an element, such as a menu bar title or a header button. */
export function showMenuAt(anchor: Element, items: MenuItem[], key?: string, align: "left" | "right" = "left"): void {
  const rect = anchor.getBoundingClientRect();
  showPopup(align === "left" ? rect.left : rect.right, rect.bottom + 2, <MenuList items={items} />, { anchor, key, alignRight: align === "right" });
}

/** The rows of a menu with keyboard navigation (ArrowUp/ArrowDown/Home/End/Enter). */
export function MenuList({ items }: { items: MenuItem[] }) {
  const anyChecks = items.some((item) => item.checked !== undefined);
  const [highlightIndex, setHighlightIndex] = useState<number>(-1);

  useEffect(() => {
    setHighlightIndex(-1);
  }, [items]);

  useEffect(() => {
    const actionableIndices = items
      .map((item, idx) => (!item.separator && !item.disabled ? idx : -1))
      .filter((idx) => idx >= 0);

    if (actionableIndices.length === 0)
      return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightIndex((prev) => {
          const pos = actionableIndices.indexOf(prev);
          return actionableIndices[pos < 0 ? 0 : (pos + 1) % actionableIndices.length];
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightIndex((prev) => {
          const pos = actionableIndices.indexOf(prev);
          return actionableIndices[pos < 0 ? actionableIndices.length - 1 : (pos - 1 + actionableIndices.length) % actionableIndices.length];
        });
      } else if (e.key === "Home") {
        e.preventDefault();
        setHighlightIndex(actionableIndices[0]);
      } else if (e.key === "End") {
        e.preventDefault();
        setHighlightIndex(actionableIndices[actionableIndices.length - 1]);
      } else if (e.key === "Enter" && highlightIndex >= 0) {
        const item = items[highlightIndex];
        if (item && !item.separator && !item.disabled) {
          e.preventDefault();
          closePopup();
          item.action?.();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [items, highlightIndex]);

  return (
    <div role="menu">
      {items.map((item, i) =>
        item.separator ? (
          <div key={i} class="menu-separator" role="separator" />
        ) : (
          <div
            key={i}
            role="menuitem"
            aria-disabled={item.disabled ? "true" : undefined}
            class={`menu-item${item.disabled ? " disabled" : ""}${highlightIndex === i && !item.disabled ? " highlight" : ""}`}
            onMouseEnter={() => setHighlightIndex(item.disabled ? -1 : i)}
            onMouseLeave={() => setHighlightIndex(-1)}
            onClick={() => {
              if (item.disabled)
                return;

              closePopup();
              item.action?.();
            }}
          >
            {anyChecks && <span class="icon check">{item.checked ? "check" : ""}</span>}
            <span class="icon" style={item.iconColor ? { color: item.iconColor } : undefined}>
              {item.icon ?? ""}
            </span>
            <span class="label">{item.label}</span>
            {item.hint && <span class="hint">{item.hint}</span>}
          </div>
        ),
      )}
    </div>
  );
}

/** Renders the active popup via {@link EditorPortal}; mount once at the app root. */
export function PopupHost() {
  const ref = useRef<HTMLDivElement>(null);
  const state = popup.value;

  useEffect(() => {
    if (!state)
      return;

    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || state.anchor?.contains(target))
        return;

      closePopup();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closePopup();
      }
    };
    const onResize = () => closePopup();

    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [state]);

  // Keep the popup on screen.
  useEffect(() => {
    const el = ref.current;
    if (!el || !state)
      return;

    el.style.left = `${state.alignRight ? state.x - el.offsetWidth : state.x}px`;
    el.style.top = `${state.y}px`;
    const rect = el.getBoundingClientRect();
    if (rect.right > window.innerWidth)
      el.style.left = `${Math.max(4, window.innerWidth - rect.width - 4)}px`;

    if (rect.bottom > window.innerHeight)
      el.style.top = `${Math.max(4, window.innerHeight - rect.height - 4)}px`;
  }, [state]);

  if (!state)
    return null;

  return (
    <EditorPortal>
      <div
        ref={ref}
        class="popup"
        style={{
          left: `${state.x}px`,
          top: `${state.y}px`,
          zIndex: "var(--z-popup, 9000)",
        }}
      >
        {state.content}
      </div>
    </EditorPortal>
  );
}
