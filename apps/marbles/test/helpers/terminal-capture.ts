import {
  type CapturedFrame,
  type CapturedSpan,
  getBaseAttributes,
  type RGBA,
  TextAttributes,
} from "@opentui/core";
import type { StorySvgOptions } from "../../stories/story";

const ESC = "\u001b";
const RESET = `${ESC}[0m`;
const FALLBACK_BG = "#1c1a17";
const FALLBACK_FG = "#e8e3d9";
const FONT_FAMILY =
  '"IBM Plex Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

const ANSI_ATTRIBUTE_CODES: readonly (readonly [number, string])[] = [
  [TextAttributes.BOLD, "1"],
  [TextAttributes.DIM, "2"],
  [TextAttributes.ITALIC, "3"],
  [TextAttributes.UNDERLINE, "4"],
  [TextAttributes.INVERSE, "7"],
  [TextAttributes.HIDDEN, "8"],
  [TextAttributes.STRIKETHROUGH, "9"],
];

interface SpanStyle {
  readonly bold: boolean;
  readonly dim: boolean;
  readonly hidden: boolean;
  readonly inverse: boolean;
  readonly italic: boolean;
  readonly strikethrough: boolean;
  readonly underline: boolean;
}

interface SvgGeometry {
  readonly baselineOffset: number;
  readonly canvasBg: string;
  readonly cellHeight: number;
  readonly cellWidth: number;
  readonly padding: number;
}

function hasFlag(bits: number, flag: number): boolean {
  return Math.floor(bits / flag) % 2 === 1;
}

function readSpanStyle(rawAttributes: number): SpanStyle {
  const attrs = getBaseAttributes(rawAttributes);
  return {
    bold: hasFlag(attrs, TextAttributes.BOLD),
    dim: hasFlag(attrs, TextAttributes.DIM),
    hidden: hasFlag(attrs, TextAttributes.HIDDEN),
    inverse: hasFlag(attrs, TextAttributes.INVERSE),
    italic: hasFlag(attrs, TextAttributes.ITALIC),
    strikethrough: hasFlag(attrs, TextAttributes.STRIKETHROUGH),
    underline: hasFlag(attrs, TextAttributes.UNDERLINE),
  };
}

function hexByte(value: number): string {
  return value.toString(16).padStart(2, "0");
}

function rgbToHex6(rgba: RGBA): string {
  const [r, g, b] = rgba.toInts();
  return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
}

function isVisibleColor(rgba: RGBA): boolean {
  return rgba.toInts()[3] > 0;
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatNumber(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : String(Number(value.toFixed(2)));
}

function dominantBackground(frame: CapturedFrame): string {
  const weights = new Map<string, number>();
  for (const line of frame.lines) {
    for (const span of line.spans) {
      if (!isVisibleColor(span.bg) || span.width <= 0) {
        continue;
      }
      const hex = rgbToHex6(span.bg);
      weights.set(hex, (weights.get(hex) ?? 0) + span.width);
    }
  }
  let best = FALLBACK_BG;
  let bestWeight = 0;
  for (const [hex, weight] of weights) {
    if (weight > bestWeight) {
      best = hex;
      bestWeight = weight;
    }
  }
  return best;
}

function formatAnsiSpan(span: CapturedSpan): string {
  const attrs = getBaseAttributes(span.attributes);
  const codes: string[] = [];
  for (const [flag, code] of ANSI_ATTRIBUTE_CODES) {
    if (hasFlag(attrs, flag)) {
      codes.push(code);
    }
  }
  const [fgR, fgG, fgB, fgA] = span.fg.toInts();
  if (fgA > 0) {
    codes.push(`38;2;${fgR};${fgG};${fgB}`);
  }
  const [bgR, bgG, bgB, bgA] = span.bg.toInts();
  if (bgA > 0) {
    codes.push(`48;2;${bgR};${bgG};${bgB}`);
  }
  return codes.length > 0
    ? `${ESC}[${codes.join(";")}m${span.text}${RESET}`
    : span.text;
}

export function frameToAnsi(frame: CapturedFrame): string {
  return frame.lines
    .map((line) => line.spans.map(formatAnsiSpan).join(""))
    .join("\n");
}

function textDecorations(style: SpanStyle): string {
  const decorations: string[] = [];
  if (style.underline) {
    decorations.push("underline");
  }
  if (style.strikethrough) {
    decorations.push("line-through");
  }
  return decorations.join(" ");
}

function formatSvgText(
  span: CapturedSpan,
  style: SpanStyle,
  fg: string,
  x: number,
  y: number
): string | undefined {
  const hasVisibleText =
    !style.hidden &&
    (span.text.trim() !== "" || style.underline || style.strikethrough);
  if (!hasVisibleText) {
    return undefined;
  }
  const attributes = [
    `x="${formatNumber(x)}"`,
    `y="${formatNumber(y)}"`,
    `fill="${fg}"`,
    'xml:space="preserve"',
  ];
  if (style.bold) {
    attributes.push('font-weight="bold"');
  }
  if (style.italic) {
    attributes.push('font-style="italic"');
  }
  if (style.dim) {
    attributes.push('opacity="0.6"');
  }
  const decoration = textDecorations(style);
  if (decoration) {
    attributes.push(`text-decoration="${decoration}"`);
  }
  return `    <text ${attributes.join(" ")}>${escapeXml(span.text)}</text>`;
}

function appendSvgSpan(
  span: CapturedSpan,
  x: number,
  rowY: number,
  geometry: SvgGeometry,
  rects: string[],
  texts: string[]
): void {
  const style = readSpanStyle(span.attributes);
  const rawFg = isVisibleColor(span.fg) ? rgbToHex6(span.fg) : FALLBACK_FG;
  const rawBg = isVisibleColor(span.bg)
    ? rgbToHex6(span.bg)
    : geometry.canvasBg;
  const fg = style.inverse ? rawBg : rawFg;
  const bg = style.inverse ? rawFg : rawBg;

  if (span.width > 0 && (bg !== geometry.canvasBg || style.inverse)) {
    const rectWidth = span.width * geometry.cellWidth;
    rects.push(
      `    <rect x="${formatNumber(x)}" y="${formatNumber(rowY)}" width="${formatNumber(rectWidth)}" height="${formatNumber(geometry.cellHeight)}" fill="${bg}" />`
    );
  }
  const textNode = formatSvgText(
    span,
    style,
    fg,
    x,
    rowY + geometry.baselineOffset
  );
  if (textNode) {
    texts.push(textNode);
  }
}

export function frameToSvg(
  frame: CapturedFrame,
  options: StorySvgOptions = {}
): string {
  const cellWidth = options.cellWidth ?? 8.5;
  const cellHeight = options.cellHeight ?? 18;
  const fontSize = options.fontSize ?? 14;
  const padding = options.padding ?? 16;
  const geometry: SvgGeometry = {
    baselineOffset: Math.round(cellHeight * 0.78),
    canvasBg: dominantBackground(frame),
    cellHeight,
    cellWidth,
    padding,
  };

  const totalWidth = padding * 2 + frame.cols * cellWidth;
  const totalHeight = padding * 2 + frame.rows * cellHeight;
  const rects: string[] = [];
  const texts: string[] = [];

  for (const [rowIndex, line] of frame.lines.entries()) {
    let col = 0;
    const rowY = padding + rowIndex * cellHeight;
    for (const span of line.spans) {
      appendSvgSpan(
        span,
        padding + col * cellWidth,
        rowY,
        geometry,
        rects,
        texts
      );
      col += span.width;
    }
  }

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${formatNumber(totalWidth)}" height="${formatNumber(totalHeight)}" viewBox="0 0 ${formatNumber(totalWidth)} ${formatNumber(totalHeight)}">`,
  ];
  if (options.title) {
    parts.push(`  <title>${escapeXml(options.title)}</title>`);
  }
  parts.push(
    `  <rect width="${formatNumber(totalWidth)}" height="${formatNumber(totalHeight)}" fill="${geometry.canvasBg}" />`
  );
  if (rects.length > 0) {
    parts.push("  <g>", ...rects, "  </g>");
  }
  parts.push(
    `  <g font-family='${FONT_FAMILY}' font-size="${formatNumber(fontSize)}">`,
    ...texts,
    "  </g>",
    "</svg>"
  );
  return parts.join("\n");
}
