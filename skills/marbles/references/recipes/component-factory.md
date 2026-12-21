# Recipe: Component Factory

> Generated for offline use from `apps/documentation/marbles/use-cases/design/index.md`, `apps/documentation/marbles/use-cases/design/wireframes.md`, `apps/documentation/marbles/use-cases/design/iterate.md`, `apps/documentation/marbles/use-cases/design/deliver.md`, `apps/documentation/marbles/use-cases/design/sync.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## Design

Start with the task a person needs to complete. Keep that task visible while
the design changes, then carry the accepted decisions into implementation.
Marbles can organize the work and retain its evidence; a person still decides
whether the product is understandable and useful.

```text
brief → flow and wireframes → prototype → evaluate and adjust → implement
                                  ↑                              │
                                  └── usage and review evidence ──┘
```

### Prerequisites

Complete [the quickstart](https://francois-esquire.github.io/foundry/marbles/get-started/quickstart). Bring a product
brief, access to the design files, and a person responsible for design
decisions. Authenticate an agent CLI when adding drafting or critique.
The [token sync example](#keep-tokens-in-sync) also needs Figma access
and a local application repository; its setup lists the exact requirements.

### Build the record before the screen

Give the product change one record containing the audience, task, constraints,
existing design language, and the outcome you want to observe. Keep references,
screenshots, alternatives, and decisions in versioned artifacts. Each iteration
should explain what changed and why.

| Stage | Decision or evidence |
| --- | --- |
| [Brief and wireframes](#brief-and-wireframes) | The user journey, content order, and necessary states. |
| [Adjust the design](#adjust-the-design) | A specific design variable, the reason to change it, and a comparison. |
| [Build and review](#build-and-review) | An accepted design translated into a tested implementation. |
| [Keep tokens in sync](#keep-tokens-in-sync) | A proposed update when the shared design library changes. |

These chapters describe workflows to author with current Marbles tools.
The token sync chapter includes a complete integration example. Browser
resources are on the [roadmap](https://francois-esquire.github.io/foundry/marbles/reference/roadmap); the CLI does not yet supply
a built-in browser primitive or a product design evaluator.

### Connect design to engineering

Use an [artifact](../primitives.md#artifacts) for the brief,
prototypes, and review evidence. Use agent sessions for drafting and critique,
and keep a human approval between the accepted design and implementation.
Put the approved artifact version in a
[Software Factory task](software-factory.md#take-work-in), with
acceptance criteria that include interaction and visual review.

After delivery, collect actual task failures and user feedback. Turn them
into another bounded iteration with a recorded hypothesis. A scheduled check
can detect a changed file; it cannot decide whether a design helps its users
without the relevant evidence.

## Brief and wireframes

Write the brief before asking an agent for screens. Name who will use the
product, what they need to accomplish, and what currently gets in their way.
Include representative content, platform constraints, and design references
that should remain recognizable.

### Work through the journey

Map the entry point, the decisions the person must make, the action they take,
and how they know it worked. Include empty, loading, error, permission, and
recovery states where the task requires them. Resolve missing product rules
with the owner instead of letting a layout invent them.

An agent can propose wireframes and alternatives. Ask it to explain the
content order and the purpose of each control. Keep early wireframes plain
enough that the review stays about the task. A polished screen can hide an
unresolved flow.

### Make a local prototype

Save this step as `.foundry/marbles/wireframe.ts` to draft self-contained HTML
and CSS from a brief:

```ts
import { agent, step } from "@foundry.sh/marbles";
import { z } from "zod";

export const prototyper = agent({
  name: "design-prototyper",
  prompt:
    "Draft a self-contained HTML and CSS wireframe from the brief. Include empty and loading states and explain the information order. Do not edit files.",
});

export const wireframe = step("design-wireframe")
  .input(z.object({ brief: z.string() }))
  .do(async ({ brief }) => (await prototyper.generate(brief)).text);
```

Run it with:

```sh
marbles trigger design-wireframe --input '{"brief":"Wireframe a support queue for an on-call engineer. Show ownership, severity, and time waiting. Include empty and loading states. Keep the current product navigation. Explain the information order."}'
```

The step requires an authenticated CLI provider. Its result is text; it does
not save a page, open a browser, or verify the interface. Save a reviewed
prototype in your project, run it locally, and inspect the journey yourself.
Use the project's browser tooling when available.

### Record the choice

Store the selected flow and its unresolved questions in the design record.
Keep rejected alternatives with a short reason when the decision is likely
to be revisited. A person approves the direction before visual refinement.

Next: [Adjust the design](#adjust-the-design).

## Adjust the design

A design lever is a variable you can change deliberately, such as content
density or the prominence of an action. Name the problem, choose a lever,
and state what improvement you expect. "Make it better" gives an agent no
useful way to decide when to stop.

| Lever | A question to test |
| --- | --- |
| Information order | Can a person find the next decision before reading secondary detail? |
| Density and spacing | Does the screen show enough work without making items hard to distinguish? |
| Typography and contrast | Can people read the content and distinguish hierarchy and states? |
| Navigation and disclosure | Can they reach the needed action without losing their place? |
| Feedback and motion | Is the result of an action clear, including while it is pending or fails? |

Choose the relevant lever, not every lever at once. Keep the product's visual
identity and unrelated decisions stable so the comparison means something.
When variables must change together, record that tradeoff.

### Run one iteration

1. Capture the baseline at the target viewport with representative content.
2. Write a hypothesis, such as "showing ownership beside severity will reduce
   the need to open each incident."
3. Ask the design agent for a focused candidate and an explanation.
4. Compare the same task and states in both versions. Test keyboard use,
   responsive layouts, and accessibility where the change affects them.
5. Record what a person observed and whether to keep, revise, or reject it.

An automated screenshot comparison can reveal that pixels changed. It cannot
establish that the new hierarchy is easier to understand. Keep visual checks,
interaction checks, and user observations as separate evidence.

### Keep critique in context

Give reviewers the brief, constraints, accepted flow, changed lever, and both
versions. Ask for findings tied to a task or state. A reviewer who has only
one screenshot cannot assess the whole journey.

Synthesize conflicting feedback before requesting another design. Record
the accepted change and the reason for declining other suggestions. Cap
iterations and ask the owner to resolve a stalled decision. The same
[review discipline](software-factory.md#close-the-loop)
applies to code and design.

Next: [Build and review](#build-and-review).

## Build and review

Approve a specific design record before implementation. The handoff should
include the brief, selected flow, component and token references, content,
responsive rules, interaction states, and unresolved questions. Reference an
artifact version or design revision so later edits cannot silently change
what was accepted.

### Make the handoff executable

Create an issue with acceptance criteria for both function and presentation.
Name the checks and the person who will inspect the result. For example,
record whether the primary task works by keyboard, what happens on failure,
and which screen sizes need review.

The implementer reads this record with the repository's conventions. Reuse
existing components and tokens when they fit. A new component library or
package is an engineering decision that needs a reason; it is not an automatic
consequence of a new design.

Use the [delivery cycle](software-factory.md#software-factory) to preserve the
implementation explanation, commits, test results, and review decisions.
When implementation exposes a product constraint, return that question to
the design owner instead of inventing a new flow.

### Review the working product

Give reviewers the approved design and exact implementation revision. Inspect
the running interface, including representative data and failure states.
Compare it at the agreed viewports and check accessibility and interaction.
An approved mockup and passing unit tests do not constitute that evidence.

Keep findings tied to the original task. Separate implementation defects from
new design suggestions. Synthesize them into a scoped revision request and
review the new candidate before delivery.

### Continue after delivery

Schedule checks for changes that can invalidate the design, such as a token
library update or a changed component contract. Gather user feedback and
task failures for the next iteration. Use [evaluations](evaluation.md#evaluations)
to test the instructions used by design agents when their output repeatedly
misses the same requirement.

[Keep tokens in sync](#keep-tokens-in-sync) provides one concrete
maintenance automation. It proposes palette changes for review; it covers
only that part of the product lifecycle.

## Keep tokens in sync

A design system lives in two places: the Figma library designers publish, and
the tokens the code reads. This module checks the library every hour, reads
its color styles when the file has changed, and has an agent propose the new
palette as a pull request.

Use this after the [design handoff](#build-and-review).
The integration proposes a change; a person still reviews the resulting
tokens and the screens that use them. The module can push and open a PR
without an in-run approval. Enable its schedule only when those proposals
are authorized, and keep merge decisions with the project's owner.

[Workflows](https://github.com/Francois-Esquire/foundry/blob/main/packages/workflows/README.md)
connects the deterministic checks to the agent step;
[Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md)
provides its Git checkout, and [Agents](https://github.com/Francois-Esquire/foundry/blob/main/packages/agents/README.md)
provides the coding session. The step boundaries record which stages
completed, while Git keeps the proposed code and palette snapshot.

### Before you start

Install the [Marbles CLI](https://francois-esquire.github.io/foundry/marbles/get-started/installation), an authenticated
Claude Code or Codex CLI, and `zod@4.4.3` in your project. Use a Git repository
with a `main` branch and an existing color-token system. This example can
commit, push, and open a pull request when run for real.

You also need a Figma personal access token with the `file_metadata:read`,
`file_content:read`, and `library_content:read` scopes, the key of the library
file (`figma.com/design/<file key>/…`), an authenticated `gh`, and permission to push branches to the repository.

### Write the automation

Save the complete module below as `.foundry/marbles/design-sync.ts`.
The [Figma file API](https://developers.figma.com/docs/rest-api/file-endpoints/)
and [published style API](https://developers.figma.com/docs/rest-api/component-endpoints/)
supply the data:

| Step | Request | What it reads |
| --- | --- | --- |
| `check` | `GET /v1/files/:key/meta` | `file.version`, which changes with every saved version of the file. |
| `extract` | `GET /v1/files/:key/styles` | The published styles: `node_id`, `name`, and `style_type`. |
| `extract` | `GET /v1/files/:key/nodes?ids=…` | Each style node's `fills`. A `SOLID` paint has `color: { r, g, b, a }`, channels from 0 to 1. |

The sample types these responses by hand, trimmed to the fields it reads.
`@figma/rest-api-spec` has the complete types.

<details>
<summary>Complete design-sync.ts</summary>

```ts
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  agent,
  feed,
  git,
  run,
  schedule,
  step,
  workflow,
  workspace,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";

type RGBA = { r: number; g: number; b: number; a: number };
type FileMeta = {
  file: { name: string; version?: string; last_touched_at: string };
};
type FileStyles = {
  meta: { styles: { node_id: string; name: string; style_type: string }[] };
};
type FileNodes = {
  nodes: Record<
    string,
    {
      document: { fills?: { type: string; color?: RGBA; opacity?: number }[] };
    } | null
  >;
};

async function figma<T>(path: string): Promise<T> {
  const token = process.env.FIGMA_TOKEN;
  if (!token)
    throw new Error("Set FIGMA_TOKEN to a Figma personal access token");
  const response = await fetch(`https://api.figma.com/v1${path}`, {
    headers: { "X-Figma-Token": token },
    signal: run.signal,
  });
  if (!response.ok)
    throw new Error(`Figma ${path}: ${response.status} ${response.statusText}`);
  return (await response.json()) as T;
}

const channel = (value: number) =>
  Math.round(value * 255)
    .toString(16)
    .padStart(2, "0");
const hex = ({ r, g, b, a }: RGBA, opacity = 1) =>
  `#${channel(r)}${channel(g)}${channel(b)}${a * opacity < 1 ? channel(a * opacity) : ""}`;

const SNAPSHOT = "design/figma-palette.json";
const snapshotFile = z.object({
  file: z.string(),
  version: z.string(),
  colors: z.array(z.object({ name: z.string(), hex: z.string() })),
});
const checked = z.object({
  file: z.string(),
  version: z.string(),
  changed: z.boolean(),
});
const extracted = snapshotFile.extend({
  changed: z.boolean(),
  digest: z.string(),
});

const readSnapshot = (root: string) =>
  readFile(join(root, SNAPSHOT), "utf8")
    .then((text) => snapshotFile.parse(JSON.parse(text)))
    .catch(() => undefined);

const check = step("check")
  .input(z.object({ file: z.string() }))
  .output(checked)
  .do(async ({ file }) => {
    const { file: meta } = await figma<FileMeta>(`/files/${file}/meta`);
    const version = meta.version ?? meta.last_touched_at;
    const snapshot = await readSnapshot(workspace.root);
    feed.log(meta.name, "version", version, "snapshot", snapshot?.version ?? "none");
    return { file, version, changed: version !== snapshot?.version };
  });

const extract = step("extract")
  .input(checked)
  .output(extracted)
  .do(async (check) => {
    const { file, version } = check;
    if (!check.changed)
      return { file, version, colors: [], changed: false, digest: "" };

    const { meta } = await figma<FileStyles>(`/files/${file}/styles`);
    const fills = meta.styles.filter((style) => style.style_type === "FILL");
    const ids = encodeURIComponent(
      fills.map((style) => style.node_id).join(",")
    );
    const { nodes } = fills.length
      ? await figma<FileNodes>(`/files/${file}/nodes?ids=${ids}`)
      : { nodes: {} as FileNodes["nodes"] };

    const colors = fills.flatMap((style) => {
      const paint = nodes[style.node_id]?.document.fills?.[0];
      if (paint?.type !== "SOLID" || !paint.color) {
        feed.log.warn(
          "skipping",
          style.name,
          "with a",
          paint?.type ?? "missing",
          "fill"
        );
        return [];
      }
      return [{ name: style.name, hex: hex(paint.color, paint.opacity) }];
    });
    colors.sort((a, b) => a.name.localeCompare(b.name));

    const digest = createHash("sha256")
      .update(JSON.stringify(colors))
      .digest("hex")
      .slice(0, 8);
    const snapshot = await readSnapshot(workspace.root);
    const changed = JSON.stringify(colors) !== JSON.stringify(snapshot?.colors);
    return { file, version, colors, changed, digest };
  });

export const designer = agent({
  prompt:
    "You keep this repository's design tokens in step with Figma. Change only color tokens. " +
    "Do not rename tokens the palette does not mention.",
});

const propose = step("propose")
  .input(extracted)
  .output(z.string())
  .do(async ({ file, version, colors, changed, digest }) => {
    if (!changed) return "unchanged";

    const branch = `design/palette-${digest}`;
    if (await git.hasBranch(branch)) return `already proposed on ${branch}`;

    const reply = await worktree.create(
      { base: "main", branch },
      async (wt) => {
        const path = join(wt.root, SNAPSHOT);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
          path,
          `${JSON.stringify({ file, version, colors }, null, 2)}\n`
        );

        const session = await designer.session();
        return session.generate(
          `${SNAPSHOT} now holds the color styles published in Figma. ` +
            "Update this repository's color tokens to match, wherever they live. " +
            `Commit everything on ${branch}, push it, and open a pull request with gh ` +
            "that lists the colors added, changed, and removed."
        );
      }
    );

    await feed.post({
      caption: reply.text,
      title: `Palette ${digest}`,
    });
    return branch;
  });

export const designSync = workflow("design-sync")
  .input(z.object({ file: z.string() }))
  .next(check)
  .next(extract)
  .next(propose);

export const hourlySync = schedule(
  designSync.with({ file: "your-file-key" })
).every("1h");
```

</details>

### Run and verify

Set the file key in the schedule before starting the dashboard. Replace
`YOUR_FILE_KEY` in the one-shot command as well. For persistent setup, set
the token in the environment the Marbles daemon starts with; see
[environment](https://francois-esquire.github.io/foundry/marbles/reference/operations/project#environment).

If a Marbles daemon is already running, run `marbles stop` after exporting
the token below, before running `marbles list` or opening the dashboard.
The next daemon starts with the updated environment; attaching to an
existing daemon does not update its variables.

```sh
export FIGMA_TOKEN=figd_…
marbles list
marbles trigger design-sync --input '{"file":"YOUR_FILE_KEY"}'
marbles
```

Run it first on a test repository or with a `run.ask.approval` step before
pushing so you can inspect the generated palette diff and commit before opening
a pull request. Verify the actual token changes and the palette snapshot before
merging.

`feed.post(...)` posts the agent's explanation to the Feed. This sample
keeps the palette snapshot in Git rather than declaring an output artifact.
To retain additional screenshots or review evidence, save the files with
`artifact.write(...)` and pass the artifact to
[`feed.post({ artifact, ... })`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) with a readable
caption.

### How the pieces fit

Each stage hands its result to the next, so the chain is the order of work:
`check` asks whether anything was saved, `extract` reads the palette and
decides whether it differs, and `propose` acts only on a different palette.

- **The version is a cheap gate.** Figma bumps `version` for every saved
  version, not only palette edits, so `extract` compares the colors
  themselves. A layout change costs two more requests and ends at
  `unchanged`.
- **The snapshot is the memory.** `design/figma-palette.json` on `main`
  holds the last merged palette. The pull request updates it; Git supplies
  the comparison baseline for the next run.
- **One pull request per palette.** The branch is named after the palette's
  digest. While that branch exists, the same palette is not proposed again;
  delete the branch to propose it again after closing its pull request.
- **Code detects, the agent maps.** The module decides what changed. The
  agent decides where this repository keeps its tokens (CSS custom
  properties, a Tailwind theme, a tokens file) and how to update them.

This integration requires live Figma and GitHub access to validate end to end.
Loading the module or echoing the agent does not verify the external services.

The branch check avoids proposing an existing palette again, but does not
prove that a previous attempt finished pushing or opening its pull request.
Inspect that branch and remote state after a partial failure before rerunning
or enabling retries. [Durability](https://francois-esquire.github.io/foundry/marbles/concepts/durability) keeps the
workflow's recorded progress; it cannot make an external commit, push, and
pull-request creation one atomic operation.

### Variations

- **Variables instead of styles.** Libraries that define color as variables
  read `GET /v1/files/:key/variables/local` instead of the two style
  requests. It returns `meta.variables`, each with a `resolvedType` such as
  `COLOR` and `valuesByMode` keyed by mode, such as light and dark. The
  [Variables API](https://developers.figma.com/docs/rest-api/variables-endpoints/)
  has separate access and scope requirements.
- **Figma's MCP server.** Give the agent Figma's MCP server in Claude Code
  or Codex and let it read the variables with `get_variable_defs`, given a
  link to the frame that holds the tokens. Keep
  `check` as the deterministic gate, so the agent runs only when the file
  was saved.
- **A monitor as the gate.** `monitor(url).request(() => ({ headers:
  { "X-Figma-Token": process.env.FIGMA_TOKEN ?? "" } }))` polls `/meta`
  without a step, and its handler can call `run.enqueue(designSync, { file })`.
  The monitor fires on any change to the response, so keep `check`'s
  version comparison: a field that changes on every request, such as a
  signed thumbnail URL, would otherwise start the workflow every hour.
- **More than color.** `style_type` is also `TEXT`, `EFFECT`, or `GRID`.
  A text style's node carries its font in `style`.

### Limits

Figma rate-limits requests by endpoint and plan. Handle `429` responses
according to its [rate-limit guidance](https://developers.figma.com/docs/rest-api/rate-limits/);
an hourly cadence is not a quota guarantee. This example throws on a failed
request and tries again on a later scheduled tick while Marbles is running. Set `FIGMA_TOKEN`
in the environment the Marbles process starts with; see
[environment](https://francois-esquire.github.io/foundry/marbles/reference/operations/project#environment).
