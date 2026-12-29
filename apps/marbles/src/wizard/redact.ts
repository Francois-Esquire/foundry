import { redactHarnessDetail } from "@foundry/agents/harness";

export const REDACTED = "[redacted]";

const MIN_ENV_SECRET_LENGTH = 8;
const SECRET_NAME =
  /token|secret|password|passwd|passphrase|credential|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key/i;
const SECRET_FIELD = new RegExp(`^settings$|${SECRET_NAME.source}`, "i");
const SECRET_OBJECT = new RegExp(
  `(["']?[A-Za-z0-9_-]*(?:${SECRET_NAME.source})[A-Za-z0-9_-]*["']?\\s*[:=]\\s*)\\{`,
  "gi"
);
const PRIVATE_KEY_BLOCK =
  /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

export function secretValues(
  env: Readonly<Record<string, string | undefined>>
): readonly string[] {
  return Object.entries(env).flatMap(([name, value]) =>
    SECRET_NAME.test(name) &&
    value !== undefined &&
    value.length >= MIN_ENV_SECRET_LENGTH
      ? [value]
      : []
  );
}

export function envSecrets(): readonly string[] {
  return secretValues(globalThis.process?.env ?? {});
}

function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") {
      depth += 1;
    } else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return text.length - 1;
}

function redactSecretObjects(text: string): string {
  let output = "";
  let cursor = 0;
  for (const match of text.matchAll(SECRET_OBJECT)) {
    const open = match.index + match[0].length - 1;
    if (match.index < cursor) {
      continue;
    }
    output += `${text.slice(cursor, match.index)}${match[1]}"${REDACTED}"`;
    cursor = closingBrace(text, open) + 1;
  }
  return output + text.slice(cursor);
}

export function redact(text: string, secrets: readonly string[] = []): string {
  let clean = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length > 0) {
      clean = clean.replaceAll(secret, REDACTED);
    }
  }
  clean = redactSecretObjects(clean.replace(PRIVATE_KEY_BLOCK, REDACTED));
  for (const shape of TOKEN_SHAPES) {
    clean = clean.replace(shape, REDACTED);
  }
  return redactHarnessDetail(clean, Number.POSITIVE_INFINITY);
}

export function sanitizeValue<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") {
    return redact(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => sanitizeValue(item, secrets)) as T;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SECRET_FIELD.test(key))
      .map(([key, item]) => [key, sanitizeValue(item, secrets)])
  ) as T;
}
