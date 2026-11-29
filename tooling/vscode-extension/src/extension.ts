import type { ExtensionContext } from "vscode";
import { LanguageClient, TransportKind } from "vscode-languageclient/node";

const TEMPLATE_LANGUAGES = [
  "markdown",
  "prompt",
  "instructions",
  "chatagent",
  "skill",
];

let client: LanguageClient | undefined;

export async function activate(context: ExtensionContext): Promise<void> {
  client = new LanguageClient(
    "foundry.prompts",
    "Foundry Prompts",
    {
      module: context.asAbsolutePath("dist/server.cjs"),
      transport: TransportKind.stdio,
    },
    {
      documentSelector: TEMPLATE_LANGUAGES.map((language) => ({
        language,
        scheme: "file",
      })),
    }
  );
  await client.start();
}

export async function deactivate(): Promise<void> {
  await client?.dispose();
  client = undefined;
}
