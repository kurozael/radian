/** @jsxImportSource @radianengine/engine */
import { Panel, RealTime, hashCombine, type Child } from "@radianengine/engine/client";
import "./notification-hud.razor.scss";

/** Kinds of toast (port of Vast's `NotificationKind`). */
export enum NotificationKind {
  /** Neutral information. */
  Info,
  /** Something went right. */
  Success,
  /** Something needs attention. */
  Warning,
  /** Galaxy Net flavour. */
  News,
}

/** One live toast (port of `Notifications.Entry`). */
export interface NotificationEntry {
  /** Shown text. */
  readonly message: string;
  /** Kind, for colouring. */
  readonly kind: NotificationKind;
  /** Material icon name, or empty. */
  readonly glyph: string;
  /** RealTime when it expires. */
  readonly expiresAt: number;
}

/**
 * Gallery-only stand-in for Vast's static `Notifications` (Code/ui/Notifications.cs): the active toasts, pushed by
 * the gallery's buttons and pruned when they expire.
 */
export const Notifications = {
  /** How long a toast stays up, seconds (Vast's `DurationSeconds`). */
  durationSeconds: 6,

  /** Toasts on screen, oldest first. */
  active: [] as NotificationEntry[],

  /** Show a toast. */
  push(message: string, kind: NotificationKind, glyph: string): void {
    Notifications.active.push({ message, kind, glyph, expiresAt: RealTime.now + Notifications.durationSeconds });
    if (Notifications.active.length > 5)
      Notifications.active.shift();
  },

  /** Drop expired toasts. */
  prune(): void {
    const now = RealTime.now;
    while (Notifications.active.length > 0 && Notifications.active[0].expiresAt <= now)
      Notifications.active.shift();
  },
};

/** CSS class per kind. */
function kindClass(kind: NotificationKind): string {
  switch (kind) {
    case NotificationKind.Success: return "success";
    case NotificationKind.Warning: return "warning";
    case NotificationKind.News: return "news";
    default: return "info";
  }
}

/**
 * Hand port of Vast's `Code/ui/NotificationHud.razor` (gallery fixture): the toast stack under the top HUD row.
 * Exercises a foreach list, `#token` text in a span, `tick()` and a `buildHash` over the list.
 */
export class NotificationHud extends Panel {
  /** Element name (the Razor component's class name). */
  static readonly elementTag: string = "notificationhud";

  /** Markup. */
  override render(): Child {
    return (
      <root class="notification-hud">
        {Notifications.active.map((entry) => (
          <div class={`toast ${kindClass(entry.kind)}`}>
            {entry.glyph ? <label class="glyph">{entry.glyph}</label> : null}
            {entry.kind === NotificationKind.News && <span class="net-tag">#ui.news.galaxy_net</span>}
            <label class="message">{entry.message}</label>
          </div>
        ))}
      </root>
    );
  }

  /** Expire old toasts. */
  override tick(): void {
    super.tick();
    Notifications.prune();
  }

  /** Rebuild when the toast list changes. */
  protected override buildHash(): unknown {
    let hash: number = Notifications.active.length;
    for (const entry of Notifications.active)
      hash = hashCombine(hash, entry.message, entry.kind, entry.glyph);

    return hash;
  }
}
