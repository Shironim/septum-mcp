---
title: Static Import Resolution
description: How Septum resolves extracted imports across languages, project manifests, and uncertainty boundaries.
badge: Architecture
---

Boundary enforcement relies on knowing whether an import statement targets a local file in another domain, a declared external package, a static asset, or an unresolved symbol. Septum's `ImportResolver` evaluates extracted import statements alongside workspace manifests and project references.

---

## Resolution Statuses

Every evaluated import resolves to an explicit status rather than guessing:

| Status        | Meaning                                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolved`    | Mapped to one or more local source files or packages inside the workspace.                                                                                                                                                             |
| `external`    | Recognized as a standard-library module or manifest-declared external dependency (does not prove the package is installed).                                                                                                            |
| `asset`       | Static asset import (e.g. CSS/SCSS, images, fonts, audio/video, `.wasm`, `.txt`, `.pdf`) matched against recognized static asset extensions (`static_asset_import`), with workspace containment checked for relative/absolute targets. |
| `unresolved`  | Target could not be located within static workspace scope.                                                                                                                                                                             |
| `ambiguous`   | Multiple candidate targets matched without a deterministic disambiguator.                                                                                                                                                              |
| `unsupported` | Language syntax or configuration construct lies outside current resolver support.                                                                                                                                                      |

`resolved`, `external`, and `asset` are accounted (non-blocking) resolution statuses. Coverage is reported explicitly as `partial` or `conditional` (when build tags, profiles, or preprocessor directives can alter which files participate). Boundary checks treat `conditional` resolution as incomplete evidence rather than silent approval.

---

## Supported Language Scope & Limits

| Language                                   | Supported Static Inputs                                                                                                                                                  | Documented Limits                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| **TypeScript / JS / Vue / Astro / Svelte** | Relative paths, configured `tsconfig` aliases, workspace packages, static asset imports.                                                                                 | Dynamic `import()` expressions and runtime path generation remain unresolved.                                                    |
| **PHP**                                    | PSR-4 namespace mappings and manifest ownership.                                                                                                                         | Dynamic class loading and runtime container bindings remain outside static resolution.                                           |
| **Python**                                 | Nearest ancestor manifest (`pyproject.toml`, `requirements*`, `Pipfile`, Poetry/uv locks), relative/local imports, selected distribution aliases (e.g. `PyJWT` → `jwt`). | Namespace packages, runtime `sys.path` mutations, and lockfile distributions without explicit module mappings remain incomplete. |
| **Go**                                     | `go.mod`, `go.work` workspace members, local `replace` directives inside the workspace, multi-file packages.                                                             | External downloads and source outside the Septum workspace are excluded; build-tag files are `conditional`.                      |
| **Rust**                                   | `crate`/`self`/`super` module trees, out-of-line/inline modules, `Cargo.toml` aliases and path libraries.                                                                | `cfg` / optional dependencies are `conditional`; procedural macros, arbitrary build scripts, and re-exports can remain partial.  |
| **Ruby**                                   | Literal `require_relative`, `owner/lib` load paths, literal `Gemfile` and lockfile gem declarations.                                                                     | Dynamic load paths, evaluated `Gemfile` logic, and Zeitwerk constant autoloading are not executed.                               |
| **Java**                                   | Local source package/type lookup, nested types, literal Maven reactor roots and conventional Gradle project references.                                                  | No build execution or complete binary `.jar` classpath resolution; custom Gradle source sets are unsupported.                    |
| **C#**                                     | Local namespace/type file sets, `using` aliases, literal `.csproj` references and `Compile` includes/removes.                                                            | MSBuild conditions and `#if` preprocessor directives remain `conditional`.                                                       |

---

## Resource Bounds & Freshness

- Resolution is strictly workspace-contained (including symlink destination checks), enforces a 2 MiB per-file read limit and 16 MiB per-resolution read cap, and caps recursive scans (`20,000` entries / `64` levels).
- When project manifests or lockfiles change on disk (or in staged Git snapshots), Septum triggers watcher reconciliation and widens staged analysis so import ownership reflects updated dependencies.
