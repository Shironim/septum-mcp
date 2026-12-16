/**
 * Utility to find the end line (1-based index) of a code block.
 * Handles brace matching with string and comment awareness for C-like languages (TS, JS, PHP, Go).
 */
export function findBraceBlockEnd(
  lines: string[],
  startLineIndex: number,
): number {
  let depth = 0;
  let hasOpened = false;
  let inMultiLineComment = false;

  for (let i = startLineIndex; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inTemplateString = false;

    for (let j = 0; j < line.length; j++) {
      const char = line[j];
      const prevChar = j > 0 ? line[j - 1] : "";
      const nextChar = j + 1 < line.length ? line[j + 1] : "";

      // Multi-line comment boundary
      if (inMultiLineComment) {
        if (char === "*" && nextChar === "/") {
          inMultiLineComment = false;
          j++; // skip '/'
        }
        continue;
      }

      // Check start of multi-line comment /*
      if (
        !inSingleQuote &&
        !inDoubleQuote &&
        !inTemplateString &&
        char === "/" &&
        nextChar === "*"
      ) {
        inMultiLineComment = true;
        j++;
        continue;
      }

      // Check single-line comment //
      if (
        !inSingleQuote &&
        !inDoubleQuote &&
        !inTemplateString &&
        char === "/" &&
        nextChar === "/"
      ) {
        break; // ignore rest of line
      }

      // String quote handling (with escape character check)
      if (
        char === "'" &&
        !inDoubleQuote &&
        !inTemplateString &&
        prevChar !== "\\"
      ) {
        inSingleQuote = !inSingleQuote;
        continue;
      }
      if (
        char === '"' &&
        !inSingleQuote &&
        !inTemplateString &&
        prevChar !== "\\"
      ) {
        inDoubleQuote = !inDoubleQuote;
        continue;
      }
      if (
        char === "`" &&
        !inSingleQuote &&
        !inDoubleQuote &&
        prevChar !== "\\"
      ) {
        inTemplateString = !inTemplateString;
        continue;
      }

      if (inSingleQuote || inDoubleQuote || inTemplateString) {
        continue;
      }

      // Brace tracking
      if (char === "{") {
        depth++;
        hasOpened = true;
      } else if (char === "}") {
        if (hasOpened) {
          depth--;
          if (depth === 0) {
            return i + 1; // 1-based line number
          }
        }
      }
    }

    // Safety guard: If we haven't seen an opening brace within 40 lines or hit a declaration-only statement
    if (!hasOpened) {
      const trimmed = line.trim();
      if (trimmed.endsWith(";") && i > startLineIndex) {
        return i + 1;
      }
      if (i - startLineIndex > 40) {
        return startLineIndex + 1;
      }
    }
  }

  // Fallback: If braces were unclosed or not found, return start line
  return startLineIndex + 1;
}

/**
 * Utility to find the end line (1-based index) of an indentation-based block (Python).
 */
export function findPythonBlockEnd(
  lines: string[],
  startLineIndex: number,
): number {
  if (startLineIndex >= lines.length) return startLineIndex + 1;

  const startLine = lines[startLineIndex];
  if (startLine === undefined) return startLineIndex + 1;
  const baseIndentMatch = startLine.match(/^(\s*)/);
  const baseIndent = baseIndentMatch?.[1]?.length ?? 0;

  let lastContentLine = startLineIndex + 1;
  let bodyStarted = false;

  for (let i = startLineIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();

    // Skip empty lines or pure comment lines
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const currentIndentMatch = line.match(/^(\s*)/);
    const currentIndent = currentIndentMatch?.[1]?.length ?? 0;

    if (currentIndent > baseIndent) {
      bodyStarted = true;
      lastContentLine = i + 1;
    } else {
      // Returned to same or lesser indentation -> block ended
      if (bodyStarted) {
        return lastContentLine;
      }
      break;
    }
  }

  return lastContentLine;
}

/**
 * Calculates the maximum control flow nesting depth within a code block (PHP, TS, JS, Go).
 * Base depth is 1 (the function body itself).
 * Nested control structures (if, else if, for, foreach, while, do, switch, try, catch)
 * that open a block increase the active depth.
 */
export function calculateControlFlowNesting(
  lines: string[],
  startLineIndex: number,
  endLineIndex: number,
): number {
  if (startLineIndex >= endLineIndex) return 1;

  let maxDepth = 1;
  let currentDepth = 1;
  let inMultiLineComment = false;
  let insideBody = false;

  const controlStack: number[] = [];
  let braceDepth = 0;
  let pendingControl = false;

  const controlRegex =
    /\b(if|else\s+if|else|for|foreach|while|do|switch|try|catch)\b/;

  const startIdx = Math.max(0, startLineIndex);
  const endIdx = Math.min(lines.length - 1, endLineIndex);

  for (let i = startIdx; i <= endIdx; i++) {
    const rawLine = lines[i];
    if (rawLine === undefined) continue;

    let cleanLine = "";
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let inTemplateString = false;

    for (let j = 0; j < rawLine.length; j++) {
      const char = rawLine[j];
      const prevChar = j > 0 ? rawLine[j - 1] : "";
      const nextChar = j + 1 < rawLine.length ? rawLine[j + 1] : "";

      if (inMultiLineComment) {
        if (char === "*" && nextChar === "/") {
          inMultiLineComment = false;
          j++;
        }
        continue;
      }

      if (
        !inSingleQuote &&
        !inDoubleQuote &&
        !inTemplateString &&
        char === "/" &&
        nextChar === "*"
      ) {
        inMultiLineComment = true;
        j++;
        continue;
      }

      if (
        !inSingleQuote &&
        !inDoubleQuote &&
        !inTemplateString &&
        char === "/" &&
        nextChar === "/"
      ) {
        break; // Single line comment: ignore rest of line
      }

      if (
        char === "'" &&
        !inDoubleQuote &&
        !inTemplateString &&
        prevChar !== "\\"
      ) {
        inSingleQuote = !inSingleQuote;
        continue;
      }
      if (
        char === '"' &&
        !inSingleQuote &&
        !inTemplateString &&
        prevChar !== "\\"
      ) {
        inDoubleQuote = !inDoubleQuote;
        continue;
      }
      if (
        char === "`" &&
        !inSingleQuote &&
        !inDoubleQuote &&
        prevChar !== "\\"
      ) {
        inTemplateString = !inTemplateString;
        continue;
      }

      if (inSingleQuote || inDoubleQuote || inTemplateString) {
        continue;
      }

      cleanLine += char;
    }

    const trimmedClean = cleanLine.trim();
    if (!trimmedClean) continue;

    if (insideBody && controlRegex.test(trimmedClean)) {
      pendingControl = true;
    }

    for (let j = 0; j < cleanLine.length; j++) {
      const char = cleanLine[j];
      if (char === "{") {
        braceDepth++;
        if (!insideBody) {
          insideBody = true;
        } else if (pendingControl) {
          currentDepth++;
          controlStack.push(braceDepth);
          if (currentDepth > maxDepth) {
            maxDepth = currentDepth;
          }
          pendingControl = false;
        }
      } else if (char === "}") {
        if (
          controlStack.length > 0 &&
          controlStack[controlStack.length - 1] === braceDepth
        ) {
          controlStack.pop();
          currentDepth = Math.max(1, currentDepth - 1);
        }
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }

    if (trimmedClean.endsWith(";")) {
      pendingControl = false;
    }
  }

  return maxDepth;
}

/**
 * Calculates the maximum control flow nesting depth in indentation-based languages (Python).
 */
export function calculatePythonNesting(
  lines: string[],
  startLineIndex: number,
  endLineIndex: number,
): number {
  if (startLineIndex >= endLineIndex) return 1;

  const startLine = lines[startLineIndex];
  if (startLine === undefined) return 1;
  const baseIndentMatch = startLine.match(/^(\s*)/);
  const baseIndent = baseIndentMatch?.[1]?.length ?? 0;

  const controlRegex =
    /^\s*(if|elif|else|for|while|try|except|finally|match|case)\b/;
  const indentStack: number[] = [baseIndent];
  let maxDepth = 1;

  const startIdx = Math.max(0, startLineIndex + 1);
  const endIdx = Math.min(lines.length - 1, endLineIndex);

  for (let i = startIdx; i <= endIdx; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const currentIndentMatch = line.match(/^(\s*)/);
    const currentIndent = currentIndentMatch?.[1]?.length ?? 0;

    while (indentStack.length > 1) {
      const top = indentStack[indentStack.length - 1];
      if (top === undefined || currentIndent > top) break;
      indentStack.pop();
    }

    if (controlRegex.test(line)) {
      indentStack.push(currentIndent);
      if (indentStack.length > maxDepth) {
        maxDepth = indentStack.length;
      }
    }
  }

  return maxDepth;
}

export function findClosingParenthesis(
  maskedSource: string,
  openingIndex: number,
): number {
  if (maskedSource[openingIndex] !== "(") return -1;
  let depth = 0;
  for (let i = openingIndex; i < maskedSource.length; i++) {
    if (maskedSource[i] === "(") depth++;
    else if (maskedSource[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Replaces the contents of comments and string/template literals with spaces while
 * preserving exact character offsets, outer quote delimiters, and line breaks.
 */
export function blankCommentsAndStrings(
  content: string,
  options?: { hashComments?: boolean },
): string {
  const hashComments = options?.hashComments ?? false;
  const out = content.split("");
  const len = out.length;

  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < len) {
    const ch = out[i];
    const next = i + 1 < len ? out[i + 1] : "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
      } else if (ch !== "\r") {
        out[i] = " ";
      }
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        inBlockComment = false;
        i += 2;
        continue;
      }
      if (ch !== "\n" && ch !== "\r") {
        out[i] = " ";
      }
      i++;
      continue;
    }

    if (inSingle) {
      if (ch === "\\" && i + 1 < len) {
        if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
        if (out[i + 1] !== "\n" && out[i + 1] !== "\r") out[i + 1] = " ";
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
      } else if (ch !== "\n" && ch !== "\r") {
        out[i] = " ";
      }
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && i + 1 < len) {
        if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
        if (out[i + 1] !== "\n" && out[i + 1] !== "\r") out[i + 1] = " ";
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else if (ch !== "\n" && ch !== "\r") {
        out[i] = " ";
      }
      i++;
      continue;
    }

    if (inTemplate) {
      if (ch === "\\" && i + 1 < len) {
        if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
        if (out[i + 1] !== "\n" && out[i + 1] !== "\r") out[i + 1] = " ";
        i += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
      } else if (ch !== "\n" && ch !== "\r") {
        out[i] = " ";
      }
      i++;
      continue;
    }

    // PHP heredoc/nowdoc is non-code, including quotes and comment-like text.
    if (ch === "<" && content.slice(i, i + 3) === "<<<") {
      const header = /^<<<[ \t]*['"]?([A-Za-z_]\w*)['"]?[ \t]*\r?\n/.exec(
        content.slice(i),
      );
      if (header) {
        const rest = content.slice(i + header[0].length);
        const ending = new RegExp(`^[ \\t]*${header[1]}\\b`, "m").exec(rest);
        const end = ending
          ? i + header[0].length + ending.index + ending[0].length
          : len;
        while (i < end) {
          if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
          i++;
        }
        continue;
      }
    }

    // Normal code state
    if (ch === "/" && next === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      inBlockComment = true;
      i += 2;
      continue;
    }

    if (hashComments && ch === "#") {
      out[i] = " ";
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }

    if (ch === "`") {
      inTemplate = true;
      i++;
      continue;
    }

    i++;
  }

  return out.join("");
}
