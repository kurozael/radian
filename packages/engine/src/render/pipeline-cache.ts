import { Log } from "../core/log.ts";

/**
 * Pipelines compiling ahead of use, across every {@link LazyPipelines} (the renderer adds its material pipelines in
 * {@link Renderer.pendingPipelines}). Loading screens wait for it to reach zero so nothing compiles in play.
 */
export const PipelineCompiles = {
  /** Compiles started by {@link LazyPipelines.warm} that have not finished. */
  pending: 0,
};

/**
 * Pipelines compiled on first use, or ahead of it. {@link get} is the draw-time path: it returns the pipeline for a
 * key, creating it synchronously if nothing compiled it yet (the GPU process then compiles while the frame waits, a
 * first-sight hitch). {@link warm} starts the same pipeline through the device's async creation during a loading
 * screen, so the first {@link get} finds it ready. One pipeline per key either way: a `layout: "auto"` pipeline's
 * bind groups only fit the pipeline object they were made from.
 */
export class LazyPipelines<K, P extends GPURenderPipeline | GPUComputePipeline> {
  /** Compiled pipelines by key. */
  private readonly ready = new Map<K, P>();

  /** Async compiles in flight by key. */
  private readonly warming = new Map<K, Promise<void>>();

  /**
   * @param label Name for error messages.
   * @param create Creates the pipeline for a key synchronously.
   * @param createAsync Creates the same pipeline asynchronously.
   */
  constructor(
    private readonly label: string,
    private readonly create: (key: K) => P,
    private readonly createAsync: (key: K) => Promise<P>,
  ) {}

  /** The pipeline for `key`, compiled now if neither a draw nor {@link warm} compiled it before. */
  get(key: K): P {
    let pipeline = this.ready.get(key);
    if (!pipeline) {
      pipeline = this.create(key);
      this.ready.set(key, pipeline);
    }

    return pipeline;
  }

  /** Whether the pipeline for `key` is compiled. */
  has(key: K): boolean {
    return this.ready.has(key);
  }

  /** Compile the pipeline for `key` asynchronously unless it is compiled or compiling; resolves when it is ready. */
  warm(key: K): Promise<void> {
    if (this.ready.has(key))
      return Promise.resolve();

    let task = this.warming.get(key);
    if (task)
      return task;

    PipelineCompiles.pending++;
    task = this.createAsync(key)
      .then((pipeline) => {
        // A draw that could not wait compiled it synchronously meanwhile: keep that one, bind groups may use it.
        if (!this.ready.has(key))
          this.ready.set(key, pipeline);
      })
      .catch((error: unknown) => {
        Log.error(`Pipeline ${this.label} failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        PipelineCompiles.pending = Math.max(0, PipelineCompiles.pending - 1);
        this.warming.delete(key);
      });
    this.warming.set(key, task);
    return task;
  }

  /** Forget every pipeline (a device change); compiles in flight still finish but are dropped. */
  clear(): void {
    this.ready.clear();
    this.warming.clear();
  }
}

/** Compute pipelines by key, described by `describe` (called once per compile). */
export function lazyComputePipelines<K>(device: GPUDevice, label: string, describe: (key: K) => GPUComputePipelineDescriptor): LazyPipelines<K, GPUComputePipeline> {
  return new LazyPipelines<K, GPUComputePipeline>(
    label,
    (key) => device.createComputePipeline(describe(key)),
    (key) => (typeof device.createComputePipelineAsync === "function" ? device.createComputePipelineAsync(describe(key)) : Promise.resolve(device.createComputePipeline(describe(key)))),
  );
}

/** Render pipelines by key, described by `describe` (called once per compile). */
export function lazyRenderPipelines<K>(device: GPUDevice, label: string, describe: (key: K) => GPURenderPipelineDescriptor): LazyPipelines<K, GPURenderPipeline> {
  return new LazyPipelines<K, GPURenderPipeline>(
    label,
    (key) => device.createRenderPipeline(describe(key)),
    (key) => (typeof device.createRenderPipelineAsync === "function" ? device.createRenderPipelineAsync(describe(key)) : Promise.resolve(device.createRenderPipeline(describe(key)))),
  );
}

/**
 * A shader module per key, created once and shared by a key's sync and async compiles, with WGSL errors logged
 * (`label(key)` names it).
 */
export function shaderModules<K>(device: GPUDevice, label: (key: K) => string, code: (key: K) => string): (key: K) => GPUShaderModule {
  const modules = new Map<K, GPUShaderModule>();
  return (key) => {
    let module = modules.get(key);
    if (!module) {
      const name = label(key);
      module = device.createShaderModule({ label: name, code: code(key) });
      if (typeof module.getCompilationInfo === "function") {
        void module.getCompilationInfo().then((info) => {
          for (const message of info.messages)
            if (message.type === "error")
              Log.error(`WGSL ${name}:${message.lineNum}:${message.linePos} ${message.message}`);
        });
      }
      modules.set(key, module);
    }

    return module;
  };
}
