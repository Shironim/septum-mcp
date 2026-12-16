import type { SeptumRepository } from "../../core/database/repository.ts";

export function resolveToolWorkspaceRoot(options: {
  workspaceRoot?: string;
  workspacePath?: string;
  repo?: Pick<SeptumRepository, "getMeta">;
  fallback?: string;
}): string {
  return (
    options.workspaceRoot ??
    options.workspacePath ??
    options.repo?.getMeta?.("workspace_root") ??
    options.fallback ??
    process.cwd()
  );
}

export function formatToolResponse<
  TPayload extends Record<string, unknown>,
  TMeta extends Record<string, unknown>,
>(
  payload: TPayload,
  options: {
    format?: "text" | "json";
    textFormatter: (payload: Record<string, any>) => string;
    metadata: TMeta;
    isError?: boolean;
    jsonIndent?: number;
  },
) {
  const format = options.format ?? "text";
  const text =
    format === "json"
      ? JSON.stringify(payload, null, options.jsonIndent)
      : options.textFormatter(payload);
  return {
    ...(options.isError ? { isError: true as const } : {}),
    content: [{ type: "text" as const, text }],
    structuredContent: payload,
    metadata: { ...options.metadata, format },
  };
}
