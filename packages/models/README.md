# @foundry/models

An ordered set of provider instances (an OpenAI-compatible gateway, the Vercel
AI Gateway, and the Claude Code, Codex and Pi harnesses) and one
catalog-checked way to choose among them. Resolving a selection returns a
route; opening it returns an AI SDK model.

Also owns the catalog: what each model costs, how large its context is, what it
can do.

## Quick start

```typescript
import { Models } from "@foundry/models";
import { vercelModels, vercelProvider } from "@foundry/models/providers/vercel";

const config = { apiKey };
const models = new Models({
  providers: [vercelProvider({ config, models: await vercelModels(config) })],
});

const route = models.resolve("text", { provider: "vercel" });
const model = route.open(); // AgentModel
// … generateText({ model, … })
route.release();
```

`resolve(kind, selection?)` checks the catalogs and holds nothing. A selection
is a model id, `provider/model`, or `{ provider?, model? }`: a model alone goes
to the first provider in order that lists it; a provider alone uses its default
for the kind; nothing picks the first available provider serving the kind. An
id no catalog lists is refused rather than passed through.

When the host registers named instances, `family/model` selects the family
default and `family:id/model` selects the specified instance. An explicit
instance selection fails if that instance cannot serve the model, even when
another provider lists the complete selector as a model ID.

`open()` leases the instance until `release()` (or `using`), so a session keeps
it after it leaves the set. The kinds are `"text"`, `"embedding"` and
`"image"`. For `"text"` it returns an `AgentModel`: the `LanguageModelV4` to
hand to `generateText`, `streamText`, or an agent, carrying its `route` and
`limits`. The other kinds return the AI SDK model for the kind.

## A provider is a record

```typescript
interface Provider {
  id: string; // the instance id; unique within a set
  available: boolean; // credentialed / installed / switched on
  models: readonly ProviderModelDefinition[]; // the catalog, fixed for life
  defaults?: Partial<Record<ModelKind, string>>; // catalog id per kind
  turnLimit?: "native" | "steps" | "unsupported";

  languageModel(modelId, options?): LanguageModelV4;
  embeddingModel?(modelId): EmbeddingModelV4;
  imageModel?(modelId): ImageModelV4;

  dispose?(): Promise<void>;
}
```

The model methods are the AI SDK's own `ProviderV4` shape and take the **wire**
id. Resolving a catalog id to a wire id is the `Models` registry's job. Adding a
provider is writing one of these:

```typescript
import { createVertex } from "@ai-sdk/google-vertex";

import { fromSdk } from "@foundry/models";

const vertex = fromSdk(
  {
    id: "vertex",
    available: Boolean(project),
    models: [{ id: "gemini-2.5-pro", modelId: "gemini-2.5-pro", kind: "text" }],
  },
  createVertex({ project }),
);
models.setProviders([...models.providers, vertex]);
```

Each built-in factory is its own subpath, so a host bundles only what it
configures: `vercelProvider` (`@foundry/models/providers/vercel`),
`gatewayProvider` (`/providers/gateway`), `claudeCodeProvider`
(`/providers/claude-code`), `codexProvider` (`/providers/codex`), and
`piProvider` (`/providers/pi`). Each takes `id`, `models` and `defaults`, so one
factory can build several instances. The root entry exports no provider.
`gatewayProvider` has no models of its own and requires `models`.
`gatewayModels(config)` reads them from the server's `GET <baseURL>/models`,
each id as a text model with nothing else known.

The root entry, `./providers/gateway`, `./providers/vercel`, `./drivers/codex`,
and `./drivers/pi` are Web-standard (the drivers accept injected process
launchers). The three harness providers (`./providers/claude-code`,
`./providers/codex`, and `./providers/pi`) need Node.

`vercelModels(config, { signal })` reads the Vercel AI Gateway's
`GET /models` listing. It uses the configured base URL and sends a bearer
token when supplied. It preserves response order for the language,
embedding, and image models the adapter supports. It also normalizes
token prices, cache rates, and pricing tiers. Pass those rows or an
explicit catalog to `vercelProvider`. Without a configured default,
`Models` uses the first row of the requested kind.

For Codex, `codexModels({ binPath, env, signal? })` lists models through the
configured CLI's app-server and closes the listing client afterward. The
supplied environment must include `CODEX_HOME` or `HOME`. The helper
puts the CLI's reported default first. Pass the returned rows to
`codexProvider`, which starts with an empty catalog when given no rows.
The loader adds family selectors such as `sol` from visible, stable
versioned GPT IDs. Each selector uses the highest unambiguous numeric
version in the listing, subject to exact catalog names taking precedence.
Exact IDs and the provider default keep their own routes.
Cancellation closes the client, which sends SIGTERM to the listing
app-server. The SDK's listing API exposes no child process handle, so
Foundry cannot record that process for crash recovery or escalate the
signal if it fails to exit.

`claudeCodeModels({ binPath, env, signal? })` reads `supportedModels()`
from the Agent SDK's startup handshake without sending a prompt. Supply
`HOME` or `CLAUDE_CONFIG_DIR` in the provider environment. The loader
closes the session and warm handle and uses Foundry's recorded CLI
spawner. It preserves offered aliases and adds each canonical ID the SDK
reports once. It orders the `default` alias first when present and
leaves context and price metadata unspecified. The exported
`CLAUDE_CODE_DEFAULT_MODELS` values and Marbles guest descriptor remain
for compatibility with explicit callers and fixtures. Live routing
uses the discovered catalog.

`open({ tools })` hands a text route a lazy `() => ToolSet`. Providers that
run their own tool loop read it; others ignore it. Claude Code serves those
tools to the CLI from an in-process MCP server named `foundry`, adds
`mcp__foundry` to `allowedTools`, and reads `tools()` each time the CLI lists
or calls a tool. Each call checks its input against the tool's schema (Zod or
JSON Schema) and returns a failed result, not an exception, for bad input, an
unknown tool or a tool that throws. A tool whose `needsApproval` holds for the
call is refused, because the CLI cannot prompt for approval; a tool that waits
for its own approval inside `execute` instead runs once approved. A
`policyDenial` result from `@foundry/core/agents` becomes a failed result.
Tool calls and results come back under the tool's own name, except ones
refused for approval, which keep the CLI's `mcp__foundry__<tool>` name so the
AI SDK raises no approval request for a call that never ran. The provider refuses `tools` when its settings
already define a `foundry` MCP server or set `mcpServers` or `allowedTools`
through `sdkOptions`. `createClaudeCodeDriver` serves a turn's tools the same
way. This path needs `@modelcontextprotocol/sdk`, which the Agent SDK requires
anyway.

| Subpath | What it holds |
| --- | --- |
| `.` | Core `Models`, `fromSdk`, `claudeCodeCallCost`, observability helpers, `modelErrors`, and shared `ModelCosts` type re-exports |
| `./providers/gateway` | OpenAI-compatible HTTP `gatewayProvider` and `gatewayModels` |
| `./providers/vercel` | Vercel AI Gateway `vercelProvider` and `vercelModels` |
| `./providers/claude-code` | Claude Code CLI `claudeCodeProvider`, `claudeCodeModels`, `CLAUDE_CODE_DEFAULT_MODELS`, and `createClaudeCodeDriver` |
| `./providers/codex` | Codex CLI `codexProvider`, `codexModels`, and `createCodexDriver` |
| `./providers/pi` | Pi CLI `piProvider`, `PI_DEFAULT_MODELS`, and `createPiDriver` |
| `./drivers/codex` | Portable `createCodexDriver` turn driver and `CliProcess` contract (injected process launcher) |
| `./drivers/pi` | Portable `createPiDriver` turn driver and `CliProcess` contract (injected process launcher and extension writer) |

Catalog pricing (`costFromUsage`, `createCatalogPricing`, `createModelsDevFeed`) lives in `@foundry/usage/pricing`.

**Two ids per row, on purpose.** `id` is how callers and the picker name a
model; `modelId` is what goes on the wire. They differ where a selector such as
Codex's `sol` stands for a versioned model.

## `Models`

```typescript
new Models({ providers? });
models.providers; // the set, in preference order
models.setProviders(providers); // replace the set; leavers are disposed once released
models.resolve(kind, selection?); // Resolution: hold, open, release
models.available(selection); // does it resolve for any kind?
await models.dispose(); // release every instance, leased ones included
models.events; // providers-changed, provider-retired, dispose-failed
```

Order is preference.

## `claudeCodeCallCost`

A provider can implement `reportedCallCost(metadata)` to report the USD cost
of a single model call. Return an amount and its source in `reference`, plus
`estimate: true` when the figure is approximate. Return `undefined` when a
charge cannot be attributed to that call. The resolved route carries the
selected instance's reader for streaming and generated responses.

`claudeCodeCallCost(providerMetadata)` returns what Claude Code reported a
call cost (its `total_cost_usd`), only for a call that resumed no session.
That figure is a running total for the CLI session, so only such a call has
a figure of its own. The Claude Code provider marks that call in
`providerMetadata.foundry.claudeCodeFresh`. It marks a call only when the
model's settings, default settings included, name no `resume`, `continue`,
`sessionId` or `extraArgs`, and no earlier call ran on the same model instance, since
the instance resumes the session its first call opened. The CLI computes
the figure from its own price table on any login, so it is an estimate.

## Observability · errors

`beginTurnObservation()` opens one wide event per turn; `observeAgentTurn` is
the same thing in the shape an agent surface takes (`observe`), so the harness
wraps the model and settles the event itself. `configureModelObservability`
wires the drain. Every `Models` instance merges its catalog costs into one
process-wide cost map when its provider set changes, so the last registry to
list a wire id sets its price, and a removed row's price stays.
Errors are a defined catalog (`modelErrors`), so callers branch on the code.

## Notes

- Types resolve from `dist/`. Build this package before a consumer typechecks
  against a changed public API.

## Local checks

Tests live in `src/test/`; shared helpers live in `src/test/helpers/`.
Run `bun run test`, `bun run typecheck`, and `bun run build` from this package.
Lint and formatting are owned by the repository root.

One `vitest.config.ts` defines the `unit` and `pi` projects. The default test
suite excludes the Pi runtime test.
The model catalog is application data, not a dependency version catalog.

## Pi harness

`@foundry/models/providers/pi` exports `piProvider` and `createPiDriver`. Model calls use
[`ai-sdk-provider-pi`](https://github.com/ben-vargas/ai-sdk-provider-pi) 0.1.0,
with AI SDK's `wrapLanguageModel` adapting its V3 model to the V4 contract.
The provider embeds Pi 0.52.12. Sandbox sessions use the separately pinned
Pi 1.3.0 CLI over RPC. Marbles bundles Models as a private workspace package.

```ts
import { Models } from "@foundry/models";
import { piProvider } from "@foundry/models/providers/pi";

const provider = piProvider({
  config: { available: true, defaultSettings: { tools: "readOnly" } },
});
const models = new Models({ providers: [provider] });
const route = models.resolve("text", "pi/anthropic/claude-sonnet-4-5");
const model = route.open({ workingDirectory: "/path/to/project" });
```

Model calls use the community provider's Pi sessions, authentication, tool
execution, streaming, images, and usage reporting. `defaultSettings` accepts
its `PiSettings`, including `agentDir`, `thinkingLevel`, and session options.
The default tool set is `readOnly` and logging is disabled. The default model
is included in the provider's pinned catalog; custom models can be configured
in Pi's `models.json`. Structured JSON output uses prompt guidance rather than
provider-enforced schemas. Call `dispose()` when the host stops using a provider.

The native driver accepts an injected process launcher and an extension writer,
so a sandbox host controls where every process and tool runs. It supports
native session resume, streamed text and reasoning, usage, steering,
interruption, host questions through `ask_user`, and bounded tool loops. It
loads only its generated extension and disables discovered extensions, MCP,
skills, templates, and context files. Tool observations retain input field
names rather than arguments or results.

`PI_BIN=/path/to/pi bun run test:pi` runs the actual Pi executable against a
local fixture model. It exercises tool execution, session persistence, and the
AI SDK provider through `generateText` and `streamText` without vendor
credentials. The default unit suite tests protocol failures and permission
handling without requiring Pi to be installed.
