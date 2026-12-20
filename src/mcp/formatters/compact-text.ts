/**
 * Token-efficient text formatters for all 4 Septum MCP tools (default format='text' in v0.4.0).
 * Preserves all architectural signals, freshness/coverage limits, and next-step hints
 * while eliminating repetitive JSON punctuation and field keys.
 */

import type { ScoreBreakdownItem } from "../../core/architecture/audit-architecture";

export function formatMapAsText(payload: Record<string, any>): string {
  if (payload.schema === "septum.architecture_audit.v1") {
    const s = payload.summary ?? {};
    const dip = payload.dip_analysis ?? {};
    const totalBindings =
      (s.interface_bindings ?? 0) + (s.concrete_bindings ?? 0);
    const dipLabel =
      totalBindings === 0
        ? "0/0 interface (N/A — no class DI bindings detected)"
        : `${s.interface_bindings ?? 0}/${totalBindings} interface (${Math.round((s.dip_compliance_ratio ?? 0) * 100)}%)`;
    const coverageSuffix =
      payload.coverage === "partial"
        ? ` | Coverage: partial (unclassified_folders=${payload.unclassified_folders ?? 0})`
        : "";
    const lines: string[] = [
      `# Septum Architecture Audit [${payload.status}]`,
      `Detected Pattern: ${payload.detected_pattern} | Score: ${payload.score}/100${coverageSuffix} | Revision: ${payload.workspace_revision ?? 0}`,
      `- Cross-Module Violations: ${s.cross_domain_violations ?? 0} | Layer Violations: ${s.layer_violations ?? 0} | Infra/Layer Import Leaks: ${s.forbidden_layer_imports ?? 0}`,
      `- Cycles: domain=${s.domain_cycles ?? 0}, file=${s.file_cycles ?? 0}`,
      `- DIP Compliance (${(dip.languages_inspected ?? []).join(", ") || "none"}): ${dipLabel}`,
    ];
    if (Array.isArray(payload.score_breakdown)) {
      const activePenalties = (
        payload.score_breakdown as ScoreBreakdownItem[]
      ).filter((b) => b.penalty > 0);
      if (activePenalties.length > 0) {
        lines.push(
          `- Score Breakdown: ${activePenalties.map((b) => `${b.metric} -${b.penalty}`).join(" | ")}`,
        );
      }
    }
    if (Array.isArray(s.composition_roots) && s.composition_roots.length > 0) {
      lines.push(
        `- Composition Root: ${s.composition_roots.join(", ")} [role: composition_root]`,
      );
    }
    if (Array.isArray(dip.by_layer) && dip.by_layer.length > 0) {
      lines.push(
        `- DIP By Layer: ${dip.by_layer.map((l: any) => `${l.layer} ${l.interface_count}/${l.interface_count + l.concrete_count} (${l.compliance_percent}%)`).join(" | ")}`,
      );
    }
    if (payload.concern_audit?.rules_evaluated) {
      const ca = payload.concern_audit;
      const summary = Array.isArray(ca.placement_summary)
        ? ca.placement_summary
            .map((p: any) => {
              const obs =
                Object.entries(p.observed_layers ?? {})
                  .map(([k, v]) => `${k}:${v}`)
                  .join(",") || "none";
              return `${p.concern} [${obs}]`;
            })
            .join(" | ")
        : "";
      lines.push(
        `- Concern Placement (${ca.total_violations} violation(s)): ${summary}`,
      );
    }
    lines.push(
      `- Cohesion & Contracts: ${s.mixed_responsibility_files ?? 0} mixed-responsibility file(s) | ${s.low_cohesion_classes ?? 0} low-cohesion class(es) | ${s.leaky_signatures ?? 0} leaky signature(s) | ${s.deep_imports ?? 0} deep internal import(s) | ${s.over_exposed_domains ?? 0} over-exposed domain(s)`,
    );
    const painDomains = (payload.stability_audit?.domains ?? [])
      .filter((d: any) => d.zone === "zone_of_pain")
      .map(
        (d: any) =>
          `${d.domain}(I=${d.instability},A=${d.abstractness},D=${d.distance})`,
      );
    const painSuffix =
      painDomains.length > 0 ? ` [${painDomains.join(", ")}]` : "";
    const coarseSuffix =
      (s.coarse_domains ?? 0) > 0
        ? ` | ${s.coarse_domains} coarse domain(s)`
        : "";
    lines.push(
      `- Stability (SDP/SAP): ${s.sdp_violations ?? 0} SDP violation(s) | ${s.zone_of_pain_domains ?? 0} zone-of-pain domain(s)${painSuffix}${coarseSuffix}`,
    );
    const topHotspot = payload.blast_radius_audit?.top_hotspots?.[0];
    const hotspotSuffix = topHotspot
      ? ` [top: ${topHotspot.file} ${topHotspot.blast_radius_percent}% (${topHotspot.transitive_dependents} files)]`
      : "";
    lines.push(
      `- Blast Radius & Gravity-Wells: ${s.high_blast_radius_files ?? 0} high-blast-radius file(s) (>=25%) | ${s.gravity_well_domains ?? 0} gravity-well domain(s)${hotspotSuffix}`,
    );
    const extraHygiene: string[] = [];
    if ((s.unused_manifest_dependencies ?? 0) > 0) {
      extraHygiene.push(
        `${s.unused_manifest_dependencies} unused manifest dep(s)`,
      );
    }
    if ((s.repeated_heavy_calls ?? 0) > 0) {
      extraHygiene.push(`${s.repeated_heavy_calls} repeated heavy call(s)`);
    }
    const extraHygieneSuffix =
      extraHygiene.length > 0 ? ` | ${extraHygiene.join(" | ")}` : "";
    lines.push(
      `- Hygiene & Boundary Drift: ${s.dead_exports ?? 0} unreferenced export(s) | ${s.boundary_drift ?? 0} boundary error-handling drift(s)${extraHygieneSuffix}`,
    );
    if (
      Array.isArray(payload.refactoring_roadmap) &&
      payload.refactoring_roadmap.length > 0
    ) {
      lines.push(
        "",
        "## Phased Refactoring Roadmap (Lowest Blast Radius First)",
      );
      for (const step of payload.refactoring_roadmap.slice(0, 15)) {
        lines.push(
          `${step.priority}. [Phase ${step.phase} | ${step.category}] ${step.target}: ${step.action}`,
        );
      }
      if (payload.refactoring_roadmap.length > 15) {
        lines.push(
          `... (+${payload.refactoring_roadmap.length - 15} more steps)`,
        );
      }
    }
    if (payload.risk_signals) {
      const toctou = payload.risk_signals.filesystem_toctou_risks ?? [];
      const partial = payload.risk_signals.partial_contract_copies ?? [];
      lines.push(
        "",
        `## Risk Signals (Opt-In): ${toctou.length} FS TOCTOU risk(s) | ${partial.length} partial contract cop(ies)`,
      );
      for (const r of toctou.slice(0, 5)) {
        lines.push(
          `- [FS TOCTOU] ${r.file}:${r.line} (${r.function_name}): ${r.reason}`,
        );
      }
      for (const p of partial.slice(0, 5)) {
        lines.push(
          `- [Partial Copy] ${p.file}:${p.line} (${p.target_type}): ${p.reason}`,
        );
      }
    }
    return lines.join("\n");
  }
  if (payload.status === "synced") {
    const m = payload.ingestion_metrics ?? {};
    const totals = payload.active_graph_counts;
    const symPart = totals
      ? `+${m.symbols_indexed ?? 0} (total ${totals.symbols ?? 0})`
      : `${m.symbols_indexed ?? 0}`;
    const depPart = totals
      ? `+${m.dependencies_indexed ?? 0} (total ${totals.dependencies ?? 0})`
      : `${m.dependencies_indexed ?? 0}`;
    const pruned =
      Array.isArray(m.pruned_domains) && m.pruned_domains.length
        ? ` | Pruned empty: ${m.pruned_domains.join(", ")}`
        : "";
    return [
      `# Septum Map: sync [synced]`,
      `Revision: ${payload.workspace_revision ?? 0} | Scanned: ${m.files_scanned ?? 0} | Updated: ${m.files_updated ?? 0} | Symbols: ${symPart} | Deps: ${depPart} | Duration: ${m.duration_ms ?? 0}ms${pruned}`,
    ].join("\n");
  }
  if (payload.status === "unregistered") {
    return [
      `# Septum Map: unregister [unregistered]`,
      `Domain: ${payload.domain} | Removed files: ${payload.removed_files ?? 0} | Revision: ${payload.workspace_revision ?? 0}`,
    ].join("\n");
  }
  if (payload.status === "classified" || payload.status === "removed") {
    const labelPart = payload.label ? ` -> [${payload.label}]` : "";
    const notePart = payload.note ? ` (${payload.note})` : "";
    return [
      `# Septum Map: classify [${payload.status}]`,
      `Folder: ${payload.path}${labelPart}${notePart} | Revision: ${payload.workspace_revision ?? 0}`,
    ].join("\n");
  }
  if (payload.status === "not_found" || payload.status === "NOT_INDEXED") {
    const lines = [
      `[${String(payload.status).toUpperCase()}] ${payload.message ?? "No navigation results."}`,
    ];
    if (
      Array.isArray(payload.available_domains) &&
      payload.available_domains.length
    ) {
      lines.push(`Domains: ${payload.available_domains.join(", ")}`);
    }
    return lines.join("\n");
  }

  const scope = payload.scope ?? {};
  const headerScope = scope.file_filter
    ? `${scope.domain ?? "workspace"} (${scope.file_filter})`
    : (scope.domain ?? "workspace");
  const health = payload.health ?? {};
  const acc = payload.accounting ?? {};
  const incompleteSuffix =
    (health.incomplete_imports ?? 0) > (health.unresolved_imports ?? 0)
      ? ` incomplete=${health.incomplete_imports}`
      : "";
  const lines: string[] = [
    `# Septum Map: ${headerScope} [${payload.status}]`,
    `Health: index=${health.index ?? "unknown"} coverage=${health.coverage ?? "unknown"} sync_needed=${Boolean(health.sync_needed)} revision=${payload.workspace_revision ?? 0} unresolved=${health.unresolved_imports ?? 0}${incompleteSuffix}`,
  ];

  if (Array.isArray(payload.domains) && payload.domains.length) {
    lines.push("", "## Domains");
    for (const d of payload.domains) {
      const allowed =
        Array.isArray(d.allowed_dependencies) && d.allowed_dependencies.length
          ? d.allowed_dependencies.join(",")
          : "-";
      const forbidden =
        Array.isArray(d.forbidden_dependencies) &&
        d.forbidden_dependencies.length
          ? ` forbidden:[${d.forbidden_dependencies.join(",")}]`
          : "";
      const roleTag = d.role && d.role !== "module" ? ` [role:${d.role}]` : "";
      const stateTag =
        d.status && d.status !== "active" ? ` [${d.status}]` : "";
      lines.push(
        `- ${d.name} (${d.root}, ${d.file_count} files)${roleTag}${stateTag} allowed:[${allowed}]${forbidden}`,
      );
    }
  }

  if (
    Array.isArray(health.unclassified_folders) &&
    health.unclassified_folders.length
  ) {
    lines.push(
      "",
      "## Unclassified Folders (confirm via septum_map classify or register)",
    );
    for (const f of health.unclassified_folders) {
      lines.push(
        `- ${f.path} (${f.file_count} files) [label:${f.label} | ${f.status}] — ${f.explanation}`,
      );
    }
  }

  if (
    Array.isArray(health.classified_folders) &&
    health.classified_folders.length
  ) {
    lines.push("", "## Classified Non-Domain Folders");
    for (const f of health.classified_folders) {
      const note = f.note ? ` — ${f.note}` : "";
      lines.push(
        `- ${f.path} (${f.file_count} files) [label:${f.label}]${note}`,
      );
    }
  }

  if (Array.isArray(payload.submodules) && payload.submodules.length) {
    lines.push("", "## Submodules (zoom in via file_filter)");
    for (const sub of payload.submodules) {
      const anchors =
        Array.isArray(sub.top_anchors) && sub.top_anchors.length
          ? ` anchors: ${sub.top_anchors.join(", ")}`
          : "";
      lines.push(`- ${sub.path} (${sub.file_count} files)${anchors}`);
    }
  }

  if (Array.isArray(payload.files) && payload.files.length) {
    const omitted = acc.omitted_files ? ` (+${acc.omitted_files} omitted)` : "";
    lines.push(
      "",
      `## Files (${payload.files.length}/${acc.matching_files ?? payload.files.length}${omitted})`,
    );
    for (const f of payload.files) {
      const anchor = f.anchor ? ` anchor:${f.anchor}` : "";
      lines.push(
        `- ${f.path} [${f.archetype}] (${f.symbol_count} syms${anchor})`,
      );
    }
  }

  if (Array.isArray(payload.dependencies) && payload.dependencies.length) {
    const isAggregated =
      Array.isArray(payload.submodules) && payload.submodules.length > 0;
    const omitted =
      !isAggregated && acc.omitted_dependencies
        ? ` (+${acc.omitted_dependencies} omitted)`
        : "";
    const depTitle = isAggregated
      ? `## Dependencies (aggregated by submodule, ${payload.dependencies.length} groups)`
      : `## Dependencies (${payload.dependencies.length}/${acc.total_dependencies ?? payload.dependencies.length}${omitted})`;
    lines.push("", depTitle);
    for (const dep of payload.dependencies) {
      const count = dep.count > 1 ? ` x${dep.count}` : "";
      const linesSuffix =
        Array.isArray(dep.lines) && dep.lines.length
          ? ` [L${dep.lines.join(",")}]`
          : "";
      const policySuffix =
        dep.policy_status === "forbidden"
          ? " [FORBIDDEN]"
          : dep.policy_status === "unconfigured" &&
              (dep.is_cross_domain || dep.from_domain === undefined)
            ? " [unconfigured]"
            : "";
      lines.push(
        `- ${dep.from} -> ${dep.to}${count}${linesSuffix}${policySuffix}`,
      );
    }
  }

  if (Array.isArray(payload.entrypoints) && payload.entrypoints.length) {
    const totalEp = acc.total_entrypoints ?? payload.entrypoints.length;
    const epOmitted = acc.omitted_entrypoints
      ? `/${totalEp} (+${acc.omitted_entrypoints} omitted)`
      : "";
    lines.push(
      "",
      `## Entrypoints (${payload.entrypoints.length}${epOmitted})`,
    );
    for (const ep of payload.entrypoints) {
      lines.push(
        `- ${ep.method} ${ep.target} -> ${ep.handler} (${ep.file ?? "unknown"})`,
      );
    }
  }

  if (Array.isArray(payload.evidence) && payload.evidence.length) {
    lines.push("", `## Import Evidence (${payload.evidence.length})`);
    for (const ev of payload.evidence) {
      const targets =
        ev.resolution?.targets?.flatMap((t: any) => t.files ?? []).join(", ") ||
        ev.resolution?.reason ||
        "unresolved";
      lines.push(
        `- L${ev.source?.line ?? "?"}: ${ev.resolution?.source?.target ?? "?"} => ${ev.resolution?.status ?? "?"} (${targets})`,
      );
    }
  }

  if (payload.analysis) {
    const a = payload.analysis;
    const accA = a.accounting ?? {};
    lines.push("", `## Graph Analysis (${a.basis ?? "static_imports_only"})`);
    lines.push(
      `Domain cycles: ${accA.total_domain_cycles ?? 0} | File cycles: ${accA.total_file_cycles ?? 0} | Orphan files: ${accA.total_orphan_files ?? 0}`,
    );
    const formatCycleNodes = (nodes: string[], max = 8): string => {
      if (nodes.length <= max) return nodes.join(" <-> ");
      return `${nodes.slice(0, max).join(" <-> ")} <-> ... (+${nodes.length - max} more, SCC of ${nodes.length} files)`;
    };
    for (const cycle of a.domain_cycles ?? []) {
      const cut = cycle.cheapest_cut
        ? ` (cheapest cut: ${cycle.cheapest_cut.from} -> ${cycle.cheapest_cut.to}, ${cycle.cheapest_cut.ref_count} refs)`
        : "";
      lines.push(`- [domain-cycle] ${formatCycleNodes(cycle.nodes)}${cut}`);
    }
    for (const cycle of (a.file_cycles ?? []).slice(0, 10)) {
      const cut = cycle.cheapest_cut
        ? ` (cheapest cut: ${cycle.cheapest_cut.from} -> ${cycle.cheapest_cut.to}, ${cycle.cheapest_cut.ref_count} refs)`
        : "";
      lines.push(`- [file-cycle] ${formatCycleNodes(cycle.nodes)}${cut}`);
    }
    for (const orphan of (a.orphan_files ?? []).slice(0, 10)) {
      lines.push(`- [orphan] ${orphan.path} (${orphan.domain})`);
    }
    if (a.coupling_summary?.top_hubs?.length) {
      lines.push(
        `Top Hubs: ${a.coupling_summary.top_hubs.map((h: any) => `${h.path} (in=${h.fan_in}, out=${h.fan_out}, I=${h.instability})`).join("; ")}`,
      );
    }
  }

  if (Array.isArray(payload.next) && payload.next.length) {
    lines.push("", "## Next");
    for (const n of payload.next) {
      lines.push(`- ${n.tool}(${JSON.stringify(n.args)})`);
    }
  }

  if (payload.relationship_limits) {
    lines.push("", `Limits: ${payload.relationship_limits}`);
  }
  return lines.join("\n");
}

export function formatSliceAsText(payload: Record<string, any>): string {
  const ep = payload.entrypoint;
  const lines: string[] = [
    `# Septum Slice: ${payload.query} [${payload.status}]`,
    `Match: found=${Boolean(payload.found)} exact=${Boolean(payload.is_exact_match)} confidence=${payload.confidence ?? "none"} style=${payload.architecture_style ?? "unknown"} depth=${payload.max_depth_applied ?? "?"}`,
  ];

  if (ep) {
    lines.push(
      `Entrypoint: ${ep.method} ${ep.uri} -> ${ep.controller}@${ep.action} (${ep.file ?? "?"}:${ep.line ?? "?"})`,
    );
  }

  if (Array.isArray(payload.diagnostics) && payload.diagnostics.length) {
    lines.push(`Diagnostics: ${payload.diagnostics.join(", ")}`);
  }

  if (Array.isArray(payload.chain) && payload.chain.length) {
    lines.push("", `## Chain (${payload.chain.length} nodes)`);
    for (const node of payload.chain) {
      const indent =
        typeof node.depth === "number" && node.depth > 0
          ? "  ".repeat(Math.min(node.depth, 6))
          : "";
      const loc = node.file ? ` @ ${node.file}:${node.line ?? 1}` : "";
      const rel = node.relationship
        ? ` [${node.relationship.kind}; ${node.relationship.reason}]`
        : "";
      const via = node.parent_symbol ? ` (via ${node.parent_symbol})` : "";
      const extras: string[] = [];
      if (node.locking) extras.push("LOCKING");
      if (
        Array.isArray(node.n_plus_one_hints) &&
        node.n_plus_one_hints.length
      ) {
        extras.push(
          `N+1_HINT: ${node.n_plus_one_hints.slice(0, 3).join(", ")}`,
        );
      }
      if (Array.isArray(node.observers) && node.observers.length) {
        extras.push(`observers: ${node.observers.join(", ")}`);
      }
      if (node.response_contract?.props?.length) {
        const propStr = node.response_contract.props
          .slice(0, 8)
          .map(
            (p: { key: string; evaluation: string }) =>
              `${p.key}:${p.evaluation}`,
          )
          .join(", ");
        extras.push(`${node.response_contract.kind}_props(${propStr})`);
      }
      const extraSuffix = extras.length ? ` {${extras.join(" | ")}}` : "";
      lines.push(
        `${indent}- [${String(node.stage).toUpperCase()}] ${node.symbol}${loc}${rel}${via}${extraSuffix}`,
      );
    }
  } else if (payload.summary) {
    lines.push("", payload.summary);
  }

  if (Array.isArray(payload.alternatives) && payload.alternatives.length) {
    lines.push("", "## Alternatives");
    for (const alt of payload.alternatives.slice(0, 5)) {
      lines.push(
        `- ${alt.method} ${alt.uri} -> ${alt.controller}@${alt.action}${alt.file ? ` (${alt.file})` : ""}`,
      );
    }
  }

  if (Array.isArray(payload.next) && payload.next.length) {
    lines.push("", "## Next");
    for (const n of payload.next) {
      lines.push(`- ${typeof n === "string" ? n : JSON.stringify(n)}`);
    }
  }

  if (payload.relationship_limits) {
    lines.push("", `Limits: ${payload.relationship_limits}`);
  }
  return lines.join("\n");
}

export function formatLocateAsText(payload: Record<string, any>): string {
  const status = payload.status ?? (payload.found ? "success" : "not_found");
  const freshness = payload.retrieval?.freshness ?? "unknown";
  const lines: string[] = [
    `# Septum Locate: ${payload.query ?? payload.file_path ?? "?"} [${status}]`,
  ];

  if (status === "NOT_INDEXED" || status === "stale_reference") {
    lines.push(payload.message ?? "Workspace not indexed or reference stale.");
    return lines.join("\n");
  }

  // File outline mode (query="*" with file_path)
  if (
    Array.isArray(payload.candidates) &&
    payload.file_path &&
    !payload.exact_symbol &&
    status === "success"
  ) {
    const omitted = payload.omitted_candidates
      ? ` (+${payload.omitted_candidates} omitted)`
      : "";
    lines.push(
      `File: ${payload.file_path} (${payload.candidates.length}/${payload.total_candidates ?? payload.candidates.length} declarations${omitted}) freshness=${freshness}`,
      "",
    );
    for (const c of payload.candidates) {
      lines.push(
        `- L${c.start_line}-${c.end_line} [${c.kind}] ${c.name}${c.signature ? `: ${String(c.signature).replace(/\s+/g, " ").slice(0, 120)}` : ""}`,
      );
    }
    return lines.join("\n");
  }

  // Ambiguous candidates
  if (status === "ambiguous" && Array.isArray(payload.candidates)) {
    lines.push(payload.message ?? "Multiple matching declarations.", "");
    for (const c of payload.candidates) {
      const ref = c.symbol_ref;
      const span = ref ? `:${ref.start_line}-${ref.end_line}` : "";
      lines.push(
        `- ${c.name} @ ${c.file_path}${span}${c.signature ? ` — ${String(c.signature).replace(/\s+/g, " ").slice(0, 100)}` : ""}`,
      );
    }
    return lines.join("\n");
  }

  // Exact match
  if (payload.found && payload.exact_symbol) {
    const sym = payload.exact_symbol;
    const ref = payload.symbol_ref;
    const sig = ref?.signature ?? sym.signature;
    lines.push(
      `Target: ${sym.name} [${sym.kind}, ${sym.visibility ?? "public"}] @ ${payload.file_path}:${sym.start_line ?? sym.line_start}-${sym.end_line ?? sym.line_end} (${sym.total_lines ?? "?"} lines) freshness=${freshness}`,
    );
    if (sig) lines.push(`Signature: ${String(sig).replace(/\s+/g, " ")}`);
    if (payload.impact_summary) {
      lines.push(
        `Impact: ${payload.impact_summary.total_dependents} dependent(s) across ${payload.impact_summary.affected_files_count} file(s) (risk=${payload.impact_summary.risk_level})`,
      );
    }
    if (payload.complexity_smell?.warning)
      lines.push(`Warning: ${payload.complexity_smell.warning}`);
    if (
      Array.isArray(payload.sibling_methods) &&
      payload.sibling_methods.length
    ) {
      lines.push(
        `Siblings (${payload.sibling_methods.length}): ${payload.sibling_methods.slice(0, 15).join(", ")}${payload.sibling_methods.length > 15 ? ", ..." : ""}`,
      );
    }
    return lines.join("\n");
  }

  // Not found + suggestions
  lines.push(payload.message ?? `Symbol '${payload.query}' not found.`);
  if (Array.isArray(payload.suggestions) && payload.suggestions.length) {
    lines.push("", "## Suggestions");
    for (const s of payload.suggestions) {
      lines.push(
        `- ${s.name} [${s.kind}] (${s.similarity_score}) @ ${s.file_path ?? "?"}:${s.start_line ?? s.line_start}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatSourceContextAsText(
  payload: Record<string, any>,
): string {
  if (
    payload.found === false ||
    (!payload.file_path && payload.status) ||
    (!payload.symbol && payload.status)
  ) {
    const label = payload.symbol ? `${payload.symbol} ` : "";
    const out: string[] = [
      `# Septum Symbol Context: ${label}[${payload.status ?? "not_found"}]`,
      payload.message ?? "Unable to inspect symbol.",
    ];
    if (Array.isArray(payload.suggestions) && payload.suggestions.length > 0) {
      out.push("", "## Suggestions");
      for (const s of payload.suggestions.slice(0, 5)) {
        const range = s.exact_range ?? {};
        out.push(
          `- ${s.name} @ ${s.file_path}:${range.start_line ?? "?"}-${range.end_line ?? "?"}`,
        );
      }
    }
    return out.join("\n");
  }
  const range = payload.exact_range ?? {};
  const freshness = payload.retrieval?.freshness ?? "unknown";
  const lines: string[] = [
    `# Septum Symbol: ${payload.symbol} [${payload.kind ?? "symbol"}] @ ${payload.file_path}:${range.start_line ?? "?"}-${range.end_line ?? "?"} (${range.total_lines ?? "?"}L)`,
    `Domain: ${payload.domain ?? "unknown"} | Visibility: ${payload.visibility ?? "unknown"} | Freshness: ${freshness} | Mode: source`,
  ];
  if (payload.signature)
    lines.push(`Signature: ${String(payload.signature).replace(/\s+/g, " ")}`);
  if (
    Array.isArray(payload.dependencies_injected) &&
    payload.dependencies_injected.length
  ) {
    lines.push(`Injected/Params: ${payload.dependencies_injected.join(", ")}`);
  }
  if (payload.response_contract) {
    const rc = payload.response_contract;
    const propsText =
      Array.isArray(rc.props) && rc.props.length
        ? ` props(${rc.props.map((p: { key: string; evaluation: string }) => `${p.key}:${p.evaluation}`).join(", ")})`
        : "";
    lines.push(
      `Response Contract: ${rc.kind} -> ${rc.target ?? "?"}${propsText}`,
    );
  }
  if (
    Array.isArray(payload.resolved_outbound_calls) &&
    payload.resolved_outbound_calls.length
  ) {
    lines.push(
      "",
      `## Outbound Calls (${payload.resolved_outbound_calls.length})`,
    );
    for (const c of payload.resolved_outbound_calls) {
      const target = c.target_file
        ? ` -> ${c.target_file}:${c.target_range?.start_line ?? "?"}-${c.target_range?.end_line ?? "?"}`
        : " (unresolved)";
      lines.push(`- ${c.symbol}${target}`);
    }
  } else if (
    Array.isArray(payload.outbound_calls) &&
    payload.outbound_calls.length
  ) {
    lines.push(`Outbound Calls: ${payload.outbound_calls.join(", ")}`);
  }
  if (payload.connected_files) {
    const cf = payload.connected_files;
    if (Array.isArray(cf.imports_from) && cf.imports_from.length) {
      lines.push(
        "",
        `Imports (${cf.imports_from.length}): ${cf.imports_from.join(", ")}`,
      );
    }
    if (Array.isArray(cf.imported_by) && cf.imported_by.length) {
      lines.push(
        `Imported by (${cf.imported_by_count ?? cf.imported_by.length}): ${cf.imported_by.join(", ")}`,
      );
    }
  }
  const sourceText =
    typeof payload.source_code === "string"
      ? payload.source_code
      : typeof payload.source_slice?.text === "string"
        ? payload.source_slice.text
        : undefined;
  if (typeof sourceText === "string") {
    const slice = payload.source_slice;
    const sliceNote =
      slice && slice.start_line !== undefined && slice.end_line !== undefined
        ? ` (L${slice.start_line}-${slice.end_line}${slice.truncated ? `, next_start_line=${slice.next_start_line}` : ""})`
        : "";
    lines.push("", `## Source${sliceNote}`, "```", sourceText, "```");
  }
  return lines.join("\n");
}

export function formatSourceSliceAsText(payload: Record<string, any>): string {
  if (payload.status !== "current") {
    return [
      `# Septum Source Slice: ${payload.file_path ?? "?"} [${payload.status ?? "error"}]`,
      payload.message ?? "Unable to read source slice.",
    ].join("\n");
  }
  const truncatedNote = payload.truncated
    ? ` (truncated, next_start_line=${payload.next_start_line})`
    : "";
  return [
    `# Septum Source Slice: ${payload.file_path}:${payload.start_line}-${payload.end_line}/${payload.total_lines} [current]${truncatedNote}`,
    `Hash: ${payload.content_hash} | Revision: ${payload.workspace_revision ?? 0}`,
    "```",
    payload.text ?? "",
    "```",
  ].join("\n");
}

export function formatDeepContextAsText(payload: Record<string, any>): string {
  if (!Array.isArray(payload.items)) {
    const lines = [`# Septum Deep Context [${payload.status ?? "error"}]`];
    if (payload.message) lines.push(payload.message);
    if (Array.isArray(payload.candidates) && payload.candidates.length) {
      lines.push("", "## Candidates");
      for (const c of payload.candidates) {
        lines.push(
          `- ${c.name} [${c.kind}] @ ${c.file_path}:${c.start_line}-${c.end_line}`,
        );
      }
    }
    return lines.join("\n");
  }

  const targetName =
    typeof payload.target === "string"
      ? payload.target
      : (payload.target?.name ?? "?");
  const targetFile =
    typeof payload.file_path === "string"
      ? payload.file_path
      : (payload.target?.file_path ?? "?");
  const targetStart = payload.target?.start_line ?? "";
  const targetEnd = payload.target?.end_line ?? "";
  const targetRange =
    targetStart && targetEnd ? `:${targetStart}-${targetEnd}` : "";
  const acc = payload.accounting ?? {};
  const lines: string[] = [
    `# Septum Deep Context: ${targetName} @ ${targetFile}${targetRange} [${payload.status}]`,
    `Freshness: ${payload.freshness ?? "unknown"} | Depth: ${payload.dependency_depth ?? "?"} | Items: ${acc.returned ?? payload.items.length}/${acc.total ?? payload.items.length} (+${acc.omitted_after ?? 0} after) | Bytes: ${payload.output_bytes ?? "?"}/${payload.max_bytes ?? "?"}`,
  ];

  const diagnostics: string[] = [];
  for (const item of payload.items) {
    if (item.kind === "source" && item.source) {
      const s = item.source;
      const frag = item.fragment
        ? ` [fragment ${item.fragment.start_utf16}..${item.fragment.end_utf16}/${item.fragment.total_utf16}]`
        : "";
      const lang = s.file_path.endsWith(".py")
        ? "python"
        : s.file_path.endsWith(".go")
          ? "go"
          : s.file_path.endsWith(".php")
            ? "php"
            : "ts";
      lines.push(
        "",
        `## [hop=${item.depth ?? 0}] ${item.name} @ ${s.file_path}:${s.start_line}-${s.end_line} (${item.reason}${frag})`,
        `\`\`\`${lang}`,
        s.text,
        "```",
      );
    } else if (item.kind === "type_contract") {
      lines.push(
        "",
        `## [hop=${item.depth ?? 1}] ${item.name} @ ${item.file_path}:${item.start_line}-${item.end_line} (type_contract)`,
        "```ts",
        item.text,
        "```",
      );
    } else if (item.kind === "relationship" && item.relationship) {
      const rel = item.relationship;
      lines.push(
        "",
        `## [import] ${rel.source.file}:${rel.source.line} -> ${rel.resolution?.source?.target ?? rel.target} [${rel.resolution?.status ?? "resolved"}]`,
      );
    } else if (item.kind === "diagnostic") {
      diagnostics.push(
        `${item.reason}${item.file_path ? ` (${item.file_path})` : ""}${item.detail ? `: ${item.detail}` : ""}`,
      );
    }
  }

  if (diagnostics.length) {
    lines.push("", "## Diagnostics");
    for (const d of diagnostics.slice(0, 10)) lines.push(`- ${d}`);
  }
  if (payload.next) {
    lines.push("", `Next: ${payload.next}`);
  }
  if (payload.continuation) {
    lines.push("", `Continuation: ${payload.continuation}`);
  }
  lines.push(
    "",
    `Limits: ${payload.capability_limits ?? "static references, not calls"}; ${payload.completeness_scope ?? ""}`,
  );
  return lines.join("\n");
}

export function formatImpactAsText(payload: Record<string, any>): string {
  if (payload.status === "ambiguous" || payload.status === "stale_reference") {
    const lines = [
      `# Septum Impact: ${payload.target_symbol ?? "?"} [${payload.status}]`,
      payload.message ?? "",
    ];
    if (Array.isArray(payload.candidates)) {
      for (const c of payload.candidates)
        lines.push(`- ${c.name} @ ${c.file_path}`);
    }
    return lines.join("\n");
  }

  const ref = payload.symbol_ref;
  const loc = ref
    ? ` @ ${ref.file_path}:${ref.start_line}-${ref.end_line}`
    : "";
  const sum = payload.impact_summary ?? {};
  const freshness = payload.retrieval?.freshness ?? "unknown";
  const callSites = Array.isArray(payload.call_sites) ? payload.call_sites : [];
  const runtimeImports = Array.isArray(payload.runtime_imports)
    ? payload.runtime_imports
    : [];
  const typeOnlyImports = Array.isArray(payload.type_only_imports)
    ? payload.type_only_imports
    : [];

  const lines: string[] = [
    `# Septum Impact: ${payload.target_symbol ?? "?"}${loc} [risk=${sum.risk_level ?? "unknown"}]`,
    `Files: ${sum.affected_files_count ?? sum.total_dependents ?? 0} | Call sites: ${callSites.length} | Runtime imports: ${runtimeImports.length} | Type-only imports: ${typeOnlyImports.length} | Freshness: ${freshness}`,
  ];

  if (!payload.found_in_index) {
    if (payload.warning) lines.push(`Warning: ${payload.warning}`);
    if (Array.isArray(payload.suggestions) && payload.suggestions.length) {
      lines.push(`Suggestions: ${payload.suggestions.join(", ")}`);
    }
    return lines.join("\n");
  }

  if (callSites.length) {
    const maxCallSites = 50;
    lines.push("", `## Call Sites (${callSites.length})`);
    for (const c of callSites.slice(0, maxCallSites)) {
      const loc = `${c.file}:${c.line}`;
      const callerPart = c.caller && c.caller !== loc ? ` ${c.caller}` : "";
      lines.push(
        `- ${loc}${callerPart} [${c.kind ?? "call"}${c.domain ? `, ${c.domain}` : ""}]`,
      );
    }
    if (callSites.length > maxCallSites) {
      lines.push(
        `  ... and ${callSites.length - maxCallSites} more call sites (pass format='json' or narrow scope to inspect all).`,
      );
    }
  }

  if (runtimeImports.length) {
    const maxImports = 50;
    lines.push("", `## Runtime Imports (${runtimeImports.length})`);
    for (const r of runtimeImports.slice(0, maxImports)) {
      lines.push(`- ${r.file}:${r.line}${r.domain ? ` [${r.domain}]` : ""}`);
    }
    if (runtimeImports.length > maxImports) {
      lines.push(
        `  ... and ${runtimeImports.length - maxImports} more runtime imports.`,
      );
    }
  }

  if (typeOnlyImports.length) {
    const maxTypeImports = 30;
    lines.push("", `## Type-Only Imports (${typeOnlyImports.length})`);
    for (const t of typeOnlyImports.slice(0, maxTypeImports)) {
      lines.push(`- ${t.file}:${t.line}${t.domain ? ` [${t.domain}]` : ""}`);
    }
    if (typeOnlyImports.length > maxTypeImports) {
      lines.push(
        `  ... and ${typeOnlyImports.length - maxTypeImports} more type-only imports.`,
      );
    }
  }

  if (
    Array.isArray(payload.resolution_warnings) &&
    payload.resolution_warnings.length
  ) {
    lines.push(
      "",
      `## Resolution Warnings (${payload.resolution_warnings.length})`,
    );
    for (const w of payload.resolution_warnings.slice(0, 10)) {
      lines.push(
        `- ${w.source?.file ?? "?"}:${w.source?.line ?? "?"} (${w.resolution?.reason ?? "unresolved"})`,
      );
    }
  }

  if (Array.isArray(payload.related_tests) && payload.related_tests.length) {
    lines.push("", `## Related Tests (${payload.related_tests.length})`);
    for (const t of payload.related_tests) {
      lines.push(`- ${t}`);
    }
  }

  lines.push(
    "",
    `Limits: ${payload.relationship_limits ?? "Incomplete static consumer evidence."}`,
  );
  return lines.join("\n");
}

export function formatBoundaryAsText(payload: Record<string, any>): string {
  const scope = payload.scope ?? "file";
  const target = payload.file
    ? ` (${payload.file})`
    : payload.domain
      ? ` (${payload.domain})`
      : "";
  const mode = payload.enforcement_mode
    ? ` enforcement=${payload.enforcement_mode}`
    : "";
  const lines: string[] = [
    `# Septum Boundary: ${scope}${target} [${payload.status}]${mode}`,
  ];

  if (payload.message) lines.push(payload.message);

  if (payload.total_domains_checked !== undefined) {
    lines.push(
      `Checked: ${payload.total_domains_checked} domains | Violations: ${payload.total_violations ?? 0} | Warnings: ${payload.total_warnings ?? 0} | Circular: ${payload.circular_dependencies_count ?? 0}`,
    );
  } else if (
    payload.violations_count !== undefined ||
    payload.total_violations !== undefined
  ) {
    lines.push(
      `Violations: ${payload.total_violations ?? payload.violations_count ?? 0}`,
    );
  }

  if (payload.snapshot_action === "diff") {
    const resolvedPart =
      payload.resolved_violations_count !== undefined
        ? ` | Resolved: ${payload.resolved_violations_count}`
        : "";
    lines.push(
      `Snapshot (${payload.snapshot_key}): New=${payload.new_violations_count ?? 0} | Baseline=${payload.baseline_violations_count ?? 0}${resolvedPart}`,
    );
  }

  if (Array.isArray(payload.violations) && payload.violations.length) {
    const heading =
      payload.snapshot_action === "diff"
        ? `## New Violations (${payload.violations.length})`
        : `## Violations (${payload.violations.length})`;
    lines.push("", heading);
    for (const v of payload.violations) {
      lines.push(
        `- [${v.rule}] ${v.file}:${v.line ?? 1} (${v.source_domain} -> ${v.target_domain}): ${v.message}`,
      );
    }
  }

  if (
    Array.isArray(payload.resolution_hints) &&
    payload.resolution_hints.length
  ) {
    lines.push("", "## Resolution Hints");
    for (const hint of payload.resolution_hints) {
      lines.push(`- ${hint}`);
    }
  }

  if (
    Array.isArray(payload.baseline_violations) &&
    payload.baseline_violations.length &&
    payload.snapshot_action === "diff"
  ) {
    lines.push(
      "",
      `## Baseline Violations (advisory, ${payload.baseline_violations.length})`,
    );
    for (const v of payload.baseline_violations.slice(0, 5)) {
      lines.push(
        `- [${v.rule}] ${v.file}:${v.line ?? 1} (${v.source_domain} -> ${v.target_domain}): ${v.message}`,
      );
    }
    if (payload.baseline_violations.length > 5) {
      lines.push(
        `  ... and ${payload.baseline_violations.length - 5} more baseline violations.`,
      );
    }
  }

  if (
    Array.isArray(payload.resolved_violations) &&
    payload.resolved_violations.length
  ) {
    lines.push(
      "",
      `## Resolved Violations (${payload.resolved_violations.length})`,
    );
    for (const v of payload.resolved_violations.slice(0, 5)) {
      lines.push(
        `- [${v.rule}] ${v.file}:${v.line ?? 1} (${v.source_domain} -> ${v.target_domain})`,
      );
    }
    if (payload.resolved_violations.length > 5) {
      lines.push(
        `  ... and ${payload.resolved_violations.length - 5} more resolved violations.`,
      );
    }
  }

  if (Array.isArray(payload.warnings) && payload.warnings.length) {
    lines.push("", `## Warnings (${payload.warnings.length})`);
    for (const w of payload.warnings) {
      lines.push(
        `- [${w.rule}] ${w.file}:${w.line ?? 1} (${w.source_domain} -> ${w.target_domain}): ${w.message}`,
      );
    }
  } else if ((payload.warnings_omitted_count ?? 0) > 0) {
    lines.push(
      "",
      `Warnings omitted (severity=violations_only): ${payload.warnings_omitted_count}`,
    );
  }

  if (
    Array.isArray(payload.pre_existing_violations) &&
    payload.pre_existing_violations.length
  ) {
    lines.push(
      "",
      `## Pre-existing Codebase Violations (${payload.pre_existing_violations.length})`,
    );
    for (const v of payload.pre_existing_violations.slice(0, 5)) {
      lines.push(`- [${v.rule}] ${v.file}:${v.line ?? 1}: ${v.message}`);
    }
    if (payload.pre_existing_violations.length > 5) {
      lines.push(
        `  ... and ${payload.pre_existing_violations.length - 5} more pre-existing violations.`,
      );
    }
  }

  if (
    Array.isArray(payload.circular_dependencies) &&
    payload.circular_dependencies.length
  ) {
    const hasCycleViolations =
      Array.isArray(payload.violations) &&
      payload.violations.some((v: any) => v?.rule === "circular_dependency");
    if (!hasCycleViolations) {
      const maxCycles = 20;
      lines.push(
        "",
        `## Circular Dependencies (${payload.circular_dependencies.length})`,
      );
      for (const c of payload.circular_dependencies.slice(0, maxCycles)) {
        if (typeof c === "string") {
          lines.push(`- ${c}`);
        } else if (Array.isArray(c?.cycle)) {
          lines.push(`- ${c.cycle.join(" -> ")}`);
        } else if (c?.message) {
          lines.push(`- ${c.message}`);
        } else {
          lines.push(`- ${JSON.stringify(c)}`);
        }
      }
      if (payload.circular_dependencies.length > maxCycles) {
        lines.push(
          `  ... and ${payload.circular_dependencies.length - maxCycles} more circular dependencies.`,
        );
      }
    }
  }

  if (payload.impact_summary) {
    const imp = payload.impact_summary;
    lines.push(
      "",
      `Impact: ${imp.direct_dependents ?? 0} direct dependents, risk=${imp.risk_level ?? "unknown"}${Array.isArray(imp.top_consumers) && imp.top_consumers.length ? ` (${imp.top_consumers.join(", ")})` : ""}`,
    );
  }

  if (Array.isArray(payload.files) && payload.files.length) {
    lines.push("", `## Files (${payload.files.length})`);
    for (const f of payload.files) {
      lines.push(
        `- ${f.file}: [${f.status}] violations=${f.violations_count ?? f.total_violations ?? 0}`,
      );
    }
  }

  if (Array.isArray(payload.next) && payload.next.length) {
    lines.push("", "## Next");
    for (const n of payload.next)
      lines.push(`- ${typeof n === "string" ? n : JSON.stringify(n)}`);
  }

  return lines.join("\n");
}
