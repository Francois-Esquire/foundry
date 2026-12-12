# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Purpose

Foundry makes open-source tools that people can take apart and adapt. The site gives each tool a concrete example and a short path to the code behind it. Childhood objects carry the sense of play. Use the actual product names and plain language for navigation and instructions.

## Pages

- The homepage introduces Foundry’s open-source tools and primitives. Marbles leads with a pre-push workflow. Readers can inspect the commands, reviewer, and workflow in the same TypeScript example. Show how the step, agent, and workflow primitives put repeatable decisions in code. Show how to run it from a terminal or from Claude Code over MCP with Codex as the reviewer. Let a toy marble run introduce automation and human approval. The barn opens Field Notes. Follow it with Prompts and Tools & Libraries, then the hopscotch quickstart.
- Prompts shows the same request in Claude Code, Codex and Pi. Use the workspace renderer and link to the extension installation guide.
- Marbles runs TypeScript workflows locally. Start with a file count that needs no model credentials. Explain that a hosted provider receives the requests an agent sends.
- [Field Notes](./FIELD-NOTES.md) is a practical guide to life on the Ranch. Begin with personal automation, build a habit of looking after one agent and bring those habits to a team. The software delivery example closes the guide.
- Works is a desktop research app. Its playground leads to the starter Module, the source editor, and sandboxed releases. Explain the checkout and Microsandbox requirements.
- Spyglass maps TypeScript workspaces. Visitors can explore Foundry’s map, scan a public GitHub repository in the browser, or follow the local setup guide.
- Tools keeps the shared library list and exploded drawing together and points to Spyglass in Research. Research links to Works and Spyglass and hosts the optional WebGPU sketches.

## Delivery

The Astro site builds static HTML. The scanner and the sketches use React. Navigation, copy, illustrations, and code examples work without JavaScript. The primary navigation links to Marbles, Prompts, Field Notes and Research, with Docs and GitHub on the right. The sitemap also includes Works, Spyglass, the guide and all its chapters, and Tools. The scanner and 404 page stay out of the index.

## Editorial guardrails

- Earlier slogans (`"Make something your way"`, `"Always in the making"`, `"We're crafting the tools for crafting"`, `"We're starting with code"`) are retired. Avoid `"your way"` and other generic lines that could describe any product.
- The wooden printing block is Foundry’s emblem. Keep the park as the setting for the story.

## Capabilities and constraints

Documentation lives in `apps/documentation/`, is built by Blume, and is deployed separately to `https://francois-esquire.github.io/foundry/` by the Deploy documentation workflow. Non-root Blume documentation URLs use no trailing slash.

The user connected this app to Vercel: pushes deploy to `foundry.sh`. Changes to this website therefore become public through the configured Git deployment.

## Evidence on hand

The root README and package READMEs describe the implemented tools and libraries.
Marbles (`@foundry.sh/marbles`) and Spyglass (`@foundry.sh/spyglass`) are available on npm and also run from the repository. Works is a private research app in the repository and is not published to npm. The repository has an MIT license.
Shared `@foundry/*` libraries are private workspace packages available in the repository source — do not claim they are independently published to npm.
Do not invent customers, usage metrics, or commercial availability. Verify release status before adding installation or availability claims.
