import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { evaluateBoundary } from "../../src/core/boundary/audit.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { TopologyDetector } from "../../src/core/discovery/topology-detector.ts";
import { buildNavigation } from "../../src/core/discovery/navigation.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { detectArchetype } from "../../src/core/parser/extractors/base.ts";
import { GoSemanticExtractor } from "../../src/core/slice/go-semantic.ts";
import { LaravelSemanticExtractor } from "../../src/core/slice/laravel-semantic.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { VerticalSliceTracer } from "../../src/core/resolver/vertical-slice-tracer.ts";
import { handleCheckBoundary } from "../../src/mcp/tools/boundary.ts";
import { handleSymbolTool } from "../../src/mcp/tools/symbol.ts";
import { readSeptumResource } from "../../src/mcp/resources-and-prompts.ts";
import {
  WorkspaceManager,
  resolveServerWorkspace,
} from "../../src/mcp/workspace-manager.ts";
import type { ExecutionChainNode } from "../../src/types/index.ts";

const BIN_PATH = path.resolve(import.meta.dir, "../../bin/septum.ts");
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf-8");
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Audit Remediation Suite (Hook, Workspace, Polyglot, Go, Laravel, Boundary)", () => {
  describe("1. Hook Pre-Write Scope, Artifact Bypass, & Ambiguous Edit Safety", () => {
    it("allows edit_file on Antigravity artifact .md, non-source files, and non-unique old_string while blocking forbidden imports", () => {
      const root = createTempDir("septum-hook-remediation-");
      writeFiles(root, {
        "README.md": "# Title\nhello\nhello\n",
        "src/billing/repo.ts":
          "export function save() { return 1; }\nexport function save2() { return 1; }\n",
        "src/orders/order.ts": "export const order = 1;\n",
      });

      const db = new SeptumDatabase(path.join(root, ".septum/septum.db"));
      try {
        const repo = new SeptumRepository(db.raw);
        repo.setMeta(
          "settings_json",
          JSON.stringify({
            enforcement: "strict",
            db_path: ".septum/septum.db",
            ignore_patterns: [],
          }),
        );
        repo.upsertDomain(
          "billing",
          {
            root: "src/billing",
            allowed_dependencies: [],
            forbidden_dependencies: ["orders"],
          },
          root,
        );
        repo.upsertDomain(
          "orders",
          {
            root: "src/orders",
            allowed_dependencies: [],
            forbidden_dependencies: [],
          },
          root,
        );
      } finally {
        db.close();
      }

      // Auto-created .septum/.gitignore
      expect(fs.existsSync(path.join(root, ".septum/.gitignore"))).toBe(true);
      expect(
        fs.readFileSync(path.join(root, ".septum/.gitignore"), "utf-8"),
      ).toBe("*\n");

      const runHook = (payload: Record<string, unknown>) =>
        spawnSync("bun", ["run", BIN_PATH, "hook", "pre-write"], {
          cwd: root,
          input: JSON.stringify(payload),
          encoding: "utf-8",
          env: { ...process.env, SEPTUM_HOOK_ROOT: root },
        });

      // 1a. edit_file on Antigravity brain artifact with old_string/new_string must pass (exit 0)
      const artifactTarget = path.join(
        os.homedir(),
        ".gemini",
        "antigravity",
        "brain",
        "conv-123",
        "implementation_plan.md",
      );
      const artifactEdit = runHook({
        tool_name: "edit_file",
        tool_input: {
          file_path: artifactTarget,
          old_string: "some non-empty old text",
          new_string: "updated plan text",
        },
      });
      expect(artifactEdit.status).toBe(0);
      expect(JSON.parse(artifactEdit.stdout.trim())).toEqual({
        decision: "ask",
      });

      // 1b. Non-source .md inside workspace with non-matching old_string passes without throwing hook edit mismatch
      const mdEdit = runHook({
        tool_name: "edit_file",
        tool_input: {
          file_path: "README.md",
          old_string: "hello",
          new_string: "world",
        },
      });
      expect(mdEdit.status).toBe(0);

      // 1c. Ambiguous old_string on workspace source file degrades to fragment check instead of failing hook
      const ambiguousClean = runHook({
        tool_name: "edit_file",
        tool_input: {
          file_path: "src/billing/repo.ts",
          old_string: "return 1;",
          new_string: "return 2;",
        },
      });
      expect(ambiguousClean.status).toBe(0);

      // 1d. Ambiguous old_string whose new_string adds a forbidden import is STILL blocked
      const ambiguousViolation = runHook({
        tool_name: "edit_file",
        tool_input: {
          file_path: "src/billing/repo.ts",
          old_string: "return 1;",
          new_string: "import { order } from '../orders/order';\nreturn order;",
        },
      });
      expect(ambiguousViolation.status).toBe(1);
      expect(JSON.parse(ambiguousViolation.stdout.trim()).decision).toBe(
        "deny",
      );

      // 1e. Mixed apply_patch touching README.md + bad source file must NOT short-circuit on README.md
      const mixedPatch = runHook({
        tool_name: "apply_patch",
        tool_input: {
          command: [
            "*** Begin Patch",
            "*** Update File: README.md",
            "@@",
            "+Updated docs",
            "*** Update File: src/billing/repo.ts",
            "@@",
            "+import { order } from '../orders/order';",
            "*** End Patch",
          ].join("\n"),
        },
      });
      expect(mixedPatch.status).toBe(1);
      expect(JSON.parse(mixedPatch.stdout.trim()).decision).toBe("deny");
    });
  });

  describe("2. Workspace Disambiguation & Multi-Root Guard", () => {
    it("prioritizes single clientRoot over fallbackRoot and rejects ambiguous multi-root without workspace_path", async () => {
      const rootA = createTempDir("septum-ws-a-");
      const rootB = createTempDir("septum-ws-b-");
      writeFiles(rootA, { "package.json": '{"name":"a"}' });
      writeFiles(rootB, { "package.json": '{"name":"b"}' });

      // Single clientRoot wins over stale fallbackRoot
      expect(
        resolveServerWorkspace({ clientRoots: [rootB], fallbackRoot: rootA }),
      ).toBe(fs.realpathSync(rootB));

      // Multiple clientRoots without workspacePath/filePath must throw explicit ambiguity error
      expect(() =>
        resolveServerWorkspace({ clientRoots: [rootA, rootB] }),
      ).toThrow(/Ambiguous workspace/i);

      // Explicit workspacePath resolves cleanly even with multiple clientRoots
      expect(
        resolveServerWorkspace({
          workspacePath: rootB,
          clientRoots: [rootA, rootB],
        }),
      ).toBe(fs.realpathSync(rootB));

      const manager = new WorkspaceManager();
      try {
        manager.setClientRoots([
          { uri: `file://${rootA}` },
          { uri: `file://${rootB}` },
        ]);
        await expect(
          readSeptumResource(manager, "septum://health"),
        ).rejects.toThrow(/Ambiguous workspace/i);
      } finally {
        await manager.close();
      }
    });
  });

  describe("3. Polyglot Monorepo Discovery & Nuxt Composable Filtering", () => {
    it("discovers backend/go.mod modules, skips composable fake HTTP routes, and treats Nuxt #imports as external", async () => {
      const root = createTempDir("septum-polyglot-mono-");
      writeFiles(root, {
        "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
        "package.json": JSON.stringify({
          name: "pos-platform-monorepo",
          private: true,
        }),
        "apps/retail-pos/package.json": JSON.stringify({
          name: "retail-pos",
          dependencies: { nuxt: "^3.15.0" },
        }),
        "apps/retail-pos/tsconfig.json": JSON.stringify({
          compilerOptions: { strict: true },
        }),
        "apps/retail-pos/app/composables/useCashierPosController.ts": `import { ref } from '#imports';
export function useCashierPosController() {
  const count = ref(0);
  return { count };
}
export function getCustomerInitials(name: string) {
  return name.slice(0, 2);
}
`,
        "backend/go.mod": "module example.com/pos/backend\n\ngo 1.24\n",
        "backend/internal/platform/db.go":
          "package platform\ntype DB struct{}\n",
        "backend/internal/modules/procurement/return_repo.go": `package procurement
import "example.com/pos/backend/internal/platform"
type ReturnRepo struct { db *platform.DB }
func (r *ReturnRepo) CreateReturn() {}
`,
        "backend/cmd/api/main.go": `package main
import "example.com/pos/backend/internal/modules/procurement"
func main() { _ = &procurement.ReturnRepo{} }
`,
      });

      const topology = TopologyDetector.detect(root);
      expect(topology.domains["retail-pos"]).toBeDefined();
      expect(topology.domains["backend-procurement"]?.root).toBe(
        path.join("backend", "internal", "modules", "procurement"),
      );
      expect(topology.domains["backend-platform"]?.root).toBe(
        path.join("backend", "internal", "platform"),
      );
      expect(topology.domains["backend-cmd-api"]?.root).toBe(
        path.join("backend", "cmd", "api"),
      );

      expect(
        detectArchetype(
          "apps/retail-pos/app/composables/useCashierPosController.ts",
          {},
        ),
      ).toBe("unknown");

      const db = new SeptumDatabase(":memory:");
      try {
        const repo = new SeptumRepository(db.raw);
        const config = ConfigLoader.getDefaultConfig();
        config.domains = topology.domains;
        await new IngestionPipeline(repo, root).run(config);

        const nav = buildNavigation(repo, {}, root, config);
        expect(nav.health.unresolved_imports).toBe(0);
        const entryTargets = nav.entrypoints.map((e) => e.target);
        expect(entryTargets.some((t) => t.includes("usecashierpos"))).toBe(
          false,
        );
        expect(nav.health.unclassified_folders ?? []).toHaveLength(0);
      } finally {
        db.close();
      }
    });
  });

  describe("4. Go Interface -> Concrete Struct Resolution", () => {
    it("resolves Go interface service & repository fields to concrete struct implementations", async () => {
      const root = createTempDir("septum-go-iface-");
      writeFiles(root, {
        "go.mod": "module example.test/shop\n\ngo 1.24\n",
        "internal/orders/service.go": `package orders
import "context"
type Order struct { ID string }
type OrderRepository interface {
  Save(ctx context.Context, o *Order) error
}
type orderRepo struct{}
func (r *orderRepo) Save(ctx context.Context, o *Order) error {
  return nil
}
type OrderService interface {
  PlaceOrder(ctx context.Context) error
}
type orderService struct {
  repo OrderRepository
}
func (s *orderService) PlaceOrder(ctx context.Context) error {
  return s.repo.Save(ctx, &Order{ID: "1"})
}
`,
        "internal/orders/handler.go": `package orders
import "net/http"
type OrderHandler struct {
  svc OrderService
}
func (h *OrderHandler) Create(w http.ResponseWriter, r *http.Request) {
  _ = h.svc.PlaceOrder(r.Context())
}
`,
        "cmd/api/main.go": `package main
import (
  "github.com/go-chi/chi/v5"
  "example.test/shop/internal/orders"
)
func routes(h *orders.OrderHandler) {
  r := chi.NewRouter()
  r.Post("/orders", h.Create)
}
`,
      });

      const slices = await new GoSemanticExtractor().extractSlices(root);
      const orderSlice = slices.find(
        (s) => s.http_method === "POST" && s.route_uri === "/orders",
      );
      expect(orderSlice).toBeDefined();

      const chain: ExecutionChainNode[] = JSON.parse(
        orderSlice!.execution_chain_json,
      );
      const serviceNode = chain.find((n) => n.stage === "service");
      const repoNode = chain.find((n) => n.stage === "repository");
      expect(serviceNode?.symbol).toBe("orderService::PlaceOrder");
      expect(serviceNode?.file).toBe("internal/orders/service.go");
      expect(serviceNode?.relationship?.kind).toBe("implements");
      expect(repoNode?.symbol).toBe("orderRepo::Save");
      expect(repoNode?.file).toBe("internal/orders/service.go");
      expect(repoNode?.relationship?.kind).toBe("implements");
    });
  });

  describe("5. Laravel Topology, Entrypoint Priority, Deep Service->Action Slicing, Contracts, & Test Impact", () => {
    it("indexes routes/, avoids false layer warnings, surfaces HTTP routes ahead of CLI commands, traces Service->Action->Model, and links tests", async () => {
      const root = createTempDir("septum-laravel-full-");
      const files: Record<string, string> = {
        artisan: "#!/usr/bin/env php\n",
        "composer.json": JSON.stringify({
          require: { "inertiajs/inertia-laravel": "^1.0" },
          autoload: { "psr-4": { "App\\": "app/" } },
        }),
        "composer.lock": JSON.stringify({
          packages: [
            {
              name: "inertiajs/inertia-laravel",
              autoload: { "psr-4": { "Inertia\\": "src/" } },
            },
          ],
        }),
        "routes/web.php": `<?php
use Illuminate\\Support\\Facades\\Route;
use App\\Http\\Controllers\\PenjualanController;
Route::middleware(['auth', 'role:admin'])->group(function () {
  Route::post('/penjualan', [PenjualanController::class, 'store'])->name('penjualan.store');
});
`,
        "app/Models/Penjualan.php": `<?php
namespace App\\Models;
class Penjualan {
  protected $fillable = ['total'];
}
`,
        "app/Observers/PenjualanObserver.php": `<?php
namespace App\\Observers;
class PenjualanObserver {
  public function created($penjualan): void {}
}
`,
        "app/Actions/Penjualan/ApplyServiceDepositsAction.php": `<?php
namespace App\\Actions\\Penjualan;
use App\\Models\\Penjualan;
class ApplyServiceDepositsAction {
  public function execute($penjualan): void {
    Penjualan::where('id', 1)->lockForUpdate()->first();
  }
}
`,
        "app/Services/PenjualanService.php": `<?php
namespace App\\Services;
use App\\Actions\\Penjualan\\ApplyServiceDepositsAction;
use App\\Models\\Penjualan;
use Illuminate\\Support\\Facades\\DB;
class PenjualanService {
  public function __construct(
    protected ApplyServiceDepositsAction $applyDeposits
  ) {}
  public function createPenjualan(array $items): Penjualan {
    return DB::transaction(function () use ($items) {
      $penjualan = Penjualan::create(['total' => 100]);
      foreach ($items as $item) {
        Penjualan::find($item['id']);
      }
      $this->applyDeposits->execute($penjualan);
      return $penjualan;
    });
  }
}
`,
        "app/Http/Controllers/PenjualanController.php": `<?php
namespace App\\Http\\Controllers;
use App\\Services\\PenjualanService;
use Inertia\\Inertia;
class PenjualanController {
  public function __construct(protected PenjualanService $penjualanService) {}
  public function store() {
    $penjualan = $this->penjualanService->createPenjualan([]);
    return Inertia::render('Penjualan/Show', [
      'penjualan' => $penjualan,
      'stats' => fn () => ['count' => 1],
      'details' => Inertia::lazy(fn () => []),
    ]);
  }
}
`,
        "tests/Feature/PenjualanTest.php": `<?php
test('can create penjualan', function () {
  $this->post('/penjualan');
});
`,
      };

      // Add 22 Artisan CLI commands that sort alphabetically BEFORE app/Http/Controllers
      for (let i = 1; i <= 22; i++) {
        const pad = String(i).padStart(2, "0");
        files[`app/Console/Commands/AuditCommand${pad}.php`] = `<?php
namespace App\\Console\\Commands;
class AuditCommand${pad} {
  protected $signature = 'audit:cmd-${pad}';
  public function handle(): void {}
}
`;
      }
      writeFiles(root, files);

      // 5a. Topology & realistic policies -> 0 warnings and routes/ registered
      const topology = TopologyDetector.detect(root);
      expect(topology.domains.routes).toBeDefined();
      expect(topology.domains.actions?.allowed_dependencies).toContain(
        "models",
      );
      expect(topology.domains.http?.allowed_dependencies).toContain("services");

      const db = new SeptumDatabase(":memory:");
      try {
        const repo = new SeptumRepository(db.raw);
        const config = ConfigLoader.getDefaultConfig();
        config.settings.enforcement = "warn";
        config.domains = topology.domains;
        await new IngestionPipeline(repo, root).run(config);

        const evaluator = new BoundaryEvaluator(
          repo,
          new ModuleResolver(root, repo),
        );
        const audit = await evaluateBoundary(
          evaluator,
          config,
          { scope: "all" },
          repo,
          root,
        );
        expect(audit.payload.status).toBe("approved");
        expect((audit.payload as any).total_warnings).toBe(0);

        // 5b. HTTP route appears in catalog entrypoints ahead of 22 CLI commands (including domain='routes')
        const nav = buildNavigation(repo, {}, root, config);
        expect(nav.health.unclassified_folders ?? []).toHaveLength(0);
        expect(
          nav.entrypoints.some(
            (ep) => ep.method === "POST" && ep.target === "/penjualan",
          ),
        ).toBe(true);
        const routesNav = buildNavigation(
          repo,
          { domain: "routes" },
          root,
          config,
        );
        expect(
          routesNav.entrypoints.some(
            (ep) => ep.method === "POST" && ep.target === "/penjualan",
          ),
        ).toBe(true);

        // 5c. Deep vertical slice traces Controller -> PenjualanService -> ApplyServiceDepositsAction -> Penjualan
        const tracer = new VerticalSliceTracer(repo, root);
        const sliceRes = await tracer.traceAsync("POST /penjualan", 5);
        expect(sliceRes.found).toBe(true);
        const chain = sliceRes.chain!;
        const guardNode = chain.find((n) => n.stage === "guard");
        expect(guardNode?.guards).toEqual(["auth", "role:admin"]);
        expect(
          chain.some(
            (n) => n.stage === "service" && n.symbol === "PenjualanService",
          ),
        ).toBe(true);
        expect(
          chain.some(
            (n) =>
              n.stage === "action" &&
              n.symbol === "ApplyServiceDepositsAction" &&
              n.file === "app/Actions/Penjualan/ApplyServiceDepositsAction.php",
          ),
        ).toBe(true);
        expect(
          chain.some((n) => n.stage === "transaction" && n.locking === true),
        ).toBe(true);
        const entityNode = chain.find(
          (n) => n.stage === "entity" && n.symbol === "Penjualan",
        );
        expect(entityNode?.observers).toContain("PenjualanObserver");
        const ctrlNode = chain.find((n) => n.stage === "controller");
        expect(ctrlNode?.n_plus_one_hints?.length).toBeGreaterThan(0);

        const egressNode = chain.find((n) => n.stage === "egress");
        expect(egressNode?.response_contract).toEqual({
          kind: "inertia",
          target: "resources/js/Pages/Penjualan/Show.vue",
          props: [
            { key: "penjualan", evaluation: "eager" },
            { key: "stats", evaluation: "closure" },
            { key: "details", evaluation: "lazy" },
          ],
        });

        // 5d. septum_symbol(action='context') also surfaces controller Inertia response_contract
        const ctxRes = await handleSymbolTool(
          repo,
          config,
          {
            action: "context",
            symbol: "PenjualanController::store",
            format: "json",
            workspace_path: root,
          },
          undefined,
          root,
        );
        const ctxPayload = JSON.parse(ctxRes.content[0]!.text);
        expect(ctxPayload.response_contract).toEqual({
          kind: "inertia",
          target: "resources/js/Pages/Penjualan/Show.vue",
          props: [
            { key: "penjualan", evaluation: "eager" },
            { key: "stats", evaluation: "closure" },
            { key: "details", evaluation: "lazy" },
          ],
        });

        // 5e. Impact surfaces related_tests from tests/Feature/
        const impactRes = await handleSymbolTool(
          repo,
          config,
          {
            action: "impact",
            symbol: "PenjualanController::store",
            format: "json",
            workspace_path: root,
          },
          undefined,
          root,
        );
        const impactPayload = JSON.parse(impactRes.content[0]!.text);
        expect(impactPayload.related_tests).toContain(
          "tests/Feature/PenjualanTest.php",
        );
      } finally {
        db.close();
      }
    });
  });

  describe("6. Working-Tree Boundary Check & Warning Severity Filtering", () => {
    it("audits unstaged & untracked working-tree modifications without needing git add and filters warnings via severity=violations_only", async () => {
      const root = createTempDir("septum-wt-boundary-");
      writeFiles(root, {
        "package.json": JSON.stringify({ name: "wt-fixture" }),
        "src/orders/order.ts": "export const ok = 1;\n",
        "src/billing/invoice.ts": "export const inv = 1;\n",
        "src/shared/util.ts": "export const util = 1;\n",
      });
      expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(
        0,
      );
      expect(
        Bun.spawnSync(["git", "config", "user.email", "test@example.com"], {
          cwd: root,
        }).exitCode,
      ).toBe(0);
      expect(
        Bun.spawnSync(["git", "config", "user.name", "Tester"], { cwd: root })
          .exitCode,
      ).toBe(0);
      expect(Bun.spawnSync(["git", "add", "."], { cwd: root }).exitCode).toBe(
        0,
      );
      expect(
        Bun.spawnSync(["git", "commit", "-q", "-m", "init"], { cwd: root })
          .exitCode,
      ).toBe(0);

      const db = new SeptumDatabase(":memory:");
      try {
        const repo = new SeptumRepository(db.raw);
        const config = ConfigLoader.getDefaultConfig();
        config.settings.enforcement = "warn";
        config.domains = {
          orders: {
            root: "src/orders",
            allowed_dependencies: [],
            forbidden_dependencies: ["billing"],
            archetypes: {},
          },
          billing: {
            root: "src/billing",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          shared: {
            root: "src/shared",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
        };
        await new IngestionPipeline(repo, root).run(config);

        // Make an unstaged forbidden import AND an unlisted dependency warning
        fs.writeFileSync(
          path.join(root, "src/orders/order.ts"),
          "import { inv } from '../billing/invoice';\nimport { util } from '../shared/util';\nexport const x = inv + util;\n",
        );

        const evaluator = new BoundaryEvaluator(
          repo,
          new ModuleResolver(root, repo),
        );
        const wtRes = await handleCheckBoundary(
          evaluator,
          config,
          { scope: "changed", severity: "violations_only", format: "json" },
          repo,
          root,
        );
        const wtPayload = JSON.parse(wtRes.content[0]!.text);
        expect(wtPayload.scope).toBe("working_tree");
        expect(wtPayload.status).toBe("rejected");
        expect(wtPayload.total_violations).toBe(1);
        expect(wtPayload.total_warnings).toBe(1);
        expect(wtPayload.warnings).toBeUndefined();
        expect(wtPayload.warnings_omitted_count).toBe(1);
      } finally {
        db.close();
      }
    });
  });
});
