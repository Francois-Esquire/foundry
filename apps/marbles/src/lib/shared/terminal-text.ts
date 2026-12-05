const BEL = 0x07;
const ESC = 0x1b;
const SPACE = 0x20;
const LBRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RBRACKET = 0x5d;
const DEL = 0x7f;
const C1_MIN = 0x80;
const C1_CSI = 0x9b;
const C1_ST = 0x9c;
const C1_OSC = 0x9d;
const C1_MAX = 0x9f;

function skipCsi(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code <= 0x3f) {
      i += 1;
      continue;
    }
    if (code >= 0x40 && code <= 0x7e) {
      return i + 1;
    }
    break;
  }
  return i;
}

function skipOsc(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === BEL || code === C1_ST) {
      return i + 1;
    }
    if (code === ESC && text.charCodeAt(i + 1) === BACKSLASH) {
      return i + 2;
    }
    i += 1;
  }
  return i;
}

function skipEscape(text: string, index: number, code: number): number | null {
  if (code === ESC) {
    const next = text.charCodeAt(index + 1);
    if (next === LBRACKET) {
      return skipCsi(text, index + 2);
    }
    if (next === RBRACKET) {
      return skipOsc(text, index + 2);
    }
    return next >= 0x40 && next <= 0x5f ? index + 2 : index + 1;
  }
  if (code === C1_CSI) {
    return skipCsi(text, index + 1);
  }
  if (code === C1_OSC) {
    return skipOsc(text, index + 1);
  }
  return null;
}

function isControlCode(code: number): boolean {
  return code < SPACE || code === DEL || (code >= C1_MIN && code <= C1_MAX);
}

export function sanitizeTerminalText(text: string): string {
  let out = "";
  let inControlRun = false;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const afterEscape = skipEscape(text, i, code);
    if (afterEscape !== null) {
      i = afterEscape;
      continue;
    }
    if (isControlCode(code)) {
      if (!inControlRun) {
        out += " ";
        inControlRun = true;
      }
      i += 1;
      continue;
    }
    inControlRun = false;
    out += text[i] ?? "";
    i += 1;
  }
  return out;
}
