// The WebAssembly JavaScript API for the Node (non-DOM) TypeScript project. Node has the global at runtime but
// @types/node does not declare it; the browser project gets it from lib.dom.d.ts, so tsconfig.web.json excludes
// this file. A subset of lib.dom.d.ts's declarations (TypeScript, Apache-2.0), kept in the same shape.

declare global {
  namespace WebAssembly {
    /** Thrown when a module fails to decode or validate. */
    interface CompileError extends Error {}

    /** Constructor of {@link CompileError}. */
    var CompileError: {
      prototype: CompileError;
      new (message?: string): CompileError;
      (message?: string): CompileError;
    };

    /** Thrown when instantiation fails to link the imports. */
    interface LinkError extends Error {}

    /** Constructor of {@link LinkError}. */
    var LinkError: {
      prototype: LinkError;
      new (message?: string): LinkError;
      (message?: string): LinkError;
    };

    /** Thrown when a module traps at run time. */
    interface RuntimeError extends Error {}

    /** Constructor of {@link RuntimeError}. */
    var RuntimeError: {
      prototype: RuntimeError;
      new (message?: string): RuntimeError;
      (message?: string): RuntimeError;
    };

    /** A global variable shared with a module. */
    interface Global<T extends ValueType = ValueType> {
      /** The current value. */
      value: ValueTypeMap[T];
      /** The current value. */
      valueOf(): ValueTypeMap[T];
    }

    /** Constructor of {@link Global}. */
    var Global: {
      prototype: Global;
      new <T extends ValueType = ValueType>(descriptor: GlobalDescriptor<T>, v?: ValueTypeMap[T]): Global<T>;
    };

    /** An instantiated module. */
    interface Instance {
      /** The instance's exports. */
      readonly exports: Exports;
    }

    /** Constructor of {@link Instance} (synchronous instantiation). */
    var Instance: {
      prototype: Instance;
      new (module: Module, importObject?: Imports): Instance;
    };

    /** A module's linear memory. */
    interface Memory {
      /** The current buffer; replaced (and the old one detached) by {@link grow}. */
      readonly buffer: ArrayBuffer;
      /** Grow by `delta` 64 KiB pages; returns the previous size in pages. */
      grow(delta: AddressValue): AddressValue;
    }

    /** Constructor of {@link Memory}. */
    var Memory: {
      prototype: Memory;
      new (descriptor: MemoryDescriptor): Memory;
    };

    /** A compiled, stateless module. */
    interface Module {}

    /** Constructor of {@link Module} (synchronous compilation) and module reflection. */
    var Module: {
      prototype: Module;
      new (bytes: ArrayBufferView<ArrayBuffer> | ArrayBuffer): Module;
      customSections(moduleObject: Module, sectionName: string): ArrayBuffer[];
      exports(moduleObject: Module): ModuleExportDescriptor[];
      imports(moduleObject: Module): ModuleImportDescriptor[];
    };

    /** A table of references shared with a module. */
    interface Table {
      /** Number of elements. */
      readonly length: AddressValue;
      /** The element at `index`. */
      get(index: AddressValue): any;
      /** Grow by `delta` elements; returns the previous length. */
      grow(delta: AddressValue, value?: any): AddressValue;
      /** Set the element at `index`. */
      set(index: AddressValue, value?: any): void;
    }

    /** Constructor of {@link Table}. */
    var Table: {
      prototype: Table;
      new (descriptor: TableDescriptor, value?: any): Table;
    };

    /** {@link Global} construction options. */
    interface GlobalDescriptor<T extends ValueType = ValueType> {
      /** Whether the global can be written. */
      mutable?: boolean;
      /** Value type. */
      value: T;
    }

    /** {@link Memory} construction options. */
    interface MemoryDescriptor {
      /** Index type. */
      address?: AddressType;
      /** Initial size in pages. */
      initial: AddressValue;
      /** Maximum size in pages. */
      maximum?: AddressValue;
      /** Whether the memory is shared between agents. */
      shared?: boolean;
    }

    /** One export of a compiled module. */
    interface ModuleExportDescriptor {
      /** What is exported. */
      kind: ImportExportKind;
      /** Export name. */
      name: string;
    }

    /** One import of a compiled module. */
    interface ModuleImportDescriptor {
      /** What is imported. */
      kind: ImportExportKind;
      /** Import module name. */
      module: string;
      /** Import name. */
      name: string;
    }

    /** {@link Table} construction options. */
    interface TableDescriptor {
      /** Index type. */
      address?: AddressType;
      /** Element type. */
      element: TableKind;
      /** Initial length. */
      initial: AddressValue;
      /** Maximum length. */
      maximum?: AddressValue;
    }

    /** JavaScript type of each value type. */
    interface ValueTypeMap {
      /** Function reference. */
      anyfunc: Function;
      /** External reference. */
      externref: any;
      /** 32-bit float. */
      f32: number;
      /** 64-bit float. */
      f64: number;
      /** 32-bit integer. */
      i32: number;
      /** 64-bit integer. */
      i64: bigint;
      /** SIMD vector (not representable in JavaScript). */
      v128: never;
    }

    /** The result of compiling and instantiating bytes in one step. */
    interface WebAssemblyInstantiatedSource {
      /** The instance. */
      instance: Instance;
      /** The compiled module. */
      module: Module;
    }

    type AddressType = "i32" | "i64";
    type ImportExportKind = "function" | "global" | "memory" | "table" | "tag";
    type TableKind = "anyfunc" | "externref";
    type AddressValue = number;
    type ExportValue = Function | Global | Memory | Table;
    type Exports = Record<string, ExportValue>;
    type ImportValue = ExportValue | number;
    type Imports = Record<string, ModuleImports>;
    type ModuleImports = Record<string, ImportValue>;
    type ValueType = keyof ValueTypeMap;

    /** Compile bytes asynchronously. */
    function compile(bytes: ArrayBufferView<ArrayBuffer> | ArrayBuffer): Promise<Module>;
    /** Compile and instantiate bytes asynchronously. */
    function instantiate(bytes: ArrayBufferView<ArrayBuffer> | ArrayBuffer, importObject?: Imports): Promise<WebAssemblyInstantiatedSource>;
    /** Instantiate a compiled module asynchronously. */
    function instantiate(moduleObject: Module, importObject?: Imports): Promise<Instance>;
    /** Whether bytes are a valid module. */
    function validate(bytes: ArrayBufferView<ArrayBuffer> | ArrayBuffer): boolean;
}
}

export {};
