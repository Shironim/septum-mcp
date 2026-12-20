import * as ts from "typescript";
import type Parser from "web-tree-sitter";
import { COMMON_IGNORED_TYPES, type RawBinding } from "./dip-types.ts";
import { parseTreeRoot, walkTree, type AuditFileCache } from "./audit-cache.ts";

export { walkTree };

export async function collectTreeSitterBindings(
  language: string,
  filePath: string,
  content: string,
  cache: AuditFileCache | undefined,
  visit: (rootNode: Parser.SyntaxNode, bindings: RawBinding[]) => void,
): Promise<RawBinding[]> {
  const bindings: RawBinding[] = [];
  await parseTreeRoot(language, filePath, content, cache, (rootNode) => {
    visit(rootNode, bindings);
  });
  return bindings;
}

export function unwrapSimpleTypeText(
  raw: string,
  wrappers?: Set<string>,
): { targetType: string; rawType: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const genericMatch = /^([A-Za-z_][A-Za-z0-9_.:]*)\s*[<[](.+)[>\]]$/.exec(
    trimmed,
  );
  if (genericMatch?.[1] && genericMatch[2]) {
    const outer = genericMatch[1].split(/[.:\\]/).pop() ?? genericMatch[1];
    if (!wrappers || wrappers.has(outer)) {
      const innerFirst = genericMatch[2].split(",")[0]?.trim() ?? "";
      const unwrapped = unwrapSimpleTypeText(innerFirst, wrappers);
      if (unwrapped)
        return { targetType: unwrapped.targetType, rawType: trimmed };
    }
  }
  const cleaned = trimmed
    .replace(/^(?:dyn\s+|&\s*(?:mut\s+)?|\?)/, "")
    .replace(/[?*[\]]+$/, "")
    .trim();
  const baseName =
    cleaned
      .split(/(?:::|\.|\\)/)
      .pop()
      ?.trim() ?? "";
  if (
    !baseName ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(baseName) ||
    COMMON_IGNORED_TYPES.has(baseName)
  ) {
    return null;
  }
  return { targetType: baseName, rawType: trimmed };
}

export function extractTsBindings(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): RawBinding[] {
  const sf = cache
    ? cache.getTsSourceFile(filePath, content)
    : ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const bindings: RawBinding[] = [];

  const unwrapTypeName = (
    typeNode: ts.TypeNode | undefined,
  ): { name: string; raw: string } | null => {
    if (!typeNode) return null;
    if (ts.isTypeReferenceNode(typeNode)) {
      const raw = typeNode.typeName.getText(sf);
      const name = ts.isQualifiedName(typeNode.typeName)
        ? typeNode.typeName.right.text
        : typeNode.typeName.text;
      if (COMMON_IGNORED_TYPES.has(name)) return null;
      return { name, raw };
    }
    if (ts.isUnionTypeNode(typeNode)) {
      for (const member of typeNode.types) {
        if (
          member.kind === ts.SyntaxKind.UndefinedKeyword ||
          member.kind === ts.SyntaxKind.NullKeyword
        )
          continue;
        const inner = unwrapTypeName(member);
        if (inner) return inner;
      }
    }
    return null;
  };

  const getJsDocTypeNode = (
    node: ts.Node,
    paramName?: string,
  ): ts.TypeNode | undefined => {
    if (!paramName) {
      return ts.getJSDocType(node);
    }
    const tags = ts.getJSDocTags(node);
    for (const tag of tags) {
      if (
        ts.isJSDocParameterTag(tag) &&
        tag.name.getText(sf) === paramName &&
        tag.typeExpression?.type
      ) {
        return tag.typeExpression.type;
      }
    }
    return undefined;
  };

  const visit = (node: ts.Node) => {
    if (ts.isClassDeclaration(node)) {
      const owner = node.name?.text ?? "AnonymousClass";
      for (const member of node.members) {
        if (ts.isConstructorDeclaration(member)) {
          for (const param of member.parameters) {
            const memberName = param.name.getText(sf);
            const resolved = unwrapTypeName(
              param.type ?? getJsDocTypeNode(member, memberName),
            );
            if (!resolved) continue;
            const line =
              sf.getLineAndCharacterOfPosition(param.getStart(sf)).line + 1;
            bindings.push({
              owner,
              member: memberName,
              targetType: resolved.name,
              rawType: resolved.raw,
              isPointer: false,
              line,
            });
          }
        } else if (ts.isPropertyDeclaration(member)) {
          let resolved = unwrapTypeName(
            member.type ?? getJsDocTypeNode(member),
          );
          if (!resolved) {
            const ranges = ts.getLeadingCommentRanges(
              content,
              member.getFullStart(),
            );
            for (const range of ranges ?? []) {
              const comment = content.slice(range.pos, range.end);
              if (!comment.startsWith("/**")) continue;
              const match = /@type\s*\{\s*([^}\s]+)\s*\}/.exec(comment);
              const raw = match?.[1]?.trim();
              if (!raw) continue;
              const unwrapped = unwrapSimpleTypeText(raw);
              if (unwrapped) {
                resolved = {
                  name: unwrapped.targetType,
                  raw: unwrapped.rawType,
                };
                break;
              }
            }
          }
          if (!resolved) continue;
          const line =
            sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
          bindings.push({
            owner,
            member: member.name.getText(sf),
            targetType: resolved.name,
            rawType: resolved.raw,
            isPointer: false,
            line,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return bindings;
}

function unwrapGoType(
  typeNode: Parser.SyntaxNode | null | undefined,
): { targetType: string; rawType: string; isPointer: boolean } | null {
  if (!typeNode) return null;
  let current: Parser.SyntaxNode = typeNode;
  let isPointer = false;
  while (
    current.type === "pointer_type" ||
    current.type === "slice_type" ||
    current.type === "parenthesized_type"
  ) {
    if (current.type === "pointer_type") isPointer = true;
    const inner = current.namedChildren[0];
    if (!inner) break;
    current = inner;
  }
  if (current.type === "type_identifier") {
    const text = current.text.trim();
    if (!text || COMMON_IGNORED_TYPES.has(text)) return null;
    return { targetType: text, rawType: typeNode.text.trim(), isPointer };
  }
  if (current.type === "qualified_type") {
    const nameNode = current.childForFieldName("name");
    const targetType = nameNode?.text.trim() ?? current.text.trim();
    if (!targetType || COMMON_IGNORED_TYPES.has(targetType)) return null;
    return { targetType, rawType: typeNode.text.trim(), isPointer };
  }
  return null;
}

export async function extractGoBindings(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<RawBinding[]> {
  return collectTreeSitterBindings(
    "go",
    filePath,
    content,
    cache,
    (rootNode, bindings) => {
      walkTree(rootNode, (node) => {
        if (node.type === "type_declaration") {
          for (const child of node.namedChildren) {
            if (child.type !== "type_spec") continue;
            const owner = child.childForFieldName("name")?.text.trim();
            const specType = child.childForFieldName("type");
            if (!owner || specType?.type !== "struct_type") continue;
            const fieldList = specType.namedChildren.find(
              (c) => c.type === "field_declaration_list",
            );
            if (!fieldList) continue;
            for (const field of fieldList.namedChildren) {
              if (field.type !== "field_declaration") continue;
              const fieldType = unwrapGoType(field.childForFieldName("type"));
              if (!fieldType) continue;
              const nameNode = field.childForFieldName("name");
              const member = nameNode?.text.trim() ?? fieldType.targetType;
              bindings.push({
                owner,
                member,
                targetType: fieldType.targetType,
                rawType: fieldType.rawType,
                isPointer: fieldType.isPointer,
                line: field.startPosition.row + 1,
              });
            }
          }
        } else if (node.type === "function_declaration") {
          const fnName = node.childForFieldName("name")?.text.trim() ?? "";
          if (!fnName.startsWith("New")) return;
          const params = node.childForFieldName("parameters");
          if (!params) return;
          for (const param of params.namedChildren) {
            if (param.type !== "parameter_declaration") continue;
            const paramType = unwrapGoType(param.childForFieldName("type"));
            if (!paramType) continue;
            const nameNode = param.childForFieldName("name");
            const member = nameNode?.text.trim() ?? paramType.targetType;
            bindings.push({
              owner: fnName,
              member,
              targetType: paramType.targetType,
              rawType: paramType.rawType,
              isPointer: paramType.isPointer,
              line: param.startPosition.row + 1,
            });
          }
        }
      });
    },
  );
}
