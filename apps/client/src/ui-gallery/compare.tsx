/** @jsxImportSource @radianengine/engine */
import { GameObject, Language, Log, PanelComponent, ScreenPanel, Vector2, register, type Child, type Panel, type Rect, type Scene } from "@radianengine/engine/client";
import { modules } from "virtual:vast-project";
import "./compare.scss";

/** A panel class taken from a module record: any parameters are accepted (they are checked by its own module). */
type PanelClassOf = new () => Panel & { [parameter: string]: unknown };

/** One implementation of the compared panels: the gallery's hand ports or the porting tool's generated modules. */
interface Implementation {
  /** The SettingSlider class. */
  slider: PanelClassOf;
  /** The NotificationHud class. */
  toasts: PanelClassOf;
  /** The ConfirmWindow class. */
  confirm: PanelClassOf;
  /** Push a toast that stays up while the comparison runs. */
  toast(message: string, kind: number, glyph: string): void;
  /** Open the confirm dialog (once its panel has built). */
  openConfirm(): void;
}

/** The comparison's phrases (dev page text), resolved through the same `#token` path as game text. */
const PHRASES: Readonly<Record<string, string>> = {
  "compare.hand": "Hand Port",
  "compare.generated": "Generated",
  "compare.slider": "Setting Slider",
  "compare.toasts": "Notification HUD",
  "compare.confirm": "Confirm Window",
  "compare.toast_info": "Docking request queued with Haven Trade Hub",
  "compare.toast_success": "Refined 120 Tholite into Ferrite Plate",
  "compare.toast_news": "A convoy was ambushed near CRU-3",
  "compare.confirm_title": "Abandon Contract",
  "compare.confirm_message": "The cargo stays in the hold, but the courier fee is forfeit.",
  "compare.confirm_button": "Abandon",
};

/** Toasts both implementations show: phrase, kind (info, success, warning, news) and glyph. */
const TOASTS: ReadonlyArray<[string, number, string]> = [
  ["compare.toast_info", 0, "info"],
  ["compare.toast_success", 1, "check_circle"],
  ["compare.toast_news", 3, "satellite_alt"],
];

/** The confirm dialog's text, once the phrases are loaded. */
const CONFIRM = {
  get title(): string {
    return Language.getPhrase("compare.confirm_title");
  },
  get message(): string {
    return Language.getPhrase("compare.confirm_message");
  },
  get confirm(): string {
    return Language.getPhrase("compare.confirm_button");
  },
};

/** How long the comparison's toasts stay up, seconds. */
const TOAST_SECONDS = 3600;

/** The hand ports in apps/client/src/ui-gallery/vast (their stylesheets come with them). */
async function handPorts(): Promise<Implementation> {
  const [slider, toasts, confirm] = await Promise.all([import("./vast/setting-slider.tsx"), import("./vast/notification-hud.tsx"), import("./vast/confirm-window.tsx")]);
  toasts.Notifications.durationSeconds = TOAST_SECONDS;
  return {
    slider: slider.SettingSlider as unknown as PanelClassOf,
    toasts: toasts.NotificationHud as unknown as PanelClassOf,
    confirm: confirm.ConfirmWindow as unknown as PanelClassOf,
    toast: (message, kind, glyph) => toasts.Notifications.push(message, kind, glyph),
    openConfirm: () => confirm.ConfirmWindow.show(CONFIRM.title, CONFIRM.message, CONFIRM.confirm, () => {}),
  };
}

/**
 * The generated modules, through the project's load-order barrels (the app never imports project paths). Their
 * stylesheets are the copies the tool made of Vast's own, imported by the generated modules.
 */
async function generated(): Promise<Implementation | null> {
  if (!modules.client || !modules.shared) {
    Log.warning("UI compare: the project has no generated modules (run the porting tool)");
    return null;
  }

  const [shared, client] = await Promise.all([modules.shared(), modules.client()]);
  stubDraggableWindow(client.DraggableWindow as { prototype: object });
  const notifications = shared.Notifications as { add(message: string, kind: number, glyph: string, durationSeconds: number): void };
  const confirm = client.ConfirmWindow as PanelClassOf & { open(title: string, message: string, confirmText: string, onConfirm: () => void): void };
  return {
    slider: client.SettingSlider as PanelClassOf,
    toasts: client.NotificationHud as PanelClassOf,
    confirm,
    toast: (message, kind, glyph) => notifications.add(message, kind, glyph, TOAST_SECONDS),
    openConfirm: () => confirm.open(CONFIRM.title, CONFIRM.message, CONFIRM.confirm, () => {}),
  };
}

/**
 * Gallery-only stand-ins for the window behaviour of `DraggableWindow` (ConfirmWindow's base, fully ported now): its
 * saved placement, raise-to-front, open sound and backdrop blur are skipped so the generated ConfirmWindow draws like
 * the gallery's hand port, which has none of them (the blur alone changes text antialiasing), and `onLayout` keeps
 * C#'s horizontal centring (`AutoCenterHorizontal`). The Razor markup under test is untouched.
 */
function stubDraggableWindow(type: { prototype: object }): void {
  const prototype = type.prototype as Record<string, unknown>;
  const base = Object.getPrototypeOf(type.prototype) as Record<string, (...args: unknown[]) => void>;
  prototype.onAfterTreeRender = function (this: Panel, firstTime: boolean): void {
    base.onAfterTreeRender.call(this, firstTime);
  };
  prototype.onLayout = function (this: { autoCenterHorizontal: boolean; _hasCustomPosition: boolean }, layoutRect: { value: Rect }): void {
    if (this.autoCenterHorizontal && !this._hasCustomPosition)
      layoutRect.value = layoutRect.value.translate(new Vector2(-layoutRect.value.width * 0.5, 0));
  };
  prototype.tick = function (this: Panel): void {
    base.tick.call(this);
  };
}

/** The comparison grid: one row per panel, the hand port on the left and the generated module on the right. */
@register("Gallery.UiCompare", { hidden: true })
class UiCompare extends PanelComponent {
  /** The left column's implementation, or null. */
  left: Implementation | null = null;

  /** The right column's implementation, or null. */
  right: Implementation | null = null;

  /** One implementation's panels for a case. */
  private cell(id: string, implementation: Implementation | null, side: string): Child {
    if (!implementation)
      return <div class={`uc-box uc-${id} uc-empty`} />;

    const { slider: Slider, toasts: Toasts, confirm: Confirm } = implementation;
    return (
      <div class={`uc-box uc-${id}`} id={`uc-${id}-${side}`}>
        {id === "slider" && (
          <>
            <Slider min={0} max={1} step={0.05} value={0.6} />
            <Slider min={0} max={10} step={0.5} value={2.5} />
          </>
        )}
        {id === "toasts" && <Toasts />}
        {id === "confirm" && <Confirm />}
      </div>
    );
  }

  /** Markup. */
  protected override render(): Child {
    const cases = ["slider", "toasts", "confirm"];
    return (
      <root class="ui-compare">
        <div class="uc-head">
          <label class="uc-col">#compare.hand</label>
          <label class="uc-col">#compare.generated</label>
        </div>
        {cases.map((id) => (
          <div class="uc-case">
            <label class="uc-name">{`#compare.${id}`}</label>
            <div class="uc-pair">
              {this.cell(id, this.left, "left")}
              {this.cell(id, this.right, "right")}
            </div>
          </div>
        ))}
      </root>
    );
  }
}

/** Frames to let builds, intros and layout settle. */
function frames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (n: number): void => {
      if (n <= 0)
        resolve();
      else
        requestAnimationFrame(() => step(n - 1));
    };

    step(count);
  });
}

/**
 * `?ui=generated`: the porting tool's generated Razor panels beside the gallery's hand ports, fed the same state.
 * `&side=hand` or `&side=generated` puts one implementation in the left column only, so two captures line up pixel
 * for pixel (tools/bench/ui/compare-generated.mjs diffs them). Sets `window.uiCompareReady` once everything has built.
 */
export async function buildUiCompare(scene: Scene, params: URLSearchParams): Promise<void> {
  Language.addPhrases("en", PHRASES);
  const side = params.get("side") ?? "both";
  const hand = side === "generated" ? null : await handPorts();
  const gen = side === "hand" ? null : await generated();

  const object = new GameObject(true, "UI Compare", scene);
  object.addComponent(ScreenPanel);
  const compare = object.addComponent(UiCompare);
  compare.left = side === "generated" ? gen : hand;
  compare.right = side === "both" ? gen : null;
  compare.stateHasChanged();

  for (const implementation of [hand, gen]) {
    for (const [message, kind, glyph] of TOASTS)
      implementation?.toast(Language.getPhrase(message), kind, glyph);
  }

  await frames(4);
  hand?.openConfirm();
  gen?.openConfirm();
  await document.fonts.ready;
  await frames(30);
  (window as unknown as { uiCompareReady: boolean }).uiCompareReady = true;
}
