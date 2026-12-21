# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Purpose

Foundry makes open-source tools that people can take apart and adapt. The site gives each tool a concrete example and a short path to the code behind it. Childhood objects carry the sense of play. Use the actual product names and plain language for navigation and instructions.

## Pages

- The homepage introduces Foundry’s open-source tools and primitives. The hero carries the CLI install command. Marbles unfolds through three beats (primitives with a toy robot beside its open box and an eight-line `check.ts` snippet, rituals with artifacts and cadence, and latitude with the terminal dashboard), each linking to its section on the Marbles page, before landing on the flywheel watermill scene, the install command again and a line on built-in MCP, followed by Prompts, Tools & Libraries, and the Field Notes barn above the footer.
- Prompts follows a proofreading request from one harness to another. Let readers save their prompt as TypeScript. Show how a team shares its editing rules in a skill, then let readers correct an agent name with the checker that runs in VS Code.
- Marbles composes autonomous workflows and agent orchestration in TypeScript and runs them locally. A software factory is one application, not the whole product. Put the CLI install command in the header. Lead with runnable recipes (`PrePush`), follow with the interactive trigger-to-approval marble run (`ReleaseRun`) and durability as its second half, copy-on-write sandboxes, and the terminal dashboard with its five destinations and a simulated step-through of one run beside its TypeScript. Then MCP invocation, the solutions that show other kinds of work with links to the primitives and the Solutions docs, the ambient runtime and end-to-end types, and close with the zero-credential file-count step.
- [Field Notes](./FIELD-NOTES.md) is a handbook for running coding agents on your own machine without lowering your standards. Twelve notes build one `.foundry/marbles` folder. Each adds a working part and the engineering habit that keeps it good, from plain checks to several agents working behind an approval. A separate part, Other work, holds standalone notes that point the same parts at design and research work.
- Works is a desktop research app for teams. Show how to change a Module with AI and use AI inside it. Let readers try a sample interview brief. Explain sandbox permissions and distinguish planned organization catalogs and variants from features readers can try today. Keep code and setup in the documentation. Close with the current Modules and an invitation to help shape Works.
- Spyglass maps TypeScript workspaces. Visitors can explore Foundry’s map, scan a public GitHub repository in the browser, or follow the local setup guide.
- Tools keeps the shared library stack, Modules in Works, and the opt-in supported harnesses roster (`#harnesses`) together. Research introduces Works and Spyglass.

## Delivery

The Astro site builds static HTML. The scanner and homepage sky/pond scenes use React. Navigation, copy, illustrations, and code examples work without JavaScript. The primary navigation links to Marbles, Prompts, Field Notes and Research, with Docs and GitHub on the right. The sitemap also includes Works, Spyglass, the guide and all its chapters, and Tools. The scanner and 404 page stay out of the index.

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
