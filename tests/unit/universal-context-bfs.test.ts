import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { computeContentHash } from "../../src/core/ingestion/hasher.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { retrieveUniversalContext } from "../../src/core/retrieval/universal-context.ts";

describe("universal-context bounded BFS and import/package disambiguation", () => {
  test("prefers same-package and imported symbols across multiple hops and respects max_depth", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-go-ctx-"));
    try {
      mkdirSync(join(root, "pkg", "store"), { recursive: true });
      mkdirSync(join(root, "other"), { recursive: true });

      const handlerSrc = `package pkg

func Handle() {
\thelper()
}
`;
      const helperSrc = `package pkg

import "example.com/app/pkg/store"

func helper() {
\tstore.Query()
}
`;
      const otherHelperSrc = `package other

func helper() {
\t// decoy in unrelated package
}
`;
      const storeSrc = `package store

func Query() string {
\treturn "ok"
}
`;

      writeFileSync(
        join(root, "go.mod"),
        "module example.com/app\n\ngo 1.22\n",
      );
      writeFileSync(join(root, "pkg", "handler.go"), handlerSrc);
      writeFileSync(join(root, "pkg", "helper.go"), helperSrc);
      writeFileSync(join(root, "other", "helper.go"), otherHelperSrc);
      writeFileSync(join(root, "pkg", "store", "db.go"), storeSrc);

      const db = new Database(":memory:");
      initializeDatabaseSchema(db);
      const repo = new SeptumRepository(db);
      const config = SeptumConfigSchema.parse({
        project_name: "go-ctx-test",
        domains: {
          pkg: {
            root: "pkg",
            description: "Main pkg domain",
            allowed_dependencies: [],
          },
          other: {
            root: "other",
            description: "Unrelated domain",
            allowed_dependencies: [],
          },
        },
      });

      const pkgDomainId = repo.upsertDomain("pkg", config.domains.pkg!);
      const otherDomainId = repo.upsertDomain("other", config.domains.other!);

      const handlerId = repo.upsertFile(
        pkgDomainId,
        "pkg/handler.go",
        "service",
        computeContentHash(handlerSrc),
        50,
        100,
      );
      const helperId = repo.upsertFile(
        pkgDomainId,
        "pkg/helper.go",
        "service",
        computeContentHash(helperSrc),
        50,
        100,
      );
      const otherId = repo.upsertFile(
        otherDomainId,
        "other/helper.go",
        "service",
        computeContentHash(otherHelperSrc),
        50,
        100,
      );
      const storeId = repo.upsertFile(
        pkgDomainId,
        "pkg/store/db.go",
        "repository",
        computeContentHash(storeSrc),
        50,
        100,
      );

      // Register decoy first to verify disambiguation does NOT pick candidates[0] blindly.
      repo.replaceFileSymbols(otherId, [
        {
          name: "helper",
          kind: "function",
          signature: "func helper()",
          line_start: 3,
          line_end: 5,
          visibility: "private",
        },
      ]);
      repo.replaceFileSymbols(handlerId, [
        {
          name: "Handle",
          kind: "function",
          signature: "func Handle()",
          line_start: 3,
          line_end: 5,
          visibility: "public",
        },
      ]);
      repo.replaceFileSymbols(helperId, [
        {
          name: "helper",
          kind: "function",
          signature: "func helper()",
          line_start: 5,
          line_end: 7,
          visibility: "private",
        },
      ]);
      repo.replaceFileSymbols(storeId, [
        {
          name: "Query",
          kind: "function",
          signature: "func Query() string",
          line_start: 3,
          line_end: 5,
          visibility: "public",
        },
      ]);

      repo.replaceFileDependencies(helperId, [
        {
          target: "example.com/app/pkg/store",
          statement: 'import "example.com/app/pkg/store"',
          line_number: 3,
          is_type_only: false,
        },
      ]);

      const target = repo.findSymbolsByName("Handle")[0]!;

      const depth2 = await retrieveUniversalContext(
        repo,
        config,
        {
          query: "Handle",
          file_path: "pkg/handler.go",
          max_depth: 2,
          max_bytes: 32768,
        },
        target,
        root,
      );
      const depth2Payload = JSON.parse(depth2.content[0]!.text);
      const depth2Sources = (depth2Payload.items ?? []).filter(
        (i: any) => i.kind === "source",
      );
      expect(
        depth2Sources.map(
          (i: any) => `${i.depth}:${i.source.file_path}:${i.name}`,
        ),
      ).toEqual([
        "0:pkg/handler.go:Handle",
        "1:pkg/helper.go:helper",
        "2:pkg/store/db.go:Query",
      ]);

      const depth1 = await retrieveUniversalContext(
        repo,
        config,
        {
          query: "Handle",
          file_path: "pkg/handler.go",
          max_depth: 1,
          max_bytes: 32768,
        },
        target,
        root,
      );
      const depth1Payload = JSON.parse(depth1.content[0]!.text);
      const depth1Sources = (depth1Payload.items ?? []).filter(
        (i: any) => i.kind === "source",
      );
      expect(
        depth1Sources.map(
          (i: any) => `${i.depth}:${i.source.file_path}:${i.name}`,
        ),
      ).toEqual(["0:pkg/handler.go:Handle", "1:pkg/helper.go:helper"]);

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("expands Python self., PHP $this-> calls and emits Rust trait implementations", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-multi-ctx-"));
    try {
      mkdirSync(join(root, "app"), { recursive: true });

      const pySrc = `class Service:
    def run(self):
        return self.load()

    def load(self):
        return 1
`;
      const phpSrc = `<?php
class OrderController {
    public function handle() {
        return $this->process();
    }

    private function process() {
        return true;
    }
}
`;
      const rsSrc = `pub trait Store {
    fn get(&self);
}

pub struct MemoryStore;

impl Store for MemoryStore {
    fn get(&self) {}
}
`;
      writeFileSync(join(root, "app", "service.py"), pySrc);
      writeFileSync(join(root, "app", "OrderController.php"), phpSrc);
      writeFileSync(join(root, "app", "store.rs"), rsSrc);

      const db = new Database(":memory:");
      initializeDatabaseSchema(db);
      const repo = new SeptumRepository(db);
      const config = SeptumConfigSchema.parse({
        project_name: "multi-ctx-test",
        domains: {
          app: {
            root: "app",
            description: "App domain",
            allowed_dependencies: [],
          },
        },
      });
      const domainId = repo.upsertDomain("app", config.domains.app!);

      const pyId = repo.upsertFile(
        domainId,
        "app/service.py",
        "service",
        computeContentHash(pySrc),
        50,
        100,
      );
      repo.replaceFileSymbols(pyId, [
        {
          name: "run",
          kind: "method",
          signature: "def run(self):",
          line_start: 2,
          line_end: 3,
          visibility: "public",
        },
        {
          name: "load",
          kind: "method",
          signature: "def load(self):",
          line_start: 5,
          line_end: 6,
          visibility: "public",
        },
      ]);

      const phpId = repo.upsertFile(
        domainId,
        "app/OrderController.php",
        "controller",
        computeContentHash(phpSrc),
        50,
        100,
      );
      repo.replaceFileSymbols(phpId, [
        {
          name: "handle",
          kind: "method",
          signature: "public function handle()",
          line_start: 3,
          line_end: 5,
          visibility: "public",
        },
        {
          name: "process",
          kind: "method",
          signature: "private function process()",
          line_start: 7,
          line_end: 9,
          visibility: "private",
        },
      ]);

      const rsId = repo.upsertFile(
        domainId,
        "app/store.rs",
        "repository",
        computeContentHash(rsSrc),
        50,
        100,
      );
      repo.replaceFileSymbols(rsId, [
        {
          name: "Store",
          kind: "trait",
          signature: "pub trait Store",
          line_start: 1,
          line_end: 3,
          visibility: "public",
        },
        {
          name: "MemoryStore",
          kind: "struct",
          signature: "impl Store for MemoryStore",
          line_start: 7,
          line_end: 9,
          visibility: "public",
        },
      ]);

      // Python self.load()
      const pyRes = await retrieveUniversalContext(
        repo,
        config,
        {
          query: "run",
          file_path: "app/service.py",
          max_depth: 1,
          max_bytes: 16384,
        },
        repo.findSymbolsByName("run")[0]!,
        root,
      );
      const pyItems = JSON.parse(pyRes.content[0]!.text).items.filter(
        (i: any) => i.kind === "source",
      );
      expect(pyItems.map((i: any) => i.name)).toEqual(["run", "load"]);

      // PHP $this->process()
      const phpRes = await retrieveUniversalContext(
        repo,
        config,
        {
          query: "handle",
          file_path: "app/OrderController.php",
          max_depth: 1,
          max_bytes: 16384,
        },
        repo.findSymbolsByName("handle")[0]!,
        root,
      );
      const phpItems = JSON.parse(phpRes.content[0]!.text).items.filter(
        (i: any) => i.kind === "source",
      );
      expect(phpItems.map((i: any) => i.name)).toEqual(["handle", "process"]);

      // Rust trait -> impl
      const rsRes = await retrieveUniversalContext(
        repo,
        config,
        {
          query: "Store",
          file_path: "app/store.rs",
          max_depth: 1,
          max_bytes: 16384,
        },
        repo.findSymbolsByName("Store")[0]!,
        root,
      );
      const rsItems = JSON.parse(rsRes.content[0]!.text).items.filter(
        (i: any) => i.kind === "source",
      );
      expect(rsItems.map((i: any) => `${i.reason}:${i.name}`)).toEqual([
        "target_implementation:Store",
        "interface_implementation:MemoryStore",
      ]);

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
