import type { APIRoute } from "astro";
import { allLibraries } from "../libraries";
import { headline, noteUrl, publishedNotes } from "../notes";
import { site } from "../site";

const TRAILING_SLASH = /\/$/;

export const GET: APIRoute = async ({ site: siteOrigin }) => {
  const origin = siteOrigin
    ? siteOrigin.toString().replace(TRAILING_SLASH, "")
    : "https://foundry.sh";

  const libraryLines = allLibraries
    .filter(({ inMarbles, path }) => inMarbles || path === "modules")
    .map(
      (lib) =>
        `- [${lib.name}](${site.repository}/tree/main/packages/${lib.path}): ${lib.description}`
    )
    .join("\n");

  const body = `# Foundry

> ${site.description}

Write workflows in \`.foundry/marbles/\` with \`@foundry.sh/marbles\`. The CLI runs them locally and keeps their history on disk. Install it with \`bun add --global @foundry.sh/marbles\`.

- [First automation](${site.docs}marbles/get-started/quickstart): Run a step, combine checks, and add an agent review.
- [Portable prompts](${site.docs}prompts): Import \`prompt\` from \`@foundry.sh/marbles\` to render skill, file, and agent references for each provider.

## Website Pages

- [Home](${origin}/): Foundry's open-source tools.
- [Field Notes](${origin}/field-notes/): A handbook for running coding agents on your own machine without lowering your standards.
${(await publishedNotes()).map((note) => `  - [${headline(note)}](${origin}${noteUrl(note)}): ${note.data.description}`).join("\n")}
- [Prompts](${origin}/prompts/): Write one portable prompt and compare how harnesses read skills, files, and agents.
- [Marbles](${origin}/marbles/): Durable TypeScript workflows, ambient runtime, terminal dashboard, sandboxed work, approvals, and MCP.
- [Tools](${origin}/tools/): The libraries and supported coding harnesses behind Marbles, plus the sandboxed apps in Works.
- [Research](${origin}/research/): Foundry Research projects, Works and Spyglass.
- [Works](${origin}/works/): Playground for building and adapting sandboxed desktop apps with AI.
- [Spyglass](${origin}/spyglass/): Interactive map of packages, files, and imports in a TypeScript workspace.

## Documentation for coding agents

- [Documentation Site](${site.docs}): Full Blume documentation for Marbles, Prompts, and Research.
- [Documentation llms.txt](${site.docs}llms.txt): Complete index of every documentation page with one-line summaries.
- [Documentation llms-full.txt](${site.docs}llms-full.txt): Full Markdown corpus of every documentation page.
- [Foundry Agent Skill](${site.docs}skill.md): Single-file agent skill for working with Foundry and Marbles.
- [Agent Readability Manifest](${site.docs}agent-readability.json): Machine-readable discovery manifest for the docs site.
- [Published Agent Skills](${site.docs}.well-known/agent-skills/index.json): Standalone Foundry skills installable via \`npx skills add Francois-Esquire/foundry\`.

## Research Projects

- [Works](${site.docs}research/works): Private Electron research app for building and running sandboxed Modules. Run it from a checkout.
- [Spyglass](${site.docs}research/spyglass): Map the packages, files, and imports in a TypeScript workspace.
- [Explore Foundry's map](${site.docs}research/spyglass/try-it-out): Browse the saved map from the docs build.
- [Scan a public GitHub repository](${origin}/spyglass/scan/): Analyze a public TypeScript repository in the browser.

## Libraries behind Marbles and Works

These are private MIT-licensed workspace packages.

${libraryLines}

## Source

- [GitHub Repository](${site.repository}): Full MIT-licensed monorepo (apps, shared packages, Rust crates, Works modules, skills, and Chronicles plugin).
`;

  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
