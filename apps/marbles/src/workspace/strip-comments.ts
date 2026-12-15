const CONTROL_CONDITION_KEYWORDS = new Set(["for", "if", "while", "with"]);
const REGEX_PRECEDING_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);
const REGEX_PRECEDING_CHARS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);
const JS_IDENT_START = /[A-Za-z_$]/;
const JS_IDENT_CONT = /[A-Za-z0-9_$]/;
const JS_WHITESPACE = /\s/;

class JsCommentStripper {
  #canStartRegex = true;
  #i = 0;
  #lastKeyword: string | undefined;
  readonly #out: string[] = [];
  readonly #parenConditionStack: boolean[] = [];
  readonly #source: string;
  readonly #templateBraces: number[] = [];

  constructor(source: string) {
    this.#source = source;
  }

  run(): string {
    while (this.#i < this.#source.length) {
      this.#step();
    }
    return this.#out.join("");
  }

  #step(): void {
    const ch = this.#source[this.#i] ?? "";
    const next = this.#source[this.#i + 1];
    if (ch === "/" && next === "/") {
      this.#readLineComment();
    } else if (ch === "/" && next === "*") {
      this.#readBlockComment();
    } else if (ch === "'" || ch === '"') {
      this.#readString(ch);
    } else if (ch === "`") {
      this.#lastKeyword = undefined;
      this.#out.push("`");
      this.#i += 1;
      this.#readTemplateChunk();
    } else if (ch === "/" && this.#canStartRegex) {
      this.#readRegex();
    } else if ((ch === "{" || ch === "}") && this.#templateBraces.length > 0) {
      this.#readTemplateBrace(ch);
    } else if (JS_IDENT_START.test(ch)) {
      this.#readIdent();
    } else {
      this.#readOther(ch);
    }
  }

  #readOther(ch: string): void {
    this.#out.push(ch);
    this.#i += 1;
    if (JS_WHITESPACE.test(ch)) {
      return;
    }
    if (ch === "(") {
      this.#parenConditionStack.push(
        this.#lastKeyword !== undefined &&
          CONTROL_CONDITION_KEYWORDS.has(this.#lastKeyword)
      );
      this.#canStartRegex = true;
    } else if (ch === ")") {
      this.#canStartRegex = this.#parenConditionStack.pop() ?? false;
    } else if (ch === "}") {
      this.#canStartRegex = true;
    } else {
      this.#canStartRegex = REGEX_PRECEDING_CHARS.has(ch);
    }
    this.#lastKeyword = undefined;
  }

  #readLineComment(): void {
    this.#out.push("  ");
    this.#i += 2;
    while (this.#i < this.#source.length && this.#source[this.#i] !== "\n") {
      this.#out.push(" ");
      this.#i += 1;
    }
  }

  #readBlockComment(): void {
    this.#out.push("  ");
    this.#i += 2;
    while (this.#i < this.#source.length) {
      if (this.#source[this.#i] === "*" && this.#source[this.#i + 1] === "/") {
        this.#out.push("  ");
        this.#i += 2;
        return;
      }
      this.#out.push(this.#source[this.#i] === "\n" ? "\n" : " ");
      this.#i += 1;
    }
  }

  #readString(quote: string): void {
    this.#lastKeyword = undefined;
    this.#out.push(quote);
    this.#i += 1;
    while (this.#i < this.#source.length) {
      const ch = this.#source[this.#i] ?? "";
      if (ch === "\\" && this.#i + 1 < this.#source.length) {
        this.#out.push(ch, this.#source[this.#i + 1] ?? "");
        this.#i += 2;
        continue;
      }
      this.#out.push(ch);
      this.#i += 1;
      if (ch === quote || ch === "\n") {
        break;
      }
    }
    this.#canStartRegex = false;
  }

  #readRegex(): void {
    this.#lastKeyword = undefined;
    this.#out.push("/");
    this.#i += 1;
    let inClass = false;
    while (this.#i < this.#source.length) {
      const ch = this.#source[this.#i] ?? "";
      if (ch === "\\" && this.#i + 1 < this.#source.length) {
        this.#out.push(ch, this.#source[this.#i + 1] ?? "");
        this.#i += 2;
        continue;
      }
      this.#out.push(ch);
      this.#i += 1;
      if (ch === "[") {
        inClass = true;
      } else if (ch === "]") {
        inClass = false;
      } else if ((ch === "/" && !inClass) || ch === "\n") {
        break;
      }
    }
    this.#canStartRegex = false;
  }

  #readTemplateChunk(): void {
    while (this.#i < this.#source.length) {
      const ch = this.#source[this.#i] ?? "";
      if (ch === "\\" && this.#i + 1 < this.#source.length) {
        this.#out.push(ch, this.#source[this.#i + 1] ?? "");
        this.#i += 2;
        continue;
      }
      if (ch === "`") {
        this.#out.push("`");
        this.#i += 1;
        this.#canStartRegex = false;
        return;
      }
      if (ch === "$" && this.#source[this.#i + 1] === "{") {
        this.#out.push("${");
        this.#i += 2;
        this.#templateBraces.push(0);
        this.#canStartRegex = true;
        return;
      }
      this.#out.push(ch);
      this.#i += 1;
    }
  }

  #readTemplateBrace(ch: "{" | "}"): void {
    this.#lastKeyword = undefined;
    const top = this.#templateBraces.length - 1;
    const depth = this.#templateBraces[top] ?? 0;
    this.#out.push(ch);
    this.#i += 1;
    if (ch === "{") {
      this.#templateBraces[top] = depth + 1;
      this.#canStartRegex = true;
      return;
    }
    if (depth === 0) {
      this.#templateBraces.pop();
      this.#readTemplateChunk();
      return;
    }
    this.#templateBraces[top] = depth - 1;
    this.#canStartRegex = true;
  }

  #readIdent(): void {
    const start = this.#i;
    this.#i += 1;
    while (
      this.#i < this.#source.length &&
      JS_IDENT_CONT.test(this.#source[this.#i] ?? "")
    ) {
      this.#i += 1;
    }
    const word = this.#source.slice(start, this.#i);
    this.#out.push(word);
    this.#lastKeyword = word;
    this.#canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
  }
}

export function stripJsComments(source: string): string {
  return new JsCommentStripper(source).run();
}
