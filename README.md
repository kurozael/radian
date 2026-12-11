# Radian

**Open-source TypeScript & WebGPU 3D game engine and browser-native editor.**

Website & live browser editor: **https://radianengine.com** (`https://radianengine.com/editor/`)

## Highlights

- **Native WebGPU Forward+ HDR Renderer** (`@radianengine/engine`): Reverse-Z depth, 16x9x24 clustered compute lighting (up to 512 dynamic lights), cascaded directional + time-sliced local shadow cache, MRT normals/roughness G-buffer, GGX SSR, contact shadows, volumetric froxel fog, AgX/ACES post-processing, and hot-reloadable WGSL shaders with screen-space HDR refraction (`SceneColor_Sample`).
- **Zero-Install Browser Editor & Addons** (`@radianengine/editor`): Scene & prefab editing, live F5 playmode, F8 free-camera eject, single-frame stepping, 3D transform gizmos, declarative `@register`/`@property`/`@button` inspector, HDR color picker, and a zero-coupling `EditorExtensions` viewport tool API. Also builds as a static browser sandbox with IndexedDB persistence and File System Access API local folder editing.
- **Authoritative WebRTC Multiplayer** (`@radianengine/net`, `@radianengine/server`): Shared TypeScript entity model, binary codecs, dirty-bitmask replication, rate-limited `@Rpc.host` / `@Rpc.broadcast`, and WASM-accelerated spatial Area-of-Interest streaming.
- **Multi-Platform Publishing** (`@radianengine/client`, `@radianengine/desktop`, `@radianengine/build`): Ship one codebase to Cloudflare Pages/Workers, Electron WebGPU desktop (Windows, Linux, macOS, SteamPipe, MS Store MSIX), and Linux dedicated servers.

## Repository Structure

```text
packages/
  engine/       Core scene graph, math, physics (Box3D WASM), audio, UI, and WebGPU renderer
  net/          Authoritative WebRTC & WebSocket transport, binary codecs, and RPC layer
apps/
  editor/       Browser-native WebGPU 3D editor (local dev server + static web sandbox build)
  site/         Radian website (radianengine.com)
  client/       Generic browser WebGPU game runtime
  server/       Generic Node.js dedicated game server
  desktop/      Generic Electron WebGPU + Steamworks desktop shell
examples/
  sandbox/      Standalone WebGPU PBR, refraction, and EditorExtensions demo project
tools/
  build/        Vite plugins, Stage-3 decorator transform, asset serving, and bundler
  native/       Rust -> WebAssembly build scripts (Box3D physics & spatial AOI)
  deploy/       Staging, local preview, and SSH/Nginx deployment for radianengine.com
native/         Rust/WASM crates
```

## Getting Started

```bash
npm install

# Launch the browser-native WebGPU editor with the Sandbox project
npm run dev:editor

# Launch the Radian website locally
npm run dev:site

# Build & preview the combined production bundle (/ website + /editor/ web sandbox)
npm run preview:radian

# Run typechecks & tests
npm run typecheck
npm test
```

## Opening Another Project

```bash
npm run dev:editor -- --project path/to/your-game.project.json
```

## Deploying `radianengine.com`

```bash
# First-time server provisioning (installs/configures Nginx + deploys / and /editor/)
npm run deploy:radian -- --setup

# Subsequent deploys
npm run deploy:radian
```

## License

MIT — see [LICENSE](LICENSE).
