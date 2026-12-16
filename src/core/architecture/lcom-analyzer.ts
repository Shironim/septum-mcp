import * as ts from "typescript";
import type Parser from "web-tree-sitter";
import { getLanguageCapability } from "../parser/language-registry.ts";
import { parseTreeRoot, type AuditFileCache } from "./audit-cache.ts";

export interface LcomFinding {
  file: string;
  domain: string;
  class_name: string;
  line: number;
  method_count: number;
  lcom_components: number;
  clusters: string[][];
}

interface MethodFieldAccess {
  method: string;
  fields: Set<string>;
}

interface ClassMethodsSpec {
  className: string;
  line: number;
  methods: MethodFieldAccess[];
}

function computeLcomComponents(
  methods: MethodFieldAccess[],
  minStatefulMethods = 4,
): string[][] {
  // Only consider methods that access at least one instance field
  const statefulMethods = methods.filter((m) => m.fields.size > 0);
  if (statefulMethods.length < minStatefulMethods) return [];

  const n = statefulMethods.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = statefulMethods[i]!.fields;
      const b = statefulMethods[j]!.fields;
      let sharesField = false;
      for (const f of a) {
        if (b.has(f)) {
          sharesField = true;
          break;
        }
      }
      if (sharesField) {
        adj[i]!.push(j);
        adj[j]!.push(i);
      }
    }
  }

  const visited = new Set<number>();
  const components: string[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited.has(i)) continue;
    const comp: string[] = [];
    const queue = [i];
    visited.add(i);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(statefulMethods[cur]!.method);
      for (const nxt of adj[cur]!) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    components.push(comp);
  }

  return components.length >= 2 ? components : [];
}

function walkTree(
  node: Parser.SyntaxNode,
  onNode: (node: Parser.SyntaxNode) => void,
): void {
  onNode(node);
  for (const child of node.namedChildren) {
    walkTree(child, onNode);
  }
}

function extractTsClasses(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): ClassMethodsSpec[] {
  const sf = cache
    ? cache.getTsSourceFile(filePath, content)
    : ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const classes: ClassMethodsSpec[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node)) {
      const className = node.name?.text ?? "AnonymousClass";
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const methods: MethodFieldAccess[] = [];

      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.body) continue;
        const methodName = member.name.getText(sf);
        const fields = new Set<string>();
        const walkBody = (inner: ts.Node) => {
          if (
            ts.isPropertyAccessExpression(inner) &&
            inner.expression.kind === ts.SyntaxKind.ThisKeyword
          ) {
            fields.add(inner.name.text);
          }
          ts.forEachChild(inner, walkBody);
        };
        walkBody(member.body);
        methods.push({ method: methodName, fields });
      }
      classes.push({ className, line, methods });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return classes;
}

async function extractPythonClasses(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<ClassMethodsSpec[]> {
  const classes: ClassMethodsSpec[] = [];
  await parseTreeRoot("python", filePath, content, cache, (root) => {
    walkTree(root, (node) => {
      if (node.type !== "class_definition") return;
      const className = node.childForFieldName("name")?.text.trim() ?? "";
      const body = node.childForFieldName("body");
      if (!className || !body) return;
      const methods: MethodFieldAccess[] = [];
      for (const stmt of body.namedChildren) {
        if (stmt.type !== "function_definition") continue;
        const methodName = stmt.childForFieldName("name")?.text.trim() ?? "";
        if (!methodName || methodName === "__init__") continue;
        const fields = new Set<string>();
        walkTree(stmt, (inner) => {
          if (inner.type === "attribute") {
            const obj = inner.childForFieldName("object")?.text.trim();
            const attr = inner.childForFieldName("attribute")?.text.trim();
            if (obj === "self" && attr) fields.add(attr);
          }
        });
        methods.push({ method: methodName, fields });
      }
      classes.push({ className, line: node.startPosition.row + 1, methods });
    });
  });
  return classes;
}

async function extractGoClasses(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<ClassMethodsSpec[]> {
  const byReceiver = new Map<
    string,
    { line: number; methods: MethodFieldAccess[] }
  >();
  await parseTreeRoot("go", filePath, content, cache, (root) => {
    walkTree(root, (node) => {
      if (node.type !== "method_declaration") return;
      const receiver = node.childForFieldName("receiver");
      const methodName = node.childForFieldName("name")?.text.trim() ?? "";
      const body = node.childForFieldName("body");
      if (!receiver || !methodName || !body) return;
      const param = receiver.namedChildren.find(
        (c) => c.type === "parameter_declaration",
      );
      const recvVar = param?.childForFieldName("name")?.text.trim();
      const recvType = param
        ?.childForFieldName("type")
        ?.text.replace(/^\*/, "")
        .trim();
      if (!recvVar || !recvType) return;

      const fields = new Set<string>();
      walkTree(body, (inner) => {
        if (inner.type === "selector_expression") {
          const operand = inner.childForFieldName("operand")?.text.trim();
          const field = inner.childForFieldName("field")?.text.trim();
          if (operand === recvVar && field) fields.add(field);
        }
      });
      const entry = byReceiver.get(recvType) ?? {
        line: node.startPosition.row + 1,
        methods: [],
      };
      entry.methods.push({ method: methodName, fields });
      byReceiver.set(recvType, entry);
    });
  });
  return [...byReceiver.entries()].map(([className, data]) => ({
    className,
    line: data.line,
    methods: data.methods,
  }));
}

async function extractBraceClassMethods(
  language: string,
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<ClassMethodsSpec[]> {
  const classes: ClassMethodsSpec[] = [];
  await parseTreeRoot(language, filePath, content, cache, (root) => {
    walkTree(root, (node) => {
      if (node.type !== "class_declaration") return;
      const className = node.childForFieldName("name")?.text.trim() ?? "";
      const body = node.childForFieldName("body");
      if (!className || !body) return;
      const methods: MethodFieldAccess[] = [];
      for (const member of body.namedChildren) {
        if (member.type !== "method_declaration") continue;
        const methodName = member.childForFieldName("name")?.text.trim() ?? "";
        if (!methodName || methodName === "__construct") continue;
        const fields = new Set<string>();
        walkTree(member, (inner) => {
          if (
            inner.type === "field_access" ||
            inner.type === "member_access_expression"
          ) {
            const text = inner.text.trim();
            if (text.startsWith("this.") || text.startsWith("$this->")) {
              const field = text
                .replace(/^(?:this\.|\$this->)/, "")
                .split(/[.(]/)[0]
                ?.trim();
              if (field) fields.add(field);
            }
          }
        });
        methods.push({ method: methodName, fields });
      }
      classes.push({ className, line: node.startPosition.row + 1, methods });
    });
  });
  return classes;
}

/**
 * Analyze Lack of Cohesion of Methods (LCOM4) for classes/structs in a file.
 * Flags classes with >= 4 stateful methods that split into >= 2 disjoint field-access clusters.
 */
export async function analyzeFileLcom(
  filePath: string,
  domain: string,
  content: string,
  minStatefulMethods = 4,
  cache?: AuditFileCache,
): Promise<LcomFinding[]> {
  const langId = getLanguageCapability(filePath)?.id;
  if (!langId) return [];

  let classes: ClassMethodsSpec[] = [];
  if (langId === "typescript" || langId === "javascript") {
    classes = extractTsClasses(filePath, content, cache);
  } else if (langId === "python") {
    classes = await extractPythonClasses(filePath, content, cache);
  } else if (langId === "go") {
    classes = await extractGoClasses(filePath, content, cache);
  } else if (langId === "java" || langId === "csharp" || langId === "php") {
    classes = await extractBraceClassMethods(langId, filePath, content, cache);
  }

  const findings: LcomFinding[] = [];
  for (const cls of classes) {
    const clusters = computeLcomComponents(cls.methods, minStatefulMethods);
    if (clusters.length >= 2) {
      findings.push({
        file: filePath,
        domain,
        class_name: cls.className,
        line: cls.line,
        method_count: cls.methods.length,
        lcom_components: clusters.length,
        clusters,
      });
    }
  }
  return findings;
}
