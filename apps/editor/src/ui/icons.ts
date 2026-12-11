import { MissingComponent, TypeLibrary, type Component, type GameObject } from "@radianengine/engine";

/** A Material Symbols icon and the colour it is drawn in. */
export interface IconSpec {
  /** Material Symbols name. */
  icon: string;
  /** CSS colour. */
  color: string;
}

/** Icon colours by kind of thing, shared by the hierarchy, inspector and asset browser. */
export const IconColors = {
  /** Scenes and the scene root. */
  scene: "#73c77b",
  /** Prefabs and prefab instances. */
  prefab: "#6aa9ff",
  /** Models and renderers. */
  model: "#a18cf2",
  /** Cameras. */
  camera: "#4cc4d8",
  /** Lights. */
  light: "#f2c94c",
  /** Players and characters. */
  player: "#b9bcc4",
  /** Particles and effects. */
  effect: "#f28c5b",
  /** Colliders and physics. */
  physics: "#5cc9a7",
  /** Sounds. */
  audio: "#e78fd0",
  /** UI panels. */
  ui: "#f08ab0",
  /** Post processing. */
  post: "#c792ea",
  /** Code files. */
  code: "#7fc8f8",
  /** Folders. */
  folder: "#d6b25e",
  /** Textures and images. */
  image: "#4fc1a6",
  /** Materials. */
  material: "#ef8f6a",
  /** Data files. */
  data: "#a3adbd",
  /** Components without a more specific colour. */
  component: "#8fb3dc",
  /** Plain objects. */
  neutral: "#8d9099",
  /** Missing (unported) components. */
  missing: "#e5a04a",
} as const;

/** Material Symbols name for a file in the asset browser. */
export function assetIcon(path: string, isDir = false): string {
  if (isDir)
    return "folder";

  switch (extensionOf(path)) {
    case ".prefab":
      return "deployed_code";
    case ".scene":
      return "landscape";
    case ".model":
    case ".glb":
      return "view_in_ar";
    case ".mat":
      return "texture";
    case ".png":
    case ".jpg":
    case ".jpeg":
      return "image";
    case ".sound":
    case ".wav":
    case ".mp3":
    case ".ogg":
      return "volume_up";
    case ".shader":
    case ".hlsl":
    case ".wgsl":
      return "gradient";
    case ".ts":
    case ".tsx":
    case ".js":
    case ".mjs":
      return "code";
    case ".css":
    case ".scss":
      return "style";
    case ".ttf":
    case ".woff2":
      return "font_download";
    case ".json":
      return "data_object";
    default:
      return "draft";
  }
}

/** Colour of a file's icon in the asset browser. */
export function assetColor(path: string, isDir = false): string {
  if (isDir)
    return IconColors.folder;

  switch (extensionOf(path)) {
    case ".prefab":
      return IconColors.prefab;
    case ".scene":
      return IconColors.scene;
    case ".model":
    case ".glb":
      return IconColors.model;
    case ".mat":
      return IconColors.material;
    case ".png":
    case ".jpg":
    case ".jpeg":
      return IconColors.image;
    case ".sound":
    case ".wav":
    case ".mp3":
    case ".ogg":
      return IconColors.audio;
    case ".shader":
    case ".hlsl":
    case ".wgsl":
      return IconColors.post;
    case ".ts":
    case ".tsx":
    case ".js":
    case ".mjs":
    case ".css":
    case ".scss":
      return IconColors.code;
    default:
      return IconColors.data;
  }
}

/** Short type label for a file in the asset browser's list view ("Prefab", "Model"). */
export function assetKind(path: string, isDir = false): string {
  if (isDir)
    return "Folder";

  switch (extensionOf(path)) {
    case ".prefab":
      return "Prefab";
    case ".scene":
      return "Scene";
    case ".model":
      return "Model";
    case ".glb":
      return "Mesh";
    case ".mat":
      return "Material";
    case ".png":
    case ".jpg":
    case ".jpeg":
      return "Texture";
    case ".sound":
      return "Sound";
    case ".wav":
    case ".mp3":
    case ".ogg":
      return "Audio";
    case ".ts":
    case ".tsx":
      return "Script";
    case ".json":
      return "Data";
    default:
      return extensionOf(path).slice(1).toUpperCase() || "File";
  }
}

/** Lower-case extension including the dot, or "". */
function extensionOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(dot).toLowerCase() : "";
}

/** The registered type name of a component (the original name for a missing one). */
function typeNameOf(component: Component): string {
  if (component instanceof MissingComponent)
    return component.typeName;

  return TypeLibrary.nameOf(component.constructor) ?? component.constructor.name;
}

/** Icon colour for a component category ("Rendering", "Light", "Physics" ...). */
export function categoryColor(category: string | undefined): string {
  switch ((category ?? "").toLowerCase()) {
    case "rendering":
      return IconColors.model;
    case "light":
    case "lighting":
      return IconColors.light;
    case "physics":
      return IconColors.physics;
    case "post processing":
      return IconColors.post;
    case "effects":
    case "particles":
      return IconColors.effect;
    case "audio":
    case "sound":
      return IconColors.audio;
    case "ui":
      return IconColors.ui;
    case "scene":
      return IconColors.scene;
    default:
      return IconColors.component;
  }
}

/** Specific icons for well-known component types, by registered name. */
const KNOWN_TYPES: Record<string, IconSpec> = {
  "Sandbox.CameraComponent": { icon: "videocam", color: IconColors.camera },
  "Sandbox.DirectionalLight": { icon: "light_mode", color: IconColors.light },
  "Sandbox.PointLight": { icon: "lightbulb", color: IconColors.light },
  "Sandbox.SpotLight": { icon: "flashlight_on", color: IconColors.light },
  "Sandbox.AmbientLight": { icon: "wb_twilight", color: IconColors.light },
  "Sandbox.ParticleEffect": { icon: "auto_awesome", color: IconColors.effect },
  "Sandbox.SkinnedModelRenderer": { icon: "accessibility_new", color: IconColors.player },
  "Sandbox.ModelRenderer": { icon: "view_in_ar", color: IconColors.model },
  "Sandbox.ModelCollider": { icon: "category", color: IconColors.physics },
  "Sandbox.ScreenPanel": { icon: "dashboard", color: IconColors.ui },
};

/** Icon and colour for a component: well-known types first, then its registered icon coloured by category. */
export function componentIcon(component: Component): IconSpec {
  if (component instanceof MissingComponent)
    return { icon: "warning", color: IconColors.missing };

  const name = typeNameOf(component);
  const known = KNOWN_TYPES[name];
  if (known)
    return known;

  const info = TypeLibrary.get(component.constructor);
  if (/player|character|pawn/i.test(name))
    return { icon: info?.options.icon ?? "person", color: IconColors.player };

  return { icon: info?.options.icon ?? "extension", color: categoryColor(info?.options.category) };
}

/** Component types that decide an object's hierarchy icon, most telling first. */
const OBJECT_PRIORITY = [
  "Sandbox.CameraComponent",
  "Sandbox.DirectionalLight",
  "Sandbox.PointLight",
  "Sandbox.SpotLight",
  "Sandbox.AmbientLight",
];

/**
 * Icon for a GameObject in the hierarchy, inferred from its components: cameras, lights and players first, then
 * prefab instances, particles, models, any registered component icon, and finally a folder or an empty box.
 */
export function objectIcon(go: GameObject): IconSpec {
  const names = go.components.map(typeNameOf);

  for (const name of OBJECT_PRIORITY)
    if (names.includes(name)) return KNOWN_TYPES[name];

  if (names.some((name) => /player|character|pawn/i.test(name)))
    return { icon: "person", color: IconColors.player };

  if (go.prefabSource)
    return { icon: "deployed_code", color: IconColors.prefab };

  for (const name of ["Sandbox.ParticleEffect", "Sandbox.SkinnedModelRenderer", "Sandbox.ModelRenderer", "Sandbox.ScreenPanel"])
    if (names.includes(name)) return KNOWN_TYPES[name];

  for (const component of go.components) {
    if (component instanceof MissingComponent)
      continue;

    const info = TypeLibrary.get(component.constructor);
    if (info?.options.icon)
      return { icon: info.options.icon, color: categoryColor(info.options.category) };
  }

  return go.children.length ? { icon: "folder_open", color: IconColors.neutral } : { icon: "check_box_outline_blank", color: IconColors.neutral };
}
