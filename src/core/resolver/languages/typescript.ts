import { builtinModules } from "node:module";
import * as path from "node:path";
import type { ImportResolution } from "../../../types/index.ts";
import {
  probeSourcePath,
  readSourceDirectory,
} from "../../resources/source-files.ts";

function parsePnpmWorkspacePatterns(io: ResolutionIO): string[] {
  const cacheKey = `pnpm_ws_patterns:${io.root}`;
  const cached = io.cache?.get(cacheKey);
  if (Array.isArray(cached)) return cached as string[];

  const wsPath = path.resolve(io.root, "pnpm-workspace.yaml");
  io.check(wsPath);
  const raw = io.read(wsPath);
  if (!raw) {
    io.cache?.set(cacheKey, []);
    return [];
  }
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/\s+#.*$/, "").trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^packages\s*:/.test(trimmed)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (!/^\s*-\s+/.test(line)) {
        if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) break;
        continue;
      }
      const value = line
        .replace(/^\s*-\s+/, "")
        .replace(/\s+#.*$/, "")
        .trim()
        .replace(/^['"]|['"]$/g, "");
      if (value && !value.startsWith("!")) patterns.push(value);
    }
  }
  io.cache?.set(cacheKey, patterns);
  return patterns;
}
import {
  fileResult,
  filesAt,
  parseJsonManifest,
  type ResolutionIO,
} from "./shared.ts";

const STATIC_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".styl",
  ".pcss",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".bmp",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".wasm",
  ".txt",
  ".pdf",
  ".csv",
  ".glsl",
  ".vert",
  ".frag",
]);

function isStaticAssetTarget(target: string): boolean {
  const clean = target.trim().replace(/[?#].*$/, "");
  if (!clean) return false;
  const ext = path.extname(clean).toLowerCase();
  return STATIC_ASSET_EXTENSIONS.has(ext);
}

const TS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".astro",
  ".d.ts",
  ".json",
];
const NUXT_CONFIG_FILES = [
  "nuxt.config.ts",
  "nuxt.config.js",
  "nuxt.config.mts",
  "nuxt.config.mjs",
] as const;

function readNuxtSrcDir(
  io: ResolutionIO,
  nuxtConfigPath: string | undefined,
  nearestPkgDir: string,
): string | undefined {
  if (!nuxtConfigPath) return undefined;
  const cacheKey = `nuxt_srcdir:${nuxtConfigPath}`;
  if (io.cache?.has(cacheKey)) {
    return (io.cache.get(cacheKey) as string | null) ?? undefined;
  }
  let resolved: string | undefined;
  const raw = io.read(nuxtConfigPath);
  if (raw) {
    const stripped = raw.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, " ");
    const match = /\bsrcDir\s*:\s*(['"])([^'"\r\n]+)\1/.exec(stripped);
    if (match?.[2]) {
      const candidate = path.resolve(nearestPkgDir, match[2].trim());
      if (candidate === io.root || candidate.startsWith(io.root + path.sep)) {
        resolved = candidate;
      }
    }
  }
  io.cache?.set(cacheKey, resolved ?? null);
  return resolved;
}

const NUXT_NITRO_RUNTIME_PACKAGES: ReadonlySet<string> = new Set([
  "h3",
  "ofetch",
  "ufo",
  "defu",
  "destr",
  "consola",
  "unstorage",
  "unctx",
  "nitropack",
  "nitro",
  "vue",
  "vue-router",
  "unhead",
  "@unhead/vue",
  "@unhead/schema",
  "@vue/runtime-core",
  "@vue/shared",
  "@vue/reactivity",
  "@vue/compiler-sfc",
  "@nuxt/schema",
  "@nuxt/kit",
  "scule",
  "pathe",
  "ohash",
  "hookable",
  "radix3",
  "rou3",
  "srvx",
  "crossws",
  "db0",
  "c12",
  "std-env",
  "cookie-es",
  "iron-webcrypto",
  "uncrypto",
  "klona",
  "estree-walker",
  "magic-string",
  "vite",
]);

export function resolveTypeScript(
  io: ResolutionIO,
  target: string,
  sourceFile: string,
  packageRoots: string[],
): ImportResolution {
  const probe = io.probe ?? probeSourcePath;
  const source = path.resolve(io.root, sourceFile);

  if (isStaticAssetTarget(target)) {
    const cleanTarget = target.trim().replace(/[?#].*$/, "");
    if (cleanTarget.startsWith(".") || path.isAbsolute(cleanTarget)) {
      io.check(path.resolve(path.dirname(source), cleanTarget));
    }
    return io.finish("asset", "static_asset_import");
  }

  if (target.startsWith(".") || path.isAbsolute(target)) {
    return fileResult(
      io,
      filesAt(io, path.resolve(path.dirname(source), target), TS_EXTENSIONS),
      "relative_path",
    );
  }

  if (
    builtinModules.includes(target) ||
    target.startsWith("node:") ||
    target === "bun" ||
    target.startsWith("bun:")
  ) {
    return io.finish("external", "runtime_builtin");
  }

  let nearestTsConfig = path.join(io.root, "tsconfig.json");
  let nearestPkgDir = io.root;
  let foundTsConfig = false;
  let foundPkg = false;
  for (
    let dir = path.dirname(source);
    dir === io.root || dir.startsWith(io.root + path.sep);
    dir = path.dirname(dir)
  ) {
    if (
      !foundTsConfig &&
      probe(path.join(dir, "tsconfig.json")) !== "missing"
    ) {
      nearestTsConfig = path.join(dir, "tsconfig.json");
      foundTsConfig = true;
    }
    if (!foundPkg && probe(path.join(dir, "package.json")) !== "missing") {
      nearestPkgDir = dir;
      foundPkg = true;
    }
    if (foundTsConfig && foundPkg) break;
    if (dir === io.root) break;
  }

  let extendsMissing = false;
  const loadTsConfig = (
    configPath: string,
    visited = new Set<string>(),
  ): any => {
    if (visited.has(configPath)) throw new Error("circular_tsconfig_extends");
    visited.add(configPath);
    const cfg = parseJsonManifest(io, configPath);
    let options: any = {};
    const extendsList =
      cfg.extends === undefined
        ? []
        : Array.isArray(cfg.extends)
          ? cfg.extends
          : [cfg.extends];
    for (const extRef of extendsList) {
      if (typeof extRef !== "string")
        throw new Error("malformed_tsconfig_extends");
      const base =
        extRef.startsWith(".") || path.isAbsolute(extRef)
          ? path.resolve(path.dirname(configPath), extRef)
          : path.resolve(io.root, "node_modules", extRef);
      io.check(base);
      let parentPath = base.endsWith(".json") ? base : base + ".json";
      if (probe(parentPath) === "missing" && probe(base) === "directory") {
        const pkg = parseJsonManifest(io, path.join(base, "package.json"));
        parentPath = path.resolve(
          base,
          typeof pkg.tsconfig === "string" ? pkg.tsconfig : "tsconfig.json",
        );
      }
      io.check(parentPath);
      if (probe(parentPath) === "missing") {
        extendsMissing = true;
        continue;
      }
      options = { ...options, ...loadTsConfig(parentPath, visited) };
    }
    const own = cfg.compilerOptions ?? {};
    if (typeof own !== "object" || Array.isArray(own))
      throw new Error("malformed_tsconfig_options");
    options = { ...options, ...own };
    if (Object.hasOwn(own, "baseUrl")) {
      if (typeof own.baseUrl !== "string")
        throw new Error("malformed_tsconfig_baseurl");
      options.baseUrl = path.resolve(path.dirname(configPath), own.baseUrl);
    }
    if (Object.hasOwn(own, "paths"))
      options.pathsBase = path.dirname(configPath);
    if (!Object.hasOwn(own, "paths") && Array.isArray(cfg.references)) {
      const mergedRefPaths: Record<string, string[]> = {
        ...(options.paths ?? {}),
      };
      let hasRefPaths = false;
      for (const refEntry of cfg.references) {
        if (
          !refEntry ||
          typeof refEntry !== "object" ||
          typeof refEntry.path !== "string"
        )
          continue;
        const refBase = path.resolve(path.dirname(configPath), refEntry.path);
        const refPath = refBase.endsWith(".json") ? refBase : `${refBase}.json`;
        io.check(refPath);
        if (probe(refPath) !== "file") continue;
        const refOpts = loadTsConfig(refPath, visited);
        if (
          refOpts.paths &&
          typeof refOpts.paths === "object" &&
          !Array.isArray(refOpts.paths)
        ) {
          const refRoot =
            refOpts.baseUrl ?? refOpts.pathsBase ?? path.dirname(refPath);
          for (const [aliasKey, aliasVals] of Object.entries(
            refOpts.paths as Record<string, unknown>,
          )) {
            if (
              !Object.hasOwn(mergedRefPaths, aliasKey) &&
              Array.isArray(aliasVals) &&
              aliasVals.every((v) => typeof v === "string")
            ) {
              mergedRefPaths[aliasKey] = (aliasVals as string[]).map((v) =>
                path.resolve(refRoot, v),
              );
              hasRefPaths = true;
            }
          }
        }
      }
      if (hasRefPaths) {
        options.paths = mergedRefPaths;
      }
    }
    visited.delete(configPath);
    return options;
  };

  const options = loadTsConfig(nearestTsConfig);
  const aliases = options.paths ?? {};
  if (typeof aliases !== "object" || Array.isArray(aliases))
    return io.finish("unsupported", "malformed_ts_paths");

  const matching = Object.keys(aliases)
    .filter((key) => {
      const star = key.indexOf("*");
      return star < 0
        ? target === key
        : key.indexOf("*", star + 1) < 0 &&
            target.startsWith(key.slice(0, star)) &&
            target.endsWith(key.slice(star + 1)) &&
            target.length >= key.length - 1;
    })
    .sort(
      (a, b) =>
        (b.includes("*") ? b.indexOf("*") : Number.MAX_SAFE_INTEGER) -
        (a.includes("*") ? a.indexOf("*") : Number.MAX_SAFE_INTEGER),
    );

  if (matching.length) {
    const key = matching[0]!;
    const values = aliases[key];
    if (!Array.isArray(values) || !values.every((v) => typeof v === "string")) {
      return io.finish("unsupported", "malformed_ts_paths");
    }
    for (const value of values as string[]) {
      const star = key.indexOf("*");
      const matched =
        star < 0
          ? ""
          : target.slice(star, target.length - (key.length - star - 1));
      const candidate = path.resolve(
        options.baseUrl ?? options.pathsBase ?? io.root,
        value.replace("*", matched),
      );
      const normCandidate = candidate.replace(/\\/g, "/");
      if (/(?:^|\/)\.nuxt(?:\/|$)/.test(normCandidate)) {
        return io.finish("external", "nuxt_virtual_module");
      }
      const files = filesAt(io, candidate, TS_EXTENSIONS);
      if (/(?:^|\/)node_modules(?:\/|$)/.test(normCandidate)) {
        const hasNuxtMarker =
          probe(path.resolve(path.dirname(nearestTsConfig), ".nuxt")) !==
            "missing" ||
          NUXT_CONFIG_FILES.some(
            (name) => probe(path.resolve(nearestPkgDir, name)) !== "missing",
          );
        if (files.length !== 1 || hasNuxtMarker) {
          return io.finish("external", "tsconfig_paths_external");
        }
      }
      if (files.length) return fileResult(io, files, "tsconfig_paths");
    }
  }

  if (options.baseUrl && !matching.length) {
    const baseFiles = filesAt(
      io,
      path.resolve(options.baseUrl, target),
      TS_EXTENSIONS,
    );
    if (baseFiles.length) return fileResult(io, baseFiles, "tsconfig_baseurl");
  }

  if (!options.baseUrl && !matching.length) {
    const local = target.startsWith("@/")
      ? target.replace(/^@\//, "src/")
      : target;
    const localFiles = filesAt(io, path.resolve(io.root, local), TS_EXTENSIONS);
    if (localFiles.length) return fileResult(io, localFiles, "workspace_path");
  }

  const pkg = parseJsonManifest(io, path.join(io.root, "package.json"));
  const localPkg =
    nearestPkgDir !== io.root
      ? parseJsonManifest(io, path.join(nearestPkgDir, "package.json"))
      : {};
  const nuxtConfigPath = NUXT_CONFIG_FILES.map((name) =>
    path.resolve(nearestPkgDir, name),
  ).find((candidate) => probe(candidate) !== "missing");
  const isNuxtProject =
    Boolean(
      localPkg.dependencies?.nuxt ||
      localPkg.devDependencies?.nuxt ||
      pkg.dependencies?.nuxt ||
      pkg.devDependencies?.nuxt,
    ) ||
    probe(path.resolve(path.dirname(nearestTsConfig), ".nuxt")) !== "missing" ||
    Boolean(nuxtConfigPath);
  const isNitroProject =
    Boolean(
      localPkg.dependencies?.nitropack ||
      localPkg.devDependencies?.nitropack ||
      localPkg.dependencies?.nitro ||
      localPkg.devDependencies?.nitro ||
      pkg.dependencies?.nitropack ||
      pkg.devDependencies?.nitropack ||
      pkg.dependencies?.nitro ||
      pkg.devDependencies?.nitro,
    ) ||
    probe(path.resolve(nearestPkgDir, "nitro.config.ts")) !== "missing" ||
    probe(path.resolve(nearestPkgDir, "nitro.config.js")) !== "missing";

  if (isNuxtProject) {
    if (target.startsWith("#shared/")) {
      const sharedFiles = filesAt(
        io,
        path.resolve(nearestPkgDir, "shared", target.slice("#shared/".length)),
        TS_EXTENSIONS,
      );
      if (sharedFiles.length)
        return fileResult(io, sharedFiles, "nuxt_shared_alias");
    }
    if (
      /^#(?:imports|app|components|build|internal|head|shared|nitro(?:-internal-[a-z0-9-]+)?|content|ui|color-mode|icon|vue-router)(?:\/|$)/.test(
        target,
      )
    ) {
      return io.finish("external", "nuxt_virtual_module");
    }
    if (target.startsWith("~/") || target.startsWith("@/")) {
      const subpath = target.slice(2);
      const customSrcDir = readNuxtSrcDir(io, nuxtConfigPath, nearestPkgDir);
      const baseDirs = [
        ...(customSrcDir ? [customSrcDir] : []),
        path.resolve(nearestPkgDir, "app"),
        path.resolve(nearestPkgDir, "src"),
        nearestPkgDir,
      ];
      for (const baseDir of [...new Set(baseDirs)]) {
        const nuxtAliasFiles = filesAt(
          io,
          path.resolve(baseDir, subpath),
          TS_EXTENSIONS,
        );
        if (nuxtAliasFiles.length)
          return fileResult(io, nuxtAliasFiles, "nuxt_alias_fallback");
      }
    }
    if (target.startsWith("~~/") || target.startsWith("@@/")) {
      const nuxtRootFiles = filesAt(
        io,
        path.resolve(nearestPkgDir, target.slice(3)),
        TS_EXTENSIONS,
      );
      if (nuxtRootFiles.length)
        return fileResult(io, nuxtRootFiles, "nuxt_root_alias_fallback");
    }
  }
  const pkgWorkspacePatterns = Array.isArray(pkg.workspaces)
    ? pkg.workspaces
    : (pkg.workspaces?.packages ?? []);
  const workspacePatterns =
    pkgWorkspacePatterns.length > 0
      ? pkgWorkspacePatterns
      : parsePnpmWorkspacePatterns(io);
  const roots = [...packageRoots];

  for (const pattern of workspacePatterns) {
    if (typeof pattern !== "string")
      return io.finish("unsupported", "malformed_workspace_pattern");
    if (pattern.endsWith("/*")) {
      const parent = path.resolve(io.root, pattern.slice(0, -2));
      io.check(parent);
      if (probe(parent) !== "missing") {
        const dirCacheKey = `ws_dirs:${parent}`;
        let subdirs = io.cache?.get(dirCacheKey) as string[] | undefined;
        if (!subdirs) {
          subdirs = readSourceDirectory(parent)
            .filter((entry) => entry.isDirectory())
            .map((entry) =>
              path.relative(io.root, path.join(parent, entry.name)),
            );
          io.cache?.set(dirCacheKey, subdirs);
        }
        roots.push(...subdirs);
      }
    } else if (!pattern.includes("*")) {
      roots.push(pattern);
    } else {
      return io.finish("unsupported", "workspace_glob_not_supported");
    }
  }

  const workspaceFiles: string[] = [];
  for (const directory of [...new Set(roots)]) {
    const workspace = parseJsonManifest(
      io,
      path.resolve(io.root, directory, "package.json"),
    );
    if (
      typeof workspace.name !== "string" ||
      !(target === workspace.name || target.startsWith(workspace.name + "/"))
    ) {
      continue;
    }
    const subpath = target.slice(workspace.name.length).replace(/^\//, "");
    let resolvedEntry: string | undefined;

    if (!subpath) {
      const exported =
        typeof workspace.exports === "string"
          ? workspace.exports
          : workspace.exports?.["."];
      if (typeof exported === "string") {
        resolvedEntry = exported;
      } else if (exported && typeof exported === "object") {
        resolvedEntry =
          exported.import ||
          exported.default ||
          exported.require ||
          exported.types;
        if (typeof resolvedEntry !== "string")
          return io.finish("unsupported", "conditional_package_exports");
      }
    } else if (workspace.exports && typeof workspace.exports === "object") {
      const subExport =
        workspace.exports["./" + subpath] ??
        workspace.exports["./" + subpath + ".js"];
      if (typeof subExport === "string") {
        resolvedEntry = subExport;
      } else if (subExport && typeof subExport === "object") {
        resolvedEntry =
          subExport.import ||
          subExport.default ||
          subExport.require ||
          subExport.types;
      }
    }

    const entry =
      resolvedEntry || subpath || workspace.module || workspace.main || "index";
    if (typeof entry !== "string")
      return io.finish("unsupported", "package_entry_not_literal");
    let matchedFiles = filesAt(
      io,
      path.resolve(io.root, directory, entry),
      TS_EXTENSIONS,
    );
    if (matchedFiles.length === 0) {
      // Fall back to unbuilt TypeScript/JS source entrypoints when package exports point to dist/ or build/.
      const srcMapped = entry
        .replace(/^\.\/(?:dist|build)\//, "./src/")
        .replace(/^(?:dist|build)\//, "src/")
        .replace(/\.(?:[cm]?js|d\.ts)$/, "");
      const candidates = [
        srcMapped,
        subpath
          ? `src/${subpath.replace(/\.(?:[cm]?js|d\.ts)$/, "")}`
          : "src/index",
      ];
      for (const candidate of [...new Set(candidates)]) {
        matchedFiles = filesAt(
          io,
          path.resolve(io.root, directory, candidate),
          TS_EXTENSIONS,
        );
        if (matchedFiles.length > 0) break;
      }
    }
    workspaceFiles.push(...matchedFiles);
  }

  if (workspaceFiles.length)
    return fileResult(io, workspaceFiles, "workspace_package");

  const name = target.startsWith("@")
    ? target.split("/").slice(0, 2).join("/")
    : target.split("/")[0]!;
  const depMaps = [
    localPkg.dependencies,
    localPkg.devDependencies,
    localPkg.peerDependencies,
    localPkg.optionalDependencies,
    pkg.dependencies,
    pkg.devDependencies,
    pkg.peerDependencies,
    pkg.optionalDependencies,
  ];
  if (depMaps.some((deps) => deps && Object.hasOwn(deps, name))) {
    return io.finish("external", "package_manifest_dependency");
  }
  if (
    (isNuxtProject || isNitroProject) &&
    NUXT_NITRO_RUNTIME_PACKAGES.has(name)
  ) {
    return io.finish("external", "nuxt_nitro_runtime_dependency");
  }
  if (extendsMissing) {
    return io.finish(
      "unsupported",
      "manifest_or_source_error: tsconfig_extends_not_found",
    );
  }
  return io.finish("unresolved", "package_not_declared");
}
