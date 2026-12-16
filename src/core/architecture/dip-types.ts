export interface DipBindingFinding {
  file: string;
  domain: string;
  layer: string;
  line: number;
  owner: string;
  member: string;
  target_type: string;
  classification:
    | "interface"
    | "concrete_local"
    | "concrete_cross_domain"
    | "concrete_external";
  target_file?: string;
  target_domain?: string;
  intra_package_layer_bypass?: boolean;
}

interface DipLayerSummary {
  layer: string;
  interface_count: number;
  concrete_count: number;
  compliance_percent: number;
}

export interface DipAuditSummary {
  languages_inspected: string[];
  total_bindings: number;
  interface_bindings: number;
  concrete_bindings: number;
  dip_compliance_ratio: number;
  by_layer: DipLayerSummary[];
  concrete_findings: DipBindingFinding[];
}

export interface RawBinding {
  owner: string;
  member: string;
  targetType: string;
  rawType: string;
  isPointer: boolean;
  line: number;
}

export const COMMON_IGNORED_TYPES = new Set([
  "string",
  "String",
  "str",
  "number",
  "bool",
  "boolean",
  "Boolean",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "uint",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "uintptr",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128",
  "isize",
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "usize",
  "f32",
  "f64",
  "float",
  "float32",
  "float64",
  "complex64",
  "complex128",
  "double",
  "decimal",
  "long",
  "short",
  "byte",
  "rune",
  "char",
  "bytes",
  "void",
  "null",
  "None",
  "any",
  "Any",
  "unknown",
  "never",
  "object",
  "Object",
  "symbol",
  "bigint",
  "mixed",
  "callable",
  "iterable",
  "Self",
  "self",
  "static",
  "error",
  "Error",
  "Context",
  "Duration",
  "Time",
  "Date",
  "RegExp",
  "Buffer",
  "Uint8Array",
  "AbortSignal",
  "AbortController",
  "URL",
  "Mutex",
  "RWMutex",
  "WaitGroup",
  "Once",
  "Request",
  "ResponseWriter",
  "Logger",
  "ILogger",
  "Promise",
  "Task",
  "ValueTask",
  "CancellationToken",
  "Array",
  "ReadonlyArray",
  "List",
  "IList",
  "IEnumerable",
  "IReadOnlyList",
  "Vec",
  "Map",
  "Dictionary",
  "IDictionary",
  "Set",
  "WeakMap",
  "WeakSet",
  "Record",
  "Partial",
  "Required",
  "Readonly",
  "Pick",
  "Omit",
  "Exclude",
  "Extract",
  "NonNullable",
  "ReturnType",
  "Optional",
  "Option",
  "Result",
  "Integer",
  "Long",
  "Double",
  "Float",
]);

export const KNOWN_CONCRETE_INFRA_TYPES = new Set([
  "Pool",
  "Conn",
  "Tx",
  "DB",
  "Client",
  "PrismaClient",
  "Redis",
  "Engine",
  "Echo",
  "Router",
]);
