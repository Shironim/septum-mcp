import * as ts from "typescript";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { ImportEvidence } from "../resolver/import-evidence.ts";
import { getLanguageCapability } from "../parser/language-registry.ts";
import type { NavigationFile } from "../../types/index.ts";
import type { AuditFileCache } from "./audit-cache.ts";

interface FilesystemToctouRisk {
  file: string;
  domain: string;
  line: number;
  function_name: string;
  path_var: string;
  check_op: string;
  write_op: string;
  reason: string;
}

interface PartialContractCopyFinding {
  file: string;
  domain: string;
  line: number;
  target_type: string;
  source_expr: string;
  dropped_fields: string[];
  reason: string;
}

export interface RiskSignalsSummary {
  filesystem_toctou_risks: FilesystemToctouRisk[];
  partial_contract_copies: PartialContractCopyFinding[];
}

const FS_CHECK_OPS = new Set([
  "existsSync",
  "readFileSync",
  "statSync",
  "lstatSync",
  "accessSync",
]);
const FS_WRITE_OPS = new Set([
  "unlinkSync",
  "writeFileSync",
  "rmSync",
  "renameSync",
]);

function getCallBasename(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function detectTsFilesystemToctou(
  filePath: string,
  domain: string,
  sf: ts.SourceFile,
): FilesystemToctouRisk[] {
  const findings: FilesystemToctouRisk[] = [];
  const seen = new Set<string>();

  const inspectFunctionBody = (fnName: string, body: ts.Node) => {
    const checksByArg = new Map<string, { op: string; line: number }>();
    const writesByArg = new Map<string, { op: string; line: number }>();
    let hasInodeOrFdGuard = false;

    const visit = (node: ts.Node) => {
      if (node !== body && ts.isFunctionLike(node)) return;
      if (ts.isCallExpression(node)) {
        const op = getCallBasename(node.expression);
        if (op === "fstatSync" || op === "openSync") {
          hasInodeOrFdGuard = true;
        }
        const firstArg = node.arguments[0];
        if (op && firstArg && (FS_CHECK_OPS.has(op) || FS_WRITE_OPS.has(op))) {
          const argText = firstArg.getText(sf).trim();
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if (FS_CHECK_OPS.has(op) && !checksByArg.has(argText)) {
            checksByArg.set(argText, { op, line });
          }
          if (FS_WRITE_OPS.has(op) && !writesByArg.has(argText)) {
            writesByArg.set(argText, { op, line });
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(body);
    if (hasInodeOrFdGuard) return;

    for (const [argText, check] of checksByArg.entries()) {
      const write = writesByArg.get(argText);
      if (!write) continue;
      const key = `${fnName}:${argText}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        file: filePath,
        domain,
        line: check.line,
        function_name: fnName,
        path_var: argText,
        check_op: check.op,
        write_op: write.op,
        reason: `'${fnName}' performs '${check.op}(${argText})' and '${write.op}(${argText})' without an atomic/inode guard (potential TOCTOU race).`,
      });
    }
  };

  const walk = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.body) {
      inspectFunctionBody(node.name?.text ?? "<anonymous>", node.body);
    } else if (ts.isMethodDeclaration(node) && node.body) {
      inspectFunctionBody(node.name.getText(sf), node.body);
    } else if (
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      node.body
    ) {
      const parentName =
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name)
          ? node.parent.name.text
          : "<anonymous>";
      inspectFunctionBody(parentName, node.body);
    }
    ts.forEachChild(node, walk);
  };

  walk(sf);
  return findings;
}

interface ContractShape {
  name: string;
  fields: Set<string>;
}

function collectContractShapes(sf: ts.SourceFile): ContractShape[] {
  const shapes: ContractShape[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isInterfaceDeclaration(node)) {
      const fields = new Set<string>();
      for (const m of node.members) {
        if (ts.isPropertySignature(m) && m.name) {
          fields.add(m.name.getText(sf));
        }
      }
      if (fields.size >= 3) shapes.push({ name: node.name.text, fields });
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      // Match z.object({ ... })
      if (
        ts.isCallExpression(node.initializer) &&
        node.initializer.expression.getText(sf).endsWith("object") &&
        node.initializer.arguments[0] &&
        ts.isObjectLiteralExpression(node.initializer.arguments[0])
      ) {
        const fields = new Set<string>();
        for (const prop of node.initializer.arguments[0].properties) {
          if (ts.isPropertyAssignment(prop) && prop.name) {
            fields.add(prop.name.getText(sf));
          }
        }
        if (fields.size >= 3) shapes.push({ name: node.name.text, fields });
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return shapes;
}

function detectPartialContractCopies(
  filePath: string,
  domain: string,
  sf: ts.SourceFile,
  importedFiles: ReadonlySet<string>,
  getShapesForFile: (
    targetFile: string,
    knownSf?: ts.SourceFile,
  ) => ContractShape[],
): PartialContractCopyFinding[] {
  const findings: PartialContractCopyFinding[] = [];
  const candidateCopies: Array<{
    line: number;
    sourceExpr: string;
    copiedKeys: Set<string>;
  }> = [];

  const walk = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const hasSpread = node.properties.some((p) => ts.isSpreadAssignment(p));
      if (!hasSpread) {
        const keysBySource = new Map<string, Set<string>>();
        for (const prop of node.properties) {
          if (!ts.isPropertyAssignment(prop) || !prop.name) continue;
          const keyName = prop.name.getText(sf);
          let rhs: ts.Expression = prop.initializer;
          if (
            ts.isBinaryExpression(rhs) &&
            (rhs.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
              rhs.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
          ) {
            rhs = rhs.left;
          }
          if (ts.isPropertyAccessExpression(rhs) && rhs.name.text === keyName) {
            const base = rhs.expression.getText(sf);
            const set = keysBySource.get(base) ?? new Set<string>();
            set.add(keyName);
            keysBySource.set(base, set);
          }
        }
        for (const [sourceExpr, copiedKeys] of keysBySource.entries()) {
          if (copiedKeys.size >= 3) {
            const line =
              sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            candidateCopies.push({ line, sourceExpr, copiedKeys });
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(sf);
  if (candidateCopies.length === 0) return findings;

  const shapes: ContractShape[] = [...getShapesForFile(filePath, sf)];
  for (const impFile of importedFiles) {
    shapes.push(...getShapesForFile(impFile));
  }

  for (const copy of candidateCopies) {
    let bestMatch: { shape: ContractShape; dropped: string[] } | null = null;
    for (const shape of shapes) {
      let allCopiedInShape = true;
      for (const k of copy.copiedKeys) {
        if (!shape.fields.has(k)) {
          allCopiedInShape = false;
          break;
        }
      }
      if (!allCopiedInShape) continue;
      const dropped = [...shape.fields]
        .filter((f) => !copy.copiedKeys.has(f))
        .sort();
      if (dropped.length === 0) continue;
      if (!bestMatch || dropped.length < bestMatch.dropped.length) {
        bestMatch = { shape, dropped };
      }
    }
    if (bestMatch) {
      findings.push({
        file: filePath,
        domain,
        line: copy.line,
        target_type: bestMatch.shape.name,
        source_expr: copy.sourceExpr,
        dropped_fields: bestMatch.dropped,
        reason: `Manual object copy from '${copy.sourceExpr}' omits field(s) [${bestMatch.dropped.join(", ")}] defined on '${bestMatch.shape.name}'.`,
      });
    }
  }

  return findings;
}

/**
 * Opt-in heuristic risk signal extractor (not included in default architecture score).
 * Surfaces potential filesystem TOCTOU check-then-act patterns and partial object-copy field drops.
 */
export function analyzeRiskSignals(
  config: ValidatedSeptumConfig,
  projectRoot: string,
  scopedFiles: readonly NavigationFile[],
  evidence: ImportEvidence,
  cache: AuditFileCache,
): RiskSignalsSummary {
  const importedByFile = new Map<string, Set<string>>();
  for (const edge of evidence.relationships) {
    let set = importedByFile.get(edge.source.file);
    if (!set) {
      set = new Set<string>();
      importedByFile.set(edge.source.file, set);
    }
    for (const target of edge.resolution.targets) {
      for (const tf of target.files) {
        if (tf && tf !== edge.source.file) set.add(tf);
      }
    }
  }

  const skipArchetypes = new Set<string>(["test", "migration"]);
  const filesystemToctouRisks: FilesystemToctouRisk[] = [];
  const partialContractCopies: PartialContractCopyFinding[] = [];
  const shapesByFile = new Map<string, ContractShape[]>();

  const getShapesForFile = (
    targetFile: string,
    knownSf?: ts.SourceFile,
  ): ContractShape[] => {
    const cachedShapes = shapesByFile.get(targetFile);
    if (cachedShapes) return cachedShapes;

    let targetSf = knownSf;
    if (!targetSf) {
      const targetLang = getLanguageCapability(targetFile)?.id;
      if (targetLang !== "typescript" && targetLang !== "javascript") {
        shapesByFile.set(targetFile, []);
        return [];
      }
      const targetContent = cache.getContent(projectRoot, targetFile);
      if (!targetContent) {
        shapesByFile.set(targetFile, []);
        return [];
      }
      targetSf = cache.getTsSourceFile(targetFile, targetContent);
    }

    const extracted = collectContractShapes(targetSf);
    shapesByFile.set(targetFile, extracted);
    return extracted;
  };

  for (const file of scopedFiles) {
    if (skipArchetypes.has(file.archetype)) continue;
    if (config.domains[file.domain]?.role === "composition_root") continue;
    const langId = getLanguageCapability(file.path)?.id;
    if (langId !== "typescript" && langId !== "javascript") continue;

    const content = cache.getContent(projectRoot, file.path);
    if (!content) continue;

    const sf = cache.getTsSourceFile(file.path, content);
    filesystemToctouRisks.push(
      ...detectTsFilesystemToctou(file.path, file.domain, sf),
    );
    partialContractCopies.push(
      ...detectPartialContractCopies(
        file.path,
        file.domain,
        sf,
        importedByFile.get(file.path) ?? new Set<string>(),
        getShapesForFile,
      ),
    );
  }

  return {
    filesystem_toctou_risks: filesystemToctouRisks,
    partial_contract_copies: partialContractCopies,
  };
}
