import type { RawBinding } from "./dip-types.ts";
import type { AuditFileCache } from "./audit-cache.ts";
import {
  collectTreeSitterBindings,
  extractGoBindings,
  extractTsBindings,
  unwrapSimpleTypeText,
  walkTree,
} from "./dip-extractors-core.ts";

const RUST_WRAPPER_TYPES = new Set([
  "Box",
  "Arc",
  "Rc",
  "Option",
  "Vec",
  "Mutex",
  "RwLock",
  "RefCell",
]);
const PYTHON_WRAPPER_TYPES = new Set([
  "Optional",
  "Annotated",
  "ClassVar",
  "Final",
  "Sequence",
  "Iterable",
]);

function extractPythonBindings(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<RawBinding[]> {
  return collectTreeSitterBindings(
    "python",
    filePath,
    content,
    cache,
    (rootNode, bindings) => {
      walkTree(rootNode, (node) => {
        if (node.type !== "class_definition") return;
        const owner = node.childForFieldName("name")?.text.trim() ?? "";
        const body = node.childForFieldName("body");
        if (!owner || !body) return;
        for (const stmt of body.namedChildren) {
          if (stmt.type === "expression_statement") {
            const assign = stmt.namedChildren.find(
              (c) => c.type === "assignment",
            );
            const member = assign?.childForFieldName("left")?.text.trim();
            const typeNode = assign?.childForFieldName("type");
            const resolved = typeNode
              ? unwrapSimpleTypeText(typeNode.text, PYTHON_WRAPPER_TYPES)
              : null;
            if (member && resolved) {
              bindings.push({
                owner,
                member,
                targetType: resolved.targetType,
                rawType: resolved.rawType,
                isPointer: false,
                line: stmt.startPosition.row + 1,
              });
            }
          } else if (
            stmt.type === "function_definition" &&
            stmt.childForFieldName("name")?.text.trim() === "__init__"
          ) {
            const params = stmt.childForFieldName("parameters");
            if (!params) continue;
            for (const param of params.namedChildren) {
              if (
                param.type !== "typed_parameter" &&
                param.type !== "typed_default_parameter"
              )
                continue;
              const member = param.namedChildren
                .find((c) => c.type === "identifier")
                ?.text.trim();
              const typeNode = param.childForFieldName("type");
              const resolved = typeNode
                ? unwrapSimpleTypeText(typeNode.text, PYTHON_WRAPPER_TYPES)
                : null;
              if (!member || member === "self" || member === "cls" || !resolved)
                continue;
              bindings.push({
                owner,
                member,
                targetType: resolved.targetType,
                rawType: resolved.rawType,
                isPointer: false,
                line: param.startPosition.row + 1,
              });
            }
          }
        }
      });
    },
  );
}

function extractRustBindings(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<RawBinding[]> {
  return collectTreeSitterBindings(
    "rust",
    filePath,
    content,
    cache,
    (rootNode, bindings) => {
      walkTree(rootNode, (node) => {
        if (node.type === "struct_item") {
          const owner = node.childForFieldName("name")?.text.trim() ?? "";
          const body = node.childForFieldName("body");
          if (!owner || !body) return;
          for (const field of body.namedChildren) {
            if (field.type !== "field_declaration") continue;
            const member = field.childForFieldName("name")?.text.trim() ?? "";
            const typeNode = field.childForFieldName("type");
            const resolved = typeNode
              ? unwrapSimpleTypeText(typeNode.text, RUST_WRAPPER_TYPES)
              : null;
            if (!member || !resolved) continue;
            bindings.push({
              owner,
              member,
              targetType: resolved.targetType,
              rawType: resolved.rawType,
              isPointer: false,
              line: field.startPosition.row + 1,
            });
          }
        } else if (node.type === "impl_item") {
          const implType = node.childForFieldName("type");
          const owner = implType
            ? (unwrapSimpleTypeText(implType.text)?.targetType ?? "")
            : "";
          const body = node.childForFieldName("body");
          if (!owner || !body) return;
          for (const fnNode of body.namedChildren) {
            if (fnNode.type !== "function_item") continue;
            const fnName = fnNode.childForFieldName("name")?.text.trim() ?? "";
            if (
              fnName !== "new" &&
              !fnName.startsWith("new_") &&
              !fnName.startsWith("with_")
            )
              continue;
            const params = fnNode.childForFieldName("parameters");
            if (!params) continue;
            for (const param of params.namedChildren) {
              if (param.type !== "parameter") continue;
              const member =
                param.childForFieldName("pattern")?.text.trim() ?? "";
              const typeNode = param.childForFieldName("type");
              const resolved = typeNode
                ? unwrapSimpleTypeText(typeNode.text, RUST_WRAPPER_TYPES)
                : null;
              if (!member || !resolved) continue;
              bindings.push({
                owner,
                member,
                targetType: resolved.targetType,
                rawType: resolved.rawType,
                isPointer: false,
                line: param.startPosition.row + 1,
              });
            }
          }
        }
      });
    },
  );
}

function extractJavaBindings(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<RawBinding[]> {
  return collectTreeSitterBindings(
    "java",
    filePath,
    content,
    cache,
    (rootNode, bindings) => {
      walkTree(rootNode, (node) => {
        if (node.type !== "class_declaration") return;
        const owner = node.childForFieldName("name")?.text.trim() ?? "";
        const body = node.childForFieldName("body");
        if (!owner || !body) return;
        for (const memberNode of body.namedChildren) {
          if (memberNode.type === "field_declaration") {
            const typeNode = memberNode.childForFieldName("type");
            const declarator = memberNode.namedChildren.find(
              (c) => c.type === "variable_declarator",
            );
            const member =
              declarator?.childForFieldName("name")?.text.trim() ?? "";
            const resolved = typeNode
              ? unwrapSimpleTypeText(typeNode.text)
              : null;
            if (member && resolved) {
              bindings.push({
                owner,
                member,
                targetType: resolved.targetType,
                rawType: resolved.rawType,
                isPointer: false,
                line: memberNode.startPosition.row + 1,
              });
            }
          } else if (memberNode.type === "constructor_declaration") {
            const params = memberNode.childForFieldName("parameters");
            if (!params) continue;
            for (const param of params.namedChildren) {
              if (param.type !== "formal_parameter") continue;
              const typeNode = param.childForFieldName("type");
              const member = param.childForFieldName("name")?.text.trim() ?? "";
              const resolved = typeNode
                ? unwrapSimpleTypeText(typeNode.text)
                : null;
              if (member && resolved) {
                bindings.push({
                  owner,
                  member,
                  targetType: resolved.targetType,
                  rawType: resolved.rawType,
                  isPointer: false,
                  line: param.startPosition.row + 1,
                });
              }
            }
          }
        }
      });
    },
  );
}

function extractCSharpBindings(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<RawBinding[]> {
  return collectTreeSitterBindings(
    "csharp",
    filePath,
    content,
    cache,
    (rootNode, bindings) => {
      walkTree(rootNode, (node) => {
        if (node.type !== "class_declaration") return;
        const owner = node.childForFieldName("name")?.text.trim() ?? "";
        const body = node.childForFieldName("body");
        if (!owner || !body) return;
        for (const memberNode of body.namedChildren) {
          if (memberNode.type === "field_declaration") {
            const decl = memberNode.namedChildren.find(
              (c) => c.type === "variable_declaration",
            );
            const typeNode = decl?.childForFieldName("type");
            const declarator = decl?.namedChildren.find(
              (c) => c.type === "variable_declarator",
            );
            const member =
              declarator?.childForFieldName("name")?.text.trim() ??
              declarator?.namedChildren
                .find((c) => c.type === "identifier")
                ?.text.trim() ??
              "";
            const resolved = typeNode
              ? unwrapSimpleTypeText(typeNode.text)
              : null;
            if (member && resolved) {
              bindings.push({
                owner,
                member,
                targetType: resolved.targetType,
                rawType: resolved.rawType,
                isPointer: false,
                line: memberNode.startPosition.row + 1,
              });
            }
          } else if (memberNode.type === "property_declaration") {
            const typeNode = memberNode.childForFieldName("type");
            const member =
              memberNode.childForFieldName("name")?.text.trim() ?? "";
            const resolved = typeNode
              ? unwrapSimpleTypeText(typeNode.text)
              : null;
            if (member && resolved) {
              bindings.push({
                owner,
                member,
                targetType: resolved.targetType,
                rawType: resolved.rawType,
                isPointer: false,
                line: memberNode.startPosition.row + 1,
              });
            }
          } else if (memberNode.type === "constructor_declaration") {
            const params = memberNode.childForFieldName("parameters");
            if (!params) continue;
            for (const param of params.namedChildren) {
              if (param.type !== "parameter") continue;
              const typeNode = param.childForFieldName("type");
              const member = param.childForFieldName("name")?.text.trim() ?? "";
              const resolved = typeNode
                ? unwrapSimpleTypeText(typeNode.text)
                : null;
              if (member && resolved) {
                bindings.push({
                  owner,
                  member,
                  targetType: resolved.targetType,
                  rawType: resolved.rawType,
                  isPointer: false,
                  line: param.startPosition.row + 1,
                });
              }
            }
          }
        }
      });
    },
  );
}

function extractPhpBindings(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<RawBinding[]> {
  return collectTreeSitterBindings(
    "php",
    filePath,
    content,
    cache,
    (rootNode, bindings) => {
      walkTree(rootNode, (node) => {
        if (node.type !== "class_declaration") return;
        const owner = node.childForFieldName("name")?.text.trim() ?? "";
        const body = node.childForFieldName("body");
        if (!owner || !body) return;
        for (const memberNode of body.namedChildren) {
          if (memberNode.type === "property_declaration") {
            const typeNode = memberNode.childForFieldName("type");
            const propEl = memberNode.namedChildren.find(
              (c) => c.type === "property_element",
            );
            const member =
              propEl?.namedChildren
                .find((c) => c.type === "variable_name")
                ?.text.replace(/^\$/, "")
                .trim() ?? "";
            const resolved = typeNode
              ? unwrapSimpleTypeText(typeNode.text)
              : null;
            if (member && resolved) {
              bindings.push({
                owner,
                member,
                targetType: resolved.targetType,
                rawType: resolved.rawType,
                isPointer: false,
                line: memberNode.startPosition.row + 1,
              });
            }
          } else if (
            memberNode.type === "method_declaration" &&
            memberNode.childForFieldName("name")?.text.trim().toLowerCase() ===
              "__construct"
          ) {
            const params = memberNode.childForFieldName("parameters");
            if (!params) continue;
            for (const param of params.namedChildren) {
              if (
                param.type !== "simple_parameter" &&
                param.type !== "property_promotion_parameter"
              )
                continue;
              const typeNode = param.childForFieldName("type");
              const member =
                param
                  .childForFieldName("name")
                  ?.text.replace(/^\$/, "")
                  .trim() ?? "";
              const resolved = typeNode
                ? unwrapSimpleTypeText(typeNode.text)
                : null;
              if (member && resolved) {
                bindings.push({
                  owner,
                  member,
                  targetType: resolved.targetType,
                  rawType: resolved.rawType,
                  isPointer: false,
                  line: param.startPosition.row + 1,
                });
              }
            }
          }
        }
      });
    },
  );
}

export const DIP_EXTRACTORS: Record<
  string,
  (
    filePath: string,
    content: string,
    cache?: AuditFileCache,
  ) => Promise<RawBinding[]> | RawBinding[]
> = {
  typescript: extractTsBindings,
  go: extractGoBindings,
  python: extractPythonBindings,
  rust: extractRustBindings,
  java: extractJavaBindings,
  csharp: extractCSharpBindings,
  php: extractPhpBindings,
};
