import type {
  ArchetypeKind,
  DomainConfig,
  DomainRecord,
  ExtractedDependency,
  ExtractedSymbol,
  FileRecord,
  ParsedFileAST,
} from "../../types/index.ts";
import type { SliceCatalogRepository } from "../resolver/slice-catalog.ts";

export type IngestionProgressEvent =
  | { phase: "scanning"; status: "start" | "done"; total: number }
  | {
      phase: "parsing";
      status: "progress" | "done";
      processed: number;
      total: number;
    }
  | {
      phase: "resolving";
      status: "done";
      symbols: number;
      dependencies: number;
    }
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
  preserveOnFingerprintMismatch?: boolean;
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

export interface IngestionParserEngine {
  parseFile(filePath: string, content: string): Promise<ParsedFileAST>;
}

export interface IngestionRepository extends SliceCatalogRepository {
  readonly files: {
    deleteFilesNotInPaths(domainId: number, activePaths: string[]): number;
  };
  checkpoint(): void;
  getWorkspaceRevision(): number;
  bumpWorkspaceRevision(): number;
  getAllDomains(): DomainRecord[];
  upsertDomain(
    name: string,
    config: DomainConfig,
    workspaceRoot?: string,
  ): number;
  pruneDomainsNotIn(activeNames: string[]): {
    prunedDomains: number;
    removedFiles: number;
  };
  pruneEmptyDomains(): { prunedDomains: string[] };
  getFileByPath(path: string): FileRecord | null | undefined;
  upsertFile(
    domainId: number,
    path: string,
    archetype: ArchetypeKind,
    contentHash: string,
    lineCount: number,
    mtimeMs?: number,
    sizeBytes?: number,
  ): number;
  updateFileMetadataOnly(id: number, mtimeMs: number, sizeBytes: number): void;
  deleteFileByPath(path: string): void;
  replaceFileSymbols(fileId: number, symbols: ExtractedSymbol[]): void;
  replaceFileDependencies(
    fileId: number,
    deps: Array<ExtractedDependency & { resolved_target_file?: string | null }>,
  ): void;
  getDependencyResolutionRows(options?: {
    filePaths?: string[];
    includeNullInternal?: boolean;
  }): Array<{
    id: number;
    source_file: string;
    target: string;
    statement: string;
    is_external: number;
    resolved_target_file: string | null;
  }>;
  updateResolvedTargetFiles(
    updates: ReadonlyArray<{ id: number; resolved_target_file: string | null }>,
  ): void;
  countVerticalSlices(): number;
}
