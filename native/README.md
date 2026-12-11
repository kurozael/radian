# Native code (WebAssembly kernels)

Hot loops that are worth taking out of JavaScript, compiled to WebAssembly and shipped inside the TypeScript
packages. Everything here is optional at run time: every kernel has a pure-TypeScript fallback behind the same
interface, and the built modules are committed, so a checkout without Rust (or Zig) builds, tests and runs.

| Path | What | Built by |
| --- | --- | --- |
| `Cargo.toml`, `crates/*` | Cargo workspace, one crate per Rust kernel | `npm run build:wasm` (cargo) |
| `crates/aoi` | `vast-aoi`: the host's area-of-interest refresh for `@vast/entities` | |
| `box3d/` | Box3D physics (vendored C) and its batch bridge, owned by the physics backend | `npm run build:box3d` (Zig), also run by `build:wasm` |

## Building

```sh
npm run build:wasm                      # every crate, then Box3D if its sources changed
npm run build:wasm -- --crate vast-aoi  # one crate (--crate box3d forces a Box3D rebuild)
npm run build:wasm -- --check           # fail if any committed module is stale; needs no Rust or Zig
npm run build:wasm -- --no-opt          # skip wasm-opt
```

- Rust: rustup's stable toolchain with the `wasm32-unknown-unknown` target (`rust-toolchain.toml` asks rustup for
  both). The script finds `cargo` on `PATH` or in `~/.cargo/bin`, so `PATH` need not be set up.
- `wasm-opt` is optional (the `binaryen` devDependency, `PATH`, `$WASM_OPT` or `--wasm-opt <path>`); it roughly
  halves module size. Without it cargo's output is used as is.
- `cargo test` in this folder runs the kernels' host unit tests (native target, no WebAssembly involved).

Release profile (`Cargo.toml`): `opt-level = 3`, fat LTO, one codegen unit, `panic = "abort"`, stripped. The wasm32
target adds WASM SIMD (`+simd128`: Node 24, Chrome/Edge 91+, Firefox 89+, Safari 16.4+) and a 64 KB shadow stack
(`.cargo/config.toml`).

## Output: committed, embedded modules

Each crate names its output in `Cargo.toml`:

```toml
[package.metadata.vast]
wasm-module = "games/vast/libraries/entities/src/interest/aoi-kernel.wasm.ts"
```

The build writes that file: an `EmbeddedWasm` record (`@vast/engine`) with the module as base64 plus a hash of the
crate's sources and the workspace build settings. Embedding instead of shipping `.wasm` files means the module loads
unchanged in Node (tsx), vitest, Vite and the esbuild server bundle without any of them locating, copying or fetching
a file - the same choice Box3D's build makes. The cost is a third more bytes than the raw module, and
kernels are a few KB. `tools/native/wasm-crates.test.ts` fails when a crate's sources change without a rebuild, so a
stale module cannot be committed unnoticed.

## Writing a kernel

- `#![no_std]` on wasm32 (std on the host for `cargo test`), no allocator, no wasm-bindgen. Export plain
  `#[unsafe(no_mangle)] extern "C"` functions taking byte offsets and scalars.
- TypeScript owns the memory: it lays its arrays out from `LinearMemory.base` (past the module's data and stack),
  writes a `#[repr(C)]` header of offsets and lengths, and passes the header's offset. Growing re-lays the arrays
  out and replaces the buffer, so typed views are re-created afterwards (`LinearMemory.reserve`).
- Keep the boundary coarse: a call costs ~10-20 ns, so call once per tick or per AOI over thousands of elements,
  never per entity, and mirror state into linear memory at the point it changes (the AOI kernel's positions are
  written by the position setter) rather than copying every tick.
- Put the algorithm in safe functions over slices and keep the `extern "C"` wrappers thin; that is what the host
  unit tests exercise.
- Port the kernel line for line to TypeScript over the same layout (`HeapLinearMemory`), load the module with
  `NativeModule` (`instantiateSync` in Node, `instantiate` / `compile` to preload in browsers) and fall back to the
  port when it returns null. Test that both produce identical results. `VAST_NATIVE=0` (Node) or `?native=0`
  (browser) forces every fallback.

## `vast-aoi`

The periodic area-of-interest refresh (`EntitySystem.refreshAOI`). The host mirrors each entity's position, interest
radius, interest flags and location id into flat arrays, and keeps one known-entity bitset row per connection AOI
(maintained by `ConnectionAOI.markKnown` / `forgetKnown`). Per refreshed AOI it makes two calls: `aoi_scan` marks
every interesting entity at the root and in the AOI's location chain (from a location-sorted member index that
`aoi_rebuild_members` rebuilds after spawns, despawns and relocations) and lists the ones the AOI does not know yet;
`aoi_forget` lists known, non-global entities it no longer wants. The interest test uses the same f64 operations in
the same order as `ConnectionAOI.isInterestedIn`, so it is bit-exact with the TypeScript port and the original scan.
See `games/vast/libraries/entities/src/interest/` and `docs/performance.md` for the measurements.
