import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Asset } from "@foundry/assets";
import sharp from "sharp";
import { type Font, type Node, render } from "takumi-js";
import { container, image, text } from "takumi-js/helpers";

const OG_WIDTH = 1200;
const OG_HEIGHT = 630;

const PALETTE = {
  ink: "#1c1a17",
  inkSoft: "#3b3732",
  muted: "#544f48",
  nib: "#203e58",
  paper: "#f4f1ea",
  rule: "#d8d1c2",
  separator: "#a89f90",
} as const;

const LEADING_SLASHES = /^\/+/;
const requireFromModule = createRequire(import.meta.url);

function findPublicDir(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = resolve(current, "public");
    if (existsSync(resolve(candidate, "art/paper.png"))) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(
    `Could not locate website public/ directory from ${import.meta.url}`
  );
}

const PUBLIC_DIR = findPublicDir();

function resolvePackageAsset(subpath: Asset): string {
  return requireFromModule.resolve(`@foundry/assets/${subpath}`);
}

let fontsPromise: Promise<Font[]> | undefined;
let emblemMasterPromise: Promise<Buffer> | undefined;
let paperGrainPromise: Promise<Buffer> | undefined;
const emblemCache = new Map<number, Promise<Buffer>>();

export interface SplitCardOptions {
  art: string;
  badge?: string;
  domain?: string;
  headline: string;
  italicLine?: string;
  kicker?: string;
  subtitle?: string;
}

export interface ChapterCardOptions {
  art: string;
  meta: string;
  subtitle?: string;
  title: string;
}

interface RasterizedArt {
  data: Buffer;
  height: number;
  width: number;
}

function smartQuotes(value: string): string {
  return value
    .replaceAll(/(^|[\s(\u2014-])'/g, "$1\u2018")
    .replaceAll("'", "\u2019")
    .replaceAll(/(^|[\s(\u2014-])"/g, "$1\u201c")
    .replaceAll('"', "\u201d");
}

function getFonts(): Promise<Font[]> {
  if (!fontsPromise) {
    fontsPromise = Promise.all([
      readFile(
        resolvePackageAsset(
          "fonts/libre-baskerville/libre-baskerville-variable.woff2"
        )
      ),
      readFile(
        resolvePackageAsset(
          "fonts/libre-baskerville/libre-baskerville-variable-italic.woff2"
        )
      ),
      readFile(resolvePackageAsset("fonts/inter/inter-regular.woff2")),
      readFile(resolvePackageAsset("fonts/inter/inter-semibold.woff2")),
    ]).then(
      ([baskervilleNormal, baskervilleItalic, interRegular, interSemi]) => [
        {
          data: baskervilleNormal,
          name: "Libre Baskerville",
          style: "normal",
        },
        {
          data: baskervilleItalic,
          name: "Libre Baskerville",
          style: "italic",
        },
        {
          data: interRegular,
          name: "Inter",
          style: "normal",
          weight: 400,
        },
        {
          data: interSemi,
          name: "Inter",
          style: "normal",
          weight: 600,
        },
      ]
    );
  }
  return fontsPromise;
}

function getEmblemMaster(): Promise<Buffer> {
  if (!emblemMasterPromise) {
    emblemMasterPromise = sharp(resolvePackageAsset("brand/foundry.svg"), {
      density: 600,
    })
      .png()
      .toBuffer();
  }
  return emblemMasterPromise;
}

function getEmblem(size: number): Promise<Buffer> {
  let cached = emblemCache.get(size);
  if (!cached) {
    cached = getEmblemMaster().then((master) =>
      sharp(master)
        .resize(size * 2, size * 2)
        .png()
        .toBuffer()
    );
    emblemCache.set(size, cached);
  }
  return cached;
}

function getPaperGrain(): Promise<Buffer> {
  if (!paperGrainPromise) {
    const paperPath = resolve(PUBLIC_DIR, "art/paper.png");
    paperGrainPromise = sharp({
      create: {
        background: { alpha: 0, b: 0, g: 0, r: 0 },
        channels: 4,
        height: OG_HEIGHT,
        width: OG_WIDTH,
      },
    })
      .composite([{ input: paperPath, tile: true }])
      .png()
      .toBuffer();
  }
  return paperGrainPromise;
}

async function rasterizePublicArt(
  publicPath: string,
  maxWidth: number,
  maxHeight: number
): Promise<RasterizedArt> {
  const filePath = resolve(PUBLIC_DIR, publicPath.replace(LEADING_SLASHES, ""));
  const input = filePath.endsWith(".svg")
    ? sharp(filePath, { density: 288 })
    : sharp(filePath);
  const { data, info } = await input
    .resize(maxWidth * 2, maxHeight * 2, {
      fit: "inside",
      withoutEnlargement: false,
    })
    .png()
    .toBuffer({ resolveWithObject: true });

  return {
    data,
    height: Math.round(info.height / 2),
    width: Math.round(info.width / 2),
  };
}

async function finalizeCard(rendered: Uint8Array): Promise<Buffer> {
  const paperGrain = await getPaperGrain();
  return sharp(rendered)
    .composite([{ blend: "over", input: paperGrain }])
    .png({
      compressionLevel: 9,
      effort: 8,
      palette: true,
      quality: 92,
    })
    .toBuffer();
}

function splitHeadlineSize(headline: string, italicLine?: string): number {
  const longest = Math.max(headline.length, italicLine?.length ?? 0);
  if (longest <= 15) {
    return 64;
  }
  if (longest <= 19) {
    return 56;
  }
  if (longest <= 20) {
    return 50;
  }
  return 46;
}

function chapterTitleSize(title: string): number {
  if (title.length <= 20) {
    return 68;
  }
  if (title.length <= 28) {
    return 58;
  }
  return 52;
}

function chapterSubtitleSize(subtitle: string): number {
  if (subtitle.length <= 34) {
    return 38;
  }
  return 34;
}

export async function renderSplitCard(
  options: SplitCardOptions
): Promise<Buffer> {
  const headline = smartQuotes(options.headline);
  const italicLine = options.italicLine
    ? smartQuotes(options.italicLine)
    : undefined;
  const kicker = options.kicker ? smartQuotes(options.kicker) : undefined;
  const subtitle = options.subtitle ? smartQuotes(options.subtitle) : undefined;
  const badge = options.badge ? smartQuotes(options.badge) : undefined;
  const domain = options.domain ?? "foundry.sh";

  const [fonts, emblem, art] = await Promise.all([
    getFonts(),
    getEmblem(38),
    rasterizePublicArt(options.art, 432, 416),
  ]);

  const headlineSize = splitHeadlineSize(headline, italicLine);

  const lockupChildren: Node[] = [
    image({ height: 38, src: "emblem", width: 38 }),
    text("Foundry", {
      color: PALETTE.ink,
      fontFamily: "Libre Baskerville",
      fontSize: 24,
      letterSpacing: "-0.02em",
      lineHeight: 1,
    }),
  ];

  if (badge) {
    lockupChildren.push(
      text("\u00b7", {
        color: PALETTE.separator,
        fontFamily: "Inter",
        fontSize: 20,
        fontWeight: 600,
        lineHeight: 1,
      }),
      text(badge, {
        color: PALETTE.nib,
        fontFamily: "Inter",
        fontSize: 15,
        fontWeight: 600,
        letterSpacing: "0.01em",
        lineHeight: 1,
      })
    );
  }

  const displayChildren: Node[] = [];
  if (kicker) {
    displayChildren.push(
      text(kicker, {
        color: PALETTE.nib,
        fontFamily: "Inter",
        fontSize: 20,
        fontWeight: 600,
        letterSpacing: "-0.01em",
        lineHeight: 1.2,
        marginBottom: 10,
      })
    );
  }

  const headlineLines: Node[] = [
    text(headline, {
      color: PALETTE.ink,
      fontFamily: "Libre Baskerville",
      fontSize: headlineSize,
      fontStyle: "normal",
      letterSpacing: "-0.03em",
      lineHeight: 1.12,
    }),
  ];

  if (italicLine) {
    headlineLines.push(
      text(italicLine, {
        color: PALETTE.ink,
        fontFamily: "Libre Baskerville",
        fontSize: headlineSize,
        fontStyle: "italic",
        letterSpacing: "-0.025em",
        lineHeight: 1.14,
      })
    );
  }

  displayChildren.push(
    container({
      children: headlineLines,
      style: {
        display: "flex",
        flexDirection: "column",
        gap: 2,
      },
    })
  );

  if (subtitle) {
    displayChildren.push(
      text(subtitle, {
        color: PALETTE.muted,
        fontFamily: "Inter",
        fontSize: 19,
        fontWeight: 400,
        lineHeight: 1.5,
        marginTop: 22,
        maxWidth: 530,
      })
    );
  }

  const node = container({
    children: [
      container({
        children: [
          container({
            children: lockupChildren,
            style: {
              alignItems: "center",
              display: "flex",
              flexDirection: "row",
              gap: 12,
            },
          }),
          container({
            children: displayChildren,
            style: {
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
            },
          }),
          container({
            children: [
              text(domain, {
                color: PALETTE.muted,
                fontFamily: "Inter",
                fontSize: 15,
                fontWeight: 600,
                letterSpacing: "0.01em",
                lineHeight: 1,
              }),
            ],
            style: {
              borderTop: `1px solid ${PALETTE.rule}`,
              display: "flex",
              paddingTop: 18,
              width: "100%",
            },
          }),
        ],
        style: {
          display: "flex",
          flexDirection: "column",
          height: "100%",
          justifyContent: "space-between",
          paddingRight: 24,
          width: 620,
        },
      }),
      container({
        children: [
          image({
            height: art.height,
            src: "art",
            width: art.width,
          }),
        ],
        style: {
          alignItems: "center",
          display: "flex",
          height: "100%",
          justifyContent: "center",
          width: 444,
        },
      }),
    ],
    style: {
      backgroundColor: PALETTE.paper,
      display: "flex",
      flexDirection: "row",
      height: OG_HEIGHT,
      padding: "56px 64px 48px 72px",
      width: OG_WIDTH,
    },
  });

  const rendered = await render(node, {
    fonts,
    format: "png",
    height: OG_HEIGHT,
    images: [
      { data: emblem, src: "emblem" },
      { data: art.data, src: "art" },
    ],
    width: OG_WIDTH,
  });

  return finalizeCard(rendered);
}

export async function renderChapterCard(
  options: ChapterCardOptions
): Promise<Buffer> {
  const title = smartQuotes(options.title);
  const subtitle = options.subtitle ? smartQuotes(options.subtitle) : undefined;
  const meta = smartQuotes(options.meta);

  const [fonts, emblem, art] = await Promise.all([
    getFonts(),
    getEmblem(28),
    rasterizePublicArt(options.art, 1056, 206),
  ]);

  const textChildren: Node[] = [
    text(title, {
      color: PALETTE.ink,
      fontFamily: "Libre Baskerville",
      fontSize: chapterTitleSize(title),
      fontStyle: "normal",
      letterSpacing: "-0.03em",
      lineHeight: 1.08,
      maxWidth: 1020,
      textAlign: "center",
      textWrap: "balance",
    }),
  ];

  if (subtitle) {
    textChildren.push(
      text(subtitle, {
        color: PALETTE.inkSoft,
        fontFamily: "Libre Baskerville",
        fontSize: chapterSubtitleSize(subtitle),
        fontStyle: "italic",
        letterSpacing: "-0.015em",
        lineHeight: 1.24,
        maxWidth: 940,
        textAlign: "center",
        textWrap: "balance",
      })
    );
  }

  const node = container({
    children: [
      container({
        children: [
          container({
            children: [
              image({ height: 28, src: "emblem", width: 28 }),
              text("Foundry", {
                color: PALETTE.ink,
                fontFamily: "Libre Baskerville",
                fontSize: 19,
                letterSpacing: "-0.02em",
                lineHeight: 1,
              }),
              text("\u00b7", {
                color: PALETTE.separator,
                fontFamily: "Inter",
                fontSize: 18,
                fontWeight: 600,
                lineHeight: 1,
              }),
              text("Field Notes", {
                color: PALETTE.nib,
                fontFamily: "Inter",
                fontSize: 15,
                fontWeight: 600,
                letterSpacing: "0.01em",
                lineHeight: 1,
              }),
            ],
            style: {
              alignItems: "center",
              display: "flex",
              flexDirection: "row",
              gap: 10,
            },
          }),
          text(meta, {
            color: PALETTE.muted,
            fontFamily: "Inter",
            fontSize: 15,
            fontWeight: 600,
            letterSpacing: "0.01em",
            lineHeight: 1,
          }),
        ],
        style: {
          alignItems: "center",
          borderBottom: `1px solid ${PALETTE.rule}`,
          display: "flex",
          flexDirection: "row",
          justifyContent: "space-between",
          paddingBottom: 16,
          width: "100%",
        },
      }),
      container({
        children: textChildren,
        style: {
          alignItems: "center",
          display: "flex",
          flex: 1,
          flexDirection: "column",
          gap: 14,
          justifyContent: "center",
          padding: "12px 16px",
          width: "100%",
        },
      }),
      container({
        children: [
          image({
            height: art.height,
            src: "art",
            width: art.width,
          }),
        ],
        style: {
          alignItems: "center",
          display: "flex",
          height: 212,
          justifyContent: "center",
          width: "100%",
        },
      }),
    ],
    style: {
      backgroundColor: PALETTE.paper,
      display: "flex",
      flexDirection: "column",
      height: OG_HEIGHT,
      padding: "44px 72px 36px 72px",
      width: OG_WIDTH,
    },
  });

  const rendered = await render(node, {
    fonts,
    format: "png",
    height: OG_HEIGHT,
    images: [
      { data: emblem, src: "emblem" },
      { data: art.data, src: "art" },
    ],
    width: OG_WIDTH,
  });

  return finalizeCard(rendered);
}

export function pngResponse(buffer: Buffer): Response {
  return new Response(new Uint8Array(buffer), {
    headers: { "Content-Type": "image/png" },
  });
}
