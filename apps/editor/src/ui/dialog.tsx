import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useRef } from "preact/hooks";

/**
 * Mount `children` into a top-level portal directly under `document.body` so modals and popups
 * never get trapped inside panel, toolbar, or viewport stacking contexts.
 */
export function EditorPortal({ children }: { children: ComponentChildren }) {
  if (typeof document === "undefined" || !document.body)
    return <>{children}</>;

  return createPortal(children, document.body);
}

/** Props for the reusable top-level {@link Modal} shell. */
export interface ModalProps {
  /** Dialog title shown in the header. */
  title: string;
  /** Optional subtitle shown beside or below the title. */
  subtitle?: string;
  /** Optional Material Symbols icon name shown in the header badge. */
  icon?: string;
  /** Accent or danger tint for the header icon badge. */
  tone?: "default" | "accent" | "danger";
  /** Extra class on the backdrop element. */
  backdropClass?: string;
  /** Extra class on the modal window element. */
  modalClass?: string;
  /** Optional z-index override (defaults to `var(--z-modal, 10000)`). */
  zIndex?: string | number;
  /** Whether clicking the backdrop closes the modal (defaults to true). */
  closeOnBackdrop?: boolean;
  /** Whether pressing Escape closes the modal (defaults to true). */
  closeOnEscape?: boolean;
  /** Called when the user requests to close the modal. */
  onClose: () => void;
  /** Optional elements rendered on the right side of the header before the close button. */
  headerActions?: ComponentChildren;
  /** Main body content. */
  children: ComponentChildren;
  /** Optional footer actions. */
  footer?: ComponentChildren;
}

/** Reusable themed modal window rendered through {@link EditorPortal} above the editor shell and Playmode. */
export function Modal({
  title,
  subtitle,
  icon,
  tone = "default",
  backdropClass,
  modalClass,
  zIndex = "var(--z-modal, 10000)",
  closeOnBackdrop = true,
  closeOnEscape = true,
  onClose,
  headerActions,
  children,
  footer,
}: ModalProps) {
  useEffect(() => {
    if (!closeOnEscape)
      return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closeOnEscape, onClose]);

  const badgeStyle =
    tone === "danger"
      ? {
          background: "var(--danger-soft, rgba(220, 72, 72, 0.16))",
          borderColor: "var(--danger-border, rgba(240, 102, 102, 0.45))",
          color: "var(--danger-text, #ff9494)",
        }
      : {
          background: "var(--accent-bg, rgba(229, 163, 64, 0.13))",
          borderColor: "var(--accent-border, rgba(229, 163, 64, 0.32))",
          color: "var(--accent-soft, #f3c170)",
        };

  return (
    <EditorPortal>
      <div
        class={`modal-backdrop${backdropClass ? ` ${backdropClass}` : ""}`}
        style={{ zIndex }}
        onMouseDown={(e) => closeOnBackdrop && e.target === e.currentTarget && onClose()}
      >
        <div
          class={`modal${modalClass ? ` ${modalClass}` : ""}`}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div class="modal-header">
            {icon && (
              <span
                style={{
                  display: "inline-grid",
                  placeItems: "center",
                  width: "24px",
                  height: "24px",
                  borderRadius: "6px",
                  border: "1px solid transparent",
                  flex: "none",
                  ...badgeStyle,
                }}
              >
                <span class="icon" style={{ fontSize: "15px" }}>
                  {icon}
                </span>
              </span>
            )}
            <span style={{ display: "flex", alignItems: "baseline", gap: "8px", minWidth: 0 }}>
              <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</span>
              {subtitle && (
                <span style={{ fontSize: "11px", fontWeight: 400, color: "var(--text-faint)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {subtitle}
                </span>
              )}
            </span>
            <span class="spacer" />
            {headerActions}
            <button class="icon-button" title="Close (Esc)" aria-label="Close" onClick={onClose}>
              <span class="icon">close</span>
            </button>
          </div>
          <div class="modal-body">{children}</div>
          {footer && <div class="modal-footer">{footer}</div>}
        </div>
      </div>
    </EditorPortal>
  );
}

/** What {@link askText} shows. */
export interface TextDialogOptions {
  /** Dialog title. */
  title: string;
  /** Explanation under the title. */
  message?: string;
  /** Material Symbols icon shown next to the title. */
  icon?: string;
  /** Starting value of the text box. */
  value?: string;
  /** Placeholder of the text box. */
  placeholder?: string;
  /** Label of the confirm button. */
  confirmLabel?: string;
}

/** What {@link askConfirm} shows. */
export interface ConfirmDialogOptions {
  /** Dialog title. */
  title: string;
  /** Explanation under the title. */
  message?: string;
  /** Material Symbols icon shown next to the title. */
  icon?: string;
  /** Label of the confirm button. */
  confirmLabel?: string;
  /** Style the confirm button as destructive. */
  danger?: boolean;
}

/** The open dialog. */
interface DialogState {
  /** Text prompt or yes/no question. */
  kind: "text" | "confirm";
  /** What to show. */
  options: TextDialogOptions & ConfirmDialogOptions;
  /** Settles the caller's promise: the text (or "" for a confirm), or null when cancelled. */
  resolve: (value: string | null) => void;
}

/** The dialog currently shown, if any. */
const dialog = signal<DialogState | null>(null);

/** Ask for a line of text in a themed modal (the editor's replacement for `prompt()`). Resolves null on cancel. */
export function askText(options: TextDialogOptions): Promise<string | null> {
  dialog.value?.resolve(null);
  return new Promise((resolve) => (dialog.value = { kind: "text", options, resolve }));
}

/** Ask a yes/no question in a themed modal (the editor's replacement for `confirm()`). */
export function askConfirm(options: ConfirmDialogOptions): Promise<boolean> {
  dialog.value?.resolve(null);
  return new Promise((resolve) => (dialog.value = { kind: "confirm", options, resolve: (value) => resolve(value !== null) }));
}

/** Dismiss any currently open prompt/confirm dialog as cancelled. */
export function cancelActiveDialog(): void {
  const current = dialog.value;
  if (!current)
    return;
  dialog.value = null;
  current.resolve(null);
}

/** Renders the open dialog; mount once at the app root. */
export function DialogHost() {
  const state = dialog.value;
  const input = useRef<HTMLInputElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!state)
      return;

    if (state.kind === "text") {
      input.current?.focus();
      input.current?.select();
    } else {
      confirmButton.current?.focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dialog.value = null;
        state.resolve(null);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [state]);

  if (!state)
    return null;

  const { options } = state;
  const finish = (value: string | null) => {
    dialog.value = null;
    state.resolve(value);
  };

  const submit = () => {
    if (state.kind === "confirm") {
      finish("");
      return;
    }

    const text = input.current?.value.trim() ?? "";
    if (text)
      finish(text);
  };

  const iconName = options.icon ?? (options.danger ? "warning" : state.kind === "text" ? "edit" : "help");
  const iconBadgeStyle = options.danger
    ? {
        background: "var(--danger-soft, rgba(220, 72, 72, 0.16))",
        borderColor: "var(--danger-border, rgba(240, 102, 102, 0.45))",
        color: "var(--danger-text, #ff9494)",
      }
    : {
        background: "var(--accent-bg, rgba(229, 163, 64, 0.13))",
        borderColor: "var(--accent-border, rgba(229, 163, 64, 0.32))",
        color: "var(--accent-soft, #f3c170)",
      };

  return (
    <EditorPortal>
      <div
        class="modal-backdrop dialog-backdrop"
        style={{ zIndex: "calc(var(--z-modal, 10000) + 100)" }}
        onMouseDown={(e) => e.target === e.currentTarget && finish(null)}
      >
        <div
          class="modal dialog"
          role="dialog"
          aria-modal="true"
          aria-label={options.title}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") finish(null);
            if (e.key === "Enter") submit();
          }}
        >
          <div class="dialog-title" style={{ paddingRight: "10px" }}>
            <span
              style={{
                display: "inline-grid",
                placeItems: "center",
                width: "26px",
                height: "26px",
                borderRadius: "7px",
                border: "1px solid transparent",
                flex: "none",
                ...iconBadgeStyle,
              }}
            >
              <span class="icon" style={{ fontSize: "16px", color: "inherit" }}>
                {iconName}
              </span>
            </span>
            <span style={{ flex: 1, minWidth: 0 }}>{options.title}</span>
            <button class="icon-button small" title="Close (Esc)" aria-label="Close" onClick={() => finish(null)}>
              <span class="icon">close</span>
            </button>
          </div>
          {options.message && (
            <div class="dialog-message" style={{ paddingLeft: "50px", paddingBottom: state.kind === "text" ? "6px" : "14px" }}>
              {options.message}
            </div>
          )}
          {state.kind === "text" && (
            <div class="dialog-body">
              <input ref={input} class="field" value={options.value ?? ""} placeholder={options.placeholder} />
            </div>
          )}
          <div class="modal-footer">
            <button class="btn ghost" onClick={() => finish(null)}>
              Cancel
            </button>
            <button ref={confirmButton} class={`btn ${options.danger ? "danger" : "primary"}`} onClick={submit}>
              {options.confirmLabel ?? "OK"}
            </button>
          </div>
        </div>
      </div>
    </EditorPortal>
  );
}
