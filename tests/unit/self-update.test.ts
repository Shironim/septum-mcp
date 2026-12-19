import { createHash } from "node:crypto";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  detectInstallChannel,
  parseChecksumForAsset,
  resolveReleaseAssetName,
  runSelfUpdate,
} from "../../src/core/runtime/self-update.ts";

describe("septum self-update", () => {
  it("detects standalone, bun-global, and npm-global install channels", () => {
    expect(
      detectInstallChannel(
        "/home/user/.local/bin/septum",
        "/$bunfs/root/septum",
      ),
    ).toBe("standalone");
    expect(
      detectInstallChannel(
        "/usr/local/bin/bun",
        "/home/user/.bun/install/global/node_modules/@dimassetoid/septum-mcp/dist/septum.js",
      ),
    ).toBe("bun-global");
    expect(
      detectInstallChannel(
        "/usr/bin/node",
        "/usr/lib/node_modules/@dimassetoid/septum-mcp/dist/septum.js",
      ),
    ).toBe("npm-global");
  });

  it("resolves release asset names and parses checksums", () => {
    expect(resolveReleaseAssetName("septum", "linux", "x64")).toBe(
      "septum-linux-x64",
    );
    expect(resolveReleaseAssetName("septum", "win32", "x64")).toBe(
      "septum-windows-x64.exe",
    );

    const sum = "a".repeat(64);
    expect(
      parseChecksumForAsset(
        `${sum}  dist/septum-linux-x64\n`,
        "septum-linux-x64",
      ),
    ).toBe(sum);
    expect(
      parseChecksumForAsset(`${sum}  other\n`, "septum-linux-x64"),
    ).toBeNull();
  });

  it("performs verified standalone binary replacement using SHA-256 checksum", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "septum-update-test-"),
    );
    const binPath = path.join(tmpDir, "septum");
    fs.writeFileSync(binPath, "old-binary");

    const newBytes = Buffer.from("new-septum-binary-v9.9.9");
    const expectedHash = createHash("sha256").update(newBytes).digest("hex");
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/releases/latest")) {
        return new Response(JSON.stringify({ tag_name: "v9.9.9" }), {
          status: 200,
        });
      }
      if (u.endsWith("/checksums.txt")) {
        return new Response(`${expectedHash}  septum-linux-x64\n`, {
          status: 200,
        });
      }
      if (u.endsWith("/septum-linux-x64")) {
        return new Response(newBytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await runSelfUpdate(
      { check: false },
      {
        execPath: binPath,
        entryPath: "/$bunfs/root/septum",
        platform: "linux",
        arch: "x64",
        fetchFn: mockFetch,
      },
    );

    expect(result.updated).toBe(true);
    expect(result.channel).toBe("standalone");
    expect(result.target_version).toBe("9.9.9");
    expect(fs.readFileSync(binPath, "utf8")).toBe("new-septum-binary-v9.9.9");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("fails closed on SHA-256 checksum mismatch without overwriting binary", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "septum-update-badhash-"),
    );
    const binPath = path.join(tmpDir, "septum");
    fs.writeFileSync(binPath, "original-binary");

    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/checksums.txt")) {
        return new Response(`${"b".repeat(64)}  septum-linux-x64\n`, {
          status: 200,
        });
      }
      if (u.endsWith("/septum-linux-x64")) {
        return new Response(Buffer.from("tampered-bytes"), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await expect(
      runSelfUpdate(
        { version: "9.9.9" },
        {
          execPath: binPath,
          entryPath: "/$bunfs/root/septum",
          platform: "linux",
          arch: "x64",
          fetchFn: mockFetch,
        },
      ),
    ).rejects.toThrow("SHA-256 checksum mismatch");
    expect(fs.readFileSync(binPath, "utf8")).toBe("original-binary");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("delegates bun-global updates to bun add -g", async () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const result = await runSelfUpdate(
      { version: "9.9.9" },
      {
        execPath: "/usr/local/bin/bun",
        entryPath:
          "/home/user/.bun/install/global/node_modules/@dimassetoid/septum-mcp/dist/septum.js",
        runCommandFn: (bin, args) => {
          calls.push({ bin, args });
          return { status: 0 };
        },
      },
    );

    expect(result.updated).toBe(true);
    expect(result.channel).toBe("bun-global");
    expect(calls).toEqual([
      { bin: "bun", args: ["add", "-g", "@dimassetoid/septum-mcp@9.9.9"] },
    ]);
  });

  it("stops daemon only when updated === true and ignores daemon-stop errors", async () => {
    let stopCalls = 0;
    const mockFetch = (async () =>
      new Response(JSON.stringify({ version: "9.9.9" }), {
        status: 200,
      })) as typeof fetch;

    const checkRes = await runSelfUpdate(
      { check: true },
      {
        execPath: "/usr/bin/node",
        entryPath:
          "/usr/lib/node_modules/@dimassetoid/septum-mcp/dist/septum.js",
        fetchFn: mockFetch,
        stopDaemonFn: () => {
          stopCalls++;
          return { stopped: true, pid: 4321 };
        },
      },
    );
    expect(checkRes.updated).toBe(false);
    expect(stopCalls).toBe(0);

    const updatedRes = await runSelfUpdate(
      { version: "9.9.9" },
      {
        execPath: "/usr/local/bin/bun",
        entryPath:
          "/home/user/.bun/install/global/node_modules/@dimassetoid/septum-mcp/dist/septum.js",
        runCommandFn: () => ({ status: 0 }),
        stopDaemonFn: () => {
          stopCalls++;
          return { stopped: true, pid: 4321 };
        },
      },
    );
    expect(updatedRes.updated).toBe(true);
    expect(updatedRes.daemon_restarted).toBe(true);
    expect(updatedRes.restart_required).toBe(true);
    expect(updatedRes.message).toContain("stopped running daemon");
    expect(stopCalls).toBe(1);

    const failingStopRes = await runSelfUpdate(
      { version: "9.9.9" },
      {
        execPath: "/usr/local/bin/bun",
        entryPath:
          "/home/user/.bun/install/global/node_modules/@dimassetoid/septum-mcp/dist/septum.js",
        runCommandFn: () => ({ status: 0 }),
        stopDaemonFn: () => {
          stopCalls++;
          throw new Error("daemon socket unavailable");
        },
      },
    );
    expect(failingStopRes.updated).toBe(true);
    expect(failingStopRes.daemon_restarted).toBe(false);
    expect(failingStopRes.restart_required).toBe(true);
    expect(failingStopRes.message).toContain("restart your MCP client");
    expect(stopCalls).toBe(2);
  });

  it("rejects invalid semver versions, passes AbortSignal, and rolls back win32 rename failure", async () => {
    await expect(
      runSelfUpdate(
        { version: "../bad-version" },
        {
          execPath: "/usr/bin/node",
          entryPath:
            "/usr/lib/node_modules/@dimassetoid/septum-mcp/dist/septum.js",
        },
      ),
    ).rejects.toThrow("Invalid version");

    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "septum-update-rollback-"),
    );
    const binPath = path.join(tmpDir, "septum.exe");
    fs.writeFileSync(binPath, "original-win-septum");

    const newBytes = Buffer.from("new-win-septum");
    const hash = createHash("sha256").update(newBytes).digest("hex");
    const seenSignals: boolean[] = [];
    const mockFetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      seenSignals.push(Boolean(init?.signal));
      const u = String(url);
      if (u.endsWith("/checksums.txt")) {
        return new Response(`${hash}  septum-windows-x64.exe\n`, {
          status: 200,
        });
      }
      if (u.endsWith("/septum-windows-x64.exe")) {
        return new Response(newBytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let renameCount = 0;
    const customFs: typeof fs = {
      ...fs,
      renameSync(oldPath: fs.PathLike, newPath: fs.PathLike) {
        renameCount++;
        if (renameCount === 2) throw new Error("EACCES simulated");
        return fs.renameSync(oldPath, newPath);
      },
    };

    await expect(
      runSelfUpdate(
        { version: "9.9.9" },
        {
          execPath: binPath,
          entryPath: "/$bunfs/root/septum.exe",
          platform: "win32",
          arch: "x64",
          fetchFn: mockFetch,
          fsOps: customFs,
        },
      ),
    ).rejects.toThrow("EACCES simulated");

    expect(seenSignals).toEqual([true, true]);
    expect(fs.readFileSync(binPath, "utf8")).toBe("original-win-septum");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
