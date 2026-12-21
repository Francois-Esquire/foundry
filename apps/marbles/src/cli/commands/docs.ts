import { join } from "node:path";
import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import {
  type BundledDoc,
  getBundledVersion,
  listDocs,
  readDoc,
  resolvePackageRoot,
  UnknownDocError,
} from "~/knowledge";

interface DocsArgs {
  readonly topic?: string;
}

interface DocsListing {
  readonly docs: readonly BundledDoc[];
  readonly index: string;
  readonly version: string;
}

function formatListing({ docs, index, version }: DocsListing): string {
  const width = Math.max(...docs.map((doc) => doc.topic.length)) + 2;
  return [
    `Marbles ${version} docs, bundled with this install (index: ${index})`,
    "",
    ...docs.map((doc) => `  ${doc.topic.padEnd(width)}${doc.title}`),
    "",
    "Print one with `marbles docs <topic>`.",
  ].join("\n");
}

function readTopic(topic: string, root: string) {
  try {
    return readDoc(topic, root);
  } catch (error) {
    if (error instanceof UnknownDocError) {
      throw new UsageError(`docs: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export const docsCommand = defineCommand({
  group: "core",
  name: "docs",
  needs: "none",
  parse(positionals): DocsArgs {
    if (positionals.length > 1) {
      throw new UsageError("docs takes at most one topic");
    }
    const [topic] = positionals;
    return topic === undefined ? {} : { topic };
  },
  run(ctx, { topic }) {
    const root = resolvePackageRoot();
    if (topic === undefined) {
      ctx.output(
        {
          docs: listDocs(root),
          index: join(root, "llms.txt"),
          version: getBundledVersion(root),
        },
        formatListing
      );
      return;
    }
    ctx.output(readTopic(topic, root), (doc) => doc.content.trimEnd());
  },
  summary: "read the docs bundled with this version, offline",
  usage: [
    { command: "docs", summary: "list the bundled docs" },
    {
      command: "docs <topic>",
      summary: "print one (api, primitives, recipes/software-factory, ...)",
    },
  ],
});
