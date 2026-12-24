interface SourceRange {
  readonly first: number;
  readonly indent: number;
  readonly last: number;
}

export function findSourceRange(
  lines: readonly string[],
  {
    start,
    end = start,
    label = "source",
  }: { readonly end?: string; readonly label?: string; readonly start?: string }
): SourceRange {
  const first = start
    ? lines.findIndex((line) => line.trimStart().startsWith(start))
    : 0;
  const opening = lines[first] ?? "";
  const indent = opening.length - opening.trimStart().length;
  const last = end
    ? lines.findIndex((line, i) => i >= first && line.startsWith(end, indent))
    : lines.length - 1;
  if (first < 0 || last < first) {
    throw new Error(`Missing excerpt in ${label}: ${start} to ${end}`);
  }
  return { first, indent, last };
}
