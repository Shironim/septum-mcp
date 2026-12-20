import * as path from "node:path";
import { hasWorkspacePackageDependency } from "./manifest-helpers.ts";
import {
  listSourceFiles,
  type SourceInventory,
} from "../resources/source-inventory.ts";
import type {
  SemanticSliceExtractor,
  VerticalSliceCandidate,
} from "./semantic-extractor.interface.ts";

const NITRO_METHOD_SUFFIX_RE =
  /\.(get|post|put|patch|delete|head|options|trace|connect)$/i;

/**
 * Converts a Nitro/Nuxt file-based server route path (`server/api/**`, `server/routes/**`)
 * into `{ method, uri }`.
 */
export function nitroRouteFileToEndpoint(
  relPath: string,
): { method: string; uri: string } | null {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const match = norm.match(
    /(?:^|.*\/)server\/(api|routes)\/(.+)\.[cm]?[jt]s$/i,
  );
  if (!match) return null;

  const basePrefix = match[1]!.toLowerCase() === "api" ? "/api" : "";
  const rawSegments = match[2]!.split("/").filter(Boolean);
  if (rawSegments.length === 0) return null;

  let method = "ALL";
  const last = rawSegments[rawSegments.length - 1]!;
  const methodMatch = NITRO_METHOD_SUFFIX_RE.exec(last);
  if (methodMatch?.[1]) {
    method = methodMatch[1].toUpperCase();
    rawSegments[rawSegments.length - 1] = last.slice(0, -methodMatch[0].length);
  }

  const uriSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg || rawSeg === "index") continue;
    const catchAll = rawSeg.match(/^\[\.\.\.([^\]]+)\]$/);
    if (catchAll) {
      uriSegments.push(`*${catchAll[1]}`);
      continue;
    }
    const dynamicSeg = rawSeg.match(/^\[([^\]]+)\]$/);
    if (dynamicSeg) {
      uriSegments.push(`:${dynamicSeg[1]}`);
      continue;
    }
    uriSegments.push(rawSeg);
  }

  const suffix = uriSegments.length > 0 ? `/${uriSegments.join("/")}` : "";
  const uri = `${basePrefix}${suffix}` || "/";
  return { method, uri };
}

export class NitroSemanticExtractor implements SemanticSliceExtractor {
  public readonly id = "nitro";
  public readonly name = "Nuxt/Nitro File-Based Server Route Extractor";

  public canHandle(projectRoot: string, framework?: string): boolean {
    if (framework === "nuxt" || framework === "nitro") return true;
    return hasWorkspacePackageDependency(projectRoot, ["nuxt", "nitropack"], {
      workspaceGroups: ["apps", "packages"],
    });
  }

  public async extractSlices(
    projectRoot: string,
    domainId?: number,
    signal?: AbortSignal,
    inventory?: SourceInventory,
  ): Promise<VerticalSliceCandidate[]> {
    const root = path.resolve(projectRoot);
    const routeFiles = listSourceFiles(root, /\.[cm]?[jt]s$/, inventory).filter(
      (f) =>
        !/\.d\.[cm]?ts$/.test(f) &&
        /(?:^|\/)server\/(?:api|routes)\/.+\.[cm]?[jt]s$/i.test(
          f.replace(/\\/g, "/"),
        ),
    );
    if (routeFiles.length === 0) return [];

    const slices: VerticalSliceCandidate[] = [];
    for (const file of routeFiles) {
      signal?.throwIfAborted();
      const relFile = path.relative(root, file).replace(/\\/g, "/");
      const endpoint = nitroRouteFileToEndpoint(relFile);
      if (!endpoint) continue;

      const baseName = path.basename(relFile);
      const slug = endpoint.uri
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const controllerClass = `Nitro${slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : "Root"}`;
      const chain = [
        {
          stage: "route",
          symbol: `${endpoint.method} ${endpoint.uri}`,
          file: relFile,
          line: 1,
          description: "Nuxt/Nitro file-based server route",
          relationship: {
            kind: "declares",
            derivation: "source",
            reason: "Nitro server route filename convention",
          },
        },
        {
          stage: "controller",
          symbol: `${controllerClass}::${endpoint.method}`,
          file: relFile,
          line: 1,
          description: `Nitro ${endpoint.method} Handler`,
          relationship: {
            kind: "route_binding",
            derivation: "source",
            reason: "Nitro file-based server route handler",
          },
        },
      ];

      slices.push({
        domain_id: domainId ?? null,
        feature_key: `nitro.${slug || "root"}.${endpoint.method.toLowerCase()}`,
        http_method: endpoint.method,
        route_uri: endpoint.uri,
        route_name: `${endpoint.method} ${endpoint.uri}`,
        controller_class: controllerClass,
        action_name: baseName,
        controller_file: relFile,
        controller_line: 1,
        architecture_style: "mvc",
        entry_kind: "http_route",
        execution_chain_json: JSON.stringify(chain),
      });
    }
    return slices;
  }
}
