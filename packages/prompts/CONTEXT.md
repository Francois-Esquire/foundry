# Prompts

The prompts package authors, renders, parses, and checks prompts across CLI
harness and direct dialects. These are the terms its interface, its
diagnostics, and its tests use.

## Language

### What is written

**Prompt**:
An immutable, composable authored prompt value: ordered text and typed
reference segments, independent of any one dialect. Bare ``prompt`...` `` is
the canonical authoring tag (Foundry dialect, analogous to `gql` / `glsl`),
recognized inline across JS/TS files by `@foundry/linting` and
`tooling/vscode-extension`. A prompt nests cleanly inside another prompt
without flattening its references, carries deterministic structural identity,
and compiles against any dialect via `render`. Application hosts (such as
Marbles) keep `PromptSource`, `assemble`, and dialect compilation internal
rather than exposing a consumer-facing scoping API—authors should only need
`prompt` (and `type Prompt` / `PromptError`).
_Avoid_: instruction, query, input, message (that is a surface), portable prompt

**Rendered prompt**:
The compiled result of rendering a prompt for one dialect on one surface:
the rendered text, its tokens, everything the dialect reads as a reference,
and its live diagnostics against what exists.
_Avoid_: output, compiled string

**Dialect**:
The grammar one harness reads and writes a prompt with, plus its built-ins
and fallback rendering rules. `foundry` is the base authoring dialect (`$skill`,
`@file`, `@"agent (agent)"`, `/command`, `$ARGUMENTS`, `${VAR}`, `` !`cmd` ``)
that `prompt` parses directly; `direct` is the prose dialect for API models
without harness notation. Stock harness dialects (`antigravity`, `claude-code`,
`codex`, `grok`, `hermes`, `opencode`, `pi`) live at opt-in `./providers/*`
subpaths (aggregated by `./providers`, with TextMate grammars at `./grammar`).
A value; it reads no text on its own.
_Avoid_: syntax, language, flavor, mode

**Notation**:
One construct a dialect recognizes: a sigil, what may follow it, where it may
sit, and the reference it stands for. A dialect is an ordered list of
notations; the first that matches wins.
_Avoid_: rule, pattern, token type, mini syntax

**Sigil**:
The leading character(s) that open a notation, such as `/`, `@`, `$`,
`/skill:`, or `` !` ``.
_Avoid_: prefix, trigger, marker

**Surface**:
Where a prompt is read. A **message** is sent to the harness as a turn or
system prompt. A **template** is a file the harness expands first: a
`SKILL.md`, a command file, a custom prompt, a prompt template. Some notation
is only substituted inside a template.
_Avoid_: context, mode, scope

### What is meant

**Prompt reference**:
What a notation or interpolated reference points at, independent of how it
was written. One vocabulary across every dialect, so a consumer reasons about
"a skill reference" without knowing whether it renders as `/name`, `$name`,
`/skill:name`, or `skill "name"`.
_Avoid_: mention (that is one notation), link, symbol

**Prompt reference kind**:
The sort of thing referred to. **Skill**: a named capability the harness
loads. **Agent**: a subagent. **File**: a path in the workspace. **MCP**: a
named MCP server. **Command**: an action the harness performs itself.
**Template**: a saved prompt the harness expands. **Argument**: a placeholder
filled from the invocation that expanded the template. **Variable**: a value
the harness provides when it expands a template. **Shell**: a command run in
the shell.
_Avoid_: type, category, entity

**Name**:
The identifier a reference resolves by, namespace included
(`plugin:skill`). A file's name is its path.
_Avoid_: id, key, slug

**Origin**:
How a reference got into a rendered prompt: **text** when the author wrote the
notation, **symbol** when a typed reference or referenceable value was
interpolated.
_Avoid_: source (that is what exists), provenance

**Referenceable**:
A value that knows the reference it is, through the reference protocol, a
well-known symbol. A virtual skill, a code-declared agent, an MCP server.
Interpolated, it is written in the target dialect's notation; statically, the
type checker resolves it. The generic reference vocabulary, this included, is
defined in `@foundry/core/agents`; the prompt-only kinds are defined here.
_Avoid_: macro, handle, token

### What exists

**Prompts**:
One assembled object a host builds for its configured dialects and live
prompt sources: a tag per dialect, a `render` entry point for any dialect,
and the source layers that say what exists.
_Avoid_: catalog, registry, syntax, manager, context

**Tag**:
Authors and immediately renders a prompt in one dialect against an assembled
`Prompts` instance, such as `prompts.claude`. A template tag, and also
callable with plain text.
_Avoid_: builder, factory, template

**Prompt source**:
One layer of what exists: a skill registry, an agent source, an MCP registry,
a file checker. It answers whether it covers a kind and whether it has a name.
A reference resolves when any layer has it; a kind is validated when any layer
covers it. Layers compose into one source; `referenceSource` in
`@foundry/core/agents` builds one from a predicate per kind.
_Avoid_: provider, adapter (that is its role, not its name here), backend,
catalog alone (the models package has a model catalog, Marbles an authoring
catalog)

**Built-ins**:
The names a harness knows without any layer: its own commands, the
variables it substitutes. A dialect's own layer, beneath the host's, so
rendering and checking consult both and the parser matches a built-in command
by it.
_Avoid_: defaults, known names, reserved words

**Strict**:
A mode that throws a `PromptError` instead of returning a rendered prompt
with error-severity diagnostics.
_Avoid_: validation mode, fail-fast, assert

### What comes out

**Parser**:
Turns text into tokens for one dialect, and nothing else.
_Avoid_: lexer, scanner (internal), tokenizer

**Token**:
One scanned piece of the prompt with its span: a reference, an escape,
plain text, or, when a template is read statically, a hole where an
interpolation sits. A reference token carries the reference and the
notation that read it; the rest carry neither. Tokens cover the text
contiguously. A highlighter needs only tokens.
_Avoid_: lexeme, node, segment

**Hole**:
Where an interpolation sits when a template is read statically. No
notation spans one; a tool reports it as dynamic, never unknown.
_Avoid_: placeholder (that is an argument), slot, expression

**Span**:
A half-open character range `[start, end)` into the rendered prompt text.
_Avoid_: range, location, position

**Diagnostic**:
One finding about a rendered prompt: a code, a severity, a span, and the
reference it concerns. **Unresolved reference**: no layer and no built-in has
the name. **Foreign notation**: a skill or agent the host has, written with
another dialect's sigil. **Template-only**: notation that is only substituted
in a template, found in a message. **Consumed by harness**: the message is
acted on by the harness and never reaches the model. **Unsupported
reference**: an interpolated reference the dialect cannot write at that
position or kind, so it falls back to semantic plain text. **Misread
reference**: an interpolated reference the dialect wrote, then read back as a
different reference, so the harness would do something else.
_Avoid_: error (that is a severity), warning, issue, lint
