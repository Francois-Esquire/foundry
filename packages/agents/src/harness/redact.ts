interface RedactionRule {
  readonly apply: (text: string) => string;
  readonly name: string;
}

const BALANCED_SHELL_PART =
  "(?:\"(?:\\\\(?:\\r?\\n|[^\\r\\n])|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|`(?:\\\\.|[^`\\\\])*`)";
const UNTERMINATED_QUOTED =
  "(?:\"(?:\\\\(?:\\r?\\n|[^\\r\\n])|[^\"\\\\\\r\\n])+(?=\\r|\\n|$)|'(?:\\\\.|[^'\\\\\\r\\n])+(?=\\r|\\n|$)|`(?:\\\\.|[^`\\\\\\r\\n])+(?=\\r|\\n|$))";
const SHELL_ESCAPED_CHAR = "(?:\\\\(?:\\r?\\n|[^\\r\\n])|\\\\$)";
const HEADER_ESCAPED_CHAR = "(?:\\\\[^\\r\\n]|\\\\(?=\\r|\\n|$))";
const SHELL_WORD = `(?:${UNTERMINATED_QUOTED}|(?:${BALANCED_SHELL_PART}|${SHELL_ESCAPED_CHAR}|,(?!\\s|["'][^"'\\r\\n]*["']\\s*:)|['"\`](?=[^\\s,;})\\]])|[^\\s,;'"\`\\\\])+)`;
const FLAG_SHELL_WORD = `(?:${UNTERMINATED_QUOTED}|(?:${BALANCED_SHELL_PART}|${SHELL_ESCAPED_CHAR}|['"\`](?=[^\\s;})\\]])|[^\\s;'"\`\\\\])+)`;
const SECRET_VALUE = SHELL_WORD;
const SECRET_FLAG_VALUE = `(?!--)${SHELL_WORD}`;
const SECRET_TERM_TEST =
  /api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|auth[_-]?key|token|password|passwd|passphrase|secret|credential|credentials|authorization/i;
const KEY_IDENTIFIER_TEST = /(?:^|[_-])key(?:[_-]|$)/i;
const LEADING_DASHES = /^--?/;
const COOKIE_TOKEN = `(?:${UNTERMINATED_QUOTED}|(?:${BALANCED_SHELL_PART}|${HEADER_ESCAPED_CHAR}|['"\`](?=[^\\s;})\\]\\r\\n])|[^\\s;'"\`\\\\\\r\\n])+)`;
const COOKIE_PAIR = `[^\\s;=,'"\`\\r\\n]+=(?:${COOKIE_TOKEN})?`;

const AUTH_HEADER_QUOTED =
  /(["'])(\s*(?:proxy-)?authorization\s*:\s*)(?:\\[\s\S]|(?!\1)[^\\])*\1/gi;
const AUTH_HEADER_UNTERMINATED =
  /(["'])(\s*(?:proxy-)?authorization\s*:\s*)(?:\\[\s\S]|(?!\1)[^\\])*\\?$/gi;
const AUTH_HEADER_UNQUOTED =
  /(\b(?:proxy-)?authorization\s*:\s*)(?:(?:bearer|basic|digest|token)\s+)?[^\s,;'"`]+/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Digest)\s+[^\s,;'"`]+/gi;
const COOKIE_HEADER_QUOTED =
  /(["'])(\s*(?:set-)?cookie\s*:\s*)(?:\\[\s\S]|(?!\1)[^\\])*\1/gi;
const COOKIE_HEADER_UNTERMINATED =
  /(["'])(\s*(?:set-)?cookie\s*:\s*)(?:\\[\s\S]|(?!\1)[^\\])*\\?$/gi;
const COOKIE_HEADER_UNQUOTED = new RegExp(
  `(^|[^A-Za-z0-9_-])(cookie["']?\\s*:\\s*)${COOKIE_TOKEN}(?:\\s*;\\s*${COOKIE_PAIR})*`,
  "gi"
);
const SET_COOKIE_HEADER_UNQUOTED = new RegExp(
  `(^|[^A-Za-z0-9_-])(set-cookie["']?\\s*:\\s*)${COOKIE_TOKEN}(?:\\s*;\\s*(?:expires=[^;\\r\\n'"\`]+|(?:httponly|secure|partitioned)\\b|${COOKIE_PAIR}))*`,
  "gi"
);
const COOKIE_FLAG = new RegExp(
  `(^|[\\s;|&(])(-b|--cookie)(\\s+|=)(${FLAG_SHELL_WORD})`,
  "g"
);
const URL_WITH_AUTHORITY =
  /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)([^\s/?#'"`]+)/g;
const USER_PASSWORD_FLAG = new RegExp(
  `(^|[\\s;|&(])(-u|--user)(\\s+|=)(${FLAG_SHELL_WORD})`,
  "gi"
);
const SECRET_FLAG_KEY = /(?<=^|[\s;|&(])(--?[A-Za-z0-9_][A-Za-z0-9_-]*)(\s+)/gi;
const SECRET_ASSIGNMENT_KEY =
  /(?<![A-Za-z0-9_-])((?:--?)?[A-Za-z0-9_][A-Za-z0-9_-]*)(["']?\s*[:=]\s*)/gi;

function isSecretIdentifier(rawIdentifier: string): boolean {
  const identifier = rawIdentifier.replace(LEADING_DASHES, "");
  return (
    SECRET_TERM_TEST.test(identifier) || KEY_IDENTIFIER_TEST.test(identifier)
  );
}

function redactKeyValuePairs(
  text: string,
  keyPattern: RegExp,
  valueSource: string
): string {
  const keyRegex = new RegExp(keyPattern.source, keyPattern.flags);
  const valueRegex = new RegExp(valueSource, "y");
  let cursor = 0;
  let output = "";
  let changed = false;

  for (const match of text.matchAll(keyRegex)) {
    const matchIndex = match.index;
    if (matchIndex < cursor) {
      continue;
    }
    const [fullMatch, rawKey] = match;
    if (rawKey === undefined || !isSecretIdentifier(rawKey)) {
      continue;
    }
    const valueStart = matchIndex + fullMatch.length;
    valueRegex.lastIndex = valueStart;
    if (!valueRegex.test(text)) {
      continue;
    }
    output += `${text.slice(cursor, valueStart)}[redacted]`;
    cursor = valueRegex.lastIndex;
    changed = true;
  }

  return changed ? `${output}${text.slice(cursor)}` : text;
}

function regexRule(
  name: string,
  pattern: RegExp,
  replacement: string
): RedactionRule {
  return {
    apply: (text) => text.replace(pattern, replacement),
    name,
  };
}

function redactUrlCredentials(text: string): string {
  return text.replace(
    URL_WITH_AUTHORITY,
    (match, scheme: string, authority: string) => {
      const at = authority.lastIndexOf("@");
      if (at <= 0) {
        return match;
      }
      return `${scheme}[redacted]${authority.slice(at)}`;
    }
  );
}

function redactFlagWithDelimiter(
  text: string,
  pattern: RegExp,
  delimiter: string
): string {
  return text.replace(
    pattern,
    (match, prefix: string, flag: string, sep: string, word: string) => {
      if ((sep !== "=" && word.startsWith("--")) || !word.includes(delimiter)) {
        return match;
      }
      return `${prefix}${flag}${sep}[redacted]`;
    }
  );
}

const REDACTION_RULES: readonly RedactionRule[] = [
  regexRule(
    "quoted-authorization-header",
    AUTH_HEADER_QUOTED,
    "$1$2[redacted]$1"
  ),
  regexRule(
    "unterminated-authorization-header",
    AUTH_HEADER_UNTERMINATED,
    "$1$2[redacted]"
  ),
  regexRule(
    "unquoted-authorization-header",
    AUTH_HEADER_UNQUOTED,
    "$1[redacted]"
  ),
  regexRule("authorization-scheme", AUTH_SCHEME, "$1 [redacted]"),
  regexRule("quoted-cookie-header", COOKIE_HEADER_QUOTED, "$1$2[redacted]$1"),
  regexRule(
    "unterminated-cookie-header",
    COOKIE_HEADER_UNTERMINATED,
    "$1$2[redacted]"
  ),
  regexRule("unquoted-cookie-header", COOKIE_HEADER_UNQUOTED, "$1$2[redacted]"),
  regexRule(
    "unquoted-set-cookie-header",
    SET_COOKIE_HEADER_UNQUOTED,
    "$1$2[redacted]"
  ),
  {
    apply: (text) => redactFlagWithDelimiter(text, COOKIE_FLAG, "="),
    name: "cookie-flag",
  },
  { apply: redactUrlCredentials, name: "url-credentials" },
  {
    apply: (text) => redactFlagWithDelimiter(text, USER_PASSWORD_FLAG, ":"),
    name: "user-password-flag",
  },
  {
    apply: (text) =>
      redactKeyValuePairs(text, SECRET_FLAG_KEY, SECRET_FLAG_VALUE),
    name: "secret-flag",
  },
  {
    apply: (text) =>
      redactKeyValuePairs(text, SECRET_ASSIGNMENT_KEY, SECRET_VALUE),
    name: "secret-assignment",
  },
];

export function redactSecrets(text: string): string {
  let result = text;
  for (const rule of REDACTION_RULES) {
    result = rule.apply(result);
  }
  return result;
}

const MAX_SUMMARY = 240;
const MAX_DETAIL = 2000;
const TRUNCATION_MARKER = "… [truncated]";

function assertMaxLength(maxLength: number): void {
  if (
    maxLength !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(maxLength) || maxLength < 1)
  ) {
    throw new Error(
      "Harness summary length must be a positive safe integer or Infinity."
    );
  }
}

export function summarizeHarnessInput(input: unknown): string {
  if (typeof input === "string") {
    return `[string: ${input.length} characters]`;
  }
  if (!input || typeof input !== "object") {
    return `[${input === null ? "null" : typeof input}]`;
  }
  if (Array.isArray(input)) {
    return `[array: ${input.length} items]`;
  }
  const keys = Object.keys(input)
    .slice(0, 12)
    .map((key) => key.slice(0, 40));
  return redactHarnessSummary(`fields: ${keys.join(", ")}`);
}

export function redactHarnessSummary(
  summary: string,
  maxLength = MAX_SUMMARY
): string {
  assertMaxLength(maxLength);
  return redactSecrets(summary).slice(0, maxLength);
}

export function redactHarnessDetail(
  detail: string,
  maxLength = MAX_DETAIL
): string {
  assertMaxLength(maxLength);
  const redacted = redactSecrets(detail);
  if (redacted.length <= maxLength) {
    return redacted;
  }
  if (maxLength <= TRUNCATION_MARKER.length) {
    return TRUNCATION_MARKER.slice(0, maxLength);
  }
  return `${redacted.slice(0, maxLength - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}
