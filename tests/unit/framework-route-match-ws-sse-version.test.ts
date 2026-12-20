import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FastApiSemanticExtractor } from "../../src/core/slice/fastapi-semantic.ts";
import { LaravelSemanticExtractor } from "../../src/core/slice/laravel-semantic.ts";
import { NestJsSemanticExtractor } from "../../src/core/slice/nestjs-semantic.ts";

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Tier 1 backend route extensions", () => {
  it("extracts Laravel Route::match([get, post], ...)", async () => {
    const root = makeDir("septum-laravel-match-");
    mkdirSync(join(root, "routes"), { recursive: true });
    mkdirSync(join(root, "app/Http/Controllers"), { recursive: true });
    writeFileSync(
      join(root, "composer.json"),
      JSON.stringify({ require: { "laravel/framework": "^11.0" } }),
    );
    writeFileSync(
      join(root, "routes/web.php"),
      `<?php
use Illuminate\\Support\\Facades\\Route;
use App\\Http\\Controllers\\SearchController;

Route::match(['get', 'post'], '/search', [SearchController::class, 'index']);
`,
    );
    writeFileSync(
      join(root, "app/Http/Controllers/SearchController.php"),
      `<?php
namespace App\\Http\\Controllers;
class SearchController {
  public function index() { return []; }
}
`,
    );

    const extractor = new LaravelSemanticExtractor();
    const slices = await extractor.extractSlices(root);
    const searchSlices = slices.filter((s) => s.route_uri === "/search");
    expect(searchSlices.map((s) => s.http_method).sort()).toEqual([
      "GET",
      "POST",
    ]);
  });

  it("extracts FastAPI @router.websocket(...) as WS", async () => {
    const root = makeDir("septum-fastapi-ws-");
    writeFileSync(join(root, "requirements.txt"), "fastapi>=0.110.0\n");
    writeFileSync(
      join(root, "main.py"),
      `from fastapi import FastAPI, APIRouter
app = FastAPI()
router = APIRouter(prefix="/ws")

@router.websocket("/events")
async def events_socket():
    pass

app.include_router(router)
`,
    );

    const extractor = new FastApiSemanticExtractor();
    const slices = await extractor.extractSlices(root);
    const ws = slices.find((s) => s.http_method === "WS");
    expect(ws).toBeDefined();
    expect(ws?.route_uri).toBe("/ws/events");
  });

  it("extracts NestJS @Sse() and @Version() routes", async () => {
    const root = makeDir("septum-nest-sse-ver-");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        dependencies: {
          "@nestjs/common": "^10.0.0",
          "@nestjs/core": "^10.0.0",
        },
      }),
    );
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          experimentalDecorators: true,
          target: "ES2022",
          module: "ESNext",
        },
      }),
    );
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src/events.controller.ts"),
      `import { Controller, Get, Sse, Version } from '@nestjs/common';

@Controller('events')
export class EventsController {
  @Version('1')
  @Sse('stream')
  streamEvents() {
    return [];
  }

  @Version(['1', '2'])
  @Get('health')
  health() {
    return { ok: true };
  }
}
`,
    );

    const extractor = new NestJsSemanticExtractor();
    const slices = await extractor.extractSlices(root);
    const uris = slices.map((s) => `${s.http_method} ${s.route_uri}`).sort();
    expect(uris).toEqual([
      "GET /v1/events/health",
      "GET /v1/events/stream",
      "GET /v2/events/health",
    ]);
  });
});
