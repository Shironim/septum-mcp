import * as path from "node:path";
import type { ImportResolution } from "../../../types/index.ts";
import { probeSourcePath } from "../../resources/source-files.ts";
import {
  fileResult,
  filesAt,
  parseJsonManifest,
  type ResolutionIO,
} from "./shared.ts";

const PHP_STDLIB = new Set([
  "stdClass",
  "Exception",
  "ErrorException",
  "Error",
  "TypeError",
  "ValueError",
  "ArgumentCountError",
  "ArithmeticError",
  "DivisionByZeroError",
  "ParseError",
  "AssertionError",
  "DateTime",
  "DateTimeImmutable",
  "DateTimeZone",
  "DateInterval",
  "DatePeriod",
  "PDO",
  "PDOStatement",
  "PDOException",
  "Closure",
  "Generator",
  "Fiber",
  "Throwable",
  "Stringable",
  "Countable",
  "Iterator",
  "IteratorAggregate",
  "Traversable",
  "ArrayAccess",
  "Serializable",
  "SplFileInfo",
  "SplFileObject",
  "SplFixedArray",
  "SplDoublyLinkedList",
  "SplQueue",
  "SplStack",
  "SplHeap",
  "SplMinHeap",
  "SplMaxHeap",
  "SplPriorityQueue",
  "SplObserver",
  "SplSubject",
  "Reflection",
  "ReflectionClass",
  "ReflectionMethod",
  "ReflectionFunction",
  "ReflectionProperty",
  "ReflectionParameter",
  "ReflectionType",
  "ReflectionNamedType",
  "ReflectionUnionType",
  "ReflectionIntersectionType",
  "ReflectionAttribute",
  "ReflectionEnum",
  "ReflectionEnumUnitCase",
  "ReflectionEnumBackedCase",
  "JsonException",
  "DomainException",
  "InvalidArgumentException",
  "LengthException",
  "LogicException",
  "OutOfBoundsException",
  "OutOfRangeException",
  "OverflowException",
  "RangeException",
  "RuntimeException",
  "UnderflowException",
  "UnexpectedValueException",
  "BadFunctionCallException",
  "BadMethodCallException",
  "Attribute",
]);

export function resolvePhp(
  io: ResolutionIO,
  target: string,
  sourceFile: string,
): ImportResolution {
  const probe = io.probe ?? probeSourcePath;
  const source = path.resolve(io.root, sourceFile);
  let rawTarget = target.trim();
  const useMatch = rawTarget.match(
    /^use\s+(?:function\s+|const\s+)?([^;\s]+)(?:\s+as\s+[^;\s]+)?\s*;?$/i,
  );
  if (useMatch) {
    rawTarget = useMatch[1]!;
  } else {
    rawTarget = rawTarget.replace(/;+$/, "").trim();
  }

  if (rawTarget.endsWith(".php")) {
    const absPhp = path.resolve(io.root, rawTarget.replace(/^\.\//, ""));
    io.check(absPhp);
    if (probe(absPhp) === "file") {
      return fileResult(
        io,
        [path.relative(io.root, absPhp).replace(/\\/g, "/")],
        "php_file_path",
      );
    }
    return io.finish("unresolved", "file_not_found");
  }

  const normTarget = rawTarget.replace(/^\\/, "");
  if (
    PHP_STDLIB.has(normTarget) ||
    normTarget.startsWith("Attribute") ||
    normTarget.startsWith("ReturnTypeWillChange")
  ) {
    return io.finish("external", "php_standard_library");
  }

  let composerDir = io.root;
  for (
    let dir = path.dirname(source);
    dir === io.root || dir.startsWith(io.root + path.sep);
    dir = path.dirname(dir)
  ) {
    if (probe(path.join(dir, "composer.json")) !== "missing") {
      composerDir = dir;
      break;
    }
    if (dir === io.root) break;
  }

  const composer = parseJsonManifest(
    io,
    path.join(composerDir, "composer.json"),
  );
  const rules = {
    ...(composer.autoload?.["psr-4"] ?? {}),
    ...(composer["autoload-dev"]?.["psr-4"] ?? {}),
  };
  const matches = Object.keys(rules)
    .filter((prefix) => normTarget.startsWith(prefix.replace(/^\\/, "")))
    .sort((a, b) => b.length - a.length);

  if (matches.length > 0) {
    const prefix = matches[0]!;
    const cleanPrefix = prefix.replace(/^\\/, "");
    const dirs = Array.isArray(rules[prefix]) ? rules[prefix] : [rules[prefix]];
    if (!dirs.every((d: unknown) => typeof d === "string"))
      return io.finish("unsupported", "malformed_psr4");

    const relativePath = normTarget
      .slice(cleanPrefix.length)
      .replace(/\\/g, "/");
    const candidateFiles: string[] = [];
    for (const dir of dirs) {
      const absBase = path.resolve(composerDir, dir, relativePath);
      io.check(absBase);
      candidateFiles.push(...filesAt(io, absBase, [".php"]));
    }

    if (candidateFiles.length === 0) {
      return io.finish("unresolved", "file_not_found");
    }
    return fileResult(io, candidateFiles, "composer_psr4");
  }

  // Check installed Composer vendor PSR-4 autoload map (covers transitive & non-matching package names like Carbon\*, Inertia\*)
  const autoloadPath = path.join(
    composerDir,
    "vendor",
    "composer",
    "autoload_psr4.php",
  );
  const autoloadPsr4 = io.read(autoloadPath);
  if (autoloadPsr4) {
    const autoloadCacheKey = `php_autoload_psr4:${autoloadPath}`;
    let prefixes = io.cache?.get(autoloadCacheKey) as string[] | undefined;
    if (!prefixes) {
      prefixes = [];
      for (const m of autoloadPsr4.matchAll(/['"]([^'"]+)['"]\s*=>/g)) {
        const prefix = m[1]!.replace(/\\\\/g, "\\").replace(/^\\/, "");
        if (prefix) prefixes.push(prefix);
      }
      io.cache?.set(autoloadCacheKey, prefixes);
    }
    for (const prefix of prefixes) {
      if (normTarget.startsWith(prefix)) {
        return io.finish("external", "composer_vendor_psr4");
      }
    }
  }

  // Fallback: check composer.lock PSR-4 declarations when vendor/ is absent
  const composerLockPath = path.join(composerDir, "composer.lock");
  const composerLockRaw = io.read(composerLockPath);
  if (composerLockRaw) {
    const lockCacheKey = `php_composer_lock:${composerLockPath}`;
    let lockPrefixes = io.cache?.get(lockCacheKey) as string[] | undefined;
    if (!lockPrefixes) {
      const lock = JSON.parse(composerLockRaw);
      const lockPackages = [
        ...(Array.isArray(lock?.packages) ? lock.packages : []),
        ...(Array.isArray(lock?.["packages-dev"]) ? lock["packages-dev"] : []),
      ];
      lockPrefixes = [];
      for (const pkgEntry of lockPackages) {
        const psr4 = pkgEntry?.autoload?.["psr-4"];
        if (psr4 && typeof psr4 === "object") {
          for (const prefix of Object.keys(psr4)) {
            const cleanPrefix = prefix.replace(/^\\/, "");
            if (cleanPrefix) lockPrefixes.push(cleanPrefix);
          }
        }
      }
      io.cache?.set(lockCacheKey, lockPrefixes);
    }
    for (const cleanPrefix of lockPrefixes) {
      if (normTarget.startsWith(cleanPrefix)) {
        return io.finish("external", "composer_lock_package");
      }
    }
  }

  // Check declared composer dependencies
  const requirements = {
    ...(composer.require ?? {}),
    ...(composer["require-dev"] ?? {}),
  };
  const topNamespace = normTarget.split("\\")[0]!.toLowerCase();
  for (const reqPackage of Object.keys(requirements)) {
    const [vendor, pkg] = reqPackage.toLowerCase().split("/");
    if (
      vendor === topNamespace ||
      pkg === topNamespace ||
      (vendor === "laravel" && topNamespace === "illuminate") ||
      (vendor === "symfony" && topNamespace === "symfony") ||
      (vendor === "guzzlehttp" && topNamespace === "guzzlehttp")
    ) {
      return io.finish("external", "composer_required_package");
    }
  }

  if (
    normTarget.startsWith("Illuminate\\") ||
    normTarget.startsWith("Symfony\\") ||
    normTarget.startsWith("Psr\\") ||
    normTarget.startsWith("Composer\\")
  ) {
    return io.finish("external", "php_framework_namespace");
  }

  return io.finish("unresolved", "php_namespace_not_mapped");
}
