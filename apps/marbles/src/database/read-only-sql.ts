interface SqlToken {
  readonly kind:
    | "comma"
    | "ident"
    | "invalid"
    | "lparen"
    | "other"
    | "rparen"
    | "semi";
  readonly value: string;
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_CONT = /[A-Za-z0-9_$]/;
const WS = /\s/;
const INVALID_TOKEN: SqlToken = { kind: "invalid", value: "" };
const PUNCTUATION: Readonly<Record<string, SqlToken>> = {
  ",": { kind: "comma", value: "," },
  ";": { kind: "semi", value: ";" },
  "(": { kind: "lparen", value: "(" },
  ")": { kind: "rparen", value: ")" },
};

class SqlScanner {
  #pos = 0;
  readonly #sql: string;

  constructor(sql: string) {
    this.#sql = sql;
  }

  next(): SqlToken | undefined {
    if (!this.#skipTrivia()) {
      return INVALID_TOKEN;
    }
    if (this.#pos >= this.#sql.length) {
      return undefined;
    }
    const ch = this.#sql[this.#pos] ?? "";
    const punct = PUNCTUATION[ch];
    if (punct !== undefined) {
      this.#pos += 1;
      return punct;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      return this.#readQuoted(ch);
    }
    if (ch === "[") {
      return this.#readBracketed();
    }
    if (IDENT_START.test(ch)) {
      return this.#readIdent();
    }
    this.#pos += 1;
    return { kind: "other", value: ch };
  }

  skipRestOfParens(): boolean {
    let depth = 1;
    while (depth > 0) {
      const token = this.next();
      if (token === undefined || token.kind === "invalid") {
        return false;
      }
      if (token.kind === "lparen") {
        depth += 1;
      } else if (token.kind === "rparen") {
        depth -= 1;
      }
    }
    return true;
  }

  hasSingleStatementRemainder(): boolean {
    let depth = 0;
    let sawSemi = false;
    for (;;) {
      const token = this.next();
      if (token === undefined) {
        return depth === 0;
      }
      if (token.kind === "invalid" || sawSemi) {
        return false;
      }
      if (token.kind === "lparen") {
        depth += 1;
      } else if (token.kind === "rparen") {
        depth -= 1;
        if (depth < 0) {
          return false;
        }
      } else if (token.kind === "semi" && depth === 0) {
        sawSemi = true;
      }
    }
  }

  #skipTrivia(): boolean {
    while (this.#pos < this.#sql.length) {
      const ch = this.#sql[this.#pos] ?? "";
      if (WS.test(ch)) {
        this.#pos += 1;
      } else if (ch === "-" && this.#sql[this.#pos + 1] === "-") {
        const nl = this.#sql.indexOf("\n", this.#pos + 2);
        this.#pos = nl === -1 ? this.#sql.length : nl + 1;
      } else if (ch === "/" && this.#sql[this.#pos + 1] === "*") {
        const close = this.#sql.indexOf("*/", this.#pos + 2);
        if (close === -1) {
          return false;
        }
        this.#pos = close + 2;
      } else {
        break;
      }
    }
    return true;
  }

  #readBracketed(): SqlToken {
    const end = this.#sql.indexOf("]", this.#pos + 1);
    if (end === -1) {
      return INVALID_TOKEN;
    }
    const value = this.#sql.slice(this.#pos + 1, end);
    this.#pos = end + 1;
    return { kind: "ident", value };
  }

  #readIdent(): SqlToken {
    const start = this.#pos;
    this.#pos += 1;
    while (
      this.#pos < this.#sql.length &&
      IDENT_CONT.test(this.#sql[this.#pos] ?? "")
    ) {
      this.#pos += 1;
    }
    return {
      kind: "ident",
      value: this.#sql.slice(start, this.#pos).toLowerCase(),
    };
  }

  #readQuoted(quote: string): SqlToken {
    const start = this.#pos + 1;
    this.#pos = start;
    while (this.#pos < this.#sql.length) {
      if (this.#sql[this.#pos] === quote) {
        if (this.#sql[this.#pos + 1] === quote) {
          this.#pos += 2;
          continue;
        }
        const value = this.#sql.slice(start, this.#pos);
        this.#pos += 1;
        return { kind: quote === "'" ? "other" : "ident", value };
      }
      this.#pos += 1;
    }
    return INVALID_TOKEN;
  }
}

function consumeCteBody(scanner: SqlScanner): boolean {
  let token = scanner.next();
  if (token?.kind === "ident" && token.value === "not") {
    token = scanner.next();
    if (token?.kind !== "ident" || token.value !== "materialized") {
      return false;
    }
    token = scanner.next();
  } else if (token?.kind === "ident" && token.value === "materialized") {
    token = scanner.next();
  }
  return token?.kind === "lparen" && scanner.skipRestOfParens();
}

function consumeCteClause(
  scanner: SqlScanner,
  name: SqlToken | undefined
): boolean {
  if (name?.kind !== "ident") {
    return false;
  }
  let next = scanner.next();
  if (next?.kind === "lparen") {
    if (!scanner.skipRestOfParens()) {
      return false;
    }
    next = scanner.next();
  }
  return (
    next?.kind === "ident" && next.value === "as" && consumeCteBody(scanner)
  );
}

export function isReadOnlySql(sql: string): boolean {
  const scanner = new SqlScanner(sql);
  const first = scanner.next();
  if (first?.kind !== "ident") {
    return false;
  }
  if (first.value === "select" || first.value === "explain") {
    return scanner.hasSingleStatementRemainder();
  }
  if (first.value !== "with") {
    return false;
  }
  let name = scanner.next();
  if (name?.kind === "ident" && name.value === "recursive") {
    name = scanner.next();
  }
  while (consumeCteClause(scanner, name)) {
    const after = scanner.next();
    if (after?.kind === "comma") {
      name = scanner.next();
      continue;
    }
    return (
      after?.kind === "ident" &&
      after.value === "select" &&
      scanner.hasSingleStatementRemainder()
    );
  }
  return false;
}
