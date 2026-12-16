import {
  probeSourcePath,
  readOptionalSourceFile,
} from "../resources/source-files.ts";
import {
  listSourceFiles,
  type SourceInventory,
} from "../resources/source-inventory.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { ImportResolver } from "../resolver/import-resolver.ts";
import type {
  ExecutionChainNode,
  VerticalSliceRecord,
} from "../../types/index.ts";
import {
  BehavioralAnalyzer,
  type MethodBehavioralSummary,
} from "../parser/behavioral-analyzer.ts";
import { blankCommentsAndStrings } from "../parser/boundary-tracker.ts";
import { parseWithTreeSitter } from "../parser/wasm-loader.ts";
import {
  readLaravelActions,
  readLaravelRoutes,
  type LaravelAction,
  type ParsedRoute,
} from "./laravel-routing.ts";
import { SchemaProviderRegistry } from "../parser/schema/schema-provider-registry.ts";
import type {
  SemanticSliceExtractor,
  VerticalSliceCandidate,
} from "./semantic-extractor.interface.ts";

export type { ParsedRoute } from "./laravel-routing.ts";

export type LaravelSemanticExtractionResult = VerticalSliceCandidate[] & {
  slices: VerticalSliceCandidate[];
};

type ControllerDeclarations = {
  classes: Map<string, Map<string, LaravelAction>>;
  source: string;
};

export class LaravelSemanticExtractor implements SemanticSliceExtractor {
  public readonly id = "laravel";
  public readonly name = "Laravel MVC Semantic Extractor";

  constructor(
    private projectRoot: string = process.cwd(),
    private inventory?: SourceInventory,
  ) {}

  public canHandle(projectRoot: string, framework?: string): boolean {
    if (framework === "laravel") return true;
    return (
      fs.existsSync(path.join(projectRoot, "artisan")) ||
      fs.existsSync(path.join(projectRoot, "routes/web.php")) ||
      fs.existsSync(path.join(projectRoot, "routes/api.php"))
    );
  }

  /**
   * Scan route files and build bounded vertical slices.
   */
  public async extractSlices(
    projectRootOrDomainId?: string | number,
    maybeDomainId?: number,
    signal?: AbortSignal,
    inventory?: SourceInventory,
  ): Promise<LaravelSemanticExtractionResult> {
    // The registry reuses one adapter across workspaces. Keep helpers bound to
    // this invocation's root without mutating the shared adapter instance.
    if (
      typeof projectRootOrDomainId === "string" &&
      (inventory ||
        path.resolve(projectRootOrDomainId) !== path.resolve(this.projectRoot))
    ) {
      return new LaravelSemanticExtractor(
        projectRootOrDomainId,
        inventory,
      ).extractSlices(maybeDomainId, undefined, signal);
    }
    let root = this.projectRoot;
    let domainId: number | undefined;

    if (typeof projectRootOrDomainId === "string") {
      root = projectRootOrDomainId;
      domainId = maybeDomainId;
    } else if (typeof projectRootOrDomainId === "number") {
      domainId = projectRootOrDomainId;
    }

    const standardRouteFiles = [
      path.join(root, "routes/web.php"),
      path.join(root, "routes/api.php"),
    ].filter(
      (f) =>
        fs.existsSync(f) &&
        (!this.inventory || this.inventory.files.includes(f)),
    );

    const discoveredRouteFiles = listSourceFiles(
      root,
      /(?:^|\/)(?:routes\/[^/]+\.php|[^/]+-routes\.php)$/i,
      this.inventory,
    ).filter((f) => !/(?:^|\/)routes\/(?:console|channels)\.php$/i.test(f));

    const routeFiles = [
      ...new Set([...standardRouteFiles, ...discoveredRouteFiles]),
    ];
    const includedFiles = new Set<string>();
    const parsedRoutes: ParsedRoute[] = [];

    for (const routeFile of routeFiles) {
      signal?.throwIfAborted();
      if (includedFiles.has(path.resolve(routeFile))) continue;
      const content = readOptionalSourceFile(routeFile, "utf-8");
      const relativeRouteFile = path
        .relative(root, routeFile)
        .replace(/\\/g, "/");
      const routesFromFile = await this.parseRoutesContentWithIncludes(
        content,
        routeFile,
        root,
        includedFiles,
        signal,
      );
      for (const r of routesFromFile) {
        if (!r.file) r.file = relativeRouteFile;
      }
      parsedRoutes.push(...routesFromFile);
    }

    const slices: Array<Omit<VerticalSliceRecord, "id" | "created_at">> = [];

    const resolver = new ImportResolver(root);
    const declarations = new Map<string, ControllerDeclarations>();
    const observersByModel = this.collectObservers(root);
    for (const route of parsedRoutes) {
      signal?.throwIfAborted();
      const controllerInfo = await this.resolveController(
        route,
        resolver,
        declarations,
      );
      signal?.throwIfAborted();

      let formRequestInfo: {
        className: string;
        filePath?: string;
        rules: Record<string, string>;
      } | null = null;

      let modelInfo: {
        className: string;
        filePath?: string;
        fillable: string[];
        casts: Record<string, string>;
      } | null = null;

      let frontendInfo: {
        kind: "inertia" | "json" | "view";
        target: string;
        props: string[];
        propContracts?: Array<{
          key: string;
          evaluation: "eager" | "closure" | "lazy" | "defer";
        }>;
      } | null = null;

      let actionServices: Array<{
        className: string;
        fqn?: string;
        filePath?: string;
        isService: boolean;
        calledMethod?: string;
      }> = [];

      let behavioralInfo: MethodBehavioralSummary | null = null;
      if (controllerInfo.action) {
        const controllerCode = controllerInfo.action.source;
        const actionBody = controllerInfo.action.body;
        behavioralInfo = BehavioralAnalyzer.analyzeMethod(actionBody);

        // 1. Detect FormRequest in method signature
        const requestClassName = this.detectFormRequestClass(
          controllerCode,
          route.actionName,
        );
        if (requestClassName) {
          const reqFile = this.findClassFile(
            "Requests",
            requestClassName,
            undefined,
            resolver,
          );
          const rules =
            reqFile && fs.existsSync(reqFile)
              ? this.extractValidationRules(
                  readOptionalSourceFile(reqFile, "utf-8"),
                )
              : {};
          formRequestInfo = {
            className: requestClassName,
            filePath: reqFile
              ? path.relative(this.projectRoot, reqFile)
              : undefined,
            rules,
          };
        }

        // 2. Detect Model referenced in parameters or action body
        const modelClassName = this.detectModelClass(
          controllerCode,
          route.actionName,
          actionBody,
        );
        if (modelClassName) {
          const modFile = this.findClassFile(
            "Models",
            modelClassName,
            undefined,
            resolver,
          );
          const modMetadata =
            modFile && fs.existsSync(modFile)
              ? this.extractModelMetadata(
                  readOptionalSourceFile(modFile, "utf-8"),
                )
              : { fillable: [], casts: {} };
          modelInfo = {
            className: modelClassName,
            filePath: modFile
              ? path.relative(this.projectRoot, modFile)
              : undefined,
            fillable: modMetadata.fillable,
            casts: modMetadata.casts,
          };
        }

        // 3. Detect Inertia Render / JSON / View Target
        frontendInfo = this.detectFrontendTarget(actionBody);

        // 4. Detect Action & Service invocations
        actionServices = this.detectActionAndServiceInvocations(
          controllerCode,
          route.actionName,
          actionBody,
          controllerInfo.constructorSource,
          controllerInfo.fileSource,
          resolver,
        );
      }

      const chain: ExecutionChainNode[] = [
        {
          stage: "ingress",
          symbol: `${route.httpMethod.toUpperCase()} ${route.uri.startsWith("/") ? route.uri : `/${route.uri}`}`,
          file: route.file,
          line: route.line,
          description: `HTTP Route: ${route.routeName || route.uri}`,
          ...(route.middleware && route.middleware.length > 0
            ? { guards: route.middleware }
            : {}),
          relationship: {
            kind: "declares",
            derivation: "source",
            reason: "Laravel facade call",
          },
        },
      ];

      const combinedGuards = [
        ...new Set([
          ...(route.middleware ?? []),
          ...(behavioralInfo?.guards ?? []),
        ]),
      ];
      if (combinedGuards.length > 0) {
        chain.push({
          stage: "guard",
          symbol: combinedGuards.join(", "),
          description: "Authorization / Middleware Guard",
          guards: combinedGuards,
        });
      }

      if (formRequestInfo) {
        chain.push({
          stage: "validation",
          symbol: formRequestInfo.className,
          file: formRequestInfo.filePath,
          description: "Form Request Validation",
        });
      }

      const controllerRelFile = controllerInfo.filePath
        ? path
            .relative(this.projectRoot, controllerInfo.filePath)
            .replace(/\\/g, "/")
        : undefined;
      chain.push({
        stage: "controller",
        symbol: `${route.controllerClass}::${route.actionName}`,
        file: controllerRelFile,
        line: controllerInfo.line,
        description:
          controllerInfo.action || route.handlerLine
            ? "Controller Action"
            : "Declared Route Target",
        ...(controllerInfo.action || route.handlerLine
          ? {
              relationship: {
                kind: "route_binding",
                derivation: "source",
                reason: "Laravel route target",
              } as const,
            }
          : {}),
        guards:
          behavioralInfo && behavioralInfo.guards.length > 0
            ? behavioralInfo.guards
            : undefined,
        mutations:
          behavioralInfo && behavioralInfo.mutations.length > 0
            ? behavioralInfo.mutations
            : undefined,
        transactions: behavioralInfo?.hasTransaction,
        ...(behavioralInfo?.hasLocking ? { locking: true } : {}),
        ...(behavioralInfo && behavioralInfo.queryInLoopHints.length > 0
          ? { n_plus_one_hints: behavioralInfo.queryInLoopHints }
          : {}),
      });

      let deepHasTransaction = Boolean(behavioralInfo?.hasTransaction);
      let deepHasLocking = Boolean(behavioralInfo?.hasLocking);
      const deepLoopHints = new Set<string>(
        behavioralInfo?.queryInLoopHints ?? [],
      );
      const deepModels = new Map<string, string | undefined>();
      if (modelInfo) {
        deepModels.set(modelInfo.className, modelInfo.filePath);
      }

      if (actionServices && actionServices.length > 0) {
        const expanded = await this.expandCollaboratorChain(
          actionServices,
          `${route.controllerClass}::${route.actionName}`,
          controllerRelFile ?? route.file ?? "routes/web.php",
          controllerInfo.line || route.line,
          resolver,
          declarations,
          signal,
        );
        chain.push(...expanded.nodes);
        if (expanded.hasTransaction) deepHasTransaction = true;
        if (expanded.hasLocking) deepHasLocking = true;
        for (const hint of expanded.queryInLoopHints) deepLoopHints.add(hint);
        for (const [mName, mPath] of expanded.models) {
          if (!deepModels.has(mName)) deepModels.set(mName, mPath);
        }
      }

      if (deepHasTransaction) {
        chain.push({
          stage: "transaction",
          symbol: "DB::transaction",
          description: deepHasLocking
            ? "Database Transaction Scope (with row locking)"
            : "Database Transaction Scope",
          transactions: true,
          ...(deepHasLocking ? { locking: true } : {}),
        });
      }

      if (deepLoopHints.size > 0) {
        const ctrlNode = chain.find((n) => n.stage === "controller");
        if (
          ctrlNode &&
          (!ctrlNode.n_plus_one_hints || ctrlNode.n_plus_one_hints.length === 0)
        ) {
          ctrlNode.n_plus_one_hints = Array.from(deepLoopHints);
        }
      }

      for (const [mName, mPath] of deepModels) {
        const schema = SchemaProviderRegistry.resolveSchema(root, mName, mPath);
        const columnsSummary =
          schema && schema.fields.length > 0
            ? schema.fields
                .map((f) => `${f.name}:${f.type}${f.nullable ? "?" : ""}`)
                .join(", ")
            : undefined;
        const obs = observersByModel.get(mName.toLowerCase());
        chain.push({
          stage: "entity",
          symbol: mName,
          file: mPath,
          description: schema?.tableName
            ? `Eloquent Model (${schema.tableName})`
            : "Eloquent Model",
          table: schema?.tableName,
          schema_file: schema?.schemaSourceFile,
          columns_summary: columnsSummary,
          ...(mName === modelInfo?.className &&
          behavioralInfo &&
          behavioralInfo.mutations.length > 0
            ? { mutations: behavioralInfo.mutations }
            : {}),
          ...(obs && obs.length > 0 ? { observers: obs } : {}),
        });
      }

      if (behavioralInfo && behavioralInfo.dispatchedJobs.length > 0) {
        for (const job of behavioralInfo.dispatchedJobs) {
          const jobFile = this.findClassFile("Jobs", job, undefined, resolver);
          chain.push({
            stage: "job",
            symbol: job,
            file: jobFile
              ? path.relative(this.projectRoot, jobFile)
              : undefined,
            description: "Background Queue Job Dispatched",
            dispatches: [job],
          });
        }
      }

      if (behavioralInfo && behavioralInfo.emittedEvents.length > 0) {
        for (const evt of behavioralInfo.emittedEvents) {
          const evtFile = this.findClassFile(
            "Events",
            evt,
            undefined,
            resolver,
          );
          chain.push({
            stage: "event",
            symbol: evt,
            file: evtFile
              ? path.relative(this.projectRoot, evtFile)
              : undefined,
            description: "Domain Event Emitted",
            emits: [evt],
          });
        }
      }

      if (frontendInfo) {
        chain.push({
          stage: "egress",
          symbol: frontendInfo.target,
          description:
            frontendInfo.kind === "json"
              ? "JSON API Response Contract"
              : frontendInfo.kind === "inertia"
                ? "Inertia / Frontend Target"
                : "Blade View Target",
          payload_props:
            frontendInfo.props.length > 0 ? frontendInfo.props : undefined,
          ...(frontendInfo.propContracts || frontendInfo.kind !== "view"
            ? {
                response_contract: {
                  kind: frontendInfo.kind,
                  target: frontendInfo.target,
                  ...(frontendInfo.propContracts
                    ? { props: frontendInfo.propContracts }
                    : {}),
                },
              }
            : {}),
        });
      }

      slices.push({
        domain_id: domainId ?? null,
        feature_key: route.routeName || null,
        http_method: route.httpMethod.toUpperCase(),
        route_uri: route.uri.startsWith("/") ? route.uri : `/${route.uri}`,
        route_name: route.routeName || null,
        controller_class: route.controllerClass,
        action_name: route.actionName,
        controller_file: controllerInfo.filePath
          ? path.relative(this.projectRoot, controllerInfo.filePath)
          : null,
        controller_line: controllerInfo.line,
        architecture_style: "mvc",
        entry_kind: "http_route",
        execution_chain_json: JSON.stringify(
          chain.map((node) =>
            node.guards ||
            node.mutations ||
            node.emits ||
            node.dispatches ||
            node.transactions
              ? { ...node, semantic_analysis: "lexical_heuristic" }
              : node,
          ),
        ),
      });
    }

    // Also discover Omni-Trigger slices (Jobs, Console Commands, Event Listeners)
    slices.push(...this.extractJobSlices(root, domainId));
    slices.push(...this.extractCommandSlices(root, domainId));
    slices.push(...this.extractListenerSlices(root, domainId));

    return Object.assign(slices, { slices });
  }

  public async parseRoutesContent(
    content: string,
    signal?: AbortSignal,
  ): Promise<ParsedRoute[]> {
    if (!content.trim()) return [];
    // Direct parser callers also supply PHP snippets without the opening tag.
    const source = /^\s*<\?php\b/i.test(content) ? content : "<?php " + content;
    const routes = await parseWithTreeSitter("php", source, (root) =>
      readLaravelRoutes(root, signal),
    );
    signal?.throwIfAborted();
    if (!routes) return [];
    return routes;
  }

  private async parseRoutesContentWithIncludes(
    content: string,
    routeFile: string,
    projectRoot: string,
    includedFiles: Set<string>,
    signal?: AbortSignal,
    visited = new Set<string>(),
  ): Promise<ParsedRoute[]> {
    if (!content.trim()) return [];
    const absRoute = path.resolve(routeFile);
    if (visited.has(absRoute)) return [];
    visited.add(absRoute);

    const relRoute = path.relative(projectRoot, absRoute).replace(/\\/g, "/");
    const pendingIncludes: Array<{
      targetFile: string;
      prefix: string;
      name: string;
    }> = [];
    const source = /^\s*<\?php\b/i.test(content) ? content : "<?php " + content;
    const routes = await parseWithTreeSitter("php", source, (root) =>
      readLaravelRoutes(root, signal, (spec, group) => {
        const cleaned = spec.replace(/^['"]|['"]$/g, "").trim();
        if (!cleaned) return undefined;
        const target = path.resolve(path.dirname(absRoute), cleaned);
        if (probeSourcePath(target) === "file") {
          pendingIncludes.push({
            targetFile: target,
            prefix: group.prefix,
            name: group.name,
          });
        }
        return undefined;
      }),
    );
    signal?.throwIfAborted();
    if (!routes) return [];
    for (const r of routes) r.file = relRoute;

    for (const inc of pendingIncludes) {
      includedFiles.add(path.resolve(inc.targetFile));
      const incContent = readOptionalSourceFile(inc.targetFile, "utf-8");
      const incRoutes = await this.parseRoutesContentWithIncludes(
        incContent,
        inc.targetFile,
        projectRoot,
        includedFiles,
        signal,
        visited,
      );
      for (const r of incRoutes) {
        const joinedUri =
          "/" +
          [inc.prefix, r.uri]
            .map((v) => v.replace(/^\/+|\/+$/g, ""))
            .filter(Boolean)
            .join("/");
        r.uri = joinedUri;
        if (inc.name && r.routeName) r.routeName = inc.name + r.routeName;
        routes.push(r);
      }
    }

    return routes;
  }

  private async resolveController(
    route: ParsedRoute,
    resolver: ImportResolver,
    declarations: Map<string, ControllerDeclarations>,
  ): Promise<{
    filePath?: string;
    line: number;
    action?: LaravelAction;
    constructorSource?: string;
    fileSource?: string;
  }> {
    if (route.handlerLine && route.file) {
      return {
        filePath: path.join(this.projectRoot, route.file),
        line: route.handlerLine,
      };
    }
    if (
      ["Closure", "View"].includes(route.controllerClass) ||
      route.controllerTarget === ""
    )
      return { line: 0 };

    const target = route.controllerTarget;
    const shortName = (target ?? route.controllerClass).split("\\").at(-1)!;
    let candidates: string[] = [];
    if (target) {
      const source = route.file ?? "routes/web.php";
      const resolution = resolver.resolve(target, source);
      if (resolution.status === "resolved") {
        candidates = resolution.targets
          .flatMap((item) => item.files)
          .map((file) => path.resolve(this.projectRoot, file));
      } else if (
        resolution.reason === "php_namespace_not_mapped" &&
        target.startsWith("App\\Http\\Controllers\\") &&
        probeSourcePath(path.join(this.projectRoot, "composer.json")) ===
          "missing"
      ) {
        candidates = [
          path.join(
            this.projectRoot,
            "app",
            target.slice(4).replace(/\\/g, "/") + ".php",
          ),
        ];
      }
    } else {
      candidates = ["", "Api", "Admin"].map((directory) =>
        path.join(
          this.projectRoot,
          "app/Http/Controllers",
          directory,
          shortName + ".php",
        ),
      );
    }
    if (
      candidates.every((c) => probeSourcePath(c) !== "file") &&
      this.inventory
    ) {
      const namespaceTail = (target ?? route.controllerClass)
        .replace(/^\\/, "")
        .replace(/\\/g, "/");
      const tailMatches = this.inventory.files.filter(
        (f) =>
          f.endsWith(`/${namespaceTail}.php`) ||
          f.endsWith(`/${shortName}.php`),
      );
      if (tailMatches.length > 0) candidates.push(...tailMatches);
    }
    const matches = [...new Set(candidates)].filter(
      (file) => probeSourcePath(file) === "file",
    );
    if (matches.length !== 1) return { line: 0 };
    const filePath = matches[0]!;
    let declaration = declarations.get(filePath);
    if (!declaration) {
      const source = readOptionalSourceFile(filePath, "utf-8");
      const classes = await parseWithTreeSitter(
        "php",
        source,
        readLaravelActions,
      );
      if (!classes) {
        declarations.set(filePath, { classes: new Map(), source });
        return { line: 0 };
      }
      declaration = { classes, source };
      declarations.set(filePath, declaration);
    }
    const { classes, source: fileSource } = declaration;
    const targetKey = target?.toLowerCase();
    const names = [...classes.keys()].filter(
      (name) => name.split("\\").at(-1) === shortName.toLowerCase(),
    );
    const selected = targetKey
      ? classes.get(targetKey)
      : names.length === 1
        ? classes.get(names[0]!)
        : undefined;
    const action = selected?.get(route.actionName.toLowerCase());
    if (!action) return { line: 0 };
    return {
      filePath,
      line: action.line,
      action,
      constructorSource: selected?.get("__construct")?.source,
      fileSource,
    };
  }

  private extractActionBody(
    controllerCode: string,
    actionName: string,
  ): string {
    const cleanCode = blankCommentsAndStrings(controllerCode, {
      hashComments: true,
    });
    const fnRegex = new RegExp(
      `(?:public\\s+)?function\\s+${actionName}\\s*\\([^{]*\\)\\s*\\{`,
      "i",
    );
    const match = fnRegex.exec(cleanCode);
    if (!match) return "";

    const startIndex = match.index + match[0].length;
    let braceDepth = 1;
    let endIndex = startIndex;

    while (braceDepth > 0 && endIndex < cleanCode.length) {
      const char = cleanCode[endIndex];
      if (char === "{") braceDepth++;
      else if (char === "}") braceDepth--;
      endIndex++;
    }

    return controllerCode.substring(startIndex, endIndex - 1);
  }

  private detectFormRequestClass(
    controllerCode: string,
    actionName: string,
  ): string | null {
    const paramRegex = new RegExp(
      `public\\s+function\\s+${actionName}\\s*\\(([^)]*)\\)`,
      "i",
    );
    const match = paramRegex.exec(controllerCode);
    if (!match?.[1]) return null;

    const params = match[1];
    // Find class names ending with Request
    const reqMatch = params.match(/([A-Za-z0-9_]+Request)\s+\$/);
    if (reqMatch?.[1] && reqMatch[1] !== "Request") {
      return reqMatch[1];
    }
    return null;
  }

  private detectModelClass(
    controllerCode: string,
    actionName: string,
    actionBody: string,
  ): string | null {
    // 1. Method signature type-hints: (Order $order)
    const paramRegex = new RegExp(
      `public\\s+function\\s+${actionName}\\s*\\(([^)]*)\\)`,
      "i",
    );
    const match = paramRegex.exec(controllerCode);
    if (match?.[1]) {
      const parts = match[1].split(",");
      for (const p of parts) {
        const pMatch = p.trim().match(/^([A-Z][A-Za-z0-9_]+)\s+\$/);
        if (
          pMatch?.[1] &&
          !pMatch[1].endsWith("Request") &&
          pMatch[1] !== "Request" &&
          !/(Action|Service|UseCase)$/i.test(pMatch[1])
        ) {
          return pMatch[1];
        }
      }
    }

    // 2. Action body static calls: Order::find(), Order::create(), Order::query()
    const staticModelMatch = actionBody.match(
      /([A-Z][A-Za-z0-9_]+)::(?:find|findOrFail|create|where|query)\s*\(/,
    );
    if (
      staticModelMatch?.[1] &&
      !["Inertia", "Route", "DB", "Auth", "Log", "Response"].includes(
        staticModelMatch[1],
      )
    ) {
      return staticModelMatch[1];
    }

    return null;
  }

  private detectFrontendTarget(actionBody: string): {
    kind: "inertia" | "json" | "view";
    target: string;
    props: string[];
    propContracts?: Array<{
      key: string;
      evaluation: "eager" | "closure" | "lazy" | "defer";
    }>;
  } | null {
    return LaravelSemanticExtractor.extractPhpResponseContract(
      actionBody,
      this.projectRoot,
    );
  }

  public static extractPhpResponseContract(
    actionBody: string,
    projectRoot?: string,
  ): {
    kind: "inertia" | "json" | "view";
    target: string;
    props: string[];
    propContracts?: Array<{
      key: string;
      evaluation: "eager" | "closure" | "lazy" | "defer";
    }>;
  } | null {
    const inertiaHead =
      /Inertia::render\s*\(\s*['"]([^'"]+)['"](?:\s*,\s*\[)?/m.exec(actionBody);
    if (inertiaHead) {
      const pageComponent = inertiaHead[1]!;
      let rawProps = "";
      if (inertiaHead[0]!.trimEnd().endsWith("[")) {
        const bracketIdx = inertiaHead.index + inertiaHead[0]!.length - 1;
        rawProps = LaravelSemanticExtractor.extractBalancedBrackets(
          actionBody,
          bracketIdx,
        );
      }
      const { props, propContracts } =
        LaravelSemanticExtractor.parsePhpArrayPropContracts(rawProps);

      const possibleExtensions = [".vue", ".tsx", ".jsx", ".svelte"];
      let frontendPath = `resources/js/Pages/${pageComponent}`;
      if (projectRoot) {
        for (const ext of possibleExtensions) {
          const fullCandidate = path.join(
            projectRoot,
            `resources/js/Pages/${pageComponent}${ext}`,
          );
          if (fs.existsSync(fullCandidate)) {
            frontendPath = `resources/js/Pages/${pageComponent}${ext}`;
            break;
          }
        }
      }
      if (!frontendPath.includes(".")) {
        frontendPath += ".vue";
      }

      return {
        kind: "inertia",
        target: frontendPath,
        props,
        propContracts: propContracts.length > 0 ? propContracts : undefined,
      };
    }

    const jsonHead =
      /(?:response\s*\(\s*\)\s*->\s*json|Response::json|new\s+JsonResponse)\s*\(\s*\[/m.exec(
        actionBody,
      );
    if (jsonHead) {
      const bracketIdx = jsonHead.index + jsonHead[0]!.length - 1;
      const rawJson = LaravelSemanticExtractor.extractBalancedBrackets(
        actionBody,
        bracketIdx,
      );
      const { props, propContracts } =
        LaravelSemanticExtractor.parsePhpArrayPropContracts(rawJson);
      return {
        kind: "json",
        target: "JsonResponse",
        props,
        propContracts: propContracts.length > 0 ? propContracts : undefined,
      };
    }

    const viewMatch = actionBody.match(/view\s*\(\s*['"]([^'"]+)['"]/);
    if (viewMatch) {
      const viewPath = viewMatch[1]!.replace(/\./g, "/");
      return {
        kind: "view",
        target: `resources/views/${viewPath}.blade.php`,
        props: [],
      };
    }

    return null;
  }

  private static extractBalancedBrackets(
    text: string,
    openIndex: number,
  ): string {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    const start = openIndex + 1;
    for (let i = openIndex; i < text.length; i++) {
      const ch = text[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if ((inSingle || inDouble) && ch === "\\") {
        escaped = true;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (inSingle || inDouble) continue;
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) return text.slice(start, i);
      }
    }
    return text.slice(start);
  }

  private static parsePhpArrayPropContracts(rawArrayBody: string): {
    props: string[];
    propContracts: Array<{
      key: string;
      evaluation: "eager" | "closure" | "lazy" | "defer";
    }>;
  } {
    const props: string[] = [];
    const propContracts: Array<{
      key: string;
      evaluation: "eager" | "closure" | "lazy" | "defer";
    }> = [];
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    const entries: string[] = [];
    let current = "";
    for (let i = 0; i < rawArrayBody.length; i++) {
      const ch = rawArrayBody[i]!;
      current += ch;
      if (escaped) {
        escaped = false;
        continue;
      }
      if ((inSingle || inDouble) && ch === "\\") {
        escaped = true;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (inSingle || inDouble) continue;
      if (ch === "[" || ch === "(" || ch === "{") depth++;
      else if (ch === "]" || ch === ")" || ch === "}")
        depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        entries.push(current.slice(0, -1).trim());
        current = "";
      }
    }
    if (current.trim()) entries.push(current.trim());

    for (const entry of entries) {
      const kv = /^['"]([A-Za-z0-9_.-]+)['"]\s*=>\s*([\s\S]+)$/.exec(entry);
      if (!kv) continue;
      const key = kv[1]!;
      const valueExpr = kv[2]!.trim();
      const evaluation: "eager" | "closure" | "lazy" | "defer" =
        /\bInertia::lazy\s*\(/.test(valueExpr)
          ? "lazy"
          : /\bInertia::defer\s*\(/.test(valueExpr)
            ? "defer"
            : /^(?:fn\s*\(|function\s*\()/.test(valueExpr)
              ? "closure"
              : "eager";
      if (!props.includes(key)) {
        props.push(key);
        propContracts.push({ key, evaluation });
      }
    }
    return { props, propContracts };
  }

  private parsePhpUseMap(fileSource: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const m of fileSource.matchAll(
      /^\s*use\s+([A-Za-z0-9_\\]+)(?:\s+as\s+([A-Za-z0-9_]+))?\s*;/gm,
    )) {
      const fqn = m[1]!.replace(/^\\/, "");
      const alias = m[2] ?? fqn.split("\\").pop() ?? fqn;
      map.set(alias, fqn);
    }
    return map;
  }

  private detectCalledMethod(
    actionBody: string,
    varOrPropNames: string[],
    className: string,
  ): string | undefined {
    for (const v of varOrPropNames) {
      if (!v) continue;
      const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const propCall = new RegExp(
        `(?:\\$this->${escaped}|\\$${escaped})->([A-Za-z0-9_]+)\\s*\\(`,
      ).exec(actionBody);
      if (propCall?.[1]) return propCall[1];
    }
    const staticCall = new RegExp(
      `\\b${className}::([A-Za-z0-9_]+)\\s*\\(`,
    ).exec(actionBody);
    if (
      staticCall?.[1] &&
      !["class", "make", "resolve"].includes(staticCall[1])
    )
      return staticCall[1];
    const resolvedCall = new RegExp(
      `app\\(\\s*${className}::class\\s*\\)->([A-Za-z0-9_]+)\\s*\\(`,
    ).exec(actionBody);
    if (resolvedCall?.[1]) return resolvedCall[1];
    return undefined;
  }

  private detectActionAndServiceInvocations(
    controllerCode: string,
    actionName: string,
    actionBody: string,
    constructorSource?: string,
    fileSource: string = controllerCode,
    resolver?: ImportResolver,
  ): Array<{
    className: string;
    fqn?: string;
    filePath?: string;
    isService: boolean;
    calledMethod?: string;
  }> {
    const detected = new Map<
      string,
      {
        className: string;
        fqn?: string;
        filePath?: string;
        isService: boolean;
        calledMethod?: string;
      }
    >();
    const useMap = this.parsePhpUseMap(fileSource);
    const activeResolver = resolver ?? new ImportResolver(this.projectRoot);
    const registerHit = (
      shortName: string,
      folderHint: string,
      explicitFqn?: string,
      varNames: string[] = [],
    ) => {
      const fqn = explicitFqn ?? useMap.get(shortName);
      const isService =
        folderHint === "Services" ||
        /(?:Service|Repository|Query)$/i.test(shortName);
      const calledMethod = this.detectCalledMethod(
        actionBody,
        varNames,
        shortName,
      );
      const existing = detected.get(shortName);
      if (existing) {
        if (!existing.calledMethod && calledMethod)
          existing.calledMethod = calledMethod;
        if (!existing.fqn && fqn) existing.fqn = fqn;
        return;
      }
      const file = this.findClassFile(
        folderHint,
        shortName,
        fqn,
        activeResolver,
      );
      detected.set(shortName, {
        className: shortName,
        ...(fqn ? { fqn } : {}),
        filePath: file
          ? path.relative(this.projectRoot, file).replace(/\\/g, "/")
          : undefined,
        isService,
        ...(calledMethod ? { calledMethod } : {}),
      });
    };

    // 1. Check method parameters of actionName
    const methodRegex = new RegExp(
      `(?:public|protected|private)?\\s*function\\s+${actionName}\\s*\\(([^)]*)\\)`,
      "i",
    );
    const methodMatch = controllerCode.match(methodRegex);
    if (methodMatch && methodMatch[1]) {
      const params = methodMatch[1].split(",");
      for (const param of params) {
        const cleanParam = param
          .trim()
          .replace(/^(?:public|protected|private)?\s*(?:readonly)?\s*/i, "")
          .trim();
        const parts = cleanParam.split(/\s+/);
        if (parts.length >= 2) {
          const typehint = parts[0]!.replace(/^\\/, "").trim();
          const varName = parts[1]!.replace(/^\$/, "").trim();
          if (/(Action|Service|UseCase|Repository|Query)$/i.test(typehint)) {
            const shortName = typehint.split("\\").pop() || typehint;
            const folder = /Service$/i.test(shortName)
              ? "Services"
              : /Repository$/i.test(shortName)
                ? "Repositories"
                : "Actions";
            registerHit(
              shortName,
              folder,
              typehint.includes("\\") ? typehint : undefined,
              [varName],
            );
          }
        }
      }
    }

    // 2. Check constructor injection
    const ctorMatch = constructorSource?.match(
      /function\s+__construct\s*\(([^)]*)\)/i,
    );
    if (ctorMatch && ctorMatch[1]) {
      const params = ctorMatch[1].split(",");
      for (const param of params) {
        const cleanParam = param
          .trim()
          .replace(/^(?:public|protected|private)?\s*(?:readonly)?\s*/i, "")
          .trim();
        const parts = cleanParam.split(/\s+/);
        if (parts.length >= 2) {
          const typehint = parts[0]!.replace(/^\\/, "").trim();
          const paramVar = parts[1]!.replace(/^\$/, "").trim();
          if (/(Action|Service|UseCase|Repository|Query)$/i.test(typehint)) {
            const shortName = typehint.split("\\").pop() || typehint;
            const propName =
              shortName.charAt(0).toLowerCase() + shortName.slice(1);
            if (
              actionBody.includes(shortName) ||
              actionBody.includes(`$this->${paramVar}`) ||
              actionBody.includes(`$this->${propName}`) ||
              actionBody.toLowerCase().includes(propName.toLowerCase())
            ) {
              const folder = /Service$/i.test(shortName)
                ? "Services"
                : /Repository$/i.test(shortName)
                  ? "Repositories"
                  : "Actions";
              registerHit(
                shortName,
                folder,
                typehint.includes("\\") ? typehint : undefined,
                [paramVar, propName],
              );
            }
          }
        }
      }
    }

    // 3. Check static calls, variable assignments (`$x = app(FooAction::class)` / `new FooAction`), or class invocations inside actionBody
    const varTypeAssignments = new Map<string, string>();
    for (const assign of actionBody.matchAll(
      /\$([A-Za-z0-9_]+)\s*=\s*(?:app\s*\(\s*|new\s+)([A-Z][A-Za-z0-9_]*(?:Action|Service|UseCase|Repository|Query))\b/g,
    )) {
      varTypeAssignments.set(assign[2]!, assign[1]!);
    }
    const actionServicePattern =
      /\b([A-Z][a-zA-Z0-9_]*(?:Action|Service|UseCase|Repository|Query))\b(?:::|::class|\s*\(|\s*;)/g;
    let match: RegExpExecArray | null;
    while ((match = actionServicePattern.exec(actionBody)) !== null) {
      const cls = match[1]!;
      const folder = /Service$/i.test(cls)
        ? "Services"
        : /Repository$/i.test(cls)
          ? "Repositories"
          : "Actions";
      const assignedVar = varTypeAssignments.get(cls);
      registerHit(cls, folder, undefined, assignedVar ? [assignedVar] : []);
    }

    // 4. Also scan 'use' imports for App\Actions\..., App\Services\..., App\Repositories\..., App\Queries\...
    const usePattern =
      /use\s+(App\\(Actions|Services|Repositories|Queries)\\(?:[a-zA-Z0-9_\\]+\\)?([A-Z][a-zA-Z0-9_]*))(?:\s+as\s+([A-Za-z0-9_]+))?;/g;
    while ((match = usePattern.exec(fileSource)) !== null) {
      const fqn = match[1]!;
      const folder = match[2]!;
      const cls = match[4] ?? match[3]!;
      const camelProp = cls.charAt(0).toLowerCase() + cls.slice(1);
      if (
        actionBody.includes(cls) ||
        actionBody.includes(`$this->${camelProp}`)
      ) {
        registerHit(cls, folder, fqn, [camelProp]);
      }
    }

    return Array.from(detected.values());
  }

  private async expandCollaboratorChain(
    initialCollaborators: Array<{
      className: string;
      fqn?: string;
      filePath?: string;
      isService: boolean;
      calledMethod?: string;
    }>,
    parentSymbol: string,
    parentFile: string,
    parentLine: number,
    resolver: ImportResolver,
    declarations: Map<string, ControllerDeclarations>,
    signal?: AbortSignal,
    maxDepth: number = 4,
  ): Promise<{
    nodes: ExecutionChainNode[];
    hasTransaction: boolean;
    hasLocking: boolean;
    queryInLoopHints: string[];
    models: Map<string, string | undefined>;
  }> {
    const nodes: ExecutionChainNode[] = [];
    let hasTransaction = false;
    let hasLocking = false;
    const queryInLoopHints = new Set<string>();
    const models = new Map<string, string | undefined>();
    const visited = new Set<string>();

    const visit = async (
      collaborator: {
        className: string;
        fqn?: string;
        filePath?: string;
        isService: boolean;
        calledMethod?: string;
      },
      currentParentSymbol: string,
      currentParentFile: string,
      currentParentLine: number,
      depth: number,
    ): Promise<void> => {
      if (depth > maxDepth || nodes.length >= 20) return;
      signal?.throwIfAborted();

      let targetMethod = collaborator.calledMethod;
      let targetLine: number | undefined;
      let calleeBody: string | undefined;
      let calleeClassSource: string | undefined;
      let calleeConstructor: string | undefined;
      let calleeFileSource: string | undefined;

      if (collaborator.filePath) {
        const absFile = path.resolve(this.projectRoot, collaborator.filePath);
        if (probeSourcePath(absFile) === "file") {
          let declaration = declarations.get(absFile);
          if (!declaration) {
            const source = readOptionalSourceFile(absFile, "utf-8");
            const classes = await parseWithTreeSitter(
              "php",
              source,
              readLaravelActions,
            );
            if (classes) {
              declaration = { classes, source };
              declarations.set(absFile, declaration);
            }
          }
          if (declaration) {
            calleeFileSource = declaration.source;
            const targetClassKey = collaborator.fqn?.toLowerCase();
            const matchedClass =
              targetClassKey && declaration.classes.has(targetClassKey)
                ? declaration.classes.get(targetClassKey)
                : [...declaration.classes.entries()].find(
                    ([k]) =>
                      k.split("\\").at(-1) ===
                      collaborator.className.toLowerCase(),
                  )?.[1];
            if (matchedClass) {
              const candidateMethodName =
                targetMethod?.toLowerCase() ??
                ["execute", "handle", "__invoke"].find((m) =>
                  matchedClass.has(m),
                ) ??
                [...matchedClass.keys()].find((m) => m !== "__construct");
              const actionMethod = candidateMethodName
                ? matchedClass.get(candidateMethodName)
                : undefined;
              if (actionMethod) {
                targetMethod = candidateMethodName;
                targetLine = actionMethod.line;
                calleeBody = actionMethod.body;
                calleeClassSource = actionMethod.source;
                calleeConstructor = matchedClass.get("__construct")?.source;
              }
            }
          }
        }
      }

      const visitKey = `${collaborator.filePath ?? collaborator.className}::${targetMethod ?? "*"}`;
      if (visited.has(visitKey)) return;
      visited.add(visitKey);

      const stage = collaborator.isService
        ? /Repository$/i.test(collaborator.className)
          ? "repository"
          : "service"
        : "action";
      const nodeBehavior = calleeBody
        ? BehavioralAnalyzer.analyzeMethod(calleeBody)
        : undefined;
      if (nodeBehavior?.hasTransaction) hasTransaction = true;
      if (nodeBehavior?.hasLocking) hasLocking = true;
      for (const h of nodeBehavior?.queryInLoopHints ?? [])
        queryInLoopHints.add(h);

      nodes.push({
        stage,
        symbol: collaborator.className,
        ...(collaborator.filePath ? { file: collaborator.filePath } : {}),
        ...(targetLine ? { line: targetLine } : {}),
        ...(depth > 1 ? { depth, parent_symbol: currentParentSymbol } : {}),
        description: targetMethod
          ? `${collaborator.isService ? "Domain Service" : "Action"} Invocation (${collaborator.className}::${targetMethod})`
          : collaborator.isService
            ? "Domain Service Invocation"
            : "Action Invocation",
        relationship: {
          kind: "calls",
          derivation: "source",
          source: { file: currentParentFile, line: currentParentLine || 1 },
          reason: targetMethod
            ? `php_method_invocation: ${targetMethod}`
            : "php_collaborator",
        },
        ...(nodeBehavior?.hasTransaction ? { transactions: true } : {}),
        ...(nodeBehavior?.hasLocking ? { locking: true } : {}),
        ...(nodeBehavior && nodeBehavior.queryInLoopHints.length > 0
          ? { n_plus_one_hints: nodeBehavior.queryInLoopHints }
          : {}),
      });

      if (!calleeBody || !calleeFileSource) return;

      // Detect Models touched inside this Service/Action method
      const modelMatches = calleeBody.matchAll(
        /\b([A-Z][A-Za-z0-9_]+)::(?:find|findOrFail|create|where|query|first|firstOrFail|updateOrCreate|lockForUpdate)\s*\(/g,
      );
      for (const mm of modelMatches) {
        const mName = mm[1]!;
        if (
          [
            "Inertia",
            "Route",
            "DB",
            "Auth",
            "Log",
            "Response",
            "Event",
            "Cache",
            "Queue",
          ].includes(mName)
        )
          continue;
        if (!models.has(mName)) {
          const useMap = this.parsePhpUseMap(calleeFileSource);
          const mFile = this.findClassFile(
            "Models",
            mName,
            useMap.get(mName),
            resolver,
          );
          models.set(
            mName,
            mFile
              ? path.relative(this.projectRoot, mFile).replace(/\\/g, "/")
              : undefined,
          );
        }
      }

      const nested = this.detectActionAndServiceInvocations(
        calleeClassSource ?? calleeFileSource,
        targetMethod ?? "execute",
        calleeBody,
        calleeConstructor,
        calleeFileSource,
        resolver,
      );
      for (const nextItem of nested) {
        await visit(
          nextItem,
          targetMethod
            ? `${collaborator.className}::${targetMethod}`
            : collaborator.className,
          collaborator.filePath ?? currentParentFile,
          targetLine ?? currentParentLine,
          depth + 1,
        );
      }
    };

    for (const item of initialCollaborators) {
      await visit(item, parentSymbol, parentFile, parentLine, 1);
    }

    return {
      nodes,
      hasTransaction,
      hasLocking,
      queryInLoopHints: Array.from(queryInLoopHints),
      models,
    };
  }

  private collectObservers(root: string): Map<string, string[]> {
    const map = new Map<string, string[]>();
    const addObserver = (modelName: string, observerName: string) => {
      const key = modelName.toLowerCase();
      const existing = map.get(key) ?? [];
      if (!existing.includes(observerName)) {
        existing.push(observerName);
        map.set(key, existing);
      }
    };

    const modelsDir = path.join(root, "app/Models");
    if (fs.existsSync(modelsDir)) {
      for (const file of listSourceFiles(modelsDir, /\.php$/, this.inventory)) {
        const content = readOptionalSourceFile(file, "utf-8");
        const modelName = path.basename(file, ".php");
        for (const attr of content.matchAll(
          /#\[\s*ObservedBy\s*\(\s*\[?([^\])]+)\]?\s*\)\s*\]/g,
        )) {
          for (const cls of attr[1]!.matchAll(/([A-Z][A-Za-z0-9_]*)::class/g)) {
            addObserver(modelName, cls[1]!);
          }
        }
      }
    }

    const providersDir = path.join(root, "app/Providers");
    if (fs.existsSync(providersDir)) {
      for (const file of listSourceFiles(
        providersDir,
        /\.php$/,
        this.inventory,
      )) {
        const content = readOptionalSourceFile(file, "utf-8");
        for (const obs of content.matchAll(
          /([A-Z][A-Za-z0-9_]*)::observe\s*\(\s*([A-Z][A-Za-z0-9_]*)::class\s*\)/g,
        )) {
          addObserver(obs[1]!, obs[2]!);
        }
      }
    }

    const observersDir = path.join(root, "app/Observers");
    if (fs.existsSync(observersDir)) {
      for (const file of listSourceFiles(
        observersDir,
        /\.php$/,
        this.inventory,
      )) {
        const observerName = path.basename(file, ".php");
        if (observerName.endsWith("Observer")) {
          const inferredModel = observerName.slice(0, -"Observer".length);
          if (inferredModel) addObserver(inferredModel, observerName);
        }
      }
    }

    return map;
  }

  private findClassFile(
    subDir:
      | "Requests"
      | "Models"
      | "Jobs"
      | "Events"
      | "Listeners"
      | "Console/Commands"
      | "Actions"
      | "Services"
      | string,
    className: string,
    fqnHint?: string,
    resolver?: ImportResolver,
  ): string | null {
    const activeResolver = resolver ?? new ImportResolver(this.projectRoot);
    const lookupFqn =
      fqnHint ?? (className.includes("\\") ? className : undefined);
    if (lookupFqn) {
      const res = activeResolver.resolve(
        lookupFqn,
        path.join(this.projectRoot, "routes/web.php"),
      );
      if (res.status === "resolved" && res.targets[0]?.files?.[0]) {
        return path.resolve(this.projectRoot, res.targets[0].files[0]);
      }
    }

    const directPath = path.join(
      this.projectRoot,
      `app/${subDir}/${className}.php`,
    );
    if (fs.existsSync(directPath)) return directPath;

    const flatPath = path.join(this.projectRoot, `app/${className}.php`);
    if (fs.existsSync(flatPath)) return flatPath;

    // Recursive search across nested subfolders (e.g. app/Actions/Penjualan/ApplyServiceDepositsAction.php)
    const appDir = path.join(this.projectRoot, "app");
    const phpFiles = this.inventory
      ? this.inventory.files.filter((f) => f.endsWith(`/${className}.php`))
      : fs.existsSync(appDir)
        ? listSourceFiles(appDir, /\.php$/).filter((f) =>
            f.endsWith(`/${className}.php`),
          )
        : [];
    if (phpFiles.length > 0) {
      const preferred = phpFiles.find((f) =>
        f.replace(/\\/g, "/").includes(`/app/${subDir}/`),
      );
      if (preferred) return preferred;
      if (phpFiles.length === 1) return phpFiles[0]!;
    }

    return null;
  }

  private extractValidationRules(requestCode: string): Record<string, string> {
    const rules: Record<string, string> = {};
    const body = this.extractActionBody(requestCode, "rules");
    if (!body) return rules;

    // Match 'status' => 'in:pending,paid' or 'status' => ['required', 'string']
    const rulePairRegex =
      /['"]([A-Za-z0-9_]+)['"]\s*=>\s*(?:['"]([^'"]+)['"]|\[([^\]]+)\])/g;
    let rm;
    while ((rm = rulePairRegex.exec(body)) !== null) {
      const field = rm[1];
      if (!field) continue;
      const singleRule = rm[2];
      const arrayRules = rm[3];
      if (singleRule) {
        rules[field] = singleRule;
      } else if (arrayRules) {
        rules[field] = arrayRules.replace(/['"\s]/g, "").replace(/,/g, "|");
      }
    }

    return rules;
  }

  private extractModelMetadata(modelCode: string): {
    fillable: string[];
    casts: Record<string, string>;
  } {
    const fillable: string[] = [];
    const casts: Record<string, string> = {};

    // Match protected $fillable = [...]
    const fillableMatch = modelCode.match(/\$fillable\s*=\s*\[([^\]]*)\]/);
    if (fillableMatch?.[1]) {
      const items = fillableMatch[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g);
      for (const it of items) {
        if (it[1]) fillable.push(it[1]);
      }
    }

    // Match protected $casts = [...]
    const castsMatch = modelCode.match(/\$casts\s*=\s*\[([^\]]*)\]/);
    if (castsMatch?.[1]) {
      const castItems = castsMatch[1].matchAll(
        /['"]([A-Za-z0-9_]+)['"]\s*=>\s*(?:['"]([^'"]+)['"]|([A-Za-z0-9_]+)::class)/g,
      );
      for (const ci of castItems) {
        const castKey = ci[1];
        const castVal = ci[2] || ci[3];
        if (castKey && castVal) {
          casts[castKey] = castVal;
        }
      }
    }

    return { fillable, casts };
  }

  private extractJobSlices(
    root: string,
    domainId?: number,
  ): Array<Omit<VerticalSliceRecord, "id" | "created_at">> {
    const jobsDir = path.join(root, "app/Jobs");
    if (!fs.existsSync(jobsDir)) return [];

    const jobFiles = listSourceFiles(jobsDir, /\.php$/, this.inventory)
      .filter((file) => path.dirname(file) === jobsDir)
      .map((file) => path.basename(file));
    const slices: Array<Omit<VerticalSliceRecord, "id" | "created_at">> = [];

    for (const file of jobFiles) {
      const fullPath = path.join(jobsDir, file);
      const content = readOptionalSourceFile(fullPath, "utf-8");
      const classMatch = content.match(/class\s+([A-Za-z0-9_]+)/);
      if (!classMatch?.[1]) continue;

      const className = classMatch[1];
      const actionBody = this.extractActionBody(content, "handle");
      const behavior = BehavioralAnalyzer.analyzeMethod(actionBody);

      const chain: ExecutionChainNode[] = [
        {
          stage: "ingress",
          symbol: `JOB ${className}`,
          file: path.relative(this.projectRoot, fullPath),
          description: `Queue Worker Trigger: ${className}`,
        },
        {
          stage: "controller",
          symbol: `${className}::handle`,
          file: path.relative(this.projectRoot, fullPath),
          description: "Queue Job Handler",
          mutations: behavior.mutations.length ? behavior.mutations : undefined,
          transactions: behavior.hasTransaction,
        },
      ];

      if (behavior.hasTransaction) {
        chain.push({
          stage: "transaction",
          symbol: "DB::transaction",
          description: "Database Transaction Scope",
          transactions: true,
        });
      }

      for (const evt of behavior.emittedEvents) {
        const evtFile = this.findClassFile("Events", evt);
        chain.push({
          stage: "event",
          symbol: evt,
          file: evtFile ? path.relative(this.projectRoot, evtFile) : undefined,
          description: "Domain Event Emitted",
          emits: [evt],
        });
      }

      slices.push({
        domain_id: domainId ?? null,
        feature_key: `job:${className}`,
        http_method: "JOB",
        route_uri: `job:${className}`,
        route_name: `queue.${this.toSnakeCase(className)}`,
        controller_class: className,
        action_name: "handle",
        controller_file: path.relative(this.projectRoot, fullPath),
        controller_line: 1,
        architecture_style: "clean",
        entry_kind: "queue_job",
        execution_chain_json: JSON.stringify(
          chain.map((node) =>
            node.guards ||
            node.mutations ||
            node.emits ||
            node.dispatches ||
            node.transactions
              ? { ...node, semantic_analysis: "lexical_heuristic" }
              : node,
          ),
        ),
      });
    }

    return slices;
  }

  private extractCommandSlices(
    root: string,
    domainId?: number,
  ): Array<Omit<VerticalSliceRecord, "id" | "created_at">> {
    const commandsDir = path.join(root, "app/Console/Commands");
    if (!fs.existsSync(commandsDir)) return [];

    const files = listSourceFiles(commandsDir, /\.php$/, this.inventory)
      .filter((file) => path.dirname(file) === commandsDir)
      .map((file) => path.basename(file));
    const slices: Array<Omit<VerticalSliceRecord, "id" | "created_at">> = [];

    for (const file of files) {
      const fullPath = path.join(commandsDir, file);
      const content = readOptionalSourceFile(fullPath, "utf-8");
      const classMatch = content.match(/class\s+([A-Za-z0-9_]+)/);
      if (!classMatch?.[1]) continue;

      const className = classMatch[1];
      const sigMatch = content.match(
        /protected\s+\$signature\s*=\s*['"]([^'"]+)['"]/,
      );
      const commandSignature =
        (sigMatch?.[1] ? sigMatch[1].split(/\s+/)[0] : undefined) ||
        this.toSnakeCase(className);

      const handleMatch = content.match(/\bfunction\s+handle\s*\(/);
      const handleLine =
        handleMatch && handleMatch.index !== undefined
          ? content.slice(0, handleMatch.index).split("\n").length
          : 1;
      const actionBody = this.extractActionBody(content, "handle");
      const behavior = BehavioralAnalyzer.analyzeMethod(actionBody);

      const chain: ExecutionChainNode[] = [
        {
          stage: "ingress",
          symbol: `CLI ${commandSignature}`,
          file: path.relative(this.projectRoot, fullPath),
          line: handleLine,
          description: `Console Command: ${commandSignature}`,
        },
        {
          stage: "controller",
          symbol: `${className}::handle`,
          file: path.relative(this.projectRoot, fullPath),
          line: handleLine,
          description: "Command Execution Handler",
          mutations: behavior.mutations.length ? behavior.mutations : undefined,
          transactions: behavior.hasTransaction,
        },
      ];

      if (behavior.hasTransaction) {
        chain.push({
          stage: "transaction",
          symbol: "DB::transaction",
          description: "Database Transaction Scope",
          transactions: true,
        });
      }

      for (const job of behavior.dispatchedJobs) {
        const jobFile = this.findClassFile("Jobs", job);
        chain.push({
          stage: "job",
          symbol: job,
          file: jobFile ? path.relative(this.projectRoot, jobFile) : undefined,
          description: "Dispatched Background Worker",
          dispatches: [job],
        });
      }

      slices.push({
        domain_id: domainId ?? null,
        feature_key: `command:${commandSignature}`,
        http_method: "CLI",
        route_uri: `command:${commandSignature}`,
        route_name: `cli.${commandSignature}`,
        controller_class: className,
        action_name: "handle",
        controller_file: path.relative(this.projectRoot, fullPath),
        controller_line: handleLine,
        architecture_style: "clean",
        entry_kind: "scheduled_command",
        execution_chain_json: JSON.stringify(
          chain.map((node) =>
            node.guards ||
            node.mutations ||
            node.emits ||
            node.dispatches ||
            node.transactions
              ? { ...node, semantic_analysis: "lexical_heuristic" }
              : node,
          ),
        ),
      });
    }

    return slices;
  }

  private extractListenerSlices(
    root: string,
    domainId?: number,
  ): Array<Omit<VerticalSliceRecord, "id" | "created_at">> {
    const listenersDir = path.join(root, "app/Listeners");
    if (!fs.existsSync(listenersDir)) return [];

    const files = listSourceFiles(listenersDir, /\.php$/, this.inventory)
      .filter((file) => path.dirname(file) === listenersDir)
      .map((file) => path.basename(file));
    const slices: Array<Omit<VerticalSliceRecord, "id" | "created_at">> = [];

    for (const file of files) {
      const fullPath = path.join(listenersDir, file);
      const content = readOptionalSourceFile(fullPath, "utf-8");
      const classMatch = content.match(/class\s+([A-Za-z0-9_]+)/);
      if (!classMatch?.[1]) continue;

      const className = classMatch[1];
      const actionBody = this.extractActionBody(content, "handle");
      const behavior = BehavioralAnalyzer.analyzeMethod(actionBody);

      const eventParamMatch = content.match(
        /public\s+function\s+handle\s*\(\s*([A-Za-z0-9_]+)\s+\$event\s*\)/i,
      );
      const listenedEvent = eventParamMatch ? eventParamMatch[1] : undefined;

      const chain: ExecutionChainNode[] = [
        {
          stage: "ingress",
          symbol: `EVENT ${listenedEvent || className}`,
          file: path.relative(this.projectRoot, fullPath),
          description: `Event Listener Trigger${listenedEvent ? ` for [${listenedEvent}]` : ""}`,
        },
        {
          stage: "controller",
          symbol: `${className}::handle`,
          file: path.relative(this.projectRoot, fullPath),
          description: "Event Listener Handler",
          mutations: behavior.mutations.length ? behavior.mutations : undefined,
          transactions: behavior.hasTransaction,
        },
      ];

      if (behavior.hasTransaction) {
        chain.push({
          stage: "transaction",
          symbol: "DB::transaction",
          description: "Database Transaction Scope",
          transactions: true,
        });
      }

      for (const job of behavior.dispatchedJobs) {
        const jobFile = this.findClassFile("Jobs", job);
        chain.push({
          stage: "job",
          symbol: job,
          file: jobFile ? path.relative(this.projectRoot, jobFile) : undefined,
          description: "Dispatched Background Worker",
          dispatches: [job],
        });
      }

      slices.push({
        domain_id: domainId ?? null,
        feature_key: `listener:${className}`,
        http_method: "EVENT",
        route_uri: `event:${className}`,
        route_name: `event.${this.toSnakeCase(className)}`,
        controller_class: className,
        action_name: "handle",
        controller_file: path.relative(this.projectRoot, fullPath),
        controller_line: 1,
        architecture_style: "clean",
        entry_kind: "event_listener",
        execution_chain_json: JSON.stringify(
          chain.map((node) =>
            node.guards ||
            node.mutations ||
            node.emits ||
            node.dispatches ||
            node.transactions
              ? { ...node, semantic_analysis: "lexical_heuristic" }
              : node,
          ),
        ),
      });
    }

    return slices;
  }

  private toSnakeCase(str: string): string {
    return str
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
      .toLowerCase();
  }
}
