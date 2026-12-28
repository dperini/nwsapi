import type { NativeQueryBinding } from '../native/types.mts'

export interface WasmSharedSoaExports {
  memory: WebAssembly.Memory
  SharedSoaBuffer: new (capacity: number) => WasmSharedSoaBufferHandle
}

export interface WasmSharedSoaOptions {
  /**
   * Opt in to zero-copy aliasing of `SoaSnapshot` TypedArrays directly onto
   * `wasm.memory.buffer` on a non-`SharedArrayBuffer` `WebAssembly.Memory`.
   */
  dedicatedMemory?: boolean
}

export interface WasmSharedSoaBufferHandle {
  capacity: () => number
  len: () => number
  reserve: (minCapacity: number) => void
  set_len: (len: number) => void
  slab_ptr?: () => number
  column_stride?: () => number
  parent_idx_ptr: () => number
  tag_id_ptr: () => number
  tag_id_u8_ptr?: () => number
  id_id_ptr: () => number
  class_bits_ptr: () => number
  class_bits_hi_ptr?: () => number
  bloom_lo_ptr: () => number
  bloom_hi_ptr: () => number
  result_ptr: () => number
  filter_simd: (
    start: number,
    end: number,
    wantTag: number,
    wantClassMask: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ) => number
  filter_simd_v2?: (
    start: number,
    end: number,
    wantTag: number,
    wantClassLo: number,
    wantClassHi: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ) => number
  filter_simd_compact?: (
    start: number,
    end: number,
    wantTag: number,
    wantClassMask: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ) => number
  free?: () => void
}

export type HostPlan = { free(): void }

export type WasmSnapshot = {
  set_ids_dupes(enabled: boolean): void
  set_route_planner(enabled: boolean): void
  set_route_planner_host(host: string | undefined): void
  push_node(
    parent: number | undefined,
    tag: string | undefined,
    namespace: string | undefined,
    text: boolean,
    document: boolean,
    shadowRoot: boolean,
  ): boolean
  push_nodes_flat?(meta: Uint32Array, stringsUtf8: Uint8Array): number
  push_attrs_and_flags_flat?(
    attrMeta: Uint32Array,
    attrUnits: Uint16Array,
    nodeFlags: Uint32Array,
  ): boolean
  patch_attribute?(index: number, name: string, value?: string): boolean
  set_attribute(
    index: number,
    namespace: Uint16Array | undefined,
    name: Uint16Array,
    value: Uint16Array,
  ): boolean
  set_form_property(index: number, checked: boolean, value: boolean): boolean
  set_target(index: number, value: boolean): boolean
  set_custom_element_defined(index: number, value: boolean): boolean
  set_directionality(index: number, direction: string): boolean
  set_has_child(index: number, value: boolean): boolean
  set_has_offset_dimensions(index: number, value: boolean): boolean
  set_host_states(index: number, states: string[]): boolean
  query(
    method: string,
    plan: HostPlan,
    index: number,
    bulkHasPlanner?: NativeQueryBinding['bulkHasPlanner'],
  ): Uint32Array | undefined
  query_into_slab?(
    method: string,
    plan: HostPlan,
    index: number,
    bulkHasPlanner?: NativeQueryBinding['bulkHasPlanner'],
  ): number
  query_into_slab_fast?(methodId: number, plan: HostPlan, index: number): number
  result_ptr?(): number
  free(): void
}

/**
 * Exports of an initialized browser WebAssembly selector module.
 */
export type WasmQueryModule = {
  compile_host_selector(
    selector: Uint16Array,
    jqueryEnabled: boolean,
    forgiving: boolean,
    notEqualOperator: boolean,
    customOperator?: string,
  ): HostPlan | undefined
  compile_host_selector_with_operator_grammar?(
    selector: Uint16Array,
    jqueryEnabled: boolean,
    forgiving: boolean,
    notEqualOperator: boolean,
    customOperator: string | undefined,
    grammar: string,
  ): HostPlan | undefined
  BrowserSnapshot: new (
    xmlDocument: boolean,
    quirksDocument?: boolean,
  ) => WasmSnapshot
  memory?: WebAssembly.Memory
  SharedSoaBuffer?: new (capacity: number) => WasmSharedSoaBufferHandle
}
