import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  Component,
  GameObject,
  MissingComponent,
  Rotation,
  TypeLibrary,
  Vector3,
  effectiveOptions,
  readValue,
  writeValue,
  type PropertyInfo,
  type PropertyOptions,
} from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import { closePopup, showContextMenu, showMenuAt, showPopup, type MenuItem } from "./popup.tsx";
import {
  TagSetEditor,
  ValueEditor,
  VectorInput,
  humanize,
  isBlockEditor,
  startNumberScrub,
  type Binding,
} from "./PropertyEditors.tsx";
import { categoryColor, componentIcon, IconColors, objectIcon } from "./icons.ts";
import { revealAsset } from "./actions.tsx";
import { frameSelection } from "./Viewport.tsx";

/** Collapsed component sections, by component type name. */
const collapsedTypes = signal(new Set<string>());

/** Copied local transform for Copy / Paste Transform actions. */
const copiedTransform = signal<{ position: Vector3; rotation: Rotation; scale: Vector3 } | null>(null);

/** Editor-only metadata keys that carry no runtime meaning when empty. */
const IGNORED_EMPTY_EXTRA_KEYS = new Set([
  "Visualizer",
  "Editor",
  "EditorMetadata",
  "Handles",
  "Gizmo",
  "__version",
]);

function isEmptyExtraValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "")
    return true;
  if (Array.isArray(value))
    return value.length === 0;
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null)
      return Object.keys(value as Record<string, unknown>).length === 0;
  }
  return false;
}

/** Return extra serialized fields worth displaying, omitting empty editor-only metadata. */
export function filterExtraFields(extraJson: Record<string, unknown> | null | undefined): Array<[string, unknown]> {
  if (!extraJson)
    return [];
  return Object.entries(extraJson).filter(([key, value]) => !(IGNORED_EMPTY_EXTRA_KEYS.has(key) && isEmptyExtraValue(value)));
}

function formatExtraValue(value: unknown): string {
  if (value === null)
    return "null";
  if (value === undefined)
    return "undefined";
  if (typeof value === "string")
    return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Subtle collapsed disclosure for remaining unrecognized serialized fields. */
function AdditionalDataSection({ entries }: { entries: Array<[string, unknown]> }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyJson = (e: MouseEvent) => {
    e.stopPropagation();
    const payload = JSON.stringify(Object.fromEntries(entries), null, 2);
    void navigator.clipboard?.writeText?.(payload);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div class={`extra-fields${open ? " open" : ""}`}>
      <div class="extra-fields-head">
        <button
          type="button"
          class="extra-fields-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <span class="icon">{open ? "expand_more" : "chevron_right"}</span>
          <span>Additional Data ({entries.length})</span>
        </button>
        {open && (
          <button type="button" class="extra-copy-btn" title="Copy Additional Data as JSON" onClick={copyJson}>
            <span class="icon">{copied ? "check" : "content_copy"}</span>
            <span>{copied ? "Copied" : "Copy JSON"}</span>
          </button>
        )}
      </div>
      {open && (
        <div class="extra-data-list">
          {entries.map(([key, val]) => {
            const formatted = formatExtraValue(val);
            return (
              <div class="extra-data-row" key={key}>
                <span class="extra-data-key" title={key}>
                  {humanize(key)}
                </span>
                <span class="extra-data-val" title={formatted}>
                  {formatted}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Cached default instances per component class for modified-state detection and per-property reset. */
const defaultTemplates = new WeakMap<Function, Record<string, unknown> | null>();

function getDefaultTemplate(ctor: Function): Record<string, unknown> | null {
  if (defaultTemplates.has(ctor))
    return defaultTemplates.get(ctor) ?? null;

  let template: Record<string, unknown> | null = null;
  try {
    const info = TypeLibrary.get(ctor);
    if (!info?.isAbstract)
      template = new (ctor as new () => Record<string, unknown>)();
  } catch {
    template = null;
  }

  defaultTemplates.set(ctor, template);
  return template;
}

/** Stable JSON comparison key for detecting whether a property differs from its class default. */
function comparableKey(value: unknown, options: PropertyOptions): string | null {
  if (options.kind === "gameobject" || options.kind === "component")
    return null;

  try {
    return JSON.stringify(writeValue(value, options, null)) ?? "undefined";
  } catch {
    return null;
  }
}

/** A binding that edits `target[name]` through the active document's undo system. */
function memberBinding(target: object, name: string, label: string, afterSet?: () => void): Binding {
  const record = target as Record<string, unknown>;
  return {
    get: () => record[name],
    set: (value, continuous = false) => {
      const doc = editor.active.value;
      if (!doc)
        return;

      const apply = () => {
        record[name] = value;
        afterSet?.();
      };

      if (continuous)
        doc.updateContinuous(apply);
      else
        doc.edit(`Change ${label}`, apply);
    },
    begin: () => editor.active.value?.beginContinuous(`Change ${label}`),
    end: () => editor.active.value?.endContinuous(),
  };
}

/** Collapse or expand every section of one component type. */
function toggleType(typeName: string): void {
  const next = new Set(collapsedTypes.value);
  if (next.has(typeName))
    next.delete(typeName);
  else
    next.add(typeName);

  collapsedTypes.value = next;
}

/** Text field that preserves local typing across play-mode revision ticks until committed or cancelled. */
function BufferedTextInput({
  className,
  value,
  placeholder,
  onCommit,
}: {
  className: string;
  value: string;
  placeholder?: string;
  onCommit: (next: string) => void;
}) {
  const [text, setText] = useState(value);
  const focused = useRef(false);
  const cancelled = useRef(false);

  useEffect(() => {
    if (!focused.current)
      setText(value);
  }, [value]);

  return (
    <input
      class={className}
      value={text}
      placeholder={placeholder}
      onFocus={() => {
        focused.current = true;
        cancelled.current = false;
      }}
      onInput={(e) => setText((e.currentTarget as HTMLInputElement).value)}
      onBlur={(e) => {
        focused.current = false;
        if (cancelled.current) {
          cancelled.current = false;
          setText(value);
          return;
        }
        const next = (e.currentTarget as HTMLInputElement).value;
        if (next !== value)
          onCommit(next);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
        if (e.key === "Escape") {
          cancelled.current = true;
          setText(value);
          (e.currentTarget as HTMLInputElement).blur();
        }
      }}
    />
  );
}

/** One property: label on the left (scrubbable for numeric fields), its editor on the right or stacked below. */
function PropertyRow({ component, prop }: { component: Component; prop: PropertyInfo }) {
  const value = (component as unknown as Record<string, unknown>)[prop.name];
  const options = effectiveOptions(prop.options, value);
  const label = prop.options.title ?? humanize(prop.name);
  const binding = memberBinding(component, prop.name, label, () => component._validate());
  const scrubbable = !options.readOnly && (options.kind === "number" || options.kind === "int");
  const stacked = isBlockEditor(options, value);

  // Detect whether the property has been modified from its component class default.
  const template = component instanceof MissingComponent ? null : getDefaultTemplate(component.constructor);
  let modified = false;
  let resetProperty: (() => void) | null = null;
  if (template && !options.readOnly) {
    const defaultValue = template[prop.name];
    const currentKey = comparableKey(value, options);
    const defaultKey = comparableKey(defaultValue, options);
    if (currentKey !== null && defaultKey !== null && currentKey !== defaultKey) {
      modified = true;
      resetProperty = () => {
        const serialized = writeValue(defaultValue, options, null);
        if (serialized === null || serialized === undefined) {
          binding.set(defaultValue);
          return;
        }
        let restored: unknown = defaultValue;
        readValue(JSON.parse(JSON.stringify(serialized)), options, defaultValue, null, (v) => {
          restored = v;
        });
        binding.set(restored);
      };
    }
  }

  const onLabelPointerDown = scrubbable
    ? (e: PointerEvent) =>
        startNumberScrub(e, {
          value: Number(value),
          binding,
          int: options.kind === "int",
          step: options.range?.step,
          min: options.range?.min,
          max: options.range?.max,
          onChange: (next, continuous) => binding.set(next, continuous),
        })
    : undefined;

  return (
    <div
      class={`prop${stacked ? " prop-stacked" : ""}${modified ? " prop-modified" : ""}`}
      title={prop.options.description ?? prop.serializedName}
    >
      <div class={`prop-label prop-label-row${scrubbable ? " scrub" : ""}`} onPointerDown={onLabelPointerDown}>
        <span class="prop-label-text">{label}</span>
        {resetProperty && (
          <button
            type="button"
            class="prop-reset-btn"
            title={`Reset ${label} to default`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              resetProperty?.();
            }}
          >
            <span class="icon">restart_alt</span>
          </button>
        )}
      </div>
      <div class="prop-value">
        <ValueEditor options={options} value={value} binding={binding} />
      </div>
    </div>
  );
}

/** The component overflow and right-click menu. */
function componentMenu(component: Component): MenuItem[] {
  return [
    { label: "Reset", icon: "restart_alt", action: () => editor.resetComponent(component) },
    { separator: true },
    { label: "Copy Component", icon: "content_copy", action: () => editor.copyComponent(component) },
    { label: "Paste As New", icon: "content_paste", action: () => editor.pasteComponent(component.gameObject) },
    { separator: true },
    { label: "Remove Component", icon: "delete", action: () => editor.removeComponent(component) },
  ];
}

/** A collapsible component: header with icon, enabled toggle and menu, then its properties by group. */
function ComponentSection({ component }: { component: Component }) {
  const info = TypeLibrary.get(component.constructor);
  const missing = component instanceof MissingComponent;
  const typeName = missing ? component.typeName : info?.name ?? component.constructor.name;
  const title = missing ? (typeName.split(".").pop() ?? typeName) : info?.options.title ?? humanize(info?.className ?? component.constructor.name);
  const isCollapsed = collapsedTypes.value.has(typeName);
  const props = TypeLibrary.getProperties(component.constructor).filter((p) => !p.options.hide);
  const buttons = missing ? [] : TypeLibrary.getButtons(component.constructor);
  const extraEntries = filterExtraFields(component.extraJson);
  const [showData, setShowData] = useState(false);
  const icon = componentIcon(component);

  const groups = new Map<string, PropertyInfo[]>();
  for (const prop of props) {
    const group = prop.options.group ?? "";
    let list = groups.get(group);
    if (!list) {
      list = [];
      groups.set(group, list);
    }
    list.push(prop);
  }

  const runButton = (name: string, label: string) => {
    const fn = (component as unknown as Record<string, unknown>)[name];
    if (typeof fn !== "function")
      return;
    const doc = editor.active.value;
    if (doc)
      doc.edit(label, () => {
        (fn as () => void).call(component);
        component._validate();
      });
    else
      (fn as () => void).call(component);
  };

  return (
    <div class={`inspector-section${missing ? " missing" : ""}${isCollapsed ? " collapsed" : ""}${!component.enabled ? " disabled-comp" : ""}`}>
      <div
        class="section-header"
        onClick={() => toggleType(typeName)}
        onContextMenu={(e) => showContextMenu(e, componentMenu(component))}
        title={typeName}
      >
        <span class="icon chevron">{isCollapsed ? "chevron_right" : "expand_more"}</span>
        <span class="icon type-icon" style={{ color: icon.color }}>
          {icon.icon}
        </span>
        <span class="section-title">{title}</span>
        <span class="spacer" />
        <label class="toggle mini" title={component.enabled ? "Disable Component" : "Enable Component"} onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            checked={component.enabled}
            onChange={(e) => memberBinding(component, "enabled", `${title} Enabled`).set((e.currentTarget as HTMLInputElement).checked)}
          />
          <span class="track" />
        </label>
        <button
          class="icon-button small"
          title="Component Menu"
          onClick={(e) => {
            e.stopPropagation();
            showMenuAt(e.currentTarget, componentMenu(component), `component:${component.id}`, "right");
          }}
        >
          <span class="icon">more_vert</span>
        </button>
      </div>
      {!isCollapsed && (
        <div class="section-body">
          {missing && (
            <>
              <div class="section-note">
                <span class="icon">warning</span>
                Unknown component type. Its saved data is preserved.
              </div>
              <div class="prop-group-title clickable" onClick={() => setShowData(!showData)}>
                <span class="icon">{showData ? "expand_more" : "chevron_right"}</span>
                Saved Data
              </div>
              {showData && <div class="raw-json">{JSON.stringify(component.json, null, 2)}</div>}
            </>
          )}
          {[...groups.entries()].map(([group, list]) => (
            <div key={group}>
              {group && <div class="prop-group-title">{group}</div>}
              {list.map((prop) => (
                <PropertyRow key={prop.name} component={component} prop={prop} />
              ))}
            </div>
          ))}
          {buttons.length > 0 && (
            <div class="inspector-action-row">
              {buttons.map((btn) => {
                const label = btn.options.title ?? humanize(btn.name);
                return (
                  <button
                    key={btn.name}
                    type="button"
                    class="inspector-action-btn"
                    title={btn.options.description ?? label}
                    onClick={() => runButton(btn.name, label)}
                  >
                    {btn.options.icon && <span class="icon">{btn.options.icon}</span>}
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          {extraEntries.length > 0 && <AdditionalDataSection entries={extraEntries} />}
          {!missing && props.length === 0 && buttons.length === 0 && extraEntries.length === 0 && <div class="section-note faint">No properties</div>}
        </div>
      )}
    </div>
  );
}

function isUniformVector3(v: Vector3): boolean {
  return Math.abs(v.x - v.y) < 1e-4 && Math.abs(v.y - v.z) < 1e-4;
}

/** Position, rotation and scale of the selected object, with uniform scale lock, copy/paste, and aligned per-row resets. */
export function TransformSection({ go }: { go: GameObject }) {
  void editor.active.value?.revision.value;
  const position = memberBinding(go, "localPosition", "Position");
  const rotation = memberBinding(go, "localRotation", "Rotation");
  const scaleBase = memberBinding(go, "localScale", "Scale");
  const isCollapsed = collapsedTypes.value.has("Transform");
  const [scaleLocked, setScaleLocked] = useState(() => isUniformVector3(go.localScale));
  const scaleAnchorRef = useRef<Vector3 | null>(null);

  useEffect(() => {
    setScaleLocked(isUniformVector3(go.localScale));
    scaleAnchorRef.current = null;
  }, [go.id]);

  const scaleBinding: Binding = {
    get: scaleBase.get,
    set: scaleBase.set,
    begin: () => {
      scaleAnchorRef.current = new Vector3(go.localScale.x, go.localScale.y, go.localScale.z);
      scaleBase.begin();
    },
    end: () => {
      scaleAnchorRef.current = null;
      scaleBase.end();
    },
  };

  const onScaleAxisChange = (index: number, nextVal: number, continuous: boolean) => {
    if (!scaleLocked) {
      const copy = [go.localScale.x, go.localScale.y, go.localScale.z];
      copy[index] = nextVal;
      scaleBinding.set(new Vector3(copy[0], copy[1], copy[2]), continuous);
      return;
    }

    const base = scaleAnchorRef.current ?? go.localScale;
    const baseAxis = index === 0 ? base.x : index === 1 ? base.y : base.z;
    if (isUniformVector3(base) || Math.abs(baseAxis) < 1e-5) {
      scaleBinding.set(new Vector3(nextVal, nextVal, nextVal), continuous);
      return;
    }

    const ratio = nextVal / baseAxis;
    scaleBinding.set(
      new Vector3(
        index === 0 ? nextVal : base.x * ratio,
        index === 1 ? nextVal : base.y * ratio,
        index === 2 ? nextVal : base.z * ratio,
      ),
      continuous,
    );
  };

  const posModified = go.localPosition.x !== 0 || go.localPosition.y !== 0 || go.localPosition.z !== 0;
  const rotAngles = go.localRotation.angles();
  const rotModified = Math.abs(rotAngles.pitch) > 1e-4 || Math.abs(rotAngles.yaw) > 1e-4 || Math.abs(rotAngles.roll) > 1e-4;
  const scaleModified = go.localScale.x !== 1 || go.localScale.y !== 1 || go.localScale.z !== 1;
  const anyModified = posModified || rotModified || scaleModified;
  const hasClipboard = copiedTransform.value !== null;

  const copyTransform = (e?: MouseEvent) => {
    e?.stopPropagation();
    copiedTransform.value = {
      position: new Vector3(go.localPosition.x, go.localPosition.y, go.localPosition.z),
      rotation: new Rotation(go.localRotation.x, go.localRotation.y, go.localRotation.z, go.localRotation.w),
      scale: new Vector3(go.localScale.x, go.localScale.y, go.localScale.z),
    };
  };

  const pasteTransform = (e?: MouseEvent) => {
    e?.stopPropagation();
    const clip = copiedTransform.value;
    const doc = editor.active.value;
    if (!clip || !doc)
      return;
    doc.edit("Paste Transform", () => {
      go.localPosition = new Vector3(clip.position.x, clip.position.y, clip.position.z);
      go.localRotation = new Rotation(clip.rotation.x, clip.rotation.y, clip.rotation.z, clip.rotation.w);
      go.localScale = new Vector3(clip.scale.x, clip.scale.y, clip.scale.z);
    });
  };

  const resetTransform = (e?: MouseEvent) => {
    e?.stopPropagation();
    const doc = editor.active.value;
    if (!doc)
      return;
    doc.edit("Reset Transform", () => {
      go.localPosition = Vector3.zero;
      go.localRotation = Rotation.identity;
      go.localScale = Vector3.one;
    });
  };

  const transformMenu = (): MenuItem[] => [
    { label: "Copy Transform", icon: "content_copy", action: () => copyTransform() },
    { label: "Paste Transform", icon: "content_paste", disabled: !copiedTransform.value, action: () => pasteTransform() },
    { separator: true },
    { label: "Reset Position", icon: "restart_alt", disabled: !posModified, action: () => position.set(Vector3.zero) },
    { label: "Reset Rotation", icon: "restart_alt", disabled: !rotModified, action: () => rotation.set(Rotation.identity) },
    { label: "Reset Scale", icon: "restart_alt", disabled: !scaleModified, action: () => scaleBase.set(Vector3.one) },
    { separator: true },
    { label: "Reset Transform", icon: "restart_alt", disabled: !anyModified, action: () => resetTransform() },
  ];

  return (
    <div class={`inspector-section${isCollapsed ? " collapsed" : ""}`}>
      <div
        class="section-header"
        onClick={() => toggleType("Transform")}
        onContextMenu={(e) => showContextMenu(e, transformMenu())}
      >
        <span class="icon chevron">{isCollapsed ? "chevron_right" : "expand_more"}</span>
        <span class="icon type-icon" style={{ color: "var(--accent)" }}>
          open_with
        </span>
        <span class="section-title">Transform</span>
        <span class="spacer" />
        <div class="transform-header-actions" onClick={(e) => e.stopPropagation()}>
          <button type="button" class="icon-button small" title="Copy Transform" aria-label="Copy Transform" onClick={copyTransform}>
            <span class="icon">content_copy</span>
          </button>
          <button
            type="button"
            class="icon-button small"
            title="Paste Transform"
            aria-label="Paste Transform"
            disabled={!hasClipboard}
            onClick={pasteTransform}
          >
            <span class="icon">content_paste</span>
          </button>
          <button
            type="button"
            class="icon-button small section-reset"
            title="Reset Transform"
            aria-label="Reset Transform"
            disabled={!anyModified}
            onClick={resetTransform}
          >
            <span class="icon">restart_alt</span>
          </button>
        </div>
      </div>
      {!isCollapsed && (
        <div class="section-body">
          <div class="transform-grid">
            <div class={`transform-row${posModified ? " modified" : ""}`}>
              <span class="transform-label">Position</span>
              <div class="transform-value">
                <VectorInput
                  values={[go.localPosition.x, go.localPosition.y, go.localPosition.z]}
                  labels={["X", "Y", "Z"]}
                  binding={position}
                  ariaPrefix="Position"
                  build={(a) => new Vector3(a[0], a[1], a[2])}
                />
              </div>
              <div class="transform-row-action">
                {posModified && (
                  <button
                    type="button"
                    class="transform-reset-btn"
                    title="Reset Position"
                    aria-label="Reset Position"
                    onClick={() => position.set(Vector3.zero)}
                  >
                    <span class="icon">restart_alt</span>
                  </button>
                )}
              </div>
            </div>
            <div class={`transform-row${rotModified ? " modified" : ""}`}>
              <span class="transform-label">Rotation</span>
              <div class="transform-value">
                <VectorInput
                  values={[rotAngles.pitch, rotAngles.yaw, rotAngles.roll]}
                  labels={["P", "Y", "R"]}
                  unit="°"
                  binding={rotation}
                  ariaPrefix="Rotation"
                  build={(a) => Rotation.from(a[0], a[1], a[2])}
                />
              </div>
              <div class="transform-row-action">
                {rotModified && (
                  <button
                    type="button"
                    class="transform-reset-btn"
                    title="Reset Rotation"
                    aria-label="Reset Rotation"
                    onClick={() => rotation.set(Rotation.identity)}
                  >
                    <span class="icon">restart_alt</span>
                  </button>
                )}
              </div>
            </div>
            <div class={`transform-row${scaleModified ? " modified" : ""}`}>
              <div class="transform-label-wrap">
                <span class="transform-label">Scale</span>
                <button
                  type="button"
                  class={`pe-lock-btn${scaleLocked ? " active" : ""}`}
                  aria-pressed={scaleLocked}
                  aria-label={scaleLocked ? "Unlock uniform scale" : "Lock uniform scale"}
                  title={scaleLocked ? "Uniform scale locked (click to unlock)" : "Uniform scale unlocked (click to lock)"}
                  onClick={() => setScaleLocked(!scaleLocked)}
                >
                  <span class="icon">{scaleLocked ? "link" : "link_off"}</span>
                </button>
              </div>
              <div class="transform-value">
                <VectorInput
                  values={[go.localScale.x, go.localScale.y, go.localScale.z]}
                  labels={["X", "Y", "Z"]}
                  binding={scaleBinding}
                  ariaPrefix="Scale"
                  onAxisChange={onScaleAxisChange}
                  build={(a) => new Vector3(a[0], a[1], a[2])}
                />
              </div>
              <div class="transform-row-action">
                {scaleModified && (
                  <button
                    type="button"
                    class="transform-reset-btn"
                    title="Reset Scale"
                    aria-label="Reset Scale"
                    onClick={() => scaleBase.set(Vector3.one)}
                  >
                    <span class="icon">restart_alt</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** The searchable component list behind Add Component, with keyboard navigation. */
function AddComponentMenu({ go }: { go: GameObject }) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  // Re-read the type library after every hotload, so new scripts show up.
  void editor.codeRevision.value;
  const lower = query.trim().toLowerCase();
  const types = [...TypeLibrary.getTypes(Component as unknown as abstract new () => unknown)]
    .filter((t) => t.ctor !== Component && !t.options.hidden && !t.isAbstract)
    .filter(
      (t) =>
        !lower ||
        t.name.toLowerCase().includes(lower) ||
        (t.options.title ?? "").toLowerCase().includes(lower) ||
        (t.options.category ?? "").toLowerCase().includes(lower),
    )
    .sort((a, b) => (a.options.category ?? "~").localeCompare(b.options.category ?? "~") || a.className.localeCompare(b.className));

  const clampedIndex = types.length ? Math.min(activeIndex, types.length - 1) : 0;

  const byCategory = new Map<string, Array<{ type: (typeof types)[number]; flatIndex: number }>>();
  types.forEach((t, flatIndex) => {
    const category = t.options.category ?? (t.name.split(".")[0] || "Other");
    let list = byCategory.get(category);
    if (!list) {
      list = [];
      byCategory.set(category, list);
    }
    list.push({ type: t, flatIndex });
  });

  const addType = (name: string) => {
    editor.addComponent(go, name);
    closePopup();
  };

  return (
    <div class="add-component-menu">
      <div class="search-field">
        <span class="icon">search</span>
        <input
          placeholder="Search Components"
          value={query}
          ref={(el) => el?.focus()}
          onInput={(e) => {
            setQuery((e.currentTarget as HTMLInputElement).value);
            setActiveIndex(0);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") {
              closePopup();
            } else if (e.key === "ArrowDown" && types.length > 0) {
              e.preventDefault();
              setActiveIndex((clampedIndex + 1) % types.length);
            } else if (e.key === "ArrowUp" && types.length > 0) {
              e.preventDefault();
              setActiveIndex((clampedIndex - 1 + types.length) % types.length);
            } else if (e.key === "Enter" && types[clampedIndex]) {
              e.preventDefault();
              addType(types[clampedIndex].name);
            }
          }}
        />
        {query && (
          <button
            type="button"
            class="search-clear"
            title="Clear Search"
            onClick={() => {
              setQuery("");
              setActiveIndex(0);
            }}
          >
            <span class="icon">close</span>
          </button>
        )}
      </div>
      <div class="add-component-list">
        {[...byCategory.entries()].map(([category, list]) => (
          <div key={category}>
            <div class="menu-category">{category}</div>
            {list.map(({ type: t, flatIndex }) => (
              <div
                key={t.name}
                class={`menu-item${flatIndex === clampedIndex ? " active" : ""}`}
                onMouseEnter={() => setActiveIndex(flatIndex)}
                onClick={() => addType(t.name)}
              >
                <span class="icon" style={{ color: categoryColor(t.options.category) }}>
                  {t.options.icon ?? "extension"}
                </span>
                <span class="label">{t.options.title ?? humanize(t.className)}</span>
                <span class="hint">{t.name}</span>
              </div>
            ))}
          </div>
        ))}
        {types.length === 0 && <div class="empty-hint">No components match</div>}
      </div>
    </div>
  );
}

/** The panel's title row. */
function Header({ children }: { children?: preact.ComponentChildren }) {
  return (
    <div class="panel-header">
      <div class="panel-title">
        <span class="icon">tune</span>
        Inspector
      </div>
      <span class="spacer" />
      {children}
    </div>
  );
}

/** Properties of the selected GameObject and its components. */
export function Inspector() {
  const [compFilter, setCompFilter] = useState("");
  const doc = editor.active.value;
  void doc?.revision.value;
  const selection = editor.selection.value;
  const selectedId = selection.length === 1 ? selection[0].id : null;

  useEffect(() => {
    setCompFilter("");
  }, [selectedId]);

  if (!doc || selection.length === 0)
    return (
      <div class="panel inspector">
        <Header />
        <div class="empty-state">
          <span class="icon">ads_click</span>
          <div class="empty-title">Nothing Selected</div>
          <div>Select an object in the hierarchy or the viewport</div>
        </div>
      </div>
    );

  if (selection.length > 1)
    return (
      <div class="panel inspector">
        <Header />
        <div class="empty-state">
          <span class="icon">select_all</span>
          <div class="empty-title">{selection.length} Objects Selected</div>
          <div>Batch actions apply to every selected object</div>
          <div class="batch-actions">
            <button
              class="btn"
              onClick={() =>
                doc.edit("Enable Selection", () => {
                  for (const g of selection) g.enabled = true;
                })
              }
            >
              <span class="icon">visibility</span> Enable All
            </button>
            <button
              class="btn"
              onClick={() =>
                doc.edit("Disable Selection", () => {
                  for (const g of selection) g.enabled = false;
                })
              }
            >
              <span class="icon">visibility_off</span> Disable All
            </button>
            <button class="btn" onClick={() => frameSelection()}>
              <span class="icon">center_focus_strong</span> Frame
            </button>
            <button class="btn danger" onClick={() => editor.deleteSelection()}>
              <span class="icon">delete</span> Delete
            </button>
          </div>
        </div>
      </div>
    );

  const go = selection[0];
  const icon = objectIcon(go);
  const filterText = compFilter.trim().toLowerCase();
  const visibleComponents = filterText
    ? go.components.filter((c) => {
        const info = TypeLibrary.get(c.constructor);
        const name = c instanceof MissingComponent ? c.typeName : `${info?.name ?? c.constructor.name} ${info?.options.title ?? ""}`;
        return name.toLowerCase().includes(filterText);
      })
    : go.components;

  const allSectionKeys = () => [
    "Transform",
    ...go.components.map((c) => (c instanceof MissingComponent ? c.typeName : TypeLibrary.get(c.constructor)?.name ?? c.constructor.name)),
  ];

  return (
    <div class="panel inspector">
      <Header>
        <div class="header-actions">
          <button class="icon-button small" title="Focus in Viewport (F)" onClick={() => frameSelection()}>
            <span class="icon">center_focus_strong</span>
          </button>
          <button class="icon-button small" title="Expand All Sections" onClick={() => (collapsedTypes.value = new Set())}>
            <span class="icon">unfold_more</span>
          </button>
          <button class="icon-button small" title="Collapse All Sections" onClick={() => (collapsedTypes.value = new Set(allSectionKeys()))}>
            <span class="icon">unfold_less</span>
          </button>
        </div>
      </Header>
      <div class="panel-body">
        <div class="object-header">
          <span class="icon object-icon" style={{ color: icon.color }}>
            {icon.icon}
          </span>
          <BufferedTextInput className="field name-field" value={go.name} onCommit={(next) => editor.rename(go, next)} />
          <label class="toggle" title={go.enabled ? "Enabled" : "Disabled"}>
            <input type="checkbox" checked={go.enabled} onChange={(e) => editor.setEnabled(go, (e.currentTarget as HTMLInputElement).checked)} />
            <span class="track" />
          </label>
          <span class="icon tag-icon" title="Tags">
            sell
          </span>
          <div class="object-header-tags">
            <TagSetEditor
              value={go.tags}
              placeholder="Add tag..."
              onChange={(tags) => doc.edit("Change Tags", () => go.tags.parse(tags.join(",")))}
            />
          </div>
          {go.prefabSource && (
            <button
              class="prefab-link"
              title="Open the prefab"
              onClick={() => {
                revealAsset(go.prefabSource!);
                void editor.open(go.prefabSource!);
              }}
            >
              <span class="icon" style={{ color: IconColors.prefab }}>
                deployed_code
              </span>
              <span class="label">{go.prefabSource}</span>
              <span class="icon">open_in_new</span>
            </button>
          )}
        </div>
        {go.components.length >= 3 && (
          <div class="inspector-filter">
            <div class="search-field">
              <span class="icon">filter_list</span>
              <input
                placeholder={`Filter ${go.components.length} components...`}
                value={compFilter}
                onInput={(e) => setCompFilter((e.currentTarget as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape") setCompFilter("");
                }}
              />
              {compFilter && (
                <button class="search-clear" title="Clear filter" onClick={() => setCompFilter("")}>
                  <span class="icon">close</span>
                </button>
              )}
            </div>
          </div>
        )}
        <TransformSection go={go} />
        {visibleComponents.map((component) => (
          <ComponentSection key={component.id} component={component} />
        ))}
        {filterText && visibleComponents.length === 0 && <div class="empty-hint">No components match "{compFilter.trim()}"</div>}
        <div class="add-component">
          <button
            class="btn primary wide"
            onClick={(e) => {
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
              showPopup(rect.left, rect.bottom + 4, <AddComponentMenu go={go} />, { anchor: e.currentTarget, key: "add-component" });
            }}
          >
            <span class="icon">add</span> Add Component
          </button>
        </div>
      </div>
    </div>
  );
}
