export interface LineOffsets {
  lineStarts: number[];
  lineEnds: number[];
}

const lineOffsetCache = new WeakMap<object, Map<string, LineOffsets>>();

export function indexLineOffsets(source: string): LineOffsets {
  const lineStarts = [0];
  const lineEnds: number[] = [];
  for (const match of source.matchAll(/\r\n|\n|\r/g)) {
    const offset = match.index!;
    lineEnds.push(offset);
    lineStarts.push(offset + match[0].length);
  }
  lineEnds.push(source.length);
  return { lineStarts, lineEnds };
}

export function getCachedLineOffsets(
  scope: object,
  key: string,
  source: string,
): LineOffsets {
  let byKey = lineOffsetCache.get(scope);
  if (!byKey) {
    byKey = new Map();
    lineOffsetCache.set(scope, byKey);
  }
  let offsets = byKey.get(key);
  if (!offsets) {
    offsets = indexLineOffsets(source);
    byKey.set(key, offsets);
  }
  return offsets;
}

export function sliceSourceLines(
  source: string,
  startLine: number,
  endLine: number,
  offsets: LineOffsets = indexLineOffsets(source),
): string {
  const { lineStarts, lineEnds } = offsets;
  const startIdx = lineStarts[Math.max(0, startLine - 1)] ?? 0;
  const endIdx =
    lineEnds[Math.min(lineEnds.length - 1, endLine - 1)] ?? source.length;
  return source.slice(startIdx, endIdx);
}
