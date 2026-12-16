import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { SEPTUM_VERSION } from "../../core/runtime/version-check.ts";
import { getAnalysisFingerprint } from "../../core/parser/implementation-fingerprint.ts";

export interface SeptumDaemonPaths {
  dir: string;
  sockPath: string;
  lockPath: string;
  pidPath: string;
  logPath: string;
}

const MAX_DAEMON_LOG_BYTES = 5 * 1024 * 1024;

export function getSeptumDaemonPaths(
  env: NodeJS.ProcessEnv = process.env,
): SeptumDaemonPaths {
  const customDir = env.SEPTUM_DAEMON_DIR?.trim();
  const dir = customDir
    ? resolve(customDir)
    : env.XDG_RUNTIME_DIR?.trim()
      ? join(env.XDG_RUNTIME_DIR.trim(), "septum-mcp")
      : join(homedir(), ".septum", "run");
  const logDir = customDir ? dir : join(homedir(), ".septum");
  return {
    dir,
    sockPath: join(dir, "daemon.sock"),
    lockPath: join(dir, "daemon.lock"),
    pidPath: join(dir, "daemon.pid"),
    logPath: join(logDir, "daemon.log"),
  };
}

export function ensureSeptumDaemonDir(paths: SeptumDaemonPaths): void {
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(paths.dir, 0o700);
  } catch {
    // Best-effort on filesystems that do not support chmod.
  }
  const logParent = resolve(paths.logPath, "..");
  if (logParent !== paths.dir) {
    mkdirSync(logParent, { recursive: true, mode: 0o700 });
  }
}

export function computeSeptumBuildHash(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.SEPTUM_DAEMON_BUILD_HASH?.trim();
  if (override) return override;
  const fingerprint = getAnalysisFingerprint().slice(0, 19);
  try {
    const entry = process.argv[1] || import.meta.path;
    const st = statSync(entry);
    return `${SEPTUM_VERSION}:${Math.trunc(st.mtimeMs)}:${st.size}:${fingerprint}`;
  } catch {
    return `${SEPTUM_VERSION}:dev:${fingerprint}`;
  }
}

export function resolveSeptumDaemonIdleMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.SEPTUM_DAEMON_IDLE_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 50) return parsed;
  }
  return 15 * 60_000;
}

export function appendSeptumDaemonLog(
  paths: SeptumDaemonPaths,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  try {
    ensureSeptumDaemonDir(paths);
    if (existsSync(paths.logPath)) {
      const st = statSync(paths.logPath);
      if (st.size > MAX_DAEMON_LOG_BYTES) {
        try {
          renameSync(paths.logPath, `${paths.logPath}.1`);
        } catch {
          // ignore rotation race
        }
      }
    }
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      daemonPid: process.pid,
      event,
      ...fields,
    });
    appendFileSync(paths.logPath, `${line}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // Telemetry logging must never crash daemon or proxy.
  }
}
