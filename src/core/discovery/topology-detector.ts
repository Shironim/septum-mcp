import * as fs from "node:fs";
import * as path from "node:path";
import { SeptumTelemetry } from "../telemetry/telemetry.ts";
import type { DomainConfig } from "../../types/index.ts";
import type { SeptumRepository } from "../database/repository.ts";
import {
  DEFAULT_IGNORED_DIRECTORIES,
  isIgnoredDirectory,
} from "../resources/ignore.ts";
import { persistDiscoveredTopology } from "./topology-persistence.ts";
import {
  detectProjectFramework,
  detectProjectLanguage,
  readTsConfigPaths as readTsConfigPathMappings,
  type DetectedLanguage,
} from "./framework-detector.ts";

export type ProjectType =
  "monorepo" | "fullstack" | "backend" | "frontend" | "cli-mcp" | "generic";

type ArchitectureStyle =
  | "modular-ddd"
  | "layered-monolith"
  | "clean-architecture"
  | "monorepo-workspaces"
  | "cli-adapter"
  | "generic";

export interface DiscoveredProjectTopology {
  framework: string;
  language: "typescript" | "javascript" | "php" | "python" | "go" | "generic";
  projectType: ProjectType;
  architectureStyle: ArchitectureStyle;
  domains: Record<string, DomainConfig>;
  scanned_folders: string[];
  ignored_folders: string[];
}

export class TopologyDetector {
  private static warnIfUnexpectedError(context: string, err: unknown): void {
    const errno = (err as NodeJS.ErrnoException | undefined)?.code;
    if (errno === "ENOENT" || errno === "ENOTDIR") return;
    const msg = err instanceof Error ? err.message : String(err);
    SeptumTelemetry.recordSystemEvent({
      level: "WARN",
      component: "topology",
      event: "discovery_warning",
      fields: { context, message: msg.slice(0, 256) },
    });
  }

  private static readonly IGNORED_DIRS = new Set([
    ...DEFAULT_IGNORED_DIRECTORIES,
    "tests",
    "test",
    "scripts",
    "locales",
    "resources",
    "public",
    "assets",
    "static",
  ]);

  private static readonly SOURCE_EXTENSIONS = new Set([
    ".ts",
    ".js",
    ".tsx",
    ".jsx",
    ".php",
    ".py",
    ".go",
    ".rs",
    ".vue",
  ]);

  /**
   * Reads compilerOptions.paths from tsconfig.json or jsconfig.json.
   */
  public static readTsConfigPaths(
    projectRoot: string,
  ): Record<string, string[]> {
    return readTsConfigPathMappings(projectRoot);
  }

  /**
   * Checks whether a directory recursively contains any source code files.
   */
  private static hasSourceFiles(dir: string): boolean {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (isIgnoredDirectory(entry.name) || this.IGNORED_DIRS.has(entry.name))
          continue;
        const full = path.join(dir, entry.name);
        if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (this.SOURCE_EXTENSIONS.has(ext)) return true;
        } else if (entry.isDirectory()) {
          if (this.hasSourceFiles(full)) return true;
        }
      }
    } catch {
      // Ignore read errors
    }
    return false;
  }

  /**
   * Checks whether a directory contains any direct source code files at its root level.
   */
  public static hasDirectSourceFiles(dir: string): boolean {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && !entry.name.startsWith(".")) {
          const ext = path.extname(entry.name).toLowerCase();
          if (this.SOURCE_EXTENSIONS.has(ext)) return true;
        }
      }
    } catch {
      // Ignore read errors
    }
    return false;
  }

  /**
   * Detects project topology, classifies project type & architecture style, and maps domains.
   */
  public static detect(
    projectRoot: string = process.cwd(),
  ): DiscoveredProjectTopology {
    const language = this.detectLanguage(projectRoot);
    const framework = this.detectFramework(projectRoot, language);
    const isMonorepo = this.detectMonorepo(projectRoot);

    const domains: Record<string, DomainConfig> = {};
    let architectureStyle: ArchitectureStyle = "generic";

    // 1. Monorepo Workspaces (apps/*, packages/*, modules/*, libs/*)
    if (isMonorepo) {
      architectureStyle = "monorepo-workspaces";
      const workspaceDirs = ["apps", "packages", "modules", "libs"];
      interface WorkspaceCandidate {
        parent: string;
        sub: string;
        relRoot: string;
      }
      const candidates: WorkspaceCandidate[] = [];

      const seenRelRoots = new Set<string>();
      const addCandidate = (parent: string, sub: string, relRoot: string) => {
        const norm = relRoot.replace(/\\/g, "/").replace(/\/+$/, "");
        if (!norm || seenRelRoots.has(norm)) return;
        const full = path.join(projectRoot, norm);
        if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
          seenRelRoots.add(norm);
          candidates.push({ parent, sub, relRoot: norm });
        }
      };

      // 1a. Read explicit workspace globs/dirs from pnpm-workspace.yaml & package.json#workspaces
      const declaredPatterns: string[] = [];
      const pnpmWorkspacePath = path.join(projectRoot, "pnpm-workspace.yaml");
      if (fs.existsSync(pnpmWorkspacePath)) {
        try {
          const rawYaml = fs.readFileSync(pnpmWorkspacePath, "utf-8");
          for (const line of rawYaml.split(/\r?\n/)) {
            const m = line.match(/^\s*-\s*["']?([^"'\s#]+)["']?/);
            if (m && m[1] && !m[1].startsWith("!")) declaredPatterns.push(m[1]);
          }
        } catch {
          // Ignore malformed pnpm-workspace.yaml
        }
      }
      const rootPkgPath = path.join(projectRoot, "package.json");
      if (fs.existsSync(rootPkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf-8"));
          const ws = Array.isArray(pkg.workspaces)
            ? pkg.workspaces
            : Array.isArray(pkg.workspaces?.packages)
              ? pkg.workspaces.packages
              : [];
          for (const entry of ws) {
            if (typeof entry === "string" && !entry.startsWith("!"))
              declaredPatterns.push(entry);
          }
        } catch {
          // Ignore malformed package.json
        }
      }

      for (const rawPattern of declaredPatterns) {
        const cleaned = rawPattern
          .replace(/\\/g, "/")
          .replace(/^\.\//, "")
          .replace(/\/+$/, "");
        if (!cleaned || cleaned === "." || cleaned === "*") continue;
        if (cleaned.endsWith("/*")) {
          const parent = cleaned.slice(0, -2);
          const fullParent = path.join(projectRoot, parent);
          if (
            fs.existsSync(fullParent) &&
            fs.statSync(fullParent).isDirectory()
          ) {
            for (const sub of this.getSubdirectories(fullParent)) {
              addCandidate(parent, sub, path.join(parent, sub));
            }
          }
        } else if (!cleaned.includes("*")) {
          const parts = cleaned.split("/");
          const sub = parts[parts.length - 1]!;
          const parent =
            parts.length > 1 ? parts.slice(0, -1).join("/") : "root";
          addCandidate(parent, sub, cleaned);
        }
      }

      // 1b. Standard monorepo parent directories fallback
      for (const parent of workspaceDirs) {
        const fullParent = path.join(projectRoot, parent);
        if (
          fs.existsSync(fullParent) &&
          fs.statSync(fullParent).isDirectory()
        ) {
          const subs = this.getSubdirectories(fullParent);
          for (const sub of subs) {
            addCandidate(parent, sub, path.join(parent, sub));
          }
        }
      }

      // Detect collisions across workspace subdirectories
      const nameCounts = new Map<string, number>();
      for (const c of candidates) {
        const lower = c.sub.toLowerCase();
        nameCounts.set(lower, (nameCounts.get(lower) || 0) + 1);
      }

      const appDomains: string[] = [];
      const packageDomains: string[] = [];
      const items: Array<{
        domainName: string;
        parent: string;
        sub: string;
        relRoot: string;
      }> = [];

      for (const c of candidates) {
        const lower = c.sub.toLowerCase();
        const domainName =
          (nameCounts.get(lower) || 0) > 1 ? `${c.parent}-${lower}` : lower;

        let uniqueName = domainName;
        let counter = 2;
        while (items.some((it) => it.domainName === uniqueName)) {
          uniqueName = `${domainName}-${counter++}`;
        }

        if (c.parent === "apps") {
          appDomains.push(uniqueName);
        } else {
          packageDomains.push(uniqueName);
        }
        items.push({
          domainName: uniqueName,
          parent: c.parent,
          sub: c.sub,
          relRoot: c.relRoot,
        });
      }

      for (const item of items) {
        domains[item.domainName] = {
          root: item.relRoot,
          description: `Monorepo ${item.parent} package: ${item.sub}`,
          allowed_dependencies: item.parent === "apps" ? packageDomains : [],
          forbidden_dependencies: item.parent !== "apps" ? appDomains : [],
          archetypes: this.inferDefaultArchetypes(
            path.join(projectRoot, item.relRoot),
          ),
        };
      }

      // Polyglot monorepo backend/service sub-projects (e.g., backend/go.mod, services/*/go.mod)
      const polyglotCandidates: Array<{
        name: string;
        relRoot: string;
        fullPath: string;
      }> = [];
      for (const topDir of ["backend", "api", "app", "server", "web", "sdk"]) {
        const fullTop = path.join(projectRoot, topDir);
        if (
          fs.existsSync(fullTop) &&
          fs.statSync(fullTop).isDirectory() &&
          this.hasSourceFiles(fullTop)
        ) {
          polyglotCandidates.push({
            name: topDir,
            relRoot: topDir,
            fullPath: fullTop,
          });
        }
      }
      const servicesParent = path.join(projectRoot, "services");
      if (
        fs.existsSync(servicesParent) &&
        fs.statSync(servicesParent).isDirectory()
      ) {
        for (const sub of this.getSubdirectories(servicesParent)) {
          const fullSub = path.join(servicesParent, sub);
          if (this.hasSourceFiles(fullSub)) {
            polyglotCandidates.push({
              name: `services-${sub.toLowerCase()}`,
              relRoot: path.join("services", sub),
              fullPath: fullSub,
            });
          }
        }
      }

      for (const cand of polyglotCandidates) {
        if (fs.existsSync(path.join(cand.fullPath, "go.mod"))) {
          const addedGo = this.discoverGoLayout(
            projectRoot,
            cand.relRoot,
            domains,
            `${cand.name}-`,
          );
          if (addedGo) continue;
        }
        if (fs.existsSync(path.join(cand.fullPath, "artisan"))) {
          const addedLaravel = this.discoverLaravelLayout(
            projectRoot,
            domains,
            cand.relRoot,
            `${cand.name}-`,
          );
          if (addedLaravel) continue;
        }
        if (
          !domains[cand.name] &&
          !Object.values(domains).some(
            (d) =>
              d.root === cand.relRoot || d.root.startsWith(`${cand.relRoot}/`),
          )
        ) {
          const isSdk = cand.name === "sdk";
          domains[cand.name] = {
            root: cand.relRoot,
            description: `Monorepo top-level workspace: ${cand.relRoot}`,
            allowed_dependencies: isSdk ? [] : packageDomains,
            forbidden_dependencies: isSdk ? appDomains : [],
            archetypes: this.inferDefaultArchetypes(cand.fullPath),
          };
        }
      }
    }

    // 2. Modular DDD (app/Domain, src/modules, src/domains, domains/*, etc.)
    if (Object.keys(domains).length === 0) {
      const modularCandidates = [
        { prefix: "domain", dir: path.join(projectRoot, "app", "Domain") },
        { prefix: "domain", dir: path.join(projectRoot, "app", "Domains") },
        { prefix: "domain", dir: path.join(projectRoot, "app", "domain") },
        { prefix: "domain", dir: path.join(projectRoot, "app", "domains") },
        { prefix: "module", dir: path.join(projectRoot, "app", "modules") },
        { prefix: "feature", dir: path.join(projectRoot, "app", "features") },
        { prefix: "domain", dir: path.join(projectRoot, "src", "domains") },
        { prefix: "domain", dir: path.join(projectRoot, "src", "domain") },
        { prefix: "feature", dir: path.join(projectRoot, "src", "features") },
        { prefix: "module", dir: path.join(projectRoot, "src", "modules") },
        { prefix: "domain", dir: path.join(projectRoot, "domains") },
        { prefix: "domain", dir: path.join(projectRoot, "domain") },
        { prefix: "module", dir: path.join(projectRoot, "modules") },
        { prefix: "feature", dir: path.join(projectRoot, "features") },
      ];

      for (const cand of modularCandidates) {
        if (fs.existsSync(cand.dir) && fs.statSync(cand.dir).isDirectory()) {
          const subdirs = this.getSubdirectories(cand.dir).filter((s) =>
            this.hasSourceFiles(path.join(cand.dir, s)),
          );
          if (subdirs.length > 0) {
            architectureStyle = "modular-ddd";
            for (const sub of subdirs) {
              const relRoot = path.relative(
                projectRoot,
                path.join(cand.dir, sub),
              );
              domains[sub.toLowerCase()] = {
                root: relRoot,
                description: `Modular ${cand.prefix} domain: ${sub}`,
                allowed_dependencies: ["shared", "common", "root"],
                forbidden_dependencies: [],
                archetypes: this.inferDefaultArchetypes(
                  path.join(projectRoot, relRoot),
                ),
              };
            }

            // Check if parent container (e.g. src/ or app/) has direct entrypoint files
            const parentContainer = path.dirname(cand.dir);
            if (
              parentContainer !== projectRoot &&
              this.hasDirectSourceFiles(parentContainer)
            ) {
              const relParent = path.relative(projectRoot, parentContainer);
              domains["root"] = {
                root: relParent,
                description: `Root entrypoint and shared bootstrap layer in ${relParent}`,
                allowed_dependencies: Object.keys(domains),
                forbidden_dependencies: [],
                archetypes: this.inferDefaultArchetypes(parentContainer),
              };
            }
          }
        }
      }
      if (Object.keys(domains).length > 0) {
        this.registerSiblingCodeDomains(projectRoot, domains);
      }
    }

    // 2.5. Laravel structural layers before generic src/app/lib fallback so app/ + routes/ + database/ are classified accurately
    const isLaravelRoot =
      language === "php" &&
      (framework.includes("laravel") ||
        fs.existsSync(path.join(projectRoot, "artisan")));
    if (isLaravelRoot) {
      if (Object.keys(domains).length === 0) {
        if (this.discoverLaravelLayout(projectRoot, domains)) {
          architectureStyle = "layered-monolith";
        }
      } else {
        // Modular DDD Laravel (e.g. app/Domains/*): ensure routes/database/views are still registered
        this.registerLaravelSupportRoots(projectRoot, domains, "", "");
      }
    }

    // 3. Layered Monolith / Clean Architecture in standard code directories (src, app, lib)
    if (Object.keys(domains).length === 0) {
      let matchedStandardDir: string | undefined;
      for (const standardDirName of ["src", "app", "lib"]) {
        const standardDir = path.join(projectRoot, standardDirName);
        if (
          fs.existsSync(standardDir) &&
          fs.statSync(standardDir).isDirectory()
        ) {
          const subdirs = this.getSubdirectories(standardDir).filter((s) =>
            this.hasSourceFiles(path.join(standardDir, s)),
          );
          const hasDirectFiles = this.hasDirectSourceFiles(standardDir);

          if (subdirs.length > 0) {
            architectureStyle =
              framework === "mcp-server" || framework === "cli"
                ? "cli-adapter"
                : "layered-monolith";

            const sharedKernelNames = new Set([
              "types",
              "shared",
              "common",
              "contracts",
            ]);
            const coreNames = new Set([
              "core",
              "domain",
              "services",
              "usecase",
              "internal",
            ]);
            const adapterNames = new Set([
              "cli",
              "mcp",
              "api",
              "controllers",
              "routes",
              "handlers",
              "delivery",
            ]);

            for (const sub of subdirs) {
              const relRoot = path.join(standardDirName, sub);
              const name = sub.toLowerCase();
              let allowed: string[] = [];
              let forbidden: string[] = [];

              if (sharedKernelNames.has(name)) {
                allowed = [];
                forbidden = Array.from(adapterNames)
                  .concat(Array.from(coreNames))
                  .filter((n) =>
                    subdirs.map((s) => s.toLowerCase()).includes(n),
                  );
              } else if (coreNames.has(name)) {
                allowed = subdirs
                  .map((s) => s.toLowerCase())
                  .filter((s) => sharedKernelNames.has(s));
                forbidden = subdirs
                  .map((s) => s.toLowerCase())
                  .filter((s) => adapterNames.has(s));
              } else {
                // Adapters
                allowed = subdirs
                  .map((s) => s.toLowerCase())
                  .filter((s) => sharedKernelNames.has(s) || coreNames.has(s));
                forbidden = [];
              }

              domains[name] = {
                root: relRoot,
                description: `${sub} layer`,
                allowed_dependencies: [...new Set(allowed)],
                forbidden_dependencies: forbidden,
                archetypes: this.inferDefaultArchetypes(
                  path.join(projectRoot, relRoot),
                ),
              };
            }

            // Register root domain if direct source files exist in the standard folder
            if (hasDirectFiles) {
              domains["root"] = {
                root: standardDirName,
                description: `Root entrypoint and shared bootstrap layer in ${standardDirName}`,
                allowed_dependencies: subdirs.map((s) => s.toLowerCase()),
                forbidden_dependencies: [],
                archetypes: this.inferDefaultArchetypes(standardDir),
              };
            }
            matchedStandardDir = standardDirName;
            break;
          } else if (hasDirectFiles) {
            // Flat source folder with multi-nested code files
            architectureStyle = "layered-monolith";
            domains["app"] = {
              root: standardDirName,
              description: `Primary application domain in ${standardDirName}`,
              allowed_dependencies: [],
              forbidden_dependencies: [],
              archetypes: this.inferDefaultArchetypes(standardDir),
            };
            matchedStandardDir = standardDirName;
            break;
          }
        }
      }

      if (matchedStandardDir) {
        this.registerSiblingCodeDomains(projectRoot, domains);
      }
    }

    // 4. Framework-specific structural patterns (Laravel, Go)
    if (Object.keys(domains).length === 0) {
      if (
        language === "php" ||
        framework.includes("laravel") ||
        fs.existsSync(path.join(projectRoot, "artisan"))
      ) {
        if (this.discoverLaravelLayout(projectRoot, domains)) {
          architectureStyle = "layered-monolith";
        }
      } else if (
        language === "go" ||
        fs.existsSync(path.join(projectRoot, "go.mod"))
      ) {
        if (this.discoverGoLayout(projectRoot, "", domains, "")) {
          architectureStyle = "clean-architecture";
        }
      }
    }

    // 5. Fallback: Top-level directories that contain source code
    if (Object.keys(domains).length === 0) {
      const topDirs = this.getSubdirectories(projectRoot).filter((d) =>
        this.hasSourceFiles(path.join(projectRoot, d)),
      );
      for (const d of topDirs) {
        domains[d.toLowerCase()] = {
          root: d,
          description: `Top-level domain: ${d}`,
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: this.inferDefaultArchetypes(path.join(projectRoot, d)),
        };
      }
      if (this.hasDirectSourceFiles(projectRoot)) {
        domains["root"] = {
          root: ".",
          description: "Top-level root domain",
          allowed_dependencies: Object.keys(domains),
          forbidden_dependencies: [],
          archetypes: this.inferDefaultArchetypes(projectRoot),
        };
      }
    }

    const projectType = this.detectProjectType(
      projectRoot,
      framework,
      language,
      isMonorepo,
    );

    const scanned_folders = Array.from(
      new Set(Object.values(domains).map((d) => d.root)),
    ).sort();

    const ignored_folders: string[] = [];
    try {
      const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (
            isIgnoredDirectory(entry.name) ||
            this.IGNORED_DIRS.has(entry.name)
          ) {
            ignored_folders.push(entry.name);
          }
        }
      }
    } catch (err: unknown) {
      this.warnIfUnexpectedError(
        `Failed to scan ignored directories in ${projectRoot}`,
        err,
      );
    }
    ignored_folders.sort();

    return {
      framework,
      language,
      projectType,
      architectureStyle,
      domains,
      scanned_folders,
      ignored_folders,
    };
  }

  /**
   * Discovers project topology and persists domains and macro metadata directly into SQLite SSOT.
   * If a domain is already registered, its existing root and policy are preserved on repeat init,
   * while new domains discovered from the codebase are added.
   */
  public static discoverAndPersist(
    repo: SeptumRepository,
    projectRoot: string = process.cwd(),
    forceResetPolicies: boolean = false,
  ): Record<string, DomainConfig> {
    const topology = this.detect(projectRoot);
    return persistDiscoveredTopology(
      repo,
      topology,
      projectRoot,
      forceResetPolicies,
    );
  }

  private static detectMonorepo(projectRoot: string): boolean {
    if (
      fs.existsSync(path.join(projectRoot, "pnpm-workspace.yaml")) ||
      fs.existsSync(path.join(projectRoot, "lerna.json")) ||
      fs.existsSync(path.join(projectRoot, "turbo.json")) ||
      fs.existsSync(path.join(projectRoot, "nx.json"))
    ) {
      return true;
    }

    const hasApps = fs.existsSync(path.join(projectRoot, "apps"));
    const hasPackages = fs.existsSync(path.join(projectRoot, "packages"));
    const hasLibs = fs.existsSync(path.join(projectRoot, "libs"));
    if (hasApps && (hasPackages || hasLibs)) return true;

    const pkgPath = path.join(projectRoot, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        if (
          pkg.workspaces &&
          Array.isArray(pkg.workspaces) &&
          pkg.workspaces.length > 0
        ) {
          return true;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        SeptumTelemetry.recordSystemEvent({
          level: "WARN",
          component: "topology",
          event: "package_json_parse_warning",
          fields: { path: pkgPath, message: msg.slice(0, 256) },
        });
      }
    }

    return false;
  }

  private static detectProjectType(
    projectRoot: string,
    framework: string,
    language: string,
    isMonorepo: boolean,
  ): ProjectType {
    if (isMonorepo) return "monorepo";

    if (framework === "mcp-server" || framework === "cli") return "cli-mcp";

    if (
      framework === "nextjs" ||
      framework === "nuxt" ||
      framework === "astro"
    ) {
      return "fullstack";
    }

    if (framework.includes("laravel")) {
      const hasJs = fs.existsSync(path.join(projectRoot, "resources/js"));
      const hasViews = fs.existsSync(path.join(projectRoot, "resources/views"));
      return hasJs || hasViews ? "fullstack" : "backend";
    }

    if (framework === "vue" || framework === "react") {
      return "frontend";
    }

    if (
      framework === "nestjs" ||
      framework === "express" ||
      framework === "fastify" ||
      language === "go" ||
      language === "python" ||
      language === "php"
    ) {
      return "backend";
    }

    return "generic";
  }

  private static registerSiblingCodeDomains(
    projectRoot: string,
    domains: Record<string, DomainConfig>,
  ): void {
    const siblingCandidates = [
      "shared",
      "common",
      "server",
      "backend",
      "api",
      "lib",
    ];
    const claimedRoots = new Set(
      Object.values(domains).map((d) => d.root.replace(/\\/g, "/")),
    );
    const detectedSiblings: string[] = [];

    for (const siblingName of siblingCandidates) {
      if (siblingName in domains) continue;
      const alreadyCovered = [...claimedRoots].some(
        (root) => root === siblingName || root.startsWith(`${siblingName}/`),
      );
      if (alreadyCovered) continue;

      const siblingDir = path.join(projectRoot, siblingName);
      if (
        fs.existsSync(siblingDir) &&
        fs.statSync(siblingDir).isDirectory() &&
        !isIgnoredDirectory(siblingName) &&
        !this.IGNORED_DIRS.has(siblingName) &&
        this.hasSourceFiles(siblingDir)
      ) {
        detectedSiblings.push(siblingName);
      }
    }

    const sharedSiblings = detectedSiblings.filter(
      (n) => n === "shared" || n === "common",
    );
    for (const siblingName of detectedSiblings) {
      const siblingDir = path.join(projectRoot, siblingName);
      const isShared = siblingName === "shared" || siblingName === "common";
      domains[siblingName] = {
        root: siblingName,
        description: isShared
          ? `Shared cross-layer module (${siblingName})`
          : `Sibling ${siblingName} module`,
        allowed_dependencies: isShared ? [] : [...sharedSiblings],
        forbidden_dependencies: [],
        archetypes: this.inferDefaultArchetypes(siblingDir),
      };
    }

    if (sharedSiblings.length > 0) {
      const sharedSiblingSet = new Set<string>(sharedSiblings);
      for (const [domainName, domainCfg] of Object.entries(domains)) {
        if (sharedSiblingSet.has(domainName)) continue;
        domainCfg.allowed_dependencies = Array.from(
          new Set([
            ...(domainCfg.allowed_dependencies ?? []),
            ...sharedSiblings,
          ]),
        );
      }
    }
  }

  private static inferLaravelLayerAllowedDependencies(
    layerName: string,
    availableLayers: ReadonlySet<string>,
    domainPrefix: string,
  ): string[] {
    const prefix = (name: string) => `${domainPrefix}${name}`;
    const pick = (candidates: string[]) =>
      candidates
        .filter((c) => c !== layerName && availableLayers.has(c))
        .map(prefix);

    const leafAllowed = pick([
      "support",
      "enums",
      "traits",
      "casts",
      "contracts",
      "valueobjects",
      "exceptions",
      "helpers",
    ]);
    switch (layerName) {
      case "support":
      case "enums":
      case "traits":
      case "casts":
      case "contracts":
      case "valueobjects":
      case "helpers":
        return pick(["support", "enums", "traits", "contracts", "exceptions"]);
      case "exceptions":
        return pick(["support", "enums"]);
      case "models":
        return pick([
          "support",
          "enums",
          "traits",
          "casts",
          "contracts",
          "valueobjects",
          "observers",
          "events",
          "scopes",
        ]);
      case "repositories":
      case "queries":
        return pick([
          "models",
          "support",
          "enums",
          "contracts",
          "dto",
          "data",
          "exceptions",
        ]);
      case "actions":
        return pick([
          "models",
          "services",
          "repositories",
          "queries",
          "support",
          "traits",
          "events",
          "jobs",
          "notifications",
          "mail",
          "exceptions",
          "enums",
          "dto",
          "data",
          "contracts",
        ]);
      case "services":
        return pick([
          "models",
          "actions",
          "repositories",
          "queries",
          "support",
          "traits",
          "events",
          "jobs",
          "notifications",
          "mail",
          "exceptions",
          "enums",
          "dto",
          "data",
          "contracts",
        ]);
      case "http":
      case "controllers":
        return pick([
          "services",
          "actions",
          "repositories",
          "queries",
          "models",
          "support",
          "traits",
          "events",
          "jobs",
          "notifications",
          "mail",
          "exceptions",
          "enums",
          "dto",
          "data",
          "contracts",
          "rules",
          "policies",
        ]);
      case "console":
      case "commands":
        return pick([
          "services",
          "actions",
          "repositories",
          "queries",
          "models",
          "support",
          "traits",
          "events",
          "jobs",
          "notifications",
          "mail",
          "exceptions",
          "enums",
          "dto",
          "data",
        ]);
      case "observers":
      case "listeners":
      case "jobs":
      case "notifications":
      case "mail":
        return pick([
          "models",
          "services",
          "actions",
          "repositories",
          "support",
          "events",
          "jobs",
          "notifications",
          "mail",
          "exceptions",
          "enums",
          "dto",
          "data",
        ]);
      case "policies":
      case "rules":
        return pick(["models", "support", "enums"]);
      case "providers":
        return [...availableLayers]
          .filter((c) => c !== "providers")
          .map(prefix);
      case "routes":
        return pick([
          "http",
          "controllers",
          "models",
          "services",
          "actions",
          "support",
          "middleware",
        ]);
      case "database":
        return pick(["models", "support", "enums"]);
      default:
        return Array.from(
          new Set([
            ...leafAllowed,
            ...pick(["models", "services", "actions", "dto", "data"]),
          ]),
        );
    }
  }

  private static registerLaravelSupportRoots(
    projectRoot: string,
    domains: Record<string, DomainConfig>,
    subRootRel: string,
    domainPrefix: string,
    availableLayers?: Set<string>,
  ): void {
    const baseRoot = subRootRel
      ? path.join(projectRoot, subRootRel)
      : projectRoot;
    const relJoin = (p: string) => (subRootRel ? path.join(subRootRel, p) : p);
    const layers = availableLayers ?? new Set(Object.keys(domains));

    const routesDir = path.join(baseRoot, "routes");
    if (fs.existsSync(routesDir) && !domains[`${domainPrefix}routes`]) {
      layers.add("routes");
      domains[`${domainPrefix}routes`] = {
        root: relJoin("routes"),
        description: "Laravel HTTP Route Definitions (auto-discovered)",
        allowed_dependencies: this.inferLaravelLayerAllowedDependencies(
          "routes",
          layers,
          domainPrefix,
        ),
        forbidden_dependencies: [],
        archetypes: {
          route: `${relJoin("routes").replace(/\\/g, "/")}/**/*.php`,
        },
      };
    }

    const databaseDir = path.join(baseRoot, "database");
    if (fs.existsSync(databaseDir) && !domains[`${domainPrefix}database`]) {
      layers.add("database");
      domains[`${domainPrefix}database`] = {
        root: relJoin("database"),
        description:
          "Laravel Migrations and Database Schemas (auto-discovered)",
        allowed_dependencies: this.inferLaravelLayerAllowedDependencies(
          "database",
          layers,
          domainPrefix,
        ),
        forbidden_dependencies: [],
        archetypes: {
          migration: `${relJoin("database").replace(/\\/g, "/")}/migrations/**/*.php`,
        },
      };
    }

    const viewsDir = path.join(baseRoot, "resources", "views");
    if (fs.existsSync(viewsDir) && !domains[`${domainPrefix}views`]) {
      layers.add("views");
      domains[`${domainPrefix}views`] = {
        root: relJoin(path.join("resources", "views")),
        description: "Laravel Blade Templates and UI Views (auto-discovered)",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {
          view: `${relJoin("resources/views").replace(/\\/g, "/")}/**/*.blade.php`,
        },
      };
    }
  }

  private static discoverLaravelLayout(
    projectRoot: string,
    domains: Record<string, DomainConfig>,
    subRootRel: string = "",
    domainPrefix: string = "",
  ): boolean {
    const baseRoot = subRootRel
      ? path.join(projectRoot, subRootRel)
      : projectRoot;
    const relJoin = (p: string) => (subRootRel ? path.join(subRootRel, p) : p);
    const appDir = path.join(baseRoot, "app");
    const hasApp = fs.existsSync(appDir) && fs.statSync(appDir).isDirectory();
    if (!hasApp && !fs.existsSync(path.join(baseRoot, "routes"))) return false;

    const availableLayers = new Set<string>();
    const subdirs = hasApp
      ? this.getSubdirectories(appDir).filter((s) =>
          this.hasSourceFiles(path.join(appDir, s)),
        )
      : [];
    for (const sub of subdirs) availableLayers.add(sub.toLowerCase());
    if (fs.existsSync(path.join(baseRoot, "routes")))
      availableLayers.add("routes");
    if (fs.existsSync(path.join(baseRoot, "database")))
      availableLayers.add("database");

    if (hasApp) {
      if (subdirs.length > 0) {
        for (const sub of subdirs) {
          const lower = sub.toLowerCase();
          domains[`${domainPrefix}${lower}`] = {
            root: relJoin(path.join("app", sub)),
            description: `Laravel layer: ${sub}`,
            allowed_dependencies: this.inferLaravelLayerAllowedDependencies(
              lower,
              availableLayers,
              domainPrefix,
            ),
            forbidden_dependencies: [],
            archetypes: this.inferDefaultArchetypes(path.join(appDir, sub)),
          };
        }
        if (this.hasDirectSourceFiles(appDir)) {
          domains[`${domainPrefix}root`] = {
            root: relJoin("app"),
            description: "Laravel application root",
            allowed_dependencies: subdirs.map(
              (s) => `${domainPrefix}${s.toLowerCase()}`,
            ),
            forbidden_dependencies: [],
            archetypes: this.inferDefaultArchetypes(appDir),
          };
        }
      } else {
        domains[`${domainPrefix}app`] = {
          root: relJoin("app"),
          description: "Core Laravel Application (auto-discovered)",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {
            controller: "app/Http/Controllers/**",
            service: "app/Services/**",
            model: "app/Models/**",
            repository: "app/Repositories/**",
          },
        };
      }
    }

    this.registerLaravelSupportRoots(
      projectRoot,
      domains,
      subRootRel,
      domainPrefix,
      availableLayers,
    );
    return Object.keys(domains).length > 0;
  }

  private static discoverGoLayout(
    projectRoot: string,
    subRootRel: string,
    domains: Record<string, DomainConfig>,
    domainPrefix: string,
  ): boolean {
    const baseRoot = subRootRel
      ? path.join(projectRoot, subRootRel)
      : projectRoot;
    const relJoin = (p: string) => (subRootRel ? path.join(subRootRel, p) : p);
    const domainName = (name: string) => `${domainPrefix}${name}`;

    const pkgDir = path.join(baseRoot, "pkg");
    const hasPkg = fs.existsSync(pkgDir) && this.hasSourceFiles(pkgDir);

    const internalDir = path.join(baseRoot, "internal");
    const internalSubs = fs.existsSync(internalDir)
      ? this.getSubdirectories(internalDir)
          .filter((s) => this.hasSourceFiles(path.join(internalDir, s)))
          .sort()
      : [];

    // Expand internal/modules/* into individual feature domains when present
    const modulesDir = path.join(internalDir, "modules");
    const moduleSubs = fs.existsSync(modulesDir)
      ? this.getSubdirectories(modulesDir)
          .filter((s) => this.hasSourceFiles(path.join(modulesDir, s)))
          .sort()
      : [];

    const internalEntries: Array<{
      key: string;
      relPath: string;
      fullPath: string;
      isFeatureModule: boolean;
    }> = [];
    for (const sub of internalSubs) {
      if (sub.toLowerCase() === "modules" && moduleSubs.length > 0) {
        for (const mod of moduleSubs) {
          internalEntries.push({
            key: domainName(mod.toLowerCase()),
            relPath: relJoin(path.join("internal", "modules", mod)),
            fullPath: path.join(modulesDir, mod),
            isFeatureModule: true,
          });
        }
        continue;
      }
      internalEntries.push({
        key: domainName(sub.toLowerCase()),
        relPath: relJoin(path.join("internal", sub)),
        fullPath: path.join(internalDir, sub),
        isFeatureModule: false,
      });
    }

    const hasFlatInternal =
      !internalEntries.length &&
      fs.existsSync(internalDir) &&
      this.hasSourceFiles(internalDir);
    const internalNames =
      internalEntries.length > 0
        ? internalEntries.map((e) => e.key)
        : hasFlatInternal
          ? [domainName("internal")]
          : [];

    const cmdDir = path.join(baseRoot, "cmd");
    const cmdSubs = fs.existsSync(cmdDir)
      ? this.getSubdirectories(cmdDir)
          .filter((s) => this.hasSourceFiles(path.join(cmdDir, s)))
          .sort()
      : [];
    const hasFlatCmd =
      !cmdSubs.length && fs.existsSync(cmdDir) && this.hasSourceFiles(cmdDir);
    const cmdNames =
      cmdSubs.length > 0
        ? cmdSubs.map((s) => domainName(`cmd-${s.toLowerCase()}`))
        : hasFlatCmd
          ? [domainName("cmd")]
          : [];

    if (!hasPkg && internalNames.length === 0 && cmdNames.length === 0) {
      return false;
    }

    const pkgKey = domainName("pkg");
    if (hasPkg) {
      domains[pkgKey] = {
        root: relJoin("pkg"),
        description: "Go public library pkg",
        allowed_dependencies: [],
        forbidden_dependencies: [...internalNames, ...cmdNames],
        archetypes: this.inferDefaultArchetypes(pkgDir),
      };
    }

    const sharedInternalNames = internalEntries
      .filter((e) => !e.isFeatureModule)
      .map((e) => e.key);
    const baseAllowedForModules = [
      ...(hasPkg ? [pkgKey] : []),
      ...sharedInternalNames,
    ];

    if (internalEntries.length > 0) {
      for (const entry of internalEntries) {
        domains[entry.key] = {
          root: entry.relPath,
          description: entry.isFeatureModule
            ? `Internal module ${entry.key}`
            : `Internal ${entry.key} domain`,
          allowed_dependencies: entry.isFeatureModule
            ? baseAllowedForModules.filter((k) => k !== entry.key)
            : hasPkg
              ? [pkgKey]
              : [],
          forbidden_dependencies: [...cmdNames],
          archetypes: this.inferDefaultArchetypes(entry.fullPath),
        };
      }
    } else if (hasFlatInternal) {
      domains[domainName("internal")] = {
        root: relJoin("internal"),
        description: "Go internal layer",
        allowed_dependencies: hasPkg ? [pkgKey] : [],
        forbidden_dependencies: [...cmdNames],
        archetypes: this.inferDefaultArchetypes(internalDir),
      };
    }

    const cmdAllowed = [...(hasPkg ? [pkgKey] : []), ...internalNames];
    if (cmdSubs.length > 0) {
      for (const sub of cmdSubs) {
        domains[domainName(`cmd-${sub.toLowerCase()}`)] = {
          root: relJoin(path.join("cmd", sub)),
          description: `Go entrypoint: ${sub}`,
          allowed_dependencies: [...cmdAllowed],
          forbidden_dependencies: [],
          archetypes: this.inferDefaultArchetypes(path.join(cmdDir, sub)),
        };
      }
    } else if (hasFlatCmd) {
      domains[domainName("cmd")] = {
        root: relJoin("cmd"),
        description: "Go entrypoint cmd",
        allowed_dependencies: [...cmdAllowed],
        forbidden_dependencies: [],
        archetypes: this.inferDefaultArchetypes(cmdDir),
      };
    }

    return true;
  }

  private static inferDefaultArchetypes(
    fullDir: string,
  ): Record<string, string> {
    const archetypes: Record<string, string> = {};
    if (!fs.existsSync(fullDir)) return archetypes;

    try {
      const items = fs.readdirSync(fullDir, { withFileTypes: true });
      for (const it of items) {
        if (it.isDirectory() && !it.name.startsWith(".")) {
          const name = it.name.toLowerCase();
          archetypes[name] = `${it.name}/**`;
        }
      }
      if (Object.keys(archetypes).length === 0) {
        archetypes["source"] = "**/*.*";
      }
    } catch (err: unknown) {
      this.warnIfUnexpectedError(
        `Failed to infer archetypes in ${fullDir}`,
        err,
      );
    }

    return archetypes;
  }

  private static detectLanguage(projectRoot: string): DetectedLanguage {
    return detectProjectLanguage(projectRoot);
  }

  private static detectFramework(
    projectRoot: string,
    language: DetectedLanguage,
  ): string {
    return detectProjectFramework(projectRoot, language);
  }

  private static getSubdirectories(dir: string): string[] {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter(
          (e) =>
            e.isDirectory() &&
            !isIgnoredDirectory(e.name) &&
            !this.IGNORED_DIRS.has(e.name),
        )
        .map((e) => e.name);
    } catch {
      return [];
    }
  }
}
