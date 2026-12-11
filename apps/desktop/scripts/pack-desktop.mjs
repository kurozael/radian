#!/usr/bin/env node
// Generic desktop app packager for `@radianengine/desktop`. Reads branding from the
// selected project file, bundles `apps/desktop`, writes an optional build-time
// `desktop-config.json` (title, updateUrl, authScheme), and invokes
// `electron-builder` with either `--dir` (unpacked executable) or full
// installer output (`--dist`).
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { projectFromEnvironment, REPO_ROOT } from "@radianengine/build";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");

const { values } = parseArgs({
  strict: true,
  options: {
    "client-dir": { type: "string" },
    "out-dir": { type: "string" },
    "update-url": { type: "string" },
    "auth-scheme": { type: "string" },
    project: { type: "string" },
    platform: { type: "string" },
    arch: { type: "string" },
    "launcher-only": { type: "boolean", default: false },
    steam: { type: "boolean", default: false },
    "steam-app-id": { type: "string" },
    msstore: { type: "boolean", default: false },
    "ms-identity-name": { type: "string" },
    "ms-publisher": { type: "string" },
    "ms-publisher-display-name": { type: "string" },
    "ms-application-id": { type: "string" },
    "ms-version": { type: "string" },
    "ms-assets-dir": { type: "string" },
    dist: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log("node apps/desktop/scripts/pack-desktop.mjs [--platform <win32|linux|darwin>] [--arch <x64|arm64|universal>] [--client-dir <dir>] [--out-dir <dir>] [--update-url <url>] [--auth-scheme <scheme>] [--project <dir|file>] [--launcher-only] [--steam --steam-app-id <id>] [--msstore --ms-identity-name <name> --ms-publisher <CN=...> --ms-publisher-display-name <name> --ms-version <A.B.C>] [--dist]");
  process.exit(0);
}

const rawPlatform = (values.platform ?? process.platform).trim().toLowerCase();
const targetPlatform = rawPlatform === "win" || rawPlatform === "windows" ? "win32" : rawPlatform === "mac" || rawPlatform === "macos" ? "darwin" : rawPlatform;
if (targetPlatform !== "win32" && targetPlatform !== "linux" && targetPlatform !== "darwin") {
  console.error(`Unsupported --platform "${values.platform}": expected win32, linux, or darwin.`);
  process.exit(1);
}
if (targetPlatform === "darwin" && process.platform !== "darwin") {
  console.error("macOS .app bundles must be packaged on a macOS host (or via .github/workflows/steam-release.yml on macos-latest); electron-builder cannot build macOS targets from Windows/Linux.");
  process.exit(1);
}
const rawArch = (values.arch ?? (targetPlatform === "darwin" ? "universal" : "x64")).trim().toLowerCase();
if (rawArch !== "x64" && rawArch !== "arm64" && rawArch !== "universal") {
  console.error(`Unsupported --arch "${values.arch}": expected x64, arm64, or universal.`);
  process.exit(1);
}

const project = projectFromEnvironment({ argv: values.project ? ["--project", values.project] : [] });
const steamBuild = values.steam === true;
const msStoreBuild = values.msstore === true;
const steamAppIdRaw = values["steam-app-id"]?.trim() ?? "";
const steamAppId = /^\d+$/.test(steamAppIdRaw) && Number(steamAppIdRaw) > 0 ? Number(steamAppIdRaw) : 0;
const launcherOnly = values["launcher-only"] === true;
const updateUrl = values["update-url"]?.trim().replace(/\/+$/, "") || undefined;

if (steamBuild && msStoreBuild) {
  console.error("--steam and --msstore cannot be combined.");
  process.exit(1);
}
if (steamBuild) {
  if (steamAppId <= 0) {
    console.error("--steam requires a positive integer --steam-app-id <id>.");
    process.exit(1);
  }
  if (launcherOnly || updateUrl) {
    console.error("--steam cannot be combined with --launcher-only or --update-url (SteamPipe delivers updates for Steam builds).");
    process.exit(1);
  }
}
if (msStoreBuild) {
  if (launcherOnly || updateUrl) {
    console.error("--msstore cannot be combined with --launcher-only or --update-url (Microsoft Store delivers updates for MSIX builds).");
    process.exit(1);
  }
}
if (launcherOnly && !updateUrl) {
  console.error("--launcher-only requires --update-url <https://...> so the launcher knows where to fetch game files.");
  process.exit(1);
}

const clientDir = path.resolve(values["client-dir"] ?? path.join(REPO_ROOT, "apps/client/dist"));
if (!launcherOnly && !existsSync(path.join(clientDir, "index.html"))) {
  console.error(`Desktop packaging requires a built client directory containing index.html (not found at ${clientDir}).`);
  console.error("Run `npm run build -w @radianengine/client` or `npm run publish -- --client-only` first (or pass --launcher-only --update-url <url>).");
  process.exit(1);
}

const outDir = path.resolve(values["out-dir"] ?? path.join(desktopDir, "release"));
const authScheme = (values["auth-scheme"] ?? project.ident ?? "vast").toLowerCase().replace(/[^a-z0-9+.-]/g, "") || "vast";
const appId = `com.${project.org}.${project.ident}`.toLowerCase().replace(/[^a-z0-9.]/g, "");

// 1. Build the Electron main + sandboxed preload bundles.
if (process.platform === "win32")
  execFileSync("cmd.exe", ["/d", "/s", "/c", "npm run build"], { cwd: desktopDir, stdio: "inherit" });
else
  execFileSync("npm", ["run", "build"], { cwd: desktopDir, stdio: "inherit" });

// 2. Write temporary generated electron-builder config + bundled desktop-config.json.
const tmpDir = path.join(desktopDir, ".pack-tmp");
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });

const desktopConfigPath = path.join(tmpDir, "desktop-config.json");
const distribution = steamBuild ? "steam" : msStoreBuild ? "msstore" : "standalone";
const desktopConfig = {
  title: project.title,
  distribution,
  ...(steamBuild ? { steamAppId } : {}),
  ...(!steamBuild && !msStoreBuild && updateUrl ? { updateUrl } : {}),
  authScheme,
};
writeFileSync(
  desktopConfigPath,
  JSON.stringify(desktopConfig, null, 2) + "\n",
  "utf8",
);

// Prepare Microsoft Store MSIX build resources and manifest metadata when `--msstore` is active.
const REQUIRED_MSSTORE_TILES = ["StoreLogo.png", "Square44x44Logo.png", "Square150x150Logo.png", "Wide310x150Logo.png"];
let buildResourcesDir;
let appxConfig;
let extraMetadata;
if (msStoreBuild) {
  const identityName = values["ms-identity-name"]?.trim() || `${project.org}.${project.ident}`.replace(/[^A-Za-z0-9.-]/g, "");
  const publisher = values["ms-publisher"]?.trim() || "";
  const publisherDisplayName = values["ms-publisher-display-name"]?.trim() || "Conclave Games Ltd";
  const defaultAppId = project.title.replace(/[^A-Za-z0-9]/g, "") || "Vast";
  const manifestAppId = (values["ms-application-id"]?.trim() || defaultAppId).replace(/^[^A-Za-z]+/, "") || "Vast";

  if (values.dist) {
    if (!values["ms-identity-name"]?.trim()) {
      console.error("--msstore --dist requires --ms-identity-name <Package/Identity/Name from Partner Center>.");
      process.exit(1);
    }
    if (!publisher || !/^CN=/i.test(publisher)) {
      console.error("--msstore --dist requires --ms-publisher <CN=... from Partner Center Product Identity>.");
      process.exit(1);
    }
  }

  const rawMsVersion = values["ms-version"]?.trim() || "";
  if (rawMsVersion) {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\.0)?$/.exec(rawMsVersion);
    if (!match) {
      console.error(`Invalid --ms-version "${rawMsVersion}": expected major.minor.patch (or major.minor.patch.0).`);
      process.exit(1);
    }
    extraMetadata = { version: `${match[1]}.${match[2]}.${match[3]}` };
  }

  const msAssetsDir = path.resolve(
    values["ms-assets-dir"] ?? (project.directory ? path.join(project.directory, "store", "msstore") : path.join(desktopDir, "assets", "msstore")),
  );
  const missingTiles = REQUIRED_MSSTORE_TILES.filter((file) => !existsSync(path.join(msAssetsDir, file)));
  if (missingTiles.length > 0) {
    console.error(`Microsoft Store MSIX packaging requires visual tile PNGs in ${msAssetsDir}. Missing: ${missingTiles.join(", ")}`);
    process.exit(1);
  }

  buildResourcesDir = path.join(tmpDir, "build-resources");
  const appxAssetsOut = path.join(buildResourcesDir, "appx");
  mkdirSync(appxAssetsOut, { recursive: true });
  for (const file of REQUIRED_MSSTORE_TILES)
    cpSync(path.join(msAssetsDir, file), path.join(appxAssetsOut, file));

  appxConfig = {
    identityName,
    ...(publisher ? { publisher } : {}),
    publisherDisplayName,
    applicationId: manifestAppId,
    displayName: project.title,
    backgroundColor: "#0b0f14",
    languages: ["en-US"],
    addAutoLaunchExtension: false,
    showNameOnTiles: false,
    setBuildNumber: false,
  };
}

const electronPkgPath = path.join(REPO_ROOT, "node_modules", "electron", "package.json");
const electronVersion = existsSync(electronPkgPath)
  ? JSON.parse(readFileSync(electronPkgPath, "utf8")).version
  : undefined;

// Resolve optional project app icon (`Icon` in `<project>.project.json`, relative to its assets folder).
let iconPngPath;
let iconIcoPath;
const projectJson = project.json ?? JSON.parse(readFileSync(project.file, "utf8"));
const rawIcon = typeof projectJson.icon === "string" ? projectJson.icon : typeof projectJson.Icon === "string" ? projectJson.Icon : "";
const iconRel = rawIcon.trim().replace(/^\/+/, "");
if (iconRel && project.assets) {
  const resolved = path.resolve(project.assets, iconRel);
  if (resolved.toLowerCase().endsWith(".ico")) {
    if (existsSync(resolved))
      iconIcoPath = resolved;
    const siblingPng = resolved.slice(0, -4) + ".png";
    if (existsSync(siblingPng))
      iconPngPath = siblingPng;
  } else {
    if (existsSync(resolved))
      iconPngPath = resolved;
    const siblingIco = resolved.replace(/\.[^.]+$/, ".ico");
    if (existsSync(siblingIco))
      iconIcoPath = siblingIco;
  }
}

const steamworksRoot = path.join(REPO_ROOT, "node_modules", "steamworks.js");
const steamworksWinDll = path.join(steamworksRoot, "dist", "win64", "steam_api64.dll");
const steamworksLinuxSo = path.join(steamworksRoot, "dist", "linux64", "libsteam_api.so");
const steamworksMacDylib = path.join(steamworksRoot, "dist", "osx", "libsteam_api.dylib");
const hasSteamworks = steamBuild && existsSync(steamworksRoot);
if (steamBuild && !hasSteamworks) {
  console.error(`Steam packaging requires steamworks.js to be installed (not found at ${steamworksRoot}). Run \`npm install\` first.`);
  process.exit(1);
}

const linuxExecutableName = (project.ident || "vast").toLowerCase().replace(/[^a-z0-9_-]/g, "") || "vast";
const macEntitlementsPath = path.join(desktopDir, "build", "entitlements.mac.plist");
const hasMacEntitlements = existsSync(macEntitlementsPath);
const hasMacSigningCert = Boolean(process.env.CSC_LINK?.trim() || process.env.CSC_NAME?.trim());
const extraFiles = [];
if (steamBuild && targetPlatform === "win32" && existsSync(steamworksWinDll))
  extraFiles.push({ from: steamworksWinDll, to: "steam_api64.dll" });
if (steamBuild && targetPlatform === "linux" && existsSync(steamworksLinuxSo))
  extraFiles.push({ from: steamworksLinuxSo, to: "libsteam_api.so" });
if (steamBuild && targetPlatform === "darwin" && existsSync(steamworksMacDylib))
  extraFiles.push({ from: steamworksMacDylib, to: "Contents/Frameworks/libsteam_api.dylib" });

const winIconPath = iconIcoPath ?? iconPngPath;
const builderConfigPath = path.join(tmpDir, "electron-builder.generated.json");
const builderConfig = {
  appId,
  productName: project.title,
  ...(electronVersion ? { electronVersion } : {}),
  ...(extraMetadata ? { extraMetadata } : {}),
  protocols: [{ name: project.title, schemes: [authScheme] }],
  directories: {
    output: outDir,
    ...(buildResourcesDir ? { buildResources: buildResourcesDir } : {}),
  },
  files: [
    "dist/**/*",
    "package.json",
    ...(!steamBuild ? ["!**/node_modules/steamworks.js/**"] : []),
  ],
  ...(steamBuild ? { asarUnpack: ["**/node_modules/steamworks.js/**"] } : {}),
  ...(extraFiles.length > 0 ? { extraFiles } : {}),
  extraResources: [
    ...(launcherOnly ? [] : [{ from: clientDir, to: "client", filter: ["**/*", "!**/*.br", "!**/*.gz", "!**/*.map"] }]),
    { from: desktopConfigPath, to: "desktop-config.json" },
    ...(iconPngPath ? [{ from: iconPngPath, to: "app-icon.png" }] : []),
    ...(iconIcoPath ? [{ from: iconIcoPath, to: "app-icon.ico" }] : []),
  ],
  win: {
    target: [{ target: steamBuild ? "dir" : msStoreBuild ? "appx" : "nsis", arch: ["x64"] }],
    ...(winIconPath ? { icon: winIconPath } : {}),
    signExecutable: false,
  },
  ...(appxConfig ? { appx: appxConfig } : {}),
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
    ...(iconIcoPath ? { installerIcon: iconIcoPath, uninstallerIcon: iconIcoPath, installerHeaderIcon: iconIcoPath } : {}),
  },
  mac: {
    target: [{ target: steamBuild ? "dir" : "dmg", arch: [rawArch] }],
    category: "public.app-category.games",
    hardenedRuntime: hasMacSigningCert,
    gatekeeperAssess: false,
    ...(hasMacEntitlements ? { entitlements: macEntitlementsPath, entitlementsInherit: macEntitlementsPath } : {}),
    ...(!hasMacSigningCert ? { identity: null } : {}),
    ...(iconPngPath ? { icon: iconPngPath } : {}),
  },
  linux: {
    executableName: linuxExecutableName,
    target: [{ target: steamBuild ? "dir" : "AppImage", arch: ["x64"] }],
    category: "Game",
    ...(iconPngPath ? { icon: iconPngPath } : {}),
  },
};
writeFileSync(builderConfigPath, JSON.stringify(builderConfig, null, 2) + "\n", "utf8");

/** Render a POSIX shell launcher for Linux builds so hardware Vulkan + XWayland, LD_LIBRARY_PATH, and +x bits work cleanly. */
function renderLinuxLaunchScript(binaryName) {
  return [
    "#!/usr/bin/env sh",
    "set -eu",
    'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    `chmod +x "$DIR/${binaryName}" "$DIR/chrome_crashpad_handler" "$DIR/chrome-sandbox" 2>/dev/null || true`,
    '# Append $DIR after any existing SteamLinuxRuntime/system paths so bundled libvulkan.so.1 never shadows the host Vulkan ICD loader.',
    'export LD_LIBRARY_PATH="${LD_LIBRARY_PATH:+${LD_LIBRARY_PATH}:}$DIR"',
    "",
    "USE_X11=1",
    'if [ "${VAST_NATIVE_WAYLAND:-0}" = "1" ] || [ "${VAST_NATIVE_WAYLAND:-false}" = "true" ]; then',
    "  USE_X11=0",
    "fi",
    'for arg in "$@"; do',
    '  case "$arg" in',
    "    --native-wayland|--ozone-platform|--ozone-platform=*|--ozone-platform-hint|--ozone-platform-hint=*)",
    "      USE_X11=0",
    "      ;;",
    "  esac",
    "done",
    "",
    'set -- --ignore-gpu-blocklist --enable-unsafe-webgpu --enable-features=Vulkan "$@"',
    'if [ "$USE_X11" = "1" ]; then',
    '  set -- --ozone-platform=x11 "$@"',
    "fi",
    'if [ -n "${PRESSURE_VESSEL_RUNTIME:-}" ] || [ ! -u "$DIR/chrome-sandbox" ]; then',
    '  set -- --no-sandbox "$@"',
    "fi",
    "",
    `exec "$DIR/${binaryName}" "$@"`,
    "",
  ].join("\n");
}

try {
  const ebCli = path.join(REPO_ROOT, "node_modules", "electron-builder", "cli.js");
  const args = [ebCli, "--config", builderConfigPath];
  if (targetPlatform === "linux") {
    args.push("--linux", steamBuild || !values.dist ? "dir" : "AppImage", "--x64");
  } else if (targetPlatform === "win32") {
    if (values.platform)
      args.push("--win", "--x64");
    if (!values.dist || steamBuild)
      args.push("--dir");
  } else if (targetPlatform === "darwin") {
    args.push("--mac", steamBuild || !values.dist ? "dir" : "dmg");
    if (rawArch === "universal")
      args.push("--universal");
    else if (rawArch === "arm64")
      args.push("--arm64");
    else
      args.push("--x64");
  }

  execFileSync(process.execPath, args, { cwd: desktopDir, stdio: "inherit" });

  // Write the Linux launcher wrapper inside linux-unpacked (used as the Steam Launch Option on Linux/Bazzite/SteamOS).
  const linuxUnpacked = path.join(outDir, "linux-unpacked");
  if (targetPlatform === "linux" && existsSync(linuxUnpacked)) {
    const launchPath = path.join(linuxUnpacked, "launch.sh");
    writeFileSync(launchPath, renderLinuxLaunchScript(linuxExecutableName), "utf8");
    try {
      chmodSync(launchPath, 0o755);
    } catch {
      // Windows NTFS ignores POSIX mode bits; launch.sh also self-heals +x on first run.
    }
  }

  // Valve rejects SteamPipe depots containing a dev steam_appid.txt file; ensure none slips into the output.
  if (steamBuild) {
    for (const candidate of [
      path.join(outDir, "steam_appid.txt"),
      path.join(outDir, "win-unpacked", "steam_appid.txt"),
      path.join(outDir, "mac", "steam_appid.txt"),
      path.join(outDir, "mac-arm64", "steam_appid.txt"),
      path.join(outDir, "mac-universal", "steam_appid.txt"),
      path.join(outDir, "linux-unpacked", "steam_appid.txt"),
    ]) {
      if (existsSync(candidate))
        rmSync(candidate, { force: true });
    }
  }

  console.log(`\nDesktop package written to: ${outDir}`);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
