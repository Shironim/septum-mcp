import { getLanguageCapability } from "../language-capabilities.ts";
import type Parser from "web-tree-sitter";
import type {
  ExtractedDependency,
  ExtractedSymbol,
  ParsedFileAST,
  SymbolKind,
  Visibility,
} from "../../../types/index.ts";
import {
  getNodeHeader,
  calculateAstControlFlowNesting,
  parseSourceWithTreeSitter,
} from "../wasm-loader.ts";
import type { CodeExtractor } from "./base.ts";
import { extractWithTypeScriptCompiler } from "./typescript-compiler-fallback.ts";
import { extractTypeScriptFallback } from "./typescript-fallback.ts";

const TS_CONTROL_FLOW_NODES = new Set([
  "if_statement",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "switch_statement",
  "try_statement",
  "catch_clause",
  "ternary_expression",
]);

const TS_FUNCTION_BOUNDARY_NODES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
]);

export class TypeScriptExtractor implements CodeExtractor {
  public canHandle(filePath: string): boolean {
    return getLanguageCapability(filePath)?.extractor === "typescript";
  }

  public async extract(
    filePath: string,
    content: string,
  ): Promise<ParsedFileAST> {
    const langKey = filePath;
    const treeSitterResult = await parseSourceWithTreeSitter(
      langKey,
      content,
      (rootNode) => this.extractFromAst(rootNode, content),
      () => this.extractFallback(content),
    );

    if (treeSitterResult && treeSitterResult.status !== "degraded") {
      return treeSitterResult;
    }

    const compilerAst = extractWithTypeScriptCompiler(filePath, content);
    if (compilerAst) {
      return compilerAst;
    }

    if (treeSitterResult) {
      return treeSitterResult;
    }

    return { ...this.extractFallback(content), status: "degraded" };
  }

  private extractFallback(content: string): ParsedFileAST {
    return extractTypeScriptFallback(content);
  }

  private extractFromAst(
    rootNode: Parser.SyntaxNode,
    content: string,
  ): ParsedFileAST {
    const symbols: ExtractedSymbol[] = [];
    const dependencies: ExtractedDependency[] = [];
    const lines = content.split("\n");

    const stripQuotes = (raw: string): string =>
      raw.replace(/^['"`]|['"`]$/g, "");

    const depNodeTypes = /\b(?:require|import)\s*\(/.test(content)
      ? ["import_statement", "export_statement", "call_expression"]
      : ["import_statement", "export_statement"];

    for (const node of rootNode.descendantsOfType(depNodeTypes)) {
      if (node.type === "import_statement") {
        const sourceNode =
          node.childForFieldName("source") ??
          node.namedChildren.find((c) => c.type === "string");
        if (sourceNode) {
          const target = stripQuotes(sourceNode.text.trim());
          if (target) {
            const importedSymbols = this.extractImportedSymbols(node);
            const isExternal =
              !target.startsWith(".") && !target.startsWith("/");
            dependencies.push({
              target,
              statement: (lines[node.startPosition.row] ?? node.text).trim(),
              line_number: node.startPosition.row + 1,
              is_external: isExternal,
              ...(importedSymbols.length > 0
                ? { imported_symbols: importedSymbols }
                : {}),
            });
          }
        }
        continue;
      }

      if (node.type === "export_statement") {
        const sourceNode =
          node.childForFieldName("source") ??
          node.namedChildren.find((c) => c.type === "string");
        if (sourceNode) {
          const target = stripQuotes(sourceNode.text.trim());
          if (target) {
            const importedSymbols = this.extractExportedSymbols(node);
            const isExternal =
              !target.startsWith(".") && !target.startsWith("/");
            dependencies.push({
              target,
              statement: (lines[node.startPosition.row] ?? node.text).trim(),
              line_number: node.startPosition.row + 1,
              is_external: isExternal,
              ...(importedSymbols.length > 0
                ? { imported_symbols: importedSymbols }
                : {}),
            });
          }
        }
        continue;
      }

      if (node.type === "call_expression") {
        const fnNode =
          node.childForFieldName("function") ?? node.namedChildren[0];
        const argsNode =
          node.childForFieldName("arguments") ??
          node.namedChildren.find((c) => c.type === "arguments");
        if (
          fnNode &&
          (fnNode.text === "require" || fnNode.type === "import") &&
          argsNode
        ) {
          const firstArg = argsNode.namedChildren[0];
          if (
            firstArg &&
            ((firstArg.type !== "string" &&
              firstArg.type !== "template_string") ||
              firstArg.text.includes("${"))
          ) {
            dependencies.push({
              target: `dynamic:${node.text}`,
              statement: node.text,
              line_number: node.startPosition.row + 1,
              is_external: false,
            });
          }
          if (
            firstArg &&
            (firstArg.type === "string" || firstArg.type === "template_string")
          ) {
            const target = stripQuotes(firstArg.text.trim());
            if (target && !target.includes("${")) {
              const importedSymbols = this.extractRequireImportedSymbols(node);
              const isExternal =
                !target.startsWith(".") && !target.startsWith("/");
              dependencies.push({
                target,
                statement: (lines[node.startPosition.row] ?? node.text).trim(),
                line_number: node.startPosition.row + 1,
                is_external: isExternal,
                ...(importedSymbols.length > 0
                  ? { imported_symbols: importedSymbols }
                  : {}),
              });
            }
          }
        }
      }
    }

    const processTopLevelNode = (
      stmtNode: Parser.SyntaxNode,
      isExported: boolean,
      outerStartRow?: number,
    ): void => {
      const startRow = outerStartRow ?? stmtNode.startPosition.row;
      const endRow = stmtNode.endPosition.row;
      const lineStart = startRow + 1;
      const lineEnd = Math.max(lineStart, endRow + 1);
      const lineCount = Math.max(1, lineEnd - lineStart + 1);

      if (stmtNode.type === "export_statement") {
        const decl =
          stmtNode.childForFieldName("declaration") ??
          stmtNode.namedChildren.find(
            (c) => c.type !== "decorator" && c.type !== "export_clause",
          );
        if (decl) {
          processTopLevelNode(decl, true, stmtNode.startPosition.row);
          return;
        }

        const sourceNode =
          stmtNode.childForFieldName("source") ??
          stmtNode.namedChildren.find((c) => c.type === "string");
        if (!sourceNode) {
          const exportClause = stmtNode.namedChildren.find(
            (c) => c.type === "export_clause",
          );
          if (exportClause) {
            for (const spec of exportClause.namedChildren) {
              if (spec.type !== "export_specifier") continue;
              const origName =
                spec.childForFieldName("name") ?? spec.namedChildren[0];
              const aliasName = spec.childForFieldName("alias");
              const exportedName = aliasName
                ? aliasName.text.trim()
                : origName
                  ? origName.text.trim()
                  : "";
              if (!exportedName) continue;
              if (aliasName && origName) {
                symbols.push({
                  name: exportedName,
                  kind: "constant",
                  signature: `export { ${origName.text.trim()} as ${exportedName} }`,
                  visibility: "public",
                  line_start: lineStart,
                  line_end: lineEnd,
                  line_count: lineCount,
                });
              }
            }
          }
        }
        return;
      }

      if (stmtNode.type === "internal_module") {
        const name = stmtNode.childForFieldName("name");
        const body = stmtNode.childForFieldName("body");
        if (name && body && name.type !== "string") {
          const firstSymbol = symbols.length;
          for (const child of body.namedChildren)
            processTopLevelNode(child, false);
          for (let i = firstSymbol; i < symbols.length; i++) {
            const sym = symbols[i];
            if (sym) {
              sym.name = `${name.text}::${sym.name}`;
            }
          }
        }
        return;
      }

      if (
        stmtNode.type === "class_declaration" ||
        stmtNode.type === "abstract_class_declaration" ||
        stmtNode.type === "interface_declaration"
      ) {
        const nameNode =
          stmtNode.childForFieldName("name") ??
          stmtNode.namedChildren.find(
            (c) => c.type === "type_identifier" || c.type === "identifier",
          );
        if (!nameNode) return;

        const className = nameNode.text;
        const kind: SymbolKind =
          stmtNode.type === "interface_declaration" ? "interface" : "class";
        symbols.push({
          name: className,
          kind,
          signature: getNodeHeader(stmtNode, content),
          visibility: isExported ? "public" : "private",
          line_start: lineStart,
          line_end: lineEnd,
          line_count: lineCount,
        });

        const bodyNode =
          stmtNode.childForFieldName("body") ??
          stmtNode.namedChildren.find(
            (c) =>
              c.type === "class_body" ||
              c.type === "interface_body" ||
              c.type === "object_type",
          );
        if (bodyNode) {
          this.extractClassOrInterfaceMembers(className, bodyNode, symbols);
        }
        return;
      }

      if (
        stmtNode.type === "type_alias_declaration" ||
        stmtNode.type === "enum_declaration"
      ) {
        const nameNode =
          stmtNode.childForFieldName("name") ??
          stmtNode.namedChildren.find(
            (c) => c.type === "type_identifier" || c.type === "identifier",
          );
        if (!nameNode) return;

        symbols.push({
          name: nameNode.text,
          kind: stmtNode.type === "enum_declaration" ? "enum" : "type",
          signature: getNodeHeader(stmtNode, content),
          visibility: isExported ? "public" : "private",
          line_start: lineStart,
          line_end: lineEnd,
          line_count: lineCount,
        });
        return;
      }

      if (
        stmtNode.type === "function_declaration" ||
        stmtNode.type === "generator_function_declaration"
      ) {
        const nameNode =
          stmtNode.childForFieldName("name") ??
          stmtNode.namedChildren.find((c) => c.type === "identifier");
        if (!nameNode) return;

        const fnName = nameNode.text;
        const paramsNode =
          stmtNode.childForFieldName("parameters") ??
          stmtNode.namedChildren.find((c) => c.type === "formal_parameters");
        const retNode = stmtNode.childForFieldName("return_type");
        const paramsText = paramsNode ? paramsNode.text : "()";
        const retText = retNode ? `: ${retNode.text.replace(/^:\s*/, "")}` : "";
        const nestingDepth = calculateAstControlFlowNesting(
          stmtNode,
          TS_CONTROL_FLOW_NODES,
          TS_FUNCTION_BOUNDARY_NODES,
        );

        symbols.push({
          name: fnName,
          kind: "function",
          signature: `${fnName}${paramsText}${retText}`,
          visibility: isExported ? "public" : "private",
          line_start: lineStart,
          line_end: lineEnd,
          line_count: lineCount,
          nesting_depth: nestingDepth,
        });
        return;
      }

      if (
        stmtNode.type === "lexical_declaration" ||
        stmtNode.type === "variable_declaration"
      ) {
        this.extractVariableDeclarations(
          stmtNode,
          isExported,
          outerStartRow,
          symbols,
        );
      }
    };

    for (const child of rootNode.namedChildren) {
      processTopLevelNode(child, false);
    }

    return { symbols, dependencies };
  }

  private extractVariableDeclarations(
    stmtNode: Parser.SyntaxNode,
    isExported: boolean,
    outerStartRow: number | undefined,
    symbols: ExtractedSymbol[],
  ): void {
    const declText = stmtNode.text.trimStart();
    const isConst =
      declText.startsWith("const ") || declText.startsWith("const\t");
    const declKeyword = isConst
      ? "const"
      : declText.startsWith("var ")
        ? "var"
        : "let";

    for (const child of stmtNode.namedChildren) {
      if (child.type !== "variable_declarator") continue;
      const nameNode =
        child.childForFieldName("name") ?? child.namedChildren[0];
      if (!nameNode) continue;

      const dStart = (outerStartRow ?? child.startPosition.row) + 1;
      const dEnd = Math.max(dStart, child.endPosition.row + 1);
      const dCount = Math.max(1, dEnd - dStart + 1);

      if (nameNode.type !== "identifier") {
        const patternVars = this.extractPatternIdentifiers(nameNode);
        for (const varName of patternVars) {
          symbols.push({
            name: varName,
            kind: isConst ? "constant" : "variable",
            signature: `${declKeyword} ${varName}`,
            visibility: isExported ? "public" : "private",
            line_start: dStart,
            line_end: dEnd,
            line_count: dCount,
          });
        }
        continue;
      }

      const varName = nameNode.text;
      const typeNode = child.childForFieldName("type");
      const valueNode = child.childForFieldName("value");
      const typeStr = typeNode ? `: ${typeNode.text.replace(/^:\s*/, "")}` : "";

      if (
        valueNode &&
        (valueNode.type === "arrow_function" ||
          valueNode.type === "function_expression" ||
          valueNode.type === "function")
      ) {
        const paramsNode =
          valueNode.childForFieldName("parameters") ??
          valueNode.namedChildren.find((c) => c.type === "formal_parameters");
        const retNode = valueNode.childForFieldName("return_type");
        const paramsText = paramsNode ? paramsNode.text : "()";
        const retText = retNode
          ? `: ${retNode.text.replace(/^:\s*/, "")}`
          : typeStr;
        const nestingDepth = calculateAstControlFlowNesting(
          valueNode,
          TS_CONTROL_FLOW_NODES,
          TS_FUNCTION_BOUNDARY_NODES,
        );

        symbols.push({
          name: varName,
          kind: "function",
          signature: `${varName}${paramsText}${retText}`,
          visibility: isExported ? "public" : "private",
          line_start: dStart,
          line_end: dEnd,
          line_count: dCount,
          nesting_depth: nestingDepth,
        });
      } else {
        symbols.push({
          name: varName,
          kind: isConst ? "constant" : "variable",
          signature: `${declKeyword} ${varName}${typeStr}`,
          visibility: isExported ? "public" : "private",
          line_start: dStart,
          line_end: dEnd,
          line_count: dCount,
        });
      }
    }
  }

  private extractClassOrInterfaceMembers(
    className: string,
    bodyNode: Parser.SyntaxNode,
    symbols: ExtractedSymbol[],
  ): void {
    for (const member of bodyNode.namedChildren) {
      const mStart = member.startPosition.row + 1;
      const mEnd = Math.max(mStart, member.endPosition.row + 1);
      const mCount = Math.max(1, mEnd - mStart + 1);

      if (
        member.type === "method_definition" ||
        member.type === "method_signature" ||
        member.type === "abstract_method_signature"
      ) {
        const nameNode =
          member.childForFieldName("name") ??
          member.namedChildren.find(
            (c) =>
              c.type === "property_identifier" ||
              c.type === "private_property_identifier" ||
              c.type === "identifier",
          );
        if (!nameNode) continue;

        const methodName = nameNode.text;
        const vis = this.extractVisibility(member, methodName);
        const paramsNode =
          member.childForFieldName("parameters") ??
          member.namedChildren.find((c) => c.type === "formal_parameters");

        if (methodName === "constructor" && paramsNode) {
          this.extractConstructorParameterProperties(
            className,
            paramsNode,
            symbols,
          );
        }

        const retNode = member.childForFieldName("return_type");
        const paramsText = paramsNode ? paramsNode.text : "()";
        const retText = retNode ? `: ${retNode.text.replace(/^:\s*/, "")}` : "";
        const nestingDepth = calculateAstControlFlowNesting(
          member,
          TS_CONTROL_FLOW_NODES,
          TS_FUNCTION_BOUNDARY_NODES,
        );

        symbols.push({
          name: `${className}::${methodName}`,
          kind: "method",
          signature: `${vis} ${methodName}${paramsText}${retText}`,
          visibility: vis,
          line_start: mStart,
          line_end: mEnd,
          line_count: mCount,
          nesting_depth: nestingDepth,
        });
        continue;
      }

      if (
        member.type === "public_field_definition" ||
        member.type === "field_definition" ||
        member.type === "property_signature"
      ) {
        const nameNode =
          member.childForFieldName("name") ??
          member.namedChildren.find(
            (c) =>
              c.type === "property_identifier" ||
              c.type === "private_property_identifier" ||
              c.type === "identifier",
          );
        if (!nameNode) continue;

        const propName = nameNode.text;
        const vis = this.extractVisibility(member, propName);
        const typeNode = member.childForFieldName("type");
        const typeStr = typeNode
          ? `: ${typeNode.text.replace(/^:\s*/, "")}`
          : "";

        symbols.push({
          name: `${className}::${propName}`,
          kind: "property",
          signature: `${vis} ${propName}${typeStr}`,
          visibility: vis,
          line_start: mStart,
          line_end: mEnd,
          line_count: mCount,
        });
      }
    }
  }

  private extractVisibility(
    memberNode: Parser.SyntaxNode,
    memberName: string,
  ): Visibility {
    if (memberName.startsWith("#")) return "private";
    for (const child of memberNode.children) {
      if (child.type === "accessibility_modifier") {
        const text = child.text.trim();
        if (text === "private" || text === "protected" || text === "public") {
          return text;
        }
      }
    }
    return "public";
  }

  private extractImportedSymbols(importNode: Parser.SyntaxNode): string[] {
    const names = new Set<string>();
    const walkClause = (node: Parser.SyntaxNode): void => {
      if (node.type === "import_specifier") {
        const origName =
          node.childForFieldName("name") ?? node.namedChildren[0];
        const aliasName = node.childForFieldName("alias");
        if (origName && origName.text) names.add(origName.text.trim());
        if (aliasName && aliasName.text) names.add(aliasName.text.trim());
        return;
      }
      if (node.type === "namespace_import") {
        const idNode = node.namedChildren.find((c) => c.type === "identifier");
        if (idNode?.text) names.add(idNode.text.trim());
        return;
      }
      if (node.type === "import_clause") {
        for (const child of node.namedChildren) {
          if (child.type === "identifier") {
            names.add(child.text.trim());
          } else {
            walkClause(child);
          }
        }
        return;
      }
      for (const child of node.namedChildren) {
        if (child.type !== "string") {
          walkClause(child);
        }
      }
    };
    walkClause(importNode);
    return Array.from(names);
  }

  private extractRequireImportedSymbols(callNode: Parser.SyntaxNode): string[] {
    const names = new Set<string>();
    const parent = callNode.parent;
    if (parent && parent.type === "variable_declarator") {
      const nameNode =
        parent.childForFieldName("name") ?? parent.namedChildren[0];
      if (nameNode) {
        if (nameNode.type === "identifier") {
          names.add(nameNode.text.trim());
        } else if (nameNode.type === "object_pattern") {
          for (const prop of nameNode.namedChildren) {
            if (
              prop.type === "shorthand_property_identifier_pattern" ||
              prop.type === "identifier"
            ) {
              names.add(prop.text.trim());
            } else if (prop.type === "pair_pattern") {
              const key =
                prop.childForFieldName("key") ?? prop.namedChildren[0];
              const val =
                prop.childForFieldName("value") ?? prop.namedChildren[1];
              if (key?.text) names.add(key.text.trim());
              if (val?.text) names.add(val.text.trim());
            }
          }
        }
      }
    }
    return Array.from(names);
  }

  private extractExportedSymbols(exportNode: Parser.SyntaxNode): string[] {
    const names = new Set<string>();
    const walk = (node: Parser.SyntaxNode): void => {
      if (node.type === "export_specifier") {
        const origName =
          node.childForFieldName("name") ?? node.namedChildren[0];
        const aliasName = node.childForFieldName("alias");
        if (origName?.text) names.add(origName.text.trim());
        if (aliasName?.text) names.add(aliasName.text.trim());
        return;
      }
      if (node.type === "namespace_export") {
        const idNode = node.namedChildren.find((c) => c.type === "identifier");
        if (idNode?.text) names.add(idNode.text.trim());
        return;
      }
      for (const child of node.namedChildren) {
        if (child.type !== "string") {
          walk(child);
        }
      }
    };
    walk(exportNode);
    return Array.from(names);
  }

  private extractConstructorParameterProperties(
    className: string,
    paramsNode: Parser.SyntaxNode,
    symbols: ExtractedSymbol[],
  ): void {
    for (const param of paramsNode.namedChildren) {
      if (
        param.type !== "required_parameter" &&
        param.type !== "optional_parameter"
      )
        continue;

      const hasAccessibility = param.namedChildren.some(
        (c) => c.type === "accessibility_modifier",
      );
      const hasReadonly = param.namedChildren.some(
        (c) => c.type === "readonly",
      );
      if (!hasAccessibility && !hasReadonly) continue;

      const nameNode =
        param.childForFieldName("pattern") ??
        param.childForFieldName("name") ??
        param.namedChildren.find((c) => c.type === "identifier");
      if (!nameNode) continue;

      const propName = nameNode.text.trim();
      const vis = this.extractVisibility(param, propName);
      const typeNode = param.childForFieldName("type");
      const typeStr = typeNode ? `: ${typeNode.text.replace(/^:\s*/, "")}` : "";
      const pStart = param.startPosition.row + 1;
      const pEnd = Math.max(pStart, param.endPosition.row + 1);

      symbols.push({
        name: `${className}::${propName}`,
        kind: "property",
        signature: `${vis} ${propName}${typeStr}`,
        visibility: vis,
        line_start: pStart,
        line_end: pEnd,
        line_count: Math.max(1, pEnd - pStart + 1),
      });
    }
  }

  private extractPatternIdentifiers(node: Parser.SyntaxNode): string[] {
    const results: string[] = [];
    const walk = (n: Parser.SyntaxNode): void => {
      if (
        n.type === "identifier" ||
        n.type === "shorthand_property_identifier_pattern"
      ) {
        results.push(n.text.trim());
        return;
      }
      if (n.type === "pair_pattern") {
        const val = n.childForFieldName("value") ?? n.namedChildren[1];
        if (val) walk(val);
        return;
      }
      if (
        n.type === "assignment_pattern" ||
        n.type === "object_assignment_pattern"
      ) {
        const left = n.childForFieldName("left") ?? n.namedChildren[0];
        if (left) walk(left);
        return;
      }
      if (n.type === "rest_pattern") {
        const arg = n.namedChildren[0];
        if (arg) walk(arg);
        return;
      }
      if (n.type === "object_pattern" || n.type === "array_pattern") {
        for (const child of n.namedChildren) {
          walk(child);
        }
      }
    };
    walk(node);
    return results;
  }
}
