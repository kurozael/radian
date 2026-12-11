# create-radian

Scaffold a standalone [Radian Engine](https://radianengine.com) TypeScript & WebGPU 3D game project in seconds.

## Usage

```bash
npx create-radian@latest my-game
```

With a template:

```bash
npx create-radian@latest my-game --template basic
npx create-radian@latest my-game --template multiplayer
```

## What You Get

- Zero-config `vite.config.ts` powered by `@radianengine/build`
- WebGPU PBR scene starter with ACES HDR tonemapping, bloom, and live `@register`/`@property` TypeScript components
- Local 3D Editor via `npm run editor` (`@radianengine/editor`) and full compatibility with https://radianengine.com/editor/
- Optional authoritative multiplayer starter (`--template multiplayer`) powered by `@radianengine/net`
