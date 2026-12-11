// Client-only UI runtime: the engine's Panel system (Razor panels ported to TSX), on the DOM. See docs/ui-runtime.md.
import "./base.css";
import { UISystem } from "./ui-system.ts";
import { UiSound } from "./ui-sound.ts";

export { Panel, PanelLibrary, PanelCreator, PseudoClass, Box, StyleSheetCollection, hashCombine, renderFragment, type PanelType } from "./panel.ts";
export { PanelEvent, MousePanelEvent, DragEvent, ButtonEvent, MouseButtons, KeyboardModifiers } from "./events.ts";
export { InputFocus } from "./input-focus.ts";
export { PanelInputType } from "../input/input.ts";
export { Length, LengthUnit } from "./length.ts";
export {
  PanelStyle,
  PanelTransform,
  DisplayMode,
  PositionMode,
  FlexDirection,
  Align,
  Justify,
  OverflowMode,
  PointerEvents,
  Wrap,
  TextAlign,
  WhiteSpace,
  ObjectFit,
  type LengthValue,
  type ImageSource,
} from "./panel-style.ts";
export { UISystem, Mouse, Screen, type UiSoundPlayer } from "./ui-system.ts";
export { UiAssets } from "./ui-assets.ts";
export { UiSound } from "./ui-sound.ts";
export { RootPanel } from "./root-panel.ts";
export { ScreenPanel, GameRootPanel, ScaleStrategy } from "./screen-panel.ts";
export { PanelComponent } from "./panel-component.ts";
export { WorldPanel, WorldRootPanel, HAlignment, VAlignment, SCREEN_TO_WORLD_SCALE } from "./world-panel.ts";
export type { RootPanelComponent } from "./root-component.ts";
export { Label } from "./controls/label.ts";
export { IconPanel } from "./controls/icon-panel.ts";
export { Image } from "./controls/image.ts";
export { Button } from "./controls/button.ts";
export { TextEntry } from "./controls/text-entry.ts";
export { SvgPanel } from "./controls/svg-panel.ts";
export { Checkbox } from "./controls/checkbox.ts";
export { ScenePanel } from "./controls/scene-panel.ts";
export { SliderControl } from "./controls/slider-control.ts";
export { DropDown, type Option } from "./controls/drop-down.ts";
export { BasePopup } from "./controls/base-popup.ts";
export { Popup, PopupPositionMode, anchorPosition } from "./controls/popup.ts";
export { RenderTexture } from "./render-texture.ts";
export { sanitizeRichText } from "./controls/rich-text.ts";
export { translateSelector, translateDeclaration, translateValue, PSEUDO_CLASSES, registerFontLineHeight, fontLineHeight } from "./css/panel-css.ts";
export { Fragment, type PanelNode, type Child, type RenderFragment, type Ref, type FunctionComponent, type PanelEventHandler } from "./jsx-runtime.ts";

// UI sounds (sound-in / sound-out, Panel.playSound) play through Web Audio unless something else takes over.
if (UISystem.soundPlayer === null)
  UiSound.install();
