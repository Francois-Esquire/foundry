const encoder = new TextEncoder();

export const isHighSurrogate = (code: number): boolean =>
  code >= 0xd8_00 && code <= 0xdb_ff;

export const isLowSurrogate = (code: number): boolean =>
  code >= 0xdc_00 && code <= 0xdf_ff;

export const utf8Bytes = (text: string): number =>
  encoder.encode(text).byteLength;

export function longestFittingPrefix(
  text: string,
  fits: (prefix: string) => boolean
): string {
  if (text.length === 0 || fits(text)) {
    return text;
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    let mid = Math.ceil((low + high) / 2);
    if (isLowSurrogate(text.charCodeAt(mid))) {
      if (mid - 1 > low) {
        mid -= 1;
      } else if (mid + 1 <= high) {
        mid += 1;
      } else {
        break;
      }
    }
    if (fits(text.slice(0, mid))) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (
    low > 0 &&
    low < text.length &&
    isHighSurrogate(text.charCodeAt(low - 1)) &&
    isLowSurrogate(text.charCodeAt(low))
  ) {
    low -= 1;
  }
  return text.slice(0, low);
}

export const truncateUtf8 = (text: string, maxBytes: number): string =>
  maxBytes <= 0
    ? ""
    : longestFittingPrefix(text, (s) => utf8Bytes(s) <= maxBytes);
