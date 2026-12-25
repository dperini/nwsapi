export type AotDocumentMode = 'html-standards' | 'xml' | 'auto'

export interface AotCompileOptions {
  mode?: AotDocumentMode
  helperPrefix?: string
}

export declare class AotUnsupportedError extends Error {
  public constructor(message: string)
}

export interface AotDiagnostic {
  level: 'warning' | 'error'
  code: string
  message: string
  selector: string
}

export interface AotCompiledSelector {
  code: string
  imports: string[]
  seedKind: 0 | 1 | 2 | 3
  seedVal: string | null
  diagnostics: AotDiagnostic[]
}

export interface AotPluginOptions {
  mode?: AotDocumentMode
  runtimeImport?: string
  identifiers?: readonly string[]
  include?: RegExp
  onDiagnostic?: (diagnostic: AotDiagnostic, id: string) => void
}

export interface AotTransformResult {
  code: string
  map: null
  transformed: number
  diagnostics: AotDiagnostic[]
}

export interface EsbuildPluginLike {
  name: string
  setup(build: {
    onLoad(
      options: { filter: RegExp },
      callback: (args: {
        path: string
      }) => { contents: string; loader?: string } | null,
    ): void
  }): void
}

export declare function compileSelectorAot(
  selector: string,
  options?: AotCompileOptions,
): AotCompiledSelector

export declare function transformAotSource(
  code: string,
  id: string,
  options?: AotPluginOptions,
): AotTransformResult | null

export declare function createNwsapiAotPlugin(options?: AotPluginOptions): {
  name: string
  enforce: 'pre'
  transform(code: string, id: string): { code: string; map: null } | null
  vite(): {
    name: string
    enforce: 'pre'
    transform(code: string, id: string): { code: string; map: null } | null
  }
  rollup(): {
    name: string
    transform(code: string, id: string): { code: string; map: null } | null
  }
  esbuild(): EsbuildPluginLike
}
