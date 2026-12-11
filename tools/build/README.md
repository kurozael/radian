# @radianengine/build

Zero-config Vite plugin and toolchain helpers for [Radian](https://radianengine.com) games: project resolution, TC39 decorator lowering (`@property`, `@replicated`), live hotload, UI stylesheet compilation, and `/assets/` serving.

## Usage (`vite.config.ts`)

```ts
import { defineConfig } from "vite";
import { radian } from "@radianengine/build";

export default defineConfig({
  plugins: [radian()],
});
```

## Documentation

Visit [radianengine.com/docs](https://radianengine.com/docs) or the [GitHub repository](https://github.com/kurozael/radian).
