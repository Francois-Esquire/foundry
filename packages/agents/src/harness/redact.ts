interface RedactionRule {
  readonly apply: (text: string) => string;
  readonly name: string;
}

const SECRET_VALUE =
  "(?:\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;'\"`]+)";
const SECRET_FLAG_VALUE =
  "(?:\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|(?!--)[^\\s,;'\"`]+)";
const SECRET_TERM =
  "(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|auth[_-]?key|token|password|passwd|passphrase|secret|credential|credentials|authorization)";
const SECRET_IDENTIFIER = `(?:[A-Za-z0-9_-]*${SECRET_TERM}[A-Za-z0-9_-]*|(?:[A-Za-z0-9_-]+[_-])?key(?:[_-][A-Za-z0-9_-]+)?)`;
const COOKIE_TOKEN =
  "(?:[^\\s;'\"`\\r\\n]+|\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*')+";
const COOKIE_PAIR = `[^\\s;=,'"\`\\r\\n]+=(?:${COOKIE_TOKEN})?`;

const AUTH_HEADER_QUOTED =
  /(["'])(\s*(?:proxy-)?authorization\s*:\s*)(?:\\.|(?!\1)[^\\])*\1/gi;
const AUTH_HEADER_UNQUOTED =
  /(\b(?:proxy-)?authorization\s*:\s*)(?:(?:bearer|basic|digest|token)\s+)?[^\s,;'"`]+/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Digest)\s+[^\s,;'"`]+/gi;
const COOKIE_HEADER_QUOTED =
  /(["'])(\s*(?:set-)?cookie\s*:\s*)(?:\\.|(?!\1)[^\\])*\1/gi;
const COOKIE_HEADER_UNQUOTED = new RegExp(
  `(^|[^A-Za-z0-9_-])(cookie["']?\\s*:\\s*)${COOKIE_TOKEN}(?:\\s*;\\s*${COOKIE_PAIR})*`,
  "gi"
);
const SET_COOKIE_HEADER_UNQUOTED = new RegExp(
  `(^|[^A-Za-z0-9_-])(set-cookie["']?\\s*:\\s*)${COOKIE_TOKEN}(?:\\s*;\\s*(?:expires=[^;\\r\\n'"\`]+|(?:httponly|secure|partitioned)\\b|${COOKIE_PAIR}))*`,
  "gi"
);
const COOKIE_FLAG =
  /(^|[\s;|&(])(-b|--cookie)(\s+|=)(?:"(?:\\.|[^"\\=])*=(?:\\.|[^"\\])*"|'(?:\\.|[^'\\=])*=(?:\\.|[^'\\])*'|(?!--)[^\s;'"`=]+=[^\s;'"`]*)/g;
const URL_WITH_AUTHORITY = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#'"`]+)/g;
const USER_PASSWORD_FLAG =
  /(^|[\s;|&(])(-u|--user)(\s+|=)(?:"(?:\\.|[^"\\:])*:(?:\\.|[^"\\])*"|'(?:\\.|[^'\\:])*:(?:\\.|[^'\\])*'|[^\s:'"`]*:[^\s'"`]+)/gi;
const SECRET_FLAG = new RegExp(
  `(^|[\\s;|&(])(--?${SECRET_IDENTIFIER})(\\s+)${SECRET_FLAG_VALUE}`,
  "gi"
);
const SECRET_ASSIGNMENT = new RegExp(
  `(^|[^A-Za-z0-9_])((?:--)?${SECRET_IDENTIFIER})(["']?\\s*[:=]\\s*)${SECRET_VALUE}`,
  "gi"
);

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

const REDACTION_RULES: readonly RedactionRule[] = [
  regexRule(
    "quoted-authorization-header",
    AUTH_HEADER_QUOTED,
    "$1$2[redacted]$1"
  ),
  regexRule(
    "unquoted-authorization-header",
    AUTH_HEADER_UNQUOTED,
    "$1[redacted]"
  ),
  regexRule("authorization-scheme", AUTH_SCHEME, "$1 [redacted]"),
  regexRule("quoted-cookie-header", COOKIE_HEADER_QUOTED, "$1$2[redacted]$1"),
  regexRule("unquoted-cookie-header", COOKIE_HEADER_UNQUOTED, "$1$2[redacted]"),
  regexRule(
    "unquoted-set-cookie-header",
    SET_COOKIE_HEADER_UNQUOTED,
    "$1$2[redacted]"
  ),
  regexRule("cookie-flag", COOKIE_FLAG, "$1$2$3[redacted]"),
  { apply: redactUrlCredentials, name: "url-credentials" },
  regexRule("user-password-flag", USER_PASSWORD_FLAG, "$1$2$3[redacted]"),
  regexRule("secret-flag", SECRET_FLAG, "$1$2$3[redacted]"),
  regexRule("secret-assignment", SECRET_ASSIGNMENT, "$1$2$3[redacted]"),
];

export function redactSecrets(text: string): string {
  let result = text;
  for (const rule of REDACTION_RULES) {
    result = rule.apply(result);
  }
  return result;
}
