export const review =
  '$proofread @release.md\nAsk @"editor (agent)" to check the dates.';

export function reviewDownload(text: string): string {
  const literal = text
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
    .replaceAll("${", "\\${");
  const source = `import { prompt } from "@foundry.sh/marbles";

export const review = prompt\`${literal}\`;
`;
  return `data:text/plain;charset=utf-8,${encodeURIComponent(source)}`;
}
