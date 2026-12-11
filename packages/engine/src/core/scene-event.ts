import { Component } from "./component.ts";
import { Game } from "./game.ts";
import { Log } from "./log.ts";
import type { Scene } from "./scene.ts";

/**
 * Engine `ISceneEvent<T>.Post`: call `fn` on every GameObjectSystem and every enabled component of the scene that
 * implements an event interface. TypeScript interfaces have no runtime identity, so the interface is passed as its
 * guard (`ISceneEvent.post(isGalaxyEvent, (x) => x.onGalaxyLoaded())`). A listener that throws is logged and the
 * rest still run.
 */
export const ISceneEvent = {
  /** Post an event to the active scene (or `scene`). */
  post<T>(guard: (value: unknown) => value is T, fn: (target: T) => void, scene: Scene | null = Game.activeScene): void {
    if (!scene)
      return;

    const call = (target: T) => {
      try {
        fn(target);
      } catch (error) {
        Log.error("Scene event listener failed", error);
      }
    };

    for (const system of scene.systems) {
      if (guard(system))
        call(system);
    }

    for (const component of scene.getAllComponents(Component, false)) {
      if (guard(component))
        call(component);
    }
  },
};
