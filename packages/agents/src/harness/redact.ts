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
const SECRET_TERM =
  "(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|auth[_-]?key|token|password|passwd|passphrase|secret|credential|credentials|authorization)";
const SECRET_IDENTIFIER = `(?:[A-Za-z0-9_-]*${SECRET_TERM}[A-Za-z0-9_-]*|(?:[A-Za-z0-9_-]+[_-])?key(?:[_-][A-Za-z0-9_-]+)?)`;
const COOKIE_TOKEN = `(?:${UNTERMINATED_QUOTED}|(?:${BALANCED_SHELL_PART}|${HEADER_ESCAPED_CHAR}|['"\`](?=[^\\s;})\\]\\r\\n])|[^\\s;'"\`\\\\\\r\\n])+)`;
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
const COOKIE_FLAG = new RegExp(
  `(^|[\\s;|&(])(-b|--cookie)(\\s+|=)(${FLAG_SHELL_WORD})`,
  "g"
);
const URL_WITH_AUTHORITY = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#'"`]+)/g;
const USER_PASSWORD_FLAG = new RegExp(
  `(^|[\\s;|&(])(-u|--user)(\\s+|=)(${FLAG_SHELL_WORD})`,
  "gi"
);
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
  {
    apply: (text) => redactFlagWithDelimiter(text, COOKIE_FLAG, "="),
    name: "cookie-flag",
  },
  { apply: redactUrlCredentials, name: "url-credentials" },
  {
    apply: (text) => redactFlagWithDelimiter(text, USER_PASSWORD_FLAG, ":"),
    name: "user-password-flag",
  },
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
