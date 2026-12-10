export type IngestionProgressEvent =
  | { phase: "scanning"; status: "start" | "done"; total: number }
  | { phase: "parsing"; status: "progress" | "done"; processed: number; total: number }
  | { phase: "resolving"; status: "done"; symbols: number; dependencies: number }
  | { phase: "linking"; status: "start" | "done"; slices: number };

export interface IngestionMetrics {
  domains_processed: number;
  files_scanned: number;
  files_updated: number;
  files_skipped: number;
  symbols_indexed: number;
  dependencies_indexed: number;
  /** Indexed-file parse attempts across this sync, including recovered retries; excludes semantic extraction. */
  parser_invocations: number;
  duration_ms: number;
  pruned_domains?: string[];
  stage_timings_ms?: {
    scan_ms: number;
    parse_ms: number;
    commit_ms: number;
    slice_ms: number;
  };
}

export interface IngestionRunOptions {
  verifyContent?: boolean;
  rebuild?: boolean;
  pruneEmpty?: boolean;
  signal?: AbortSignal;
  onProgress?: (info: IngestionProgressEvent) => void;
}

export interface IngestionWorkState {
  parserInvocations: number;
  prevSyncComplete: boolean;
}

export interface VerifiedFileEntry {
  ctime: number;
  hash: string;
}
