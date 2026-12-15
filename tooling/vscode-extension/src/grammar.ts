import {
  markdownInjection,
  promptGrammar,
  typescriptInjection,
} from "@foundry/prompts/grammar";

// VS Code reads injection targets from the extension manifest.
function injectionFile({
  $schema,
  injectionSelector,
  patterns,
  repository,
  scopeName,
}: typeof typescriptInjection | typeof markdownInjection) {
  return {
    $schema,
    injectionSelector,
    patterns,
    ...(Object.keys(repository).length > 0 && { repository }),
    scopeName,
  };
}

export function grammars() {
  return {
    "prompt.tmLanguage.json": promptGrammar,
    "prompts.markdown.tmLanguage.json": injectionFile(markdownInjection),
    "prompts.typescript.tmLanguage.json": injectionFile(typescriptInjection),
  };
}
