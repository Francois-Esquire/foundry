import type manifest from "../package.json";

type FileExport = Extract<
  keyof typeof manifest.exports,
  `./${string}.${string}`
>;
export type Asset = FileExport extends `./${infer Path}` ? Path : never;
export type AssetFiles = Readonly<Record<string, Asset>>;

export const icons = {
  "apple-touch-icon.png": "brand/apple-touch-icon.png",
  "favicon.ico": "brand/favicon.ico",
  "favicon.svg": "brand/favicon.svg",
} as const satisfies AssetFiles;

export function assetRepositoryPath(asset: Asset): string {
  return `packages/assets/${asset}`;
}
