import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DidChangeConfigurationNotification,
  DidChangeTextDocumentNotification,
  DidChangeWatchedFilesNotification,
  DidChangeWorkspaceFoldersNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  FileChangeType,
  InitializedNotification,
  InitializeRequest,
  SemanticTokensRequest,
} from "vscode-languageserver/node";
import { SEMANTIC_TOKEN_TYPES } from "../language-server";
import {
  installedServer,
  launchServer,
  temporaryDirectory,
} from "./helpers/editor";

const CLAUDE_WORKSPACE = {
  ".claude/agents/reviewer.md": "Reviews a diff.\n",
  ".claude/skills/review/SKILL.md": "Review a change.\n",
};

interface Folder {
  readonly files: Record<string, string>;
  readonly settings?: unknown;
}

async function openFolders(folders: readonly Folder[]) {
  const settings = new Map<string, unknown>();
  const directories = folders.map((folder) => {
    const directory = temporaryDirectory(folder.files);
    settings.set(pathToFileURL(directory).href, folder.settings);
    return directory;
  });
  const uris = [...settings.keys()];
  const editor = launchServer(installedServer(), (folder) =>
    folder === undefined ? undefined : settings.get(folder)
  );
  await editor.connection.sendRequest(InitializeRequest.type, {
    capabilities: {
      workspace: {
        configuration: true,
        didChangeWatchedFiles: {
          dynamicRegistration: true,
          relativePatternSupport: true,
        },
        workspaceFolders: true,
      },
    },
    processId: null,
    rootUri: uris[0] ?? null,
    workspaceFolders: uris.map((uri, index) => ({
      name: `folder-${index}`,
      uri,
    })),
  });
  await editor.connection.sendNotification(InitializedNotification.type, {});
  const open = async (path: string, text: string, folder = 0) => {
    const uri = `${uris[folder]}/${path}`;
    await editor.connection.sendNotification(
      DidOpenTextDocumentNotification.type,
      { textDocument: { languageId: "markdown", text, uri, version: 1 } }
    );
    return uri;
  };
  return { directories, editor, open, settings, uris };
}

function openWorkspace(files: Record<string, string>, settings?: unknown) {
  return openFolders([{ files, settings }]);
}

describe("template diagnostics", () => {
  it("reports an unknown skill and another vendor's notation while a skill file is opened, edited, and closed", async () => {
    const { editor, open } = await openWorkspace(CLAUDE_WORKSPACE);

    const uri = await open(
      ".claude/skills/review/SKILL.md",
      '---\r\nname: review\r\ndescription: /nope stays plain\r\n---\r\n\r\nRun /code-review, then $review.\r\nAsk @"reviewer (agent)" 🙂 and @"ghost (agent)".\r\n'
    );
    expect(await editor.published(uri), "opened").toEqual([
      {
        code: "unresolved-reference",
        message: 'Unknown skill "code-review".',
        range: {
          end: { character: 16, line: 5 },
          start: { character: 4, line: 5 },
        },
        severity: 1,
        source: "foundry/prompts",
      },
      {
        code: "foreign-notation",
        message:
          '"$review" is Codex notation; Claude Code reads a skill as "/review".',
        range: {
          end: { character: 30, line: 5 },
          start: { character: 23, line: 5 },
        },
        severity: 1,
        source: "foundry/prompts",
      },
      {
        code: "unresolved-reference",
        message: 'Unknown agent "ghost".',
        range: {
          end: { character: 47, line: 6 },
          start: { character: 31, line: 6 },
        },
        severity: 1,
        source: "foundry/prompts",
      },
    ]);

    await editor.connection.sendNotification(
      DidChangeTextDocumentNotification.type,
      {
        contentChanges: [
          {
            range: {
              end: { character: 30, line: 5 },
              start: { character: 23, line: 5 },
            },
            text: "/review",
          },
        ],
        textDocument: { uri, version: 2 },
      }
    );
    expect(
      (await editor.published(uri)).map((found) => found.message),
      "edited"
    ).toEqual(['Unknown skill "code-review".', 'Unknown agent "ghost".']);

    await editor.connection.sendNotification(
      DidCloseTextDocumentNotification.type,
      { textDocument: { uri } }
    );
    expect(await editor.published(uri), "closed").toEqual([]);
  });

  it.each([
    {
      dialect: "Claude Code",
      found: [
        '"$review" is Codex notation; Claude Code reads a skill as "/review".',
      ],
      paths: [
        "skills/deploy/SKILL.md",
        ".claude/commands/release/ship.md",
        ".claude/agents/reviewer.md",
        ".claude/rules/style.md",
        ".agents/agents/reviewer.md",
        "docs/draft.prompt.md",
      ],
    },
    {
      dialect: "Codex",
      found: [
        '"/review" is Claude Code notation; Codex reads a skill as "$review".',
      ],
      paths: [".codex/prompts/draft.md"],
    },
    {
      dialect: "Pi",
      found: [
        '"$review" is Codex notation; Pi reads a skill as "/skill:review".',
        '"/review" is Claude Code notation; Pi reads a skill as "/skill:review".',
      ],
      paths: [".pi/prompts/draft.md"],
    },
    {
      dialect: "OpenCode",
      found: [
        '"$review" is Codex notation; OpenCode has no notation for a skill.',
        '"/review" is Claude Code notation; OpenCode has no notation for a skill.',
      ],
      paths: [".opencode/commands/draft.md"],
    },
    {
      dialect: "Grok",
      found: [
        '"$review" is Codex notation; Grok reads a skill as "/review".',
        '"/review" is Claude Code notation; Grok reads a skill as "/review".',
      ],
      paths: [".cursor/commands/draft.md"],
    },
    {
      dialect: "Hermes",
      found: [
        '"$review" is Codex notation; Hermes reads a skill as "/review".',
        '"/review" is Claude Code notation; Hermes reads a skill as "/review".',
      ],
      paths: [".hermes/skills/audit/SKILL.md"],
    },
  ])("reads $paths as $dialect templates", async ({ found, paths }) => {
    const { editor, open } = await openWorkspace(CLAUDE_WORKSPACE);
    for (const path of paths) {
      const uri = await open(
        path,
        "---\ndescription: Draft.\n---\nUse $review, then /review.\n"
      );
      const published = await editor.published(uri);
      expect(
        published.map((item) => item.message),
        path
      ).toEqual(found);
      expect(published[0]?.range.start.line, `${path} body line`).toBe(3);
    }
  });

  it("publishes nothing for Markdown that is not a template", async () => {
    const { editor, open } = await openWorkspace(CLAUDE_WORKSPACE);
    const readme = await open("README.md", "Use $review, then /review.\n");
    const notes = await open(".codex/notes.md", "Use /review.\n");
    const template = await open(".codex/prompts/draft.md", "Use /review.\n");
    expect(await editor.published(template), "template").toHaveLength(1);
    expect(editor.publishedUris.has(readme), "README.md").toBe(false);
    expect(editor.publishedUris.has(notes), ".codex/notes.md").toBe(false);
  });
});

describe("what exists", () => {
  const TEMPLATE =
    'Run /code-review, /deploy and /review with @"reviewer (agent)".\n';

  it("takes skills and agents from the settings, as names or as directories to list", async () => {
    const { editor, open } = await openWorkspace(
      { ...CLAUDE_WORKSPACE, "team/skills/deploy/SKILL.md": "Deploy.\n" },
      { agents: [], skills: ["code-review", "./team/skills"] }
    );
    const uri = await open("draft.prompt.md", TEMPLATE);
    expect((await editor.published(uri)).map((found) => found.message)).toEqual(
      ['Unknown skill "review".', 'Unknown agent "reviewer".']
    );
  });

  it("lists .claude/skills and .claude/agents when nothing is set", async () => {
    const { editor, open } = await openWorkspace(CLAUDE_WORKSPACE);
    const uri = await open("draft.prompt.md", TEMPLATE);
    expect((await editor.published(uri)).map((found) => found.message)).toEqual(
      ['Unknown skill "code-review".', 'Unknown skill "deploy".']
    );
  });

  it("questions no skill or agent in a workspace without those directories", async () => {
    const { editor, open } = await openWorkspace({});
    const uri = await open("draft.prompt.md", TEMPLATE);
    expect(await editor.published(uri)).toEqual([]);
  });

  it("gives each workspace folder its own skills, and follows settings, folders and directories as they change", async () => {
    const { directories, editor, open, settings, uris } = await openFolders([
      { files: { ".claude/skills/review/SKILL.md": "Review.\n" } },
      { files: {}, settings: { skills: ["deploy"] } },
    ]);
    const [first = "", second = ""] = uris;
    const text = "Run /review and /deploy.\n";
    const messages = async (uri: string) =>
      (await editor.published(uri)).map((found) => found.message);

    const inFirst = await open("draft.prompt.md", text, 0);
    const inSecond = await open("draft.prompt.md", text, 1);
    expect(await messages(inFirst), "first folder").toEqual([
      'Unknown skill "deploy".',
    ]);
    expect(await messages(inSecond), "second folder").toEqual([
      'Unknown skill "review".',
    ]);

    mkdirSync(join(directories[0] ?? "", ".claude/skills/deploy"));
    await editor.connection.sendNotification(
      DidChangeWatchedFilesNotification.type,
      {
        changes: [
          {
            type: FileChangeType.Created,
            uri: `${first}/.claude/skills/deploy`,
          },
        ],
      }
    );
    expect(await messages(inFirst), "skill directory added").toEqual([]);
    expect(await messages(inSecond), "second folder unaffected").toEqual([
      'Unknown skill "review".',
    ]);

    settings.set(second, { skills: ["deploy", "review"] });
    await editor.connection.sendNotification(
      DidChangeConfigurationNotification.type,
      { settings: null }
    );
    expect(await messages(inFirst), "first folder after settings").toEqual([]);
    expect(await messages(inSecond), "second folder after settings").toEqual(
      []
    );

    await editor.connection.sendNotification(
      DidChangeWorkspaceFoldersNotification.type,
      { event: { added: [], removed: [{ name: "folder-1", uri: second }] } }
    );
    expect(await messages(inFirst), "first folder after removal").toEqual([]);
    expect(
      await messages(inSecond),
      "a file outside every folder is not questioned"
    ).toEqual([]);
  });
});

function decodeSemanticTokens(
  text: string,
  data: readonly number[]
): { readonly text: string; readonly type: string }[] {
  const lines = text.split("\n");
  const decoded: { readonly text: string; readonly type: string }[] = [];
  let line = 0;
  let char = 0;
  for (let i = 0; i < data.length; i += 5) {
    const deltaLine = data[i] ?? 0;
    const deltaStart = data[i + 1] ?? 0;
    const length = data[i + 2] ?? 0;
    const typeIndex = data[i + 3] ?? 0;
    line += deltaLine;
    char = deltaLine === 0 ? char + deltaStart : deltaStart;
    const slice = (lines[line] ?? "").slice(char, char + length);
    decoded.push({
      text: slice,
      type: SEMANTIC_TOKEN_TYPES[typeIndex] ?? "unknown",
    });
  }
  return decoded;
}

describe("semantic tokens for markdown templates", () => {
  it("highlights harness template files in their own dialect while leaving plain markdown and code spans untouched", async () => {
    const { editor, open } = await openWorkspace({
      ".opencode/agents/reviewer.md": "Reviews changes.\n",
      ".opencode/skills/audit/SKILL.md": "Audit.\n",
    });

    const opencodeBody = [
      "---",
      "description: Review @ignored and $1 in frontmatter",
      "---",
      "Inspect $1 with $ARGUMENTS on @src/auth.ts via @reviewer and @explore.",
      "Diff: !`git diff` and `@src/ignored.ts`.",
      "```sh",
      "@src/fenced.ts $1",
      "```",
      "```",
      "```",
      "After empty fence: @src/after-empty.ts",
    ].join("\n");
    const opencodeUri = await open(
      ".opencode/commands/review.md",
      opencodeBody
    );
    const opencodeTokens = await editor.connection.sendRequest(
      SemanticTokensRequest.type,
      { textDocument: { uri: opencodeUri } }
    );
    expect(
      decodeSemanticTokens(opencodeBody, opencodeTokens?.data ?? []),
      "OpenCode command template semantic tokens"
    ).toEqual([
      { text: "$1", type: "promptArgument" },
      { text: "$ARGUMENTS", type: "promptArgument" },
      { text: "@src/auth.ts", type: "promptFile" },
      { text: "@reviewer", type: "promptAgent" },
      { text: "@explore", type: "promptAgent" },
      { text: "!`git diff`", type: "promptShell" },
      { text: "@src/after-empty.ts", type: "promptFile" },
    ]);

    const leadingCodeBody = "`example` /compact\n";
    const leadingCodeUri = await open(
      ".opencode/commands/leading.md",
      leadingCodeBody
    );
    const leadingCodeTokens = await editor.connection.sendRequest(
      SemanticTokensRequest.type,
      { textDocument: { uri: leadingCodeUri } }
    );
    expect(
      decodeSemanticTokens(leadingCodeBody, leadingCodeTokens?.data ?? []),
      "leading inline code preserves start-of-message boundary"
    ).toEqual([]);

    const codexBody = "Use $audit on @src/auth.ts with $FILE costing $$5.\n";
    const codexUri = await open(".codex/prompts/draft.md", codexBody);
    const codexTokens = await editor.connection.sendRequest(
      SemanticTokensRequest.type,
      { textDocument: { uri: codexUri } }
    );
    expect(
      decodeSemanticTokens(codexBody, codexTokens?.data ?? []),
      "Codex prompt template semantic tokens"
    ).toEqual([
      { text: "$audit", type: "promptSkill" },
      { text: "@src/auth.ts", type: "promptFile" },
      { text: "$FILE", type: "promptArgument" },
      { text: "$$", type: "promptEscape" },
    ]);

    const readmeUri = await open(
      "README.md",
      "Use $audit and /review on @src/auth.ts.\n"
    );
    const readmeTokens = await editor.connection.sendRequest(
      SemanticTokensRequest.type,
      { textDocument: { uri: readmeUri } }
    );
    expect(readmeTokens?.data ?? [], "plain markdown stays untouched").toEqual(
      []
    );
  });
});
