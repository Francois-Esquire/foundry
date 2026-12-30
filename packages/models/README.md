# @foundry/models

An ordered set of provider instances (an OpenAI-compatible gateway, the Vercel
AI Gateway, and CLI/ACP harnesses including Antigravity, Claude Code, Codex,
Cursor, Hermes, OpenCode, and Pi) and one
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

Each built-in factory lives at its own subpath, so a host bundles only what it
configures. Each takes `id`, `models`, and `defaults`, so one factory can build
several instances. The root entry exports no provider. `gatewayProvider` has no
models of its own and requires `models`; `gatewayModels(config)` reads them
from the server's `GET <baseURL>/models`, each id as a text model with nothing
else known.

The root entry, `./providers/gateway`, `./providers/vercel`, and all
`./drivers/*` subpaths (`acp`, `antigravity`, `codex`, `cursor`, `hermes`,
`opencode`, `pi`) are Web-standard (drivers accept injected process launchers).
`./node` and the harness providers (`./providers/acp`,
`./providers/antigravity`, `./providers/claude-code`, `./providers/codex`,
`./providers/cursor`, `./providers/cursor/worker`, `./providers/hermes`,
`./providers/opencode`, and `./providers/pi`) require Node.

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

| Subpath | What it holds |
| --- | --- |
| `.` | Core `Models`, `fromSdk`, `claudeCodeCallCost`, `ModelError` / `modelErrors`, and shared `ModelCosts` type re-exports |
| `./node` | Node child-process helpers (`nodeCliProcess`, `nodeCliSpawn`) for CLI harness drivers |
| `./providers/acp` | Node-wired generic ACP `createAcpDriver` and ACP protocol/MCP bridge exports |
| `./providers/antigravity` | Antigravity ACP `antigravityProvider`, `antigravityModels`, `antigravityThoughtLevels`, `createAntigravityDriver`, and `createAntigravityTextGenerator` |
| `./providers/claude-code` | Claude Code CLI `claudeCodeProvider`, `claudeCodeModels`, `CLAUDE_CODE_DEFAULT_MODELS`, and `createClaudeCodeDriver` |
| `./providers/codex` | Codex CLI `codexProvider`, `codexModels`, and `createCodexDriver` |
| `./providers/cursor` | Cursor SDK `cursorProvider`, `cursorModels`, `createCursorDriver`, `createNodeCursorDriver`, `createCursorTextGenerator`, auth helpers, and worker exports |
| `./providers/cursor/worker` | Cursor SDK worker process entrypoint (`createCursorWorkerServer`, `runCursorWorkerProcess`) |
| `./providers/gateway` | OpenAI-compatible HTTP `gatewayProvider` and `gatewayModels` |
| `./providers/hermes` | Hermes ACP `hermesProvider`, `hermesModels`, and `createHermesDriver` |
| `./providers/opencode` | OpenCode ACP `opencodeProvider`, `opencodeModels`, and `createOpencodeDriver` |
| `./providers/pi` | Pi CLI `piProvider`, `PI_DEFAULT_MODELS`, `createPiDriver`, and `createLocalPiExtensionWriter` |
| `./providers/vercel` | Vercel AI Gateway `vercelProvider` and `vercelModels` |
| `./drivers/acp` | Portable `createAcpDriver` turn driver and `CliProcess` / `CliSpawn` contracts |
| `./drivers/antigravity` | Portable `createAntigravityDriver` turn driver and auth, mode, thinking, and session helpers |
| `./drivers/codex` | Portable `createCodexDriver` turn driver and `CliProcess` contract (injected process launcher) |
| `./drivers/cursor` | Portable `createCursorDriver` turn driver, worker protocol codec, policy, and event translators |
| `./drivers/hermes` | Portable `createHermesDriver` turn driver over ACP (`preferResumeSession: false`, `allowResumeSession: false`) |
| `./drivers/opencode` | Portable `createOpencodeDriver` turn driver and environment/permission helpers |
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

## Errors

Errors are typed `ModelError` instances (extending `DomainError<ModelErrorCode>` from `@foundry/core/errors`) constructed through `modelErrors`, so callers branch on `error.code`.

## Notes

- Types resolve from `dist/`. Build this package before a consumer typechecks
  against a changed public API.

## Local checks

Tests live in `src/test/`; shared helpers live in `src/test/helpers/`.
Run `bun run test`, `bun run typecheck`, and `bun run build` from this package.
Lint and formatting are owned by the repository root.

One `vitest.config.ts` defines three projects: `unit`, `integration`, and `pi`.
The default `test` script runs only `unit`, excluding `integration` and the Pi
runtime test (`test:integration` and `test:pi` run those explicitly).
The model catalog is application data, not a dependency version catalog.

## Pi harness

`@foundry/models/providers/pi` exports `piProvider`, `PI_DEFAULT_MODELS`, `createPiDriver`, and `createLocalPiExtensionWriter`.
Local and sandboxed Pi turns communicate directly with the Pi CLI over RPC (`pi --mode rpc`). Marbles bundles Models as a private workspace package.

```ts
import { Models } from "@foundry/models";
import { createPiDriver, piProvider } from "@foundry/models/providers/pi";

const provider = piProvider({ config: { available: true } });
const models = new Models({ providers: [provider] });
const route = models.resolve("text", "pi/anthropic/claude-sonnet-4-5");
const driver = createPiDriver({
  agentId: "agent-1",
  binPath: "pi",
  cwd: "/path/to/project",
  modelId: route.definition.modelId,
  spawn,
});
```

`piProvider` exposes catalog metadata for Pi without a `LanguageModelV4` shim.
The default model is included in the provider's pinned catalog; custom models
can be configured in Pi's `models.json`. Structured JSON output uses prompt
guidance rather than provider-enforced schemas.

The native driver accepts an injected process launcher and an extension writer,
so a sandbox host controls where every process and tool runs. It supports
native session resume, streamed text and reasoning, usage, steering,
interruption, host questions through `ask_user`, and bounded tool loops. It
loads only its generated extension and disables discovered extensions, MCP,
skills, templates, and context files. Tool observations retain input field
names rather than arguments or results.

`PI_BIN=/path/to/pi bun run test:pi` runs the actual Pi executable against a
local fixture model. It exercises tool execution and native session persistence
without vendor credentials. The default unit suite tests protocol failures and
permission handling without requiring Pi to be installed.
