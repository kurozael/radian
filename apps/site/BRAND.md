# Open-Source WebGPU Engine — Naming & Brand Proposal

This document presents five original, open-source developer-friendly brand candidates for our TypeScript + WebGPU 3D game engine and browser-native editor. All five avoid conflicts with major game engines (Unity, Unreal, Godot, Bevy, Babylon, Three, PlayCanvas, Stride, Flax, Defold, Cocos, O3DE, Fyrox, Orillusion, Wonderland) and are pre-configured in [`src/brand.ts`](./src/brand.ts).

Switching the entire website to any candidate requires a **single 1-line edit** to `ACTIVE_BRAND_ID` in `apps/engine-site/src/brand.ts`.

---

## Shortlist

### 1. **Radian** *(Recommended #1)*
- **Tagline:** *Physically-based 3D & multiplayer for the WebGPU era.*
- **npm scope:** `@radianengine/engine`, `@radianengine/net`, `@radianengine/editor`
- **CLI scaffold:** `npx create-radian-app`
- **Domain & GitHub feel:** `radian.dev` · `github.com/radian-engine/radian`
- **Why it fits:** Bridges 3D spatial math (*radian*) and physically-based light transport (*radiance*). Six letters, spells exactly how it sounds, and projects the precision of a serious native graphics engine while feeling right at home alongside modern TypeScript tools like Vite, Astro, and Zed. Completely genre-agnostic — fits space MMOs, shooters, sims, and interactive worlds alike.

---

### 2. **Tessera**
- **Tagline:** *Tiled WebGPU rendering, browser-native editing, modular to the core.*
- **npm scope:** `@tessera/engine`, `@tessera/net`, `@tessera/editor`
- **CLI scaffold:** `npx create-tessera-app`
- **Domain & GitHub feel:** `tessera.dev` · `github.com/tessera-engine/tessera`
- **Why it fits:** Named after an individual stone or glass tile in a mosaic — directly echoing the engine's `16×9×24` clustered compute light tiles, `240×160×64` froxel fog grids, composable prefab hierarchies, and pluggable `EditorExtensions` addon system. Distinctive, sculptural, and unmistakably graphics-native.

---

### 3. **Caustic**
- **Tagline:** *Sharp WebGPU optics and authoritative multiplayer in pure TypeScript.*
- **npm scope:** `@caustic/engine`, `@caustic/net`, `@caustic/editor`
- **CLI scaffold:** `npx create-caustic-app`
- **Domain & GitHub feel:** `caustic.dev` · `github.com/caustic-engine/caustic`
- **Why it fits:** Refers to the crisp envelope of light focused through a curved refractive surface — a direct nod to the renderer's HDR screen-space refraction (`SceneColor_Sample`), GGX screen-space reflections, AgX tonemapping, and volumetric lighting. Memorable, punchy, and carries strong indie open-source attitude.

---

### 4. **Vela**
- **Tagline:** *Zero-install WebGPU 3D engine & editor built to ship everywhere.*
- **npm scope:** `@vela/engine`, `@vela/net`, `@vela/editor`
- **CLI scaffold:** `npx create-vela-app`
- **Domain & GitHub feel:** `vela.dev` · `github.com/vela-engine/vela`
- **Why it fits:** Four letters, effortless to type and speak, minimal CLI footprint. Latin for *sails* and a southern constellation — a subtle nod to the engine's battle-testing on VAST MMO without tying the engine to sci-fi or space genres. Fast, clean, and instantly recognizable.

---

### 5. **Stratum**
- **Tagline:** *Production-grade TypeScript 3D engine from browser viewport to Steam.*
- **npm scope:** `@stratum/engine`, `@stratum/net`, `@stratum/editor`
- **CLI scaffold:** `npx create-stratum-app`
- **Domain & GitHub feel:** `stratum.dev` · `github.com/stratum-engine/stratum`
- **Why it fits:** Highlights the engine's cleanly separated architectural layers — core scene graph, WebGPU renderer, browser editor + addons, WebRTC multiplayer netcode, and multi-platform publishing pipeline — with zero monolithic lock-in. Signals long-term engineering solidity.

---

## Recommendation

**Pick `Radian`** for the strongest combination of memorability, optical/3D-math relevance, clean package ergonomics (`@radianengine/engine`, `npx create-radian-app`), and unmistakable open-source developer appeal.

## How to Swap Brand Across the Site

Open `apps/engine-site/src/brand.ts` and change one line:

```ts
export const ACTIVE_BRAND_ID: BrandId = "radian"; // "radian" | "tessera" | "caustic" | "vela" | "stratum"
```

All wordmarks, `<title>` metadata, CLI snippets, npm package imports, GitHub links, and taglines update automatically.
