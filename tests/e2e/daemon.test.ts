import { afterEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";

const cliEntry = resolve(import.meta.dir, "../../bin/septum.ts");
const tempDirs: string[] = [];
const spawnedDaemonPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initIndexedRepo(
  root: string,
  symbolName: string,
): Promise<void> {
  mkdirSync(join(root, "src/core"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: symbolName }),
  );
  writeFileSync(
    join(root, "src/core/mod.ts"),
    `export function ${symbolName}() { return 42; }\n`,
  );
  const db = new SeptumDatabase(join(root, ".septum/septum.db"));
  try {
    const repo = new SeptumRepository(db.raw);
    const config = SeptumConfigSchema.parse({
      version: "1.0",
      domains: { core: { root: "./src/core" } },
    });
    await new IngestionPipeline(repo, root).run(config);
  } finally {
    db.close();
  }
}

class StdioMcpClient {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = "";
  private pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void }
  >();
  private nextId = 1;

  constructor(cwd: string, env: Record<string, string | undefined>) {
    this.proc = spawn(process.execPath, [cliEntry, "serve"], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      while (true) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            entry.resolve(msg);
          }
        }
      }
    });
  }

  request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8000,
  ): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`Request ${method} (id=${id}) timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolvePromise(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });
      this.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
    );
  }

  async close(): Promise<number | null> {
    return await new Promise((resolveClose) => {
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolveClose(this.proc.exitCode);
      }, 4000);
      this.proc.once("exit", (code) => {
        clearTimeout(timer);
        resolveClose(code);
      });
      this.proc.stdin.end();
    });
  }
}

async function waitForCondition(
  fn: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Condition timed out");
}

afterEach(() => {
  for (const pid of spawnedDaemonPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
  spawnedDaemonPids.clear();
  for (const dir of tempDirs.splice(0)) {
    try {
      const pidFile = join(dir, "daemon.pid");
      if (existsSync(pidFile)) {
        const meta = JSON.parse(readFileSync(pidFile, "utf8")) as {
          pid?: number;
        };
        if (typeof meta.pid === "number") {
          try {
            process.kill(meta.pid, "SIGKILL");
          } catch {}
        }
      }
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("septum shared daemon multiplexer", () => {
  it("handles thundering herd (6 concurrent clients -> 1 daemonPid) and 0600 socket permissions", async () => {
    const daemonDir = makeTempDir("septum-daemon-herd-");
    const env = {
      SEPTUM_DAEMON_DIR: daemonDir,
      SEPTUM_DAEMON_IDLE_MS: "3000",
      SEPTUM_NO_DAEMON: "0",
    };

    const clients = Array.from(
      { length: 6 },
      () => new StdioMcpClient(daemonDir, env),
    );
    try {
      const responses = await Promise.all(
        clients.map((c) =>
          c.request("initialize", {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "herd-test", version: "1.0" },
          }),
        ),
      );
      for (const r of responses) {
        expect(r.result?.serverInfo?.name).toBe("septum-mcp-server");
      }

      const pidMeta = JSON.parse(
        readFileSync(join(daemonDir, "daemon.pid"), "utf8"),
      ) as { pid: number };
      spawnedDaemonPids.add(pidMeta.pid);
      expect(typeof pidMeta.pid).toBe("number");
      expect(statSync(join(daemonDir, "daemon.sock")).mode & 0o777).toBe(0o600);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  });

  it("isolates workspaces per connection and respects separate per-project .db files", async () => {
    const daemonDir = makeTempDir("septum-daemon-iso-");
    const repoA = makeTempDir("septum-repo-a-");
    const repoB = makeTempDir("septum-repo-b-");
    await initIndexedRepo(repoA, "alphaFn");
    await initIndexedRepo(repoB, "betaFn");

    const clientA = new StdioMcpClient(repoA, {
      SEPTUM_DAEMON_DIR: daemonDir,
      SEPTUM_DAEMON_IDLE_MS: "5000",
      SEPTUM_ALLOWED_ROOT: repoA,
    });
    const clientB = new StdioMcpClient(repoB, {
      SEPTUM_DAEMON_DIR: daemonDir,
      SEPTUM_DAEMON_IDLE_MS: "5000",
      SEPTUM_ALLOWED_ROOT: repoB,
    });

    try {
      await clientA.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "A", version: "1" },
      });
      await clientB.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "B", version: "1" },
      });

      const pidMeta = JSON.parse(
        readFileSync(join(daemonDir, "daemon.pid"), "utf8"),
      ) as { pid: number };
      spawnedDaemonPids.add(pidMeta.pid);

      const okA = await clientA.request("tools/call", {
        name: "septum_map",
        arguments: { action: "catalog", workspace_path: repoA },
      });
      expect(okA.result?.isError).toBeFalsy();

      const okB = await clientB.request("tools/call", {
        name: "septum_map",
        arguments: { action: "catalog", workspace_path: repoB },
      });
      expect(okB.result?.isError).toBeFalsy();

      // Cross-root escape must be denied for clientA
      const blocked = await clientA.request("tools/call", {
        name: "septum_map",
        arguments: { action: "catalog", workspace_path: repoB },
      });
      expect(blocked.result?.isError).toBe(true);
      expect(JSON.stringify(blocked.result)).toContain("PATH_TRAVERSAL_DENIED");
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  it("replaces stale daemon on version mismatch and auto-respawns on mid-session SIGKILL", async () => {
    const daemonDir = makeTempDir("septum-daemon-lifecycle-");

    // 1. Start daemon with buildHash v1
    const c1 = new StdioMcpClient(daemonDir, {
      SEPTUM_DAEMON_DIR: daemonDir,
      SEPTUM_DAEMON_IDLE_MS: "5000",
      SEPTUM_DAEMON_BUILD_HASH: "build-v1",
    });
    await c1.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "v1", version: "1" },
    });
    const pid1 = (
      JSON.parse(readFileSync(join(daemonDir, "daemon.pid"), "utf8")) as {
        pid: number;
      }
    ).pid;
    spawnedDaemonPids.add(pid1);
    await c1.close();

    // 2. Connect with buildHash v2 -> drains v1 & spawns new daemon pid2
    const c2 = new StdioMcpClient(daemonDir, {
      SEPTUM_DAEMON_DIR: daemonDir,
      SEPTUM_DAEMON_IDLE_MS: "5000",
      SEPTUM_DAEMON_BUILD_HASH: "build-v2",
    });
    const init2 = await c2.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "v2", version: "1" },
    });
    c2.notify("notifications/initialized");
    expect(init2.result?.serverInfo?.name).toBe("septum-mcp-server");
    const pid2Meta = JSON.parse(
      readFileSync(join(daemonDir, "daemon.pid"), "utf8"),
    ) as { pid: number; buildHash: string };
    spawnedDaemonPids.add(pid2Meta.pid);
    expect(pid2Meta.pid).not.toBe(pid1);
    expect(pid2Meta.buildHash).toBe("build-v2");

    // 3. Kill daemon mid-session -> proxy auto-respawns on next request
    process.kill(pid2Meta.pid, "SIGKILL");
    await waitForCondition(() => {
      try {
        process.kill(pid2Meta.pid, 0);
        return false;
      } catch {
        return true;
      }
    });

    const listRes = await c2.request("tools/list", {});
    expect(Array.isArray(listRes.result?.tools)).toBe(true);
    const pid3 = (
      JSON.parse(readFileSync(join(daemonDir, "daemon.pid"), "utf8")) as {
        pid: number;
      }
    ).pid;
    spawnedDaemonPids.add(pid3);
    expect(pid3).not.toBe(pid2Meta.pid);
    await c2.close();
  });

  it("shuts down cleanly after idle timeout when all clients disconnect", async () => {
    const daemonDir = makeTempDir("septum-daemon-idle-");
    const client = new StdioMcpClient(daemonDir, {
      SEPTUM_DAEMON_DIR: daemonDir,
      SEPTUM_DAEMON_IDLE_MS: "250",
    });
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "idle", version: "1" },
    });
    const pid = (
      JSON.parse(readFileSync(join(daemonDir, "daemon.pid"), "utf8")) as {
        pid: number;
      }
    ).pid;
    spawnedDaemonPids.add(pid);
    const code = await client.close();
    expect(code).toBe(0);

    await waitForCondition(
      () => !existsSync(join(daemonDir, "daemon.pid")),
      4000,
    );
    await waitForCondition(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 4000);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});
