import type { ValidatedSeptumConfig } from "../config/schema.ts";

export type EdgePolicyStatus = "allowed" | "forbidden" | "unconfigured";

export interface EdgePolicyEvaluation {
  policy_status: EdgePolicyStatus;
  rule?: "forbidden_dependency" | "disallowed_dependency";
  violation_reason?: string;
}

/**
 * Single source of truth for evaluating whether a source domain may depend on a target domain.
 */
export function evaluateDomainEdgePolicy(
  sourceDomain: string,
  targetDomain: string,
  config: ValidatedSeptumConfig,
): EdgePolicyEvaluation {
  if (sourceDomain === targetDomain) {
    return { policy_status: "allowed" };
  }

  const sourceCfg = config.domains[sourceDomain];
  if (!sourceCfg) {
    return {
      policy_status: "unconfigured",
      violation_reason: `Source domain '${sourceDomain}' is not configured.`,
    };
  }

  const forbidden = sourceCfg.forbidden_dependencies ?? [];
  if (forbidden.includes(targetDomain)) {
    return {
      policy_status: "forbidden",
      rule: "forbidden_dependency",
      violation_reason: `Domain '${sourceDomain}' is strictly forbidden from importing domain '${targetDomain}'.`,
    };
  }

  const allowed = sourceCfg.allowed_dependencies ?? [];
  if (allowed.includes(targetDomain)) {
    return { policy_status: "allowed" };
  }

  if (sourceCfg.role === "composition_root" && config.domains[targetDomain]) {
    return { policy_status: "allowed" };
  }

  if (config.settings.enforcement === "strict") {
    return {
      policy_status: "forbidden",
      rule: "disallowed_dependency",
      violation_reason: `Domain '${targetDomain}' is not declared in allowed_dependencies for domain '${sourceDomain}' (strict mode).`,
    };
  }

  return {
    policy_status: "unconfigured",
    rule: "disallowed_dependency",
    violation_reason: `Domain '${targetDomain}' is not declared in allowed_dependencies for domain '${sourceDomain}' (warn mode).`,
  };
}
