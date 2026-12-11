import { Log } from "../core/log.ts";
import type { PhysicsBackend } from "./backend.ts";
import { CollisionRules } from "./collision-rules.ts";
import { PhysicsSettings } from "../core/engine-settings.ts";
import { ProjectSettings } from "../core/project-settings.ts";

/** Engine works in inches; Box3D is tuned for metres, so backends convert lengths with these. */
export const INCHES_TO_METRES = 0.0254;

/** Metres back to inches. */
export const METRES_TO_INCHES = 1 / INCHES_TO_METRES;

/** Creates a backend; imported lazily so an app only bundles the backend it uses. */
export type PhysicsBackendFactory = () => Promise<PhysicsBackend>;

/**
 * Available backends by name: Box3D (native/box3d). Another backend adds its factory here (or calls
 * {@link Physics.registerBackend} before {@link Physics.init}); `VAST_PHYSICS_BACKEND` (Node), `?physicsBackend=`
 * (browser) or {@link Physics.backendName} picks one.
 */
const BACKENDS = new Map<string, PhysicsBackendFactory>([
  ["box3d", async () => new (await import("./box3d/box3d-backend.ts")).Box3DBackend()],
]);

/** The backend name from the environment: `VAST_PHYSICS_BACKEND` in Node and vitest, `?physicsBackend=` in a browser. */
function environmentBackend(): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (env?.VAST_PHYSICS_BACKEND)
    return env.VAST_PHYSICS_BACKEND;

  const search = (globalThis as { location?: { search?: string } }).location?.search;
  return (typeof search === "string" && /[?&]physicsBackend=([\w-]+)/.exec(search)?.[1]) || undefined;
}

/**
 * Starts the physics runtime. Loading a backend compiles WASM asynchronously, so apps call {@link init} during startup
 * (after setting the asset provider, alongside renderer setup) before scenes simulate. Physics components enabled
 * earlier wait for it through {@link whenReady} instead of failing, so module evaluation and code hotload never block.
 */
export class Physics {
  /**
   * Backend {@link init} loads. Defaults to `VAST_PHYSICS_BACKEND` (or `?physicsBackend=`), else "box3d".
   */
  static backendName = environmentBackend() ?? "box3d";

  /** Collision steps per tick multiplier new physics worlds start with (Project Settings > Physics > Sub Steps). */
  static subSteps = 1;

  /** The loaded backend. */
  private static loaded: PhysicsBackend | null = null;

  /** The first {@link init} call's promise. */
  private static loading: Promise<void> | null = null;

  /** Callbacks waiting for {@link init}. */
  private static readonly waiting: Array<() => void> = [];

  /** True once the backend has loaded. */
  static get isReady(): boolean {
    return Physics.loaded !== null;
  }

  /** The loaded backend. Throws before {@link init} has finished. */
  static get backend(): PhysicsBackend {
    const backend = Physics.loaded;
    if (!backend)
      throw new Error("Physics is not initialised - await Physics.init() during startup");

    return backend;
  }

  /** Names of the registered backends. */
  static get backendNames(): string[] {
    return [...BACKENDS.keys()];
  }

  /** Register (or replace) a backend factory under `name`. */
  static registerBackend(name: string, factory: PhysicsBackendFactory): void {
    BACKENDS.set(name, factory);
  }

  /**
   * Load the backend once, and the project's collision rules (`config/collision.json`) from the asset provider. Safe to
   * call from every entry point; later calls share the first load. `backend` overrides {@link backendName}.
   */
  static init(backend?: string): Promise<void> {
    if (backend && Physics.loading && backend !== Physics.backendName)
      Log.warning(`Physics already initialised with ${Physics.backendName}; ${backend} ignored`);

    if (backend && !Physics.loading)
      Physics.backendName = backend;

    Physics.loading ??= (async () => {
      // Sub steps come from the project's Physics settings (`config/physics.json`).
      const settings = await ProjectSettings.load(PhysicsSettings);
      Physics.subSteps = Math.max(1, Math.trunc(settings.subSteps) || 1);

      const factory = BACKENDS.get(Physics.backendName);
      if (!factory)
        throw new Error(`Unknown physics backend "${Physics.backendName}" (known: ${Physics.backendNames.join(", ")})`);

      const [created] = await Promise.all([factory(), CollisionRules.load()]);
      await created.load();
      Physics.loaded = created;
      for (const callback of Physics.waiting.splice(0)) {
        try {
          callback();
        } catch (error) {
          Log.error("Physics ready callback failed", error);
        }
      }
    })();

    return Physics.loading;
  }

  /** Run `callback` now when physics is ready, otherwise as soon as {@link init} finishes. */
  static whenReady(callback: () => void): void {
    if (Physics.loaded)
      callback();
    else
      Physics.waiting.push(callback);
  }
}
