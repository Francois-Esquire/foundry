# @foundry/prompts

Composable, dialect-aware prompts across CLI harnesses and direct API models.
Each harness reads its own notation: Claude Code invokes a skill as `/name`,
Codex mentions one as `$name`, Pi loads one as `/skill:name`, and direct API
models read semantic prose (`skill "name"`, `` `AGENTS.md` ``). This package
provides one immutable `Prompt` Value Object that renders against any
`Dialect`, checks references against live `PromptSource` layers, and parses
prompts into contiguous tokens for linters and editors. The glossary is
`CONTEXT.md`.

Root `.` is 100% Web-standard with zero provider-specific code and zero
process-global singletons. Explicit exported subpaths:

- `@foundry/prompts` — core `prompt` tag, `foundry` / `direct` dialects, `assemble`, `ref`, `Parser`, `check`, `HIGHLIGHT_SCOPES`, and types
- `@foundry/prompts/grammar` — TextMate grammars (`promptGrammar`, `typescriptInjection`, `markdownInjection`)
- `@foundry/prompts/providers` — stock dialect registry (`STOCK_DIALECTS`, `STOCK_DIALECT_LIST`, `templateDialectForPath`, `StockDialectKey`)
- `@foundry/prompts/providers/antigravity`
- `@foundry/prompts/providers/claude-code`
- `@foundry/prompts/providers/codex`
- `@foundry/prompts/providers/grok`
- `@foundry/prompts/providers/hermes`
- `@foundry/prompts/providers/opencode`
- `@foundry/prompts/providers/pi`

The generic reference vocabulary (`Reference`, `ReferenceKind`,
`ReferenceSource`, `Referenceable`, `REFERENCE`, and `referenceSource`) lives
in `@foundry/core/agents`. This package extends it with prompt-only kinds
(`command`, `template`, `argument`, `variable`, `shell`) alongside `skill`,
`agent`, `file`, and `mcp`.

## Usage

Author dialect-independent prompts with the `prompt` template tag using
Foundry's base syntax (`$skill`, `@file`, `@"agent (agent)"`) and compose them
freely without flattening inner references:

```typescript
import { direct, prompt } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";

const header = prompt`Use $code-review on @src/auth.`;
const body = prompt`Ask @"reviewer (agent)".`;
const review = prompt`${header}\n${body}`;

review.references; // [skill("code-review"), file("src/auth"), agent("reviewer")]
review.render(claudeCode).text;
// 'Use /code-review on @src/auth.\nAsk @"reviewer (agent)".'
review.render(codex).text;
// 'Use $code-review on @src/auth.\nAsk agent "reviewer".'
review.render(pi).text;
// 'Use skill "code-review" on @src/auth.\nAsk agent "reviewer".'
review.render(direct).text;
// 'Use skill "code-review" on `src/auth`.\nAsk agent "reviewer".'
```

`render(dialect, { surface?, sources?, siblings?, strict? })` returns a
`RenderedPrompt` with `{ dialect, surface, text, tokens, references, diagnostics, ok }`.

### Assembling host prompts

Hosts with a known set of dialects and live `PromptSource` layers build an
explicit, scoped `Prompts` instance via `assemble(...)`:

```typescript
import { assemble, ref } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";
import { codex } from "@foundry/prompts/providers/codex";
import { pi } from "@foundry/prompts/providers/pi";

const mine = assemble({
  dialects: { claude: claudeCode, codex, pi },
  sources: [{ agent: ["reviewer"], skill: ["code-review", "review"] }],
  strict: false,
  surface: "message",
});

const rendered = mine.claude`Run /code-review on @src/auth and ask ${ref.agent("reviewer")}.`;
rendered.ok; // true
mine.render(review, codex); // renders a Prompt with mine's sources, siblings, and strict mode
```

`add`, `covers`, `has`, `remove`, `render`, `strict`, and `surface` are
reserved keys on assembled objects.

### References by value

A value implementing `[REFERENCE]()` (`Referenceable` from `@foundry/core/agents`)
— such as a skill or agent definition — interpolates directly into `prompt` or
any dialect tag. Plain objects without `[REFERENCE]` or a `ref.*` brand are
never mistaken for references.

```typescript
import { prompt, REFERENCE, type Referenceable } from "@foundry/prompts";
import { claudeCode } from "@foundry/prompts/providers/claude-code";

const reviewer: Referenceable<"agent"> = {
  [REFERENCE]: () => ({ kind: "agent", name: "reviewer" }),
};
prompt`Ask ${reviewer}`.render(claudeCode).text; // 'Ask @"reviewer (agent)"'
```

## Diagnostics

A closed set of codes:

- `unresolved-reference` (`error`): no source layer and no built-in has the name.
- `foreign-notation` (`error`): a known skill or agent written with a sibling dialect's sigil.
- `misread-reference` (`error`): an interpolated reference the dialect wrote, then read back as a different reference (e.g. `ref.skill("review")` at the start of a Claude Code prompt collides with the built-in `/review` command).
- `unsupported-reference` (`warning`): an interpolated reference the dialect cannot write at that position or kind, rendered using semantic fallback text instead of broken CLI notation (e.g. Pi's start-only `/skill:` mid-sentence, or an agent mention in Codex). `direct` is a prose dialect and emits no `unsupported-reference` warning.
- `template-only` (`warning`): notation substituted only in a template file, found on the `message` surface.
- `consumed-by-harness` (`warning`): a leading command or `!` shell line handled by the harness itself.

## Static analysis

`new Parser(dialect).tokenize(text)` returns contiguous tokens with `kind` and
`span`; `HIGHLIGHT_SCOPES` maps each kind to a TextMate scope.
`check(dialect, chunks, { siblings?, sources?, surface? })` tokenizes template
chunks (preserving zero-width `hole` tokens for interpolations) and returns
sorted diagnostics without importing any stock dialects by default.

## Syntax highlighting

`@foundry/prompts/grammar` exports the grammars used by the Foundry Prompts
extension. Load the host languages and both prompt grammars together when
creating the highlighter. Loading a host later can leave its tagged templates
highlighted as plain strings.

```ts
import { promptGrammar, typescriptInjection } from "@foundry/prompts/grammar";
import { createHighlighter } from "shiki";

const highlighter = await createHighlighter({
  langs: ["ts", "tsx", "js", "jsx", promptGrammar, typescriptInjection],
  themes: ["github-light"],
});
```

Use `HIGHLIGHT_SCOPES` from `@foundry/prompts` to style each reference kind.
For skill files, register `markdownInjection` with `promptGrammar` and a host
grammar scoped to `text.html.markdown.prompt`. Ordinary Markdown stays unchanged.

## Local checks

Tests live in `src/test/`. Run `bun run test` and `bun run typecheck` from
this package.
