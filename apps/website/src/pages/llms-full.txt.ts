import type { APIRoute } from "astro";
import { allLibraries } from "../libraries";
import {
  cleanNoteBody,
  fieldNotesDescription,
  headline,
  noteUrl,
  numberOf,
  publishedNotes,
  ranchWords,
  stages,
} from "../notes";
import { faqs, products, site } from "../site";

const TRAILING_SLASH = /\/$/;

export const GET: APIRoute = async ({ site: siteOrigin }) => {
  const origin = siteOrigin
    ? siteOrigin.toString().replace(TRAILING_SLASH, "")
    : "https://foundry.sh";

  const notes = await publishedNotes();
  const listedLibraries = allLibraries.filter(
    ({ inMarbles, path }) => inMarbles || path === "modules"
  );

  const productSection = products
    .map(
      (product) =>
        `### Foundry ${product.name}\n\nURL: ${origin}/${product.slug}/\n\n${product.description}`
    )
    .join("\n\n");

  const librarySection = listedLibraries
    .map((lib) => {
      const deps =
        lib.uses.length > 0
          ? ` (uses: ${lib.uses.map((dep) => `@foundry/${dep}`).join(", ")})`
          : "";
      const guide = lib.guide
        ? ` — Guide: ${site.docs}marbles/${lib.guide}`
        : "";
      return `- **${lib.name}** — *${lib.title}*: ${lib.description}${deps}${guide}`;
    })
    .join("\n");

  const faqSection = faqs
    .map(({ answer, question }) => `### ${question}\n\n${answer}`)
    .join("\n\n");

  const glossarySection = ranchWords
    .map(([word, meaning]) => `- **${word}**: ${meaning}`)
    .join("\n");

  const notesSection = notes
    .map((note) => {
      const publishedIso = note.data.published.toISOString().slice(0, 10);
      const canonical = `${origin}${noteUrl(note)}`;
      const mdUrl = `${origin}/field-notes/${note.id}.md`;
      const body = cleanNoteBody(note);
      return [
        `### ${numberOf(note)}. ${headline(note)}`,
        "",
        `- URL: ${canonical}`,
        `- Markdown: ${mdUrl}`,
        `- Stage: ${stages[note.data.stage].name}`,
        `- Published: ${publishedIso}`,
        `- Author: ${note.data.author}`,
        `- Practice: ${note.data.practice}`,
        `- Topics: ${note.data.topics.join(", ")}`,
        "",
        `> ${note.data.description}`,
        "",
        body,
      ].join("\n");
    })
    .join("\n\n---\n\n");

  const body = `# Foundry — Complete Website Corpus

> ${site.description}

- Canonical Website: ${origin}/
- Documentation: ${site.docs}
- Documentation Full Corpus: ${site.docs}llms-full.txt
- Source Repository (MIT): ${site.repository}
- Compact Index: ${origin}/llms.txt
- Field Notes RSS: ${origin}/field-notes/rss.xml

## Overview

Foundry is an MIT-licensed, local-first TypeScript toolkit for working with AI coding agents (Claude Code, Codex, Pi, OpenCode, Antigravity, Hermes, Grok Build, and custom providers). Instead of a hosted agent control plane, Foundry gives developers small, composable TypeScript tools that run on their own machine with local SQLite durability.

Install Marbles globally with:

\`\`\`sh
bun add --global @foundry.sh/marbles
\`\`\`

Write workflows in \`.foundry/marbles/\`, run deterministic shell commands alongside coding agents, pause for human approvals that survive restarts, isolate edits in Git worktrees or copy-on-write sandboxes, watch runs from the terminal dashboard (\`marbles\`), or invoke workflows from any chat harness over MCP (\`marbles mcp\`).

## Products

${productSection}

## Frequently Asked Questions

${faqSection}

## TypeScript Libraries Behind Marbles and Works

These are private MIT-licensed workspace packages inside the Foundry monorepo (${site.repository}/tree/main/packages):

${librarySection}

## Field Notes — Ranch Words Glossary

Source: ${origin}/field-notes/topics/#ranch-words

${glossarySection}

## Field Notes — Handbook & Standalone Notes

${fieldNotesDescription}

- Contents: ${origin}/field-notes/
- Things to try: ${origin}/field-notes/try/
- Index & Ranch Words: ${origin}/field-notes/topics/

${notesSection}
`;

  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
