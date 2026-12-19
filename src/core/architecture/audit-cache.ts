import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ts from "typescript";
import type Parser from "web-tree-sitter";
import {
  parseTreeSitterRetained,
  parseWithTreeSitter,
} from "../parser/wasm-loader.ts";

const COMMENT_OR_STRING_RE =
  /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;
const IDENTIFIER_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g;

export function extractIdentifierSet(content: string): Set<string> {
  const stripped = content.replace(COMMENT_OR_STRING_RE, " ");
  const ids = new Set<string>();
  IDENTIFIER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IDENTIFIER_RE.exec(stripped)) !== null) {
    ids.add(match[0]);
  }
  return ids;
}

/**
 * Per-audit shared cache for file contents, TypeScript SourceFiles, identifier sets, and retained Tree-sitter ASTs.
 * Call `dispose()` in a `finally` block when the audit run completes to free WASM tree memory.
 */
export class AuditFileCache {
  private readonly contents = new Map<string, string | null>();
  private readonly identifiers = new Map<string, Set<string> | null>();
  private readonly tsSources = new Map<string, ts.SourceFile>();
  private readonly trees = new Map<string, Parser.Tree | null>();

  getContent(projectRoot: string, relPath: string): string | null {
    const absPath = resolve(projectRoot, relPath);
    if (this.contents.has(absPath)) {
      return this.contents.get(absPath) ?? null;
    }
    if (!existsSync(absPath)) {
      this.contents.set(absPath, null);
      return null;
    }
    try {
      const content = readFileSync(absPath, "utf-8");
      this.contents.set(absPath, content);
      return content;
    } catch {
      this.contents.set(absPath, null);
      return null;
    }
  }

  getIdentifierSet(projectRoot: string, relPath: string): Set<string> | null {
    const absPath = resolve(projectRoot, relPath);
    if (this.identifiers.has(absPath)) {
      return this.identifiers.get(absPath) ?? null;
    }
    const content = this.getContent(projectRoot, relPath);
    if (content === null) {
      this.identifiers.set(absPath, null);
      return null;
    }
    const set = extractIdentifierSet(content);
    this.identifiers.set(absPath, set);
    return set;
  }

  getTsSourceFile(filePath: string, content: string): ts.SourceFile {
    const cached = this.tsSources.get(filePath);
    if (cached) return cached;
    const sf = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
    );
    this.tsSources.set(filePath, sf);
    return sf;
  }

  async withTreeSitterRoot<T>(
    langKey: string,
    filePath: string,
    content: string,
    visitor: (rootNode: Parser.SyntaxNode) => T,
  ): Promise<T | null> {
    const key = `${langKey}:${filePath}`;
    let tree: Parser.Tree | null;
    if (this.trees.has(key)) {
      tree = this.trees.get(key) ?? null;
    } else {
      tree = await parseTreeSitterRetained(langKey, content);
      this.trees.set(key, tree);
    }
    if (!tree) return null;
    try {
      return visitor(tree.rootNode);
    } catch (error) {
      console.warn(
        `[septum audit-cache] tree-sitter visitor failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  dispose(): void {
    for (const tree of this.trees.values()) {
      tree?.delete();
    }
    this.trees.clear();
    this.tsSources.clear();
    this.identifiers.clear();
    this.contents.clear();
  }
}

export function walkTree(
  node: Parser.SyntaxNode,
  onNode: (node: Parser.SyntaxNode) => void,
): void {
  onNode(node);
  for (const child of node.namedChildren) {
    walkTree(child, onNode);
  }
}

export async function parseTreeRoot(
  langKey: string,
  filePath: string,
  content: string,
  cache: AuditFileCache | undefined,
  visitor: (rootNode: Parser.SyntaxNode) => void,
): Promise<void> {
  if (cache) {
    await cache.withTreeSitterRoot(langKey, filePath, content, (root) => {
      visitor(root);
    });
    return;
  }
  await parseWithTreeSitter(langKey, content, (root) => {
    visitor(root);
  });
}
