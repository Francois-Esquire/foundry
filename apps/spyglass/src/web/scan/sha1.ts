// biome-ignore-all lint/suspicious/noBitwiseOperators: RFC 3174 SHA-1 requires 32-bit bitwise operations.

const encoder = new TextEncoder();

function rotl(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

function round(i: number, b: number, c: number, d: number): [number, number] {
  if (i < 20) {
    return [(b & c) | (~b & d), 0x5a_82_79_99];
  }
  if (i < 40) {
    return [b ^ c ^ d, 0x6e_d9_eb_a1];
  }
  if (i < 60) {
    return [(b & c) | (b & d) | (c & d), 0x8f_1b_bc_dc];
  }
  return [b ^ c ^ d, 0xca_62_c1_d6];
}

function expandBlock(view: DataView, offset: number, words: Uint32Array): void {
  for (let i = 0; i < 16; i += 1) {
    words[i] = view.getUint32(offset + i * 4, false);
  }
  for (let i = 16; i < 80; i += 1) {
    words[i] = rotl(
      (words[i - 3] ?? 0) ^
        (words[i - 8] ?? 0) ^
        (words[i - 14] ?? 0) ^
        (words[i - 16] ?? 0),
      1
    );
  }
}

function sha1Hex(data: Uint8Array): string {
  const length = data.byteLength;
  const paddedLength = Math.ceil((length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[length] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLength = length * 8;
  view.setUint32(
    paddedLength - 8,
    Math.floor(bitLength / 0x1_00_00_00_00),
    false
  );
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x67_45_23_01;
  let h1 = 0xef_cd_ab_89;
  let h2 = 0x98_ba_dc_fe;
  let h3 = 0x10_32_54_76;
  let h4 = 0xc3_d2_e1_f0;

  const words = new Uint32Array(80);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    expandBlock(view, offset, words);

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i += 1) {
      const [f, k] = round(i, b, c, d);
      const temp = (rotl(a, 5) + f + e + k + (words[i] ?? 0)) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30) >>> 0;
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4]
    .map((part) => part.toString(16).padStart(8, "0"))
    .join("");
}

export function gitBlobSha(bytes: Uint8Array): string {
  const header = encoder.encode(`blob ${bytes.byteLength}\0`);
  const framed = new Uint8Array(header.byteLength + bytes.byteLength);
  framed.set(header, 0);
  framed.set(bytes, header.byteLength);
  return sha1Hex(framed);
}
