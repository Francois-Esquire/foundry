import { basename, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { TokenKind } from "@foundry/prompts";
import {
  type Connection,
  DiagnosticSeverity,
  DidChangeConfigurationNotification,
  DidChangeWatchedFilesNotification,
  type Disposable,
  type FileSystemWatcher,
  SemanticTokensBuilder,
  type SemanticTokensLegend,
  TextDocumentSyncKind,
  TextDocuments,
  WatchKind,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  promptNames,
  type SourceSettings,
  sourceDirectories,
  sourceSettings,
} from "./sources";
import { checkTemplate, templateDialect, tokenizeTemplate } from "./template";

const SEVERITY = {
  error: DiagnosticSeverity.Error,
  info: DiagnosticSeverity.Information,
  warning: DiagnosticSeverity.Warning,
} as const;

const SECTION = "foundry.prompts";

export const SEMANTIC_TOKEN_TYPES = [
  "promptAgent",
  "promptArgument",
  "promptCommand",
  "promptEscape",
  "promptFile",
  "promptMcp",
  "promptShell",
  "promptSkill",
  "promptTemplate",
  "promptVariable",
] as const;

const TOKEN_KIND_INDEX: Readonly<Partial<Record<TokenKind, number>>> = {
  agent: 0,
  argument: 1,
  command: 2,
  escape: 3,
  file: 4,
  mcp: 5,
  shell: 6,
  skill: 7,
  template: 8,
  variable: 9,
};

const SEMANTIC_TOKENS_LEGEND: SemanticTokensLegend = {
  tokenModifiers: [],
  tokenTypes: [...SEMANTIC_TOKEN_TYPES],
};

function watchersOf(directory: string): FileSystemWatcher[] {
  const baseUri = pathToFileURL(dirname(directory)).href;
  const name = basename(directory);
  return [name, `${name}/*`].map((pattern) => ({
    globPattern: { baseUri, pattern },
    kind: WatchKind.Create + WatchKind.Delete,
  }));
}

export function serve(connection: Connection): void {
  const documents = new TextDocuments(TextDocument);
  let folders: readonly string[] = [];
  let roots: ReadonlyMap<string, SourceSettings> = new Map();
  let watching: Disposable | undefined;
  let configurable = false;
  let watchable = false;
  let tracksFolders = false;
  let canRefreshTokens = false;

  async function load(): Promise<void> {
    const found = new Map<string, SourceSettings>();
    for (const folder of folders) {
      found.set(
        folder,
        sourceSettings(
          configurable
            ? await connection.workspace.getConfiguration({
                scopeUri: folder,
                section: SECTION,
              })
            : undefined
        )
      );
    }
    roots = found;
    watching?.dispose();
    watching = watchable
      ? await connection.client.register(
          DidChangeWatchedFilesNotification.type,
          {
            watchers: [...found].flatMap(([folder, settings]) =>
              sourceDirectories(settings, fileURLToPath(folder)).flatMap(
                watchersOf
              )
            ),
          }
        )
      : undefined;
  }

  let loaded = new Promise<void>((settle) => {
    connection.onInitialized(() => {
      if (configurable) {
        connection.client.register(DidChangeConfigurationNotification.type, {
          section: SECTION,
        });
      }
      if (tracksFolders) {
        connection.workspace.onDidChangeWorkspaceFolders((change) => {
          const removed = new Set(change.removed.map((folder) => folder.uri));
          folders = [
            ...folders.filter((folder) => !removed.has(folder)),
            ...change.added.map((folder) => folder.uri),
          ];
          reload();
        });
      }
      settle(load());
    });
  });

  function rootOf(uri: string): string | undefined {
    let nearest: string | undefined;
    for (const folder of roots.keys()) {
      if (
        uri.startsWith(`${folder}/`) &&
        folder.length > (nearest?.length ?? -1)
      ) {
        nearest = folder;
      }
    }
    return nearest;
  }

  function sourcesFor(uri: string) {
    const root = rootOf(uri);
    const settings = root === undefined ? undefined : roots.get(root);
    return root === undefined || settings === undefined
      ? undefined
      : promptNames(settings, fileURLToPath(root));
  }

  async function publish(uri: string): Promise<void> {
    const dialect = templateDialect(decodeURIComponent(new URL(uri).pathname));
    if (dialect === undefined) {
      return;
    }
    await loaded;
    const document = documents.get(uri);
    if (document === undefined) {
      return;
    }
    const sources = sourcesFor(uri);
    connection.sendDiagnostics({
      diagnostics: checkTemplate(dialect, document.getText(), sources).map(
        (found) => ({
          code: found.code,
          message: found.message,
          range: {
            end: document.positionAt(found.span.end),
            start: document.positionAt(found.span.start),
          },
          severity: SEVERITY[found.severity],
          source: "foundry/prompts",
        })
      ),
      uri,
    });
  }

  function publishAll(): void {
    for (const document of documents.all()) {
      publish(document.uri);
    }
    if (canRefreshTokens) {
      connection.languages.semanticTokens.refresh();
    }
  }

  function reload(): void {
    loaded = loaded.then(load);
    publishAll();
  }

  connection.languages.semanticTokens.on(async (params) => {
    const { uri } = params.textDocument;
    const dialect = templateDialect(decodeURIComponent(new URL(uri).pathname));
    if (dialect === undefined) {
      return { data: [] };
    }
    await loaded;
    const document = documents.get(uri);
    if (document === undefined) {
      return { data: [] };
    }
    const builder = new SemanticTokensBuilder();
    const tokens = tokenizeTemplate(
      dialect,
      document.getText(),
      sourcesFor(uri)
    );
    for (const token of tokens) {
      const typeIndex = TOKEN_KIND_INDEX[token.kind];
      if (typeIndex === undefined) {
        continue;
      }
      const start = document.positionAt(token.span.start);
      const end = document.positionAt(token.span.end);
      if (start.line === end.line) {
        builder.push(
          start.line,
          start.character,
          end.character - start.character,
          typeIndex,
          0
        );
      }
    }
    return builder.build();
  });

  connection.onInitialize((params) => {
    const { workspace } = params.capabilities;
    configurable = workspace?.configuration === true;
    tracksFolders = workspace?.workspaceFolders === true;
    watchable =
      workspace?.didChangeWatchedFiles?.dynamicRegistration === true &&
      workspace.didChangeWatchedFiles.relativePatternSupport === true;
    canRefreshTokens = workspace?.semanticTokens?.refreshSupport === true;
    folders = (params.workspaceFolders ?? []).map((folder) => folder.uri);
    return {
      capabilities: {
        semanticTokensProvider: {
          full: true,
          legend: SEMANTIC_TOKENS_LEGEND,
        },
        textDocumentSync: TextDocumentSyncKind.Incremental,
        workspace: {
          workspaceFolders: { changeNotifications: true, supported: true },
        },
      },
    };
  });

  connection.onDidChangeConfiguration(reload);
  connection.onDidChangeWatchedFiles(publishAll);
  documents.onDidChangeContent(({ document }) => publish(document.uri));

  documents.onDidClose(({ document }) => {
    connection.sendDiagnostics({ diagnostics: [], uri: document.uri });
  });

  documents.listen(connection);
  connection.listen();
}
