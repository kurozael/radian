# Box3D

[Box3D](https://github.com/erincatto/box3d), Erin Catto's 3D physics engine (portable C17, MIT), compiled to
WebAssembly and used as the engine's physics backend (`packages/engine/src/physics/box3d`). It is deterministic across
platforms, so the Node server and browser clients agree when they run the same module.

## Layout

| Path | What |
| --- | --- |
| `vendor/` | Box3D `src/`, `include/` and `LICENSE` at commit `c49bcc63b0a4adabab43042cdcafd6cf9d5cedf3` (2026-11-30, "fix wayland display scale (#242)"), from https://github.com/erincatto/box3d. No samples, tests or third-party code. |
| `src/simd_wasm.h` | WebAssembly SIMD128 kernel, modelled on `simd_sse2.h` / `simd_neon.h`. |
| `bridge.c` | The batch API the TypeScript backend calls (`b3x_*` exports). |
| `dist/` | Optional benchmark builds (`--variants`); not committed. |

The engine loads `packages/engine/src/physics/box3d/box3d.wasm.ts`, which holds the module as base64 (the same
`EmbeddedWasm` convention as the Rust kernels). It is committed, so machines without Zig run it as is.

### Local patches to `vendor/`

Two small patches, both marked `vastmmo:`:

- `src/core.h`: treat any `__wasm__` target as `B3_CPU_WASM` (upstream only knows Emscripten), and select
  `B3_SIMD_WASM` when compiled with `-msimd128` (upstream maps Emscripten onto its SSE2 emulation headers, which
  wasi-sdk/zig do not have). Without `-msimd128` the scalar path is used.
- `src/simd.h`: include `simd_wasm.h` for `B3_SIMD_WASM`.

To update Box3D, copy the new `src/` and `include/` over `vendor/`, re-apply the two patches, then rebuild and run the
tests.

## Build

```
npm run build:box3d                  # writes packages/engine/src/physics/box3d/box3d.wasm.ts
npm run build:box3d -- --check       # fails when the sources changed without a rebuild (no Zig needed)
npm run build:box3d -- --variants    # also writes dist/box3d-{simd,scalar,double}.wasm for benchmarks
```

The build (`tools/native/build-box3d.ts`) runs `zig cc -target wasm32-wasi -mexec-model=reactor -O3 -msimd128
-ffp-contract=off -DNDEBUG` over every `vendor/src/*.c` plus `bridge.c`, strips the result and runs binaryen's
`wasm-opt -O3`. Zig is found through `$ZIG`, `PATH` or `~/.zig/<version>/`. `-ffp-contract=off` keeps the compiler
from fusing multiply-adds (Box3D's own CMake sets it), so results are bit-identical everywhere. The SIMD kernel uses only
fully specified SIMD128 instructions (no relaxed SIMD). In our checks the scalar and SIMD builds, and Node and headless
Edge, produced bit-identical simulations (a 500-body mixed pile over 300 steps).

The module imports nothing: Box3D's default log and assert handlers call `printf`, which the build redirects
(`-Dprintf=b3x_printf`) into a log ring the TypeScript side drains, so WASI stdio is never linked. Box3D's timer has no
clock on this target, so `b3World_GetProfile` reports zeros; time steps from JS instead.

Sizes (wasm-opt `-O3`): 675 KB (gzip 273 KB, brotli 218 KB); the scalar build is 687 KB.

## Bridge

Box3D runs in inches (`b3SetLengthUnitsPerMeter(39.37)`), so its tolerances keep their metre-tuned sizes and nothing
crosses the boundary in metres. Only density converts (kg/m³ in, kg/in³ inside). JavaScript never holds Box3D ids:

- Bodies are the caller's slot (`b3x_body_*`): create, destroy, type, damping, gravity scale, sleep, bullet, mass
  overrides (mass, inertia scale, centre; applied once per step for bodies whose shapes changed), locks, transform,
  kinematic target, velocity, forces, impulses, point velocity, mass data, awake state, bounds.
- Shapes are created from a definition block JS fills (`b3x_shape_def`): sphere, capsule, box, hull (raw points or a
  cached `b3x_hull_create` hull, scaled and placed by `b3CreateTransformedHullShape`), mesh (`b3x_mesh_create`) and
  height field (`b3x_heightfield_create`; y-up in its body). The handle is the Box3D shape index plus the caller's
  shape id, checked on every call. `b3x_shape_update` changes geometry, material, density, class and flags in place
  when the type and sensor flag stay the same.
- Collision rules: a 256 x 256 tag-class table applied in Box3D's custom filter callback. Ignore and Trigger pairs
  between solid shapes never form contacts (no response, no events); a sensor reports any pair
  that is not Ignore, sees only moving, non-sensor shapes, and is shrunk by `B3_OVERLAP_SLOP` (spheres, capsules,
  boxes) so a body merely touching its face is outside.
- `b3x_world_step` fills fixed-stride arrays the TS side views without copying: moves (slot, position, rotation,
  fell asleep; dynamic bodies only), sensor begin/end pairs, contact begin records (shape ids, mean manifold point,
  normal A to B, pre-solve approach speed, relative speed), and contact end pairs, all in caller ids. Events for
  destroyed shapes are dropped.
- Queries are batched: `b3x_cast_rays`, `b3x_cast_shapes` (sphere, box, capsule, cylinder/cone point clouds, or a
  body's convex shapes), `b3x_overlap_shapes`, `b3x_overlap_aabb`. A filter (class bitmask, body motions, sensor mode,
  ignored bodies and shapes) is checked in C: a coarse 64-bit category/mask encoding prunes the tree, the exact check
  runs in the cast callback. Hits come back nearest first.
- Character mover: `b3x_mover_move` runs Box3D's plane-solver loop (`b3World_CollideMover`, `b3SolvePlanes`,
  `b3World_CastMover`, `b3ClipVector`) in one call; `b3x_mover_collide` and `b3x_mover_cast` expose the pieces.
- Joints: weld, revolute, spherical, prismatic and distance (`b3x_joint_create`, with springs, limits and motors), plus
  `b3x_world_hash` for determinism checks.

## Threads

The module is single-threaded (`workerCount = 1`). Box3D parallelises a step through `b3WorldDef.enqueueTask` and
`finishTask`, or its own scheduler. Running that in WebAssembly would need:

- A threaded build: `-target wasm32-wasi-threads` (or `-pthread -matomics -mbulk-memory`) with an imported, shared
  `WebAssembly.Memory` (`--import-memory --shared-memory --max-memory=...`), per-thread stacks and TLS, and a host
  `wasi_thread_spawn` (or enqueue/finish callbacks) that runs Box3D's task function pointers in worker instances
  sharing that memory.
- Node: `worker_threads` plus a shared memory; no special setup.
- Browsers: `SharedArrayBuffer`, which needs cross-origin isolation: `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`) on the page, with every cross-origin subresource
  served with CORS or CORP, on both the Vite dev server and the production host.
- Box3D is deterministic regardless of worker count, so threads would not break server/client agreement.

At the measured costs (5,000 colliding boxes in about 1.3 ms a step), an MMO server is better served by running
separate worlds (zones) in separate workers, each with its own module instance, which needs none of the above.

## Double precision

`-DBOX3D_DOUBLE_PRECISION` (the `double` variant) stores world positions as doubles for large worlds. The bridge
already passes positions as doubles, so switching is a build flag. Measured: +3 KB module, step time within noise
of single precision, about 8% more memory. Double and single builds give different results, so server and clients
must ship the same one.
