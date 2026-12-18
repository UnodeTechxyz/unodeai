/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the few WebAssembly calls the image decoders make, typed without the DOM library
 *--------------------------------------------------------------------------------------------*/

/** A compiled WebAssembly module, as Node's global WebAssembly.compile returns it. */
export interface WasmModule { readonly __compiledWebAssemblyModule: never }

interface WasmApi {
  compile(bytes: Uint8Array): Promise<WasmModule>;
  Module: abstract new (...args: never[]) => WasmModule;
}

export const wasm = (globalThis as unknown as { WebAssembly: WasmApi }).WebAssembly;

export function isWasmModule(value: unknown): value is WasmModule {
  return value instanceof wasm.Module;
}
