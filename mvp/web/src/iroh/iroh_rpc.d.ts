/* tslint:disable */
/* eslint-disable */
/**
 * The `ReadableStreamType` enum.
 *
 * *This API requires the following crate features to be activated: `ReadableStreamType`*
 */

export type ReadableStreamType = "bytes";

export class IntoUnderlyingByteSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableByteStreamController): Promise<any>;
    start(controller: ReadableByteStreamController): void;
    readonly autoAllocateChunkSize: number;
    readonly type: ReadableStreamType;
}

export class IntoUnderlyingSink {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    abort(reason: any): Promise<any>;
    close(): Promise<any>;
    write(chunk: any): Promise<any>;
}

export class IntoUnderlyingSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableStreamDefaultController): Promise<any>;
}

export class IrohRpc {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Close all connections and the endpoint.
     */
    close(): Promise<any>;
    /**
     * Resolves once connected to a home relay.
     */
    online(): Promise<any>;
    /**
     * The home relay, once connected to one.
     */
    relayUrl(): string | undefined;
    /**
     * Send `body` to `endpoint_id` through `relay_url` and resolve with the reply.
     */
    request(endpoint_id: string, relay_url: string, body: Uint8Array | number[]): Promise<any>;
    /**
     * Answer incoming requests: `handler(requestBytes, remoteId)` returns a Promise of reply bytes.
     */
    serve(handler: Function): void;
    /**
     * The IP addresses this endpoint would share with peers: always empty (relay only).
     */
    sharedIpAddrs(): string[];
    /**
     * This endpoint's id (its public key).
     */
    readonly id: string;
}

/**
 * Bind a relay-only endpoint with a fresh key. `relay_urls` empty means iroh's public relays.
 */
export function bindIrohRpc(relay_urls: string[]): Promise<IrohRpc>;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_intounderlyingbytesource_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsink_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsource_free: (a: number, b: number) => void;
    readonly __wbg_irohrpc_free: (a: number, b: number) => void;
    readonly bindIrohRpc: (a: number, b: number) => any;
    readonly intounderlyingbytesource_autoAllocateChunkSize: (a: number) => number;
    readonly intounderlyingbytesource_cancel: (a: number) => void;
    readonly intounderlyingbytesource_pull: (a: number, b: any) => any;
    readonly intounderlyingbytesource_start: (a: number, b: any) => void;
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly intounderlyingbytesource_type: (a: number) => number;
    readonly intounderlyingsink_abort: (a: number, b: any) => any;
    readonly intounderlyingsink_close: (a: number) => any;
    readonly intounderlyingsink_write: (a: number, b: any) => any;
    readonly intounderlyingsource_cancel: (a: number) => void;
    readonly intounderlyingsource_pull: (a: number, b: any) => any;
    readonly irohrpc_close: (a: number) => any;
    readonly irohrpc_id: (a: number) => [number, number];
    readonly irohrpc_online: (a: number) => any;
    readonly irohrpc_relayUrl: (a: number) => [number, number];
    readonly irohrpc_request: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly irohrpc_serve: (a: number, b: any) => void;
    readonly irohrpc_sharedIpAddrs: (a: number) => [number, number];
    readonly wasm_bindgen_d66d37d69b3dda9f___convert__closures_____invoke___js_sys_a3f0caa187de4fc0___Function_fn_wasm_bindgen_d66d37d69b3dda9f___JsValue_____wasm_bindgen_d66d37d69b3dda9f___sys__Undefined___js_sys_a3f0caa187de4fc0___Function_fn_wasm_bindgen_d66d37d69b3dda9f___JsValue_____wasm_bindgen_d66d37d69b3dda9f___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_d66d37d69b3dda9f___convert__closures_____invoke___wasm_bindgen_d66d37d69b3dda9f___JsValue__core_9b3796e30d99ddb7___result__Result_____wasm_bindgen_d66d37d69b3dda9f___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_d66d37d69b3dda9f___convert__closures_____invoke___wasm_bindgen_d66d37d69b3dda9f___JsValue______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_d66d37d69b3dda9f___convert__closures_____invoke___web_sys_56cc72c97edf375___features__gen_CloseEvent__CloseEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_d66d37d69b3dda9f___convert__closures_____invoke___web_sys_56cc72c97edf375___features__gen_MessageEvent__MessageEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_d66d37d69b3dda9f___convert__closures_____invoke_______true_: (a: number, b: number) => void;
    readonly wasm_bindgen_d66d37d69b3dda9f___convert__closures_____invoke_______true__1_: (a: number, b: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
