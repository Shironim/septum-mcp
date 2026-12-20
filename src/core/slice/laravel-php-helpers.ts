export function parsePhpUseMap(fileSource: string): Map<string, string> {
  const map = new Map<string, string>();
  // Grouped imports: use App\Services\{FooService, Bar\BazService as Baz};
  for (const gm of fileSource.matchAll(
    /^\s*use\s+([A-Za-z0-9_\\]+)\\\{([^}]+)\}\s*;/gm,
  )) {
    const prefix = gm[1]!.replace(/^\\/, "").replace(/\\$/, "");
    for (const entry of gm[2]!.split(",")) {
      const part = entry
        .trim()
        .match(/^([A-Za-z0-9_\\]+)(?:\s+as\s+([A-Za-z0-9_]+))?$/i);
      if (!part?.[1]) continue;
      const fqn = `${prefix}\\${part[1].replace(/^\\/, "")}`;
      const alias = part[2] ?? fqn.split("\\").pop() ?? fqn;
      map.set(alias, fqn);
    }
  }
  // Single imports: use App\Services\FooService [as Alias];
  for (const m of fileSource.matchAll(
    /^\s*use\s+([A-Za-z0-9_\\]+)(?:\s+as\s+([A-Za-z0-9_]+))?\s*;/gm,
  )) {
    const fqn = m[1]!.replace(/^\\/, "");
    const alias = m[2] ?? fqn.split("\\").pop() ?? fqn;
    map.set(alias, fqn);
  }
  return map;
}

export function extractValidationRulesFromBody(
  body: string | null,
): Record<string, string> {
  const rules: Record<string, string> = {};
  if (!body) return rules;

  // Match 'status' => 'in:pending,paid' or 'status' => ['required', 'string']
  const rulePairRegex =
    /['"]([A-Za-z0-9_]+)['"]\s*=>\s*(?:['"]([^'"]+)['"]|\[([^\]]+)\])/g;
  let rm;
  while ((rm = rulePairRegex.exec(body)) !== null) {
    const field = rm[1];
    if (!field) continue;
    const singleRule = rm[2];
    const arrayRules = rm[3];
    if (singleRule) {
      rules[field] = singleRule;
    } else if (arrayRules) {
      rules[field] = arrayRules.replace(/['"\s]/g, "").replace(/,/g, "|");
    }
  }

  return rules;
}

export function extractModelMetadata(modelCode: string): {
  fillable: string[];
  casts: Record<string, string>;
} {
  const fillable: string[] = [];
  const casts: Record<string, string> = {};

  // Match protected $fillable = [...]
  const fillableMatch = modelCode.match(/\$fillable\s*=\s*\[([^\]]*)\]/);
  if (fillableMatch?.[1]) {
    const items = fillableMatch[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g);
    for (const it of items) {
      if (it[1]) fillable.push(it[1]);
    }
  }

  // Match protected $casts = [...]
  const castsMatch = modelCode.match(/\$casts\s*=\s*\[([^\]]*)\]/);
  if (castsMatch?.[1]) {
    const castItems = castsMatch[1].matchAll(
      /['"]([A-Za-z0-9_]+)['"]\s*=>\s*(?:['"]([^'"]+)['"]|([A-Za-z0-9_]+)::class)/g,
    );
    for (const ci of castItems) {
      const castKey = ci[1];
      const castVal = ci[2] || ci[3];
      if (castKey && castVal) {
        casts[castKey] = castVal;
      }
    }
  }

  return { fillable, casts };
}

export function toSnakeCase(str: string): string {
  return str
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}
