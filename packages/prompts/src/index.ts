export type {
  Reference,
  Referenceable,
  ReferenceKind,
  ReferenceSource,
} from "@foundry/core/agents";
// biome-ignore lint/performance/noBarrelFile: This is the exported @foundry/prompts public API.
export { isReferenceable, REFERENCE } from "@foundry/core/agents";
export type { CheckOptions } from "./check";
export { check } from "./check";
export type {
  Diagnostic,
  DiagnosticCode,
  DiagnosticSeverity,
} from "./diagnose";
export type {
  DialectLocations,
  DialectSpec,
  FallbackRenderer,
  ScopedLocations,
  WriteContext,
} from "./dialect";
export { Dialect, direct, foundry, proseFallback } from "./dialect";
export { frontmatterLength } from "./frontmatter";
export { HIGHLIGHT_SCOPES } from "./highlight";
export type { Interpolation, PromptSegment } from "./interpolate";
export type {
  AgentMentionSpec,
  BareAgentMentionSpec,
  EscapeSpec,
  InvocationSpec,
  MatchContext,
  MentionSpec,
  Notation,
  NotationMatch,
  PlaceholderForm,
  PlaceholderSpec,
  ShellSpec,
  Surface,
  VariableSpec,
} from "./notation";
export { notation } from "./notation";
export { cookedToRaw } from "./offsets";
export type { PlainToken, ReferenceToken, Token, TokenKind } from "./parser";
export { Parser } from "./parser";
export type {
  PromptBuilder,
  PromptOptions,
  PromptTag,
  RenderOptions,
} from "./prompt";
export {
  isPrompt,
  Prompt,
  PromptError,
  prompt,
  RenderedPrompt,
} from "./prompt";
export type {
  AssembleRenderOptions,
  Prompts,
  PromptsBase,
  PromptsOptions,
  ReservedKey,
  Tag,
} from "./prompts";
export { assemble } from "./prompts";
export type {
  ArgumentSelector,
  InvocationKind,
  Invoked,
  LocatedPromptReference,
  PromptReference,
  PromptReferenceKind,
} from "./reference";
export { isPromptReference, ref, referenceOf } from "./reference";
export type { Membership, PromptNames, PromptSource } from "./source";
export { isSource, layered, namesSource } from "./source";
export type { Span } from "./spans";
