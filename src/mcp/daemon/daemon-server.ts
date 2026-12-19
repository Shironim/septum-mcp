import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import {
  appendSeptumDaemonLog,
  computeSeptumBuildHash,
  ensureSeptumDaemonDir,
  getSeptumDaemonPaths,
  resolveSeptumDaemonIdleMs,
  type SeptumDaemonPaths,
} from "./paths.ts";
import { SocketServerTransport } from "./socket-transport.ts";
import {
  createMcpServer,
  resolveOptionalInitialWorkspace,
} from "../mcp-session.ts";
import { WorkspaceManager } from "../workspace-manager.ts";
import { RESOURCE_LIMITS } from "../../core/resources/limits.ts";
import { SEPTUM_VERSION } from "../../core/runtime/version-check.ts";

export interface SeptumHelloMessage {
  type: "hello";
  protocol: number;
  version: string;
  buildHash: string;
  clientPid: number;
  clientCwd: string;
  initialRoot?: string;
  allowedRoot?: string;
  sessionId?: string;
}

export interface SeptumHelloResponse {
  type: "hello_ack" | "hello_mismatch";
  daemonPid: number;
  version: string;
  buildHash: string;
}

export function readHandshakeLine(
  socket: Socket,
  timeoutMs = 5000,
): Promise<{ rawLine: string; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Daemon handshake timeout"));
    }, timeoutMs);

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      reject(new Error("Socket closed during handshake"));
    };

    const onData = (chunk: Buffer | string) => {
      const bufChunk =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const nl = bufChunk.indexOf(0x0a);
      if (nl !== -1) {
        if (totalBytes + nl > 65_536) {
          cleanup();
          reject(new Error("Handshake frame too large"));
          return;
        }
        chunks.push(bufChunk.subarray(0, nl));
        const rawLine = Buffer.concat(chunks)
          .toString("utf8")
          .replace(/\r$/, "");
        const leftover = bufChunk.subarray(nl + 1);
        cleanup();
        resolve({ rawLine, leftover });
      } else {
        totalBytes += bufChunk.length;
        if (totalBytes > 65_536) {
          cleanup();
          reject(new Error("Handshake frame too large"));
          return;
        }
        chunks.push(bufChunk);
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

export function unlinkOwnedDaemonFiles(
  paths: Pick<SeptumDaemonPaths, "sockPath" | "pidPath">,
  skipSock: boolean,
  ownerPid: number = process.pid,
): void {
  try {
    if (!skipSock && existsSync(paths.sockPath)) unlinkSync(paths.sockPath);
  } catch {
    // ignore
  }
  try {
    if (existsSync(paths.pidPath)) {
      const parsed = JSON.parse(readFileSync(paths.pidPath, "utf8")) as {
        pid?: unknown;
      };
      if (parsed.pid === ownerPid) {
        unlinkSync(paths.pidPath);
      }
    }
  } catch {
    // ignore
  }
}

export async function runSeptumDaemonServer(
  options: {
    paths?: SeptumDaemonPaths;
    idleMs?: number;
    buildHash?: string;
  } = {},
): Promise<void> {
  const paths = options.paths ?? getSeptumDaemonPaths();
  const idleMs = options.idleMs ?? resolveSeptumDaemonIdleMs();
  const buildHash = options.buildHash ?? computeSeptumBuildHash();
  ensureSeptumDaemonDir(paths);

  if (existsSync(paths.sockPath)) {
    try {
      unlinkSync(paths.sockPath);
    } catch {
      // ignore if already removed
    }
  }

  const manager = new WorkspaceManager();
  const activeSessions = new Set<{
    sessionId: string;
    close: () => Promise<void>;
  }>();
  let draining = false;
  let shuttingDown = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let server: ReturnType<typeof createServer>;

  const shutdown = async (reason: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    appendSeptumDaemonLog(paths, "daemon_stopping", {
      reason,
      activeSessions: activeSessions.size,
    });
    const deadline = setTimeout(
      () => {
        unlinkOwnedDaemonFiles(paths, draining);
        process.exit(1);
      },
      Math.max(RESOURCE_LIMITS.shutdownMs, 5000),
    );
    deadline.unref();

    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Stop waiting immediately if there are no remaining sessions
        if (activeSessions.size === 0) resolve();
      });
      await Promise.allSettled([...activeSessions].map((s) => s.close()));
      await manager.close();
    } finally {
      unlinkOwnedDaemonFiles(paths, draining);
      clearTimeout(deadline);
      appendSeptumDaemonLog(paths, "daemon_stopped", { reason });
      process.exit(exitCode);
    }
  };

  const resetIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (shuttingDown || activeSessions.size > 0) return;
    idleTimer = setTimeout(() => {
      void shutdown("idle_timeout");
    }, idleMs);
  };

  const triggerVersionMismatchDrain = () => {
    if (draining || shuttingDown) return;
    draining = true;
    appendSeptumDaemonLog(paths, "daemon_drain_version_mismatch", {
      activeSessions: activeSessions.size,
      buildHash,
    });
    try {
      if (existsSync(paths.sockPath)) unlinkSync(paths.sockPath);
    } catch {
      // ignore
    }
    if (activeSessions.size === 0) {
      void shutdown("version_mismatch_idle");
      return;
    }
    const forceTimer = setTimeout(() => {
      void shutdown("version_mismatch_drain_timeout");
    }, 5000);
    forceTimer.unref();
  };

  const onUnhandledError = (kind: string, err: unknown) => {
    appendSeptumDaemonLog(paths, "daemon_unhandled_error", {
      kind,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 512),
    });
  };
  process.on("uncaughtException", (err) => {
    onUnhandledError("uncaughtException", err);
    void shutdown("uncaught_exception", 1);
  });
  process.on("unhandledRejection", (err) =>
    onUnhandledError("unhandledRejection", err),
  );
  process.once("SIGINT", () => void shutdown("sigint"));
  process.once("SIGTERM", () => void shutdown("sigterm"));

  server = createServer((socket) => {
    void (async () => {
      let sessionId = randomBytes(6).toString("hex");
      try {
        if (draining || shuttingDown) {
          const mismatch: SeptumHelloResponse = {
            type: "hello_mismatch",
            daemonPid: process.pid,
            version: SEPTUM_VERSION,
            buildHash,
          };
          socket.end(`${JSON.stringify(mismatch)}\n`);
          return;
        }

        const { rawLine, leftover } = await readHandshakeLine(socket);
        const hello = JSON.parse(rawLine) as Partial<SeptumHelloMessage>;
        if (hello?.type !== "hello" || hello.protocol !== 1) {
          socket.destroy();
          return;
        }
        if (hello.sessionId) sessionId = String(hello.sessionId);

        if (hello.buildHash !== buildHash || hello.version !== SEPTUM_VERSION) {
          const mismatch: SeptumHelloResponse = {
            type: "hello_mismatch",
            daemonPid: process.pid,
            version: SEPTUM_VERSION,
            buildHash,
          };
          socket.end(`${JSON.stringify(mismatch)}\n`);
          triggerVersionMismatchDrain();
          return;
        }

        const ack: SeptumHelloResponse = {
          type: "hello_ack",
          daemonPid: process.pid,
          version: SEPTUM_VERSION,
          buildHash,
        };
        socket.write(`${JSON.stringify(ack)}\n`);

        const clientCwd =
          typeof hello.clientCwd === "string" && hello.clientCwd
            ? hello.clientCwd
            : process.cwd();
        const initialRoot =
          typeof hello.initialRoot === "string" && hello.initialRoot
            ? hello.initialRoot
            : resolveOptionalInitialWorkspace({ cwd: clientCwd });
        const allowedRoot =
          typeof hello.allowedRoot === "string" && hello.allowedRoot
            ? hello.allowedRoot
            : undefined;

        const mcpServer = createMcpServer(manager, {
          daemonSession: true,
          sessionId,
          clientCwd,
          initialRoot,
          allowedRoot,
        });
        const transport = new SocketServerTransport(socket, leftover);
        let closedSession = false;
        const entry = {
          sessionId,
          close: async () => {
            if (closedSession) return;
            closedSession = true;
            activeSessions.delete(entry);
            try {
              await mcpServer.close();
            } catch {
              // ignore
            }
            if (!socket.destroyed) socket.destroy();
          },
        };

        activeSessions.add(entry);
        resetIdleTimer();
        appendSeptumDaemonLog(paths, "session_connected", {
          sessionId,
          clientPid: hello.clientPid,
          initialRoot,
          allowedRoot,
          activeSessions: activeSessions.size,
        });

        const cleanupSession = () => {
          if (closedSession) return;
          closedSession = true;
          activeSessions.delete(entry);
          void mcpServer.close().catch(() => {});
          appendSeptumDaemonLog(paths, "session_disconnected", {
            sessionId,
            activeSessions: activeSessions.size,
          });
          if (draining && activeSessions.size === 0) {
            void shutdown("version_mismatch_drained");
          } else {
            resetIdleTimer();
          }
        };

        socket.once("close", cleanupSession);
        mcpServer.onclose = cleanupSession;
        await mcpServer.connect(transport);
      } catch (err) {
        appendSeptumDaemonLog(paths, "session_error", {
          sessionId,
          message: (err instanceof Error ? err.message : String(err)).slice(
            0,
            256,
          ),
        });
        if (!socket.destroyed) socket.destroy();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.sockPath, () => {
      server.off("error", reject);
      try {
        chmodSync(paths.sockPath, 0o600);
      } catch {
        // best-effort
      }
      writeFileSync(
        paths.pidPath,
        JSON.stringify({
          pid: process.pid,
          version: SEPTUM_VERSION,
          buildHash,
          startedAt: Date.now(),
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      appendSeptumDaemonLog(paths, "daemon_started", {
        version: SEPTUM_VERSION,
        buildHash,
        idleMs,
        sockPath: paths.sockPath,
      });
      resolve();
    });
  });

  resetIdleTimer();
}
