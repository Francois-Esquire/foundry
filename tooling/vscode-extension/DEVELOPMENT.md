# Developing Foundry Prompts for VS Code

Internal monorepo notes for building, testing, developing, and releasing
`@foundry/vscode-extension` (`tooling/vscode-extension`). For end-user usage
and settings, see [`README.md`](./README.md).

## Build and test locally

From the repository root:

```sh
bun install --frozen-lockfile
bun run test --filter=@foundry/vscode-extension
```

Testing builds `tooling/vscode-extension/dist/prompts.vsix` first. From
`tooling/vscode-extension/`, `bun run editor:install` builds the VSIX and
installs it into VS Code, replacing any earlier copy.

The workspace package `@foundry/vscode-extension` is private and never goes to
npm. `scripts/package.ts` stages the Marketplace manifest as `prompts` and
ships only the grammars, bundled client and server (`dist/extension.cjs`,
`dist/server.cjs`), `foundry.png`, `README.md`, `LICENSE`, and `CHANGELOG.md`
(excluding `DEVELOPMENT.md` and dev files via `.vscodeignore`). README images
resolve from GitHub at the packaged commit. `dist/extension.json` records the
Marketplace identity, source commit, clean-source status, and VSIX SHA-256
digest.

## Debug in VS Code

Run `bun run build` in `tooling/vscode-extension/`, then launch the **"Prompts
extension"** debug configuration (`F5`) from the repository root. It opens an
Extension Development Host with only this extension loaded on `fixtures/`.

After editing grammar rules, run `bun run grammar` here, then run **Developer:
Reload Window** in the host window. Use **Developer: Inspect Editor Tokens and
Scopes** to inspect scopes and semantic tokens under the cursor.

## Grammars

The extension and both Foundry sites share `@foundry/prompts/grammar`. Edit
rules in `packages/prompts/src/grammar.ts` and run `bun run grammar` in
`tooling/vscode-extension/` to regenerate `syntaxes/`. `package.json` supplies
the VS Code injection targets.

The tests run each generated grammar through a TextMate engine (Shiki) and
compare highlighted spans against `Parser`, verifying that every reference kind
renders distinctly from surrounding text in Dark+, Light+, and GitHub themes.
Known single-line TextMate grammar differences from `Parser` (tracked in
`src/test/grammar.test.ts`):

- A command opens a message only on the backtick's own line.
- A sigil directly after `${…}` is not read as a reference.
- `\$ARGUMENTS` is not read as a placeholder.

## Releases

Release Please versions this extension independently (`vscode-extension`,
tagged `vscode-extension-v<version>`). CI builds and tests each VSIX, GitHub
Releases attach it, and the VS Code Marketplace receives those exact bytes
after approval. See
[`tooling/release/README.md`](../release/README.md#publishing-the-vs-code-extension)
for the full release and one-time Marketplace setup runbook.
