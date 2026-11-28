import type { FileContents } from "@pierre/diffs";
import { File } from "@pierre/diffs/react";
import type { CSSProperties } from "react";

const MARBLES_SNIPPET: FileContents = {
  contents: `import { agent, monitor, step } from "@foundry.sh/marbles";

const triage = agent({ provider: "codex", prompt: "Summarize new incidents." });
const assess = step("assess").do(async ({ agents, report }) => {
  const session = await agents.session(triage);
  return report.artifact("brief.md", (await session.generate("Check incidents.md")).text);
});
monitor("incidents.md").every("1m").do(() => assess({}));`,
  name: ".foundry/marbles/assess.ts",
};

const FILE_OPTIONS = {
  disableFileHeader: false,
  overflow: "scroll" as const,
  theme: { dark: "pierre-dark", light: "pierre-light" } as const,
  themeType: "dark" as const,
};

const CODE_STYLE: CSSProperties = {
  "--diffs-bg": "#1c1a17",
  "--diffs-font-family": "var(--mono)",
  "--diffs-font-size": "12.5px",
  "--diffs-header-font-family": "var(--mono)",
} as CSSProperties;

export function MarblesSnippet() {
  return (
    <div className="marbles-snippet-panel">
      <File file={MARBLES_SNIPPET} options={FILE_OPTIONS} style={CODE_STYLE} />
    </div>
  );
}
