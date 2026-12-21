import {
  DEFAULT_DRAFT,
  renderModule,
  type SetupDraft,
} from "~/workspace/templates";

export type StarterKind = "agent" | "inventory";

export interface Starter {
  readonly draft: SetupDraft;
  readonly source: string;
}

const INVENTORY_NAME = "inventory";

const INVENTORY_SOURCE = [
  'import { run, step } from "@foundry.sh/marbles";',
  "",
  `export const ${INVENTORY_NAME} = step(${JSON.stringify(INVENTORY_NAME)})`,
  '  .describe("Lists the files at the root of this workspace, without an agent")',
  "  .do(async () => {",
  '    const listing = await run.exec(["ls", "-A"]);',
  '    return listing.stdout.split("\\n").filter(Boolean);',
  "  });",
  "",
].join("\n");

export function starterFor(
  kind: StarterKind,
  draft: SetupDraft = DEFAULT_DRAFT
): Starter {
  if (kind === "inventory") {
    return {
      draft: { instructions: "", name: INVENTORY_NAME },
      source: INVENTORY_SOURCE,
    };
  }
  return { draft, source: renderModule(draft) };
}
