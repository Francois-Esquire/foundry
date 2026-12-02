---
title: API reference
description: Authoring factories, builders, resource operations, context properties, and triggers.
---

Use this page to look up authoring options. [Concepts](/marbles/concepts)
explains the relationships between definitions, instances, and contexts.
[Agent sessions](/marbles/reference/agent-sessions) covers advanced session options.

[Durability](/marbles/concepts/durability) defines the execution guarantees;
[Foundry primitives](/marbles/concepts/primitives) maps these operations
to the libraries beneath them. Package APIs can expose capabilities beyond
the authoring interface described here.

Code blocks on this page illustrate API forms and may refer to definitions
from earlier blocks. For complete runnable modules, use the
[quickstart](/marbles/get-started/quickstart) or [composition examples](/marbles/concepts/steps-and-workflows).

## Authoring factories

```ts
import {
  agent,
  artifact,
  monitor,
  defineConfig,
  sandbox,
  schedule,
  skills,
  step,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
```

| Factory | Declaration | Purpose |
| --- | --- | --- |
| `agent` | `agent({ name?, prompt, model?, provider?, settings?, skills?, mcp? })`, `agent(async (route, input) => ({ prompt, … }))`, or `agent(name, async (route, input) => ({ prompt, … }))` | Who does model work, with defaults; a function builds the definition as each session opens. |
| `workspace` | `workspace({ path })` | Another directory to work on. The current workspace is implicit. |
| `sandbox` | `sandbox({ image, mount?, target?, … })` or `sandbox({ files, image?, … })` | An isolated place to run commands. |
| `artifact` | `artifact({ name, type })` | A named output; each write adds a version. |
| `skills` | `skills.load().add(glob).pick(...names)` | A skill set an agent takes. |
| `step` | `step(name?).describe(text).input(s).output(s).config(c).do(fn)` | One piece of work. |
| `workflow` | `workflow(name?, tree)`, `workflow(name?, () => tree)`, `workflow(name?).input(s).do(fn)` | A named tree of steps and nested workflows. |
| `schedule` | `schedule(target).at(slot)` or `.every(interval)` | Runs a step or workflow on a clock. |
| `monitor` | `monitor(source).name?(key).request?(init).every?(interval).do(fn)` | Runs when files or an HTTP response change. |
| `defineConfig` | `export default defineConfig({ pools, pool })` | Pool limits and routing for this source file. |

Steps, workflows, and triggers register as modules load. Exports are optional
and useful for sharing definitions. Import singular factories to declare resources. A step uses the plural
context properties `agents`, `workspaces`, `sandboxes`, and `artifacts` to
operate on them.

## Definitions

Resource declarations collect reusable settings. Some context methods also
accept those settings inline. Returned instances expose operations such as
`generate`, `files`, and `write`; see [Using a definition](#using-a-definition).

```ts
const reviewer = agent({
  prompt: "Review without editing.",
  provider: "codex",
});
const drafter = agent({ prompt: "Draft the page.", provider: "claude-code" });
const site = workspace({ path: "../marketing-site" }); // relative to the workspace root
const box = sandbox({ image: "docker.io/oven/bun:1-slim", mount: "." });
const scratch = sandbox({ files: { "main.py": "print(1)" } }); // seeded under /workspace
const weeklyReport = artifact({ name: "Weekly report", type: "text/markdown" });
const reviewing = skills.load().add("./skills/review/*").pick("caveman");
```

### Agent settings

`prompt` is required. State the agent's task and limits, such as "Review
without editing."
`provider` is `"codex"`, `"claude-code"`, or `"pi"`; omitted with no
`model` means the first installed CLI, Claude Code before Codex. `model` is
optional: omit it for the provider's default, or set an id the provider
serves. Without `provider`, `model` picks it: `"provider/model"` selects
that provider, and a bare id selects the first available provider that
lists it. An id no provider lists is refused. `skills` takes a skill set.
CLI providers need their [optional adapters](/marbles/get-started/installation#install-a-provider-adapter) installed alongside Marbles.

Tool grants and agent-created triggers are stored under the agent's ID: `name`
when given, else the top-level `const` it is assigned to, else `agent-`
and a digest of its prompt. Two agents with one id and different prompts
fail at load with `already declared … with a different prompt`; the same
agent declared twice is fine, on any route.

An agent made inside a factory function has no `const` of its own. Pass
`name` so each agent the factory makes keeps its id:

```ts
const reviewer = (who: string) =>
  agent({ name: `review-${who}`, prompt: `Review the work ${who} did.` });

const codexReview = reviewer("codex"); // id "review-codex"
const claudeReview = reviewer("claude"); // id "review-claude"
```

Without `name`, each agent's id is a digest of its prompt, which moves when
the prompt changes.

An agent declared with a function takes its name as the first argument:

```ts
const reviewer = (team: string) =>
  agent(`reviewer-${team}`, () => ({ prompt: `Review for ${team}.` }));

const web = reviewer("web"); // id "reviewer-web"
```

A blank name fails with `agent(): a name cannot be blank`, and a name
another function already claimed fails with `agent "<name>" already
declared`. Without a name, a function agent takes the `const` it is
assigned to, else a digest of the function's source.

### Agent inputs

An agent declared with a function takes an input as its second parameter.
`extend({ input })` sets it, and the extended agent keeps the same id:

```ts
const reviewer = agent(async (route, input?: { implementer: string }) => ({
  prompt: `Review the change ${input?.implementer ?? "someone"} made. Do not edit.`,
}));

step("review")
  .input(z.object({ implementer: z.string() }))
  .do(async ({ input }) => {
    const ofImplementer = reviewer.extend({
      input: { implementer: input.implementer },
    });
    const reply = await ofImplementer.generate("Review.");
    return reply.text;
  });
```

The input is `undefined` until `extend` sets one. It must be JSON, and
`null` is an input too. `extend` keeps a frozen copy, so changing the object
afterwards changes nothing, and the function cannot change it either. A
later `extend` with an `input` replaces it, `input: undefined` clears it,
and an `extend` without one keeps it. `session.ref.input` holds the input a
session opened with. When it opened with none, `input` is absent and
`session.ref.noInput` is `true`. A replayed step, or `{ session: ref }` with
that ref, gives the function the same input again; an agent with a
different input fails the opening, including for a session that opened
with none. A ref with only an `id` keeps no input, so the agent's own is
used. A definition object that continues the session keeps the input, or
that there was none, in the ref it returns. A ref with both `input` and
`noInput` fails the opening. An MCP agent dispatch that continues a session
gives the function the input that session kept.
A definition object has no function, so its `extend` takes no input.

### Workspace settings

A workspace declaration selects a directory. It creates no dashboard entry
or separate runtime state. A sandbox may mount the directory.

### Sandbox settings

The image form mounts a workspace read/write at `/workspace`. `mount: "."`
uses the step's working directory, including its current Git worktree. A
sandbox can also mount a declared workspace, such as `mount: site`. Other
host paths fail with `escapes the trusted host roots`.

The files form mounts no host workspace. It copies its seed files under
`/workspace` after boot. Host authentication and state directories are never
mounted automatically. Workspace mounts require `executable: true` to run
files; network access defaults to disabled.

`target` selects the mount location; `workdir` selects the working directory.
Other container options are `network`, `ports`, `labels`, `publicEnvironment`,
`detached`, and `resources: { cpus?, memoryBytes?, pids? }`. Running a sandbox
requires the optional `microsandbox` peer. Dry execution echoes commands
without starting it.

### Artifact identity

A declared artifact keeps its identity across runs; each
`report.artifact` or `artifacts.write` adds a version to it.

### Skills

`skills.load()` reads six folders. In the home directory it reads
`~/.agents/skills`, `~/.claude/skills`, and `~/.foundry/skills`. In the
workspace it reads `.agents/skills`, `.claude/skills`, and `skills/`. Each
skill is a folder directly under one of them that holds a `SKILL.md`; a
symlinked folder counts. When two folders hold a skill with the same name,
the workspace copy wins over the home copy. Within the home or the
workspace, `skills/` or `.foundry/skills` wins over `.claude/skills`, which
wins over `.agents/skills`. `skills.none()` starts empty.
`.add(glob)` appends every folder matching the glob that holds a
`SKILL.md`, and `.add(skill)` appends a skill defined in code with
`defineSkill({ manifest, files? })`, exported from `@foundry.sh/marbles`.
`.pick(...names)` narrows. Each call returns a new set. A skill's files
are read as bytes: text stays text, and an agent loading a binary file
is told its size rather than shown mangled bytes.

## Using a definition

Inside a step, call an agent instance for a single turn:

```ts
const reply = await reviewer.generate("Review this change.");
const stream = reviewer.stream("Review the next change.");
```

Use `.run(input)` to execute a step directly. This excerpt assumes `z` is
imported from `zod`:

```ts
const countLines = step("count-lines")
  .input(z.object({ text: z.string() }))
  .do(({ input }) => input.text.split("\n").length);

const lines = await countLines.run({ text: "First line\nSecond line" });
```

| Instance | Operations | Context equivalent |
| --- | --- | --- |
| `agent` | `generate(input, turn?)`, `stream(input, turn?)`; `extend({ model?, provider?, settings?, input? })` | `agents.session(def)`, one turn |
| `step`, `workflow` | `run(input?)`, `enqueue(input?, { key? })`; by name, `step.enqueue(name, input?, { key? })` and `workflow.enqueue(name, input?, { key? })` | `run`: direct execution within the current process, no separate dashboard run. `enqueue`: a separate run on the engine, resolved as `{ id, result }` once admitted; a `key` enqueues at most once per definition name and key. |
| `workspace` | `root`, `files()`, `git` | `workspaces.load(def)` |
| `sandbox` | `exec`, `close`, and the container's `commands`, `filesystem`, `processes`, `shell`, `ports`, `services`, `volumes`; started by the first call | `sandboxes.start(def)` |
| `artifact` | `write(files, options?)`, `latest()` | `artifacts.write(def, files)`, `artifacts.latest(def)` |

- Inside a step, instance methods use its working directory, output, and
  cancellation. Replay depends on the operation: managed artifact writes
  and completed one-shot agent replies can be reused; file reads and
  commands can execute again. Keep managed call order stable. See the
  [replay table](/marbles/concepts/durability#replay-is-different-from-retry).
- **Anywhere else** (module top level, a plain `bun` script) it runs on the
  engine `marbles` built for the module, or, with none, on a default one:
  the installed CLI harnesses, the current directory as the workspace, and
  the shared artifact store under `~/.foundry/artifacts`. Call `dispose()`
  from `@foundry.sh/marbles` when a script is done with it; a Codex turn keeps
  a child process open until then.
- **An agent's call is one turn on a fresh session.** For a conversation,
  open a session with `agents.session(designer)`. The data fields are plain
  properties and the methods are not, so `{ ...designer }` is a plain
  definition that `agents.session` takes.
- **An agent declared with a function** builds its definition each time a
  session opens, given the route `extend` set. Its data is its id and that
  route until then, and its type is `DeferredAgent` rather than
  `AgentDefinition`. See
  [defining the agent with a function](/marbles/concepts/agents-and-sessions#define-the-agent-with-a-function).
- **`extend` changes only the route and settings.** It returns an agent
  with the same ID, prompt, and skills. `settings` merge over the base's:
  plain objects merge recursively, and any value `extend` sets replaces the
  one before; arrays and `output` are replaced whole. A new `output` types
  the extended agent's replies. See
  [choosing the route when the step runs](/marbles/concepts/agents-and-sessions#choose-the-route-when-the-step-runs).
- **A sandbox starts at its first call.** In a step it is that step's
  sandbox, closed with the run and reopened on replay; elsewhere it runs
  until `close()` or `dispose()`. Its filesystem is `box.filesystem`, since
  a files sandbox's `files` is the seed it was declared with. `agents.session(def, { sandbox: box })`
  takes the declared sandbox and starts it the same way.
- **`run` runs in this process**, not through the engine's queue, so a body
  can await it; a nameless definition runs too. The nested run is not shown
  on the dashboard and cannot be paused on its own. A step that asks a
  person with nobody to answer rejects with `asked a person; run it with
  marbles to answer`.
- **`enqueue` admits a separate run** on the engine and resolves with
  `Enqueued<O>`, `{ id, result }`, before the run ends; `result` settles
  with its output or error and never raises an unhandled rejection. Input
  the schema refuses rejects the `enqueue` call before the run is queued. Inside a step body
  it enqueues a top-level run of the same engine and records it in the
  step's ledger: a body that runs again after a question or a resume gets
  the same run back for the same definition at the same call position, and
  enqueues again when a different definition is reached there. The ledger
  covers replay, not a retried attempt; give a step with `retry` a keyed
  enqueue when it must enqueue once. Outside a run it uses the engine `marbles`
  built for the module. A retiring or disposed engine refuses it. Read the
  run with [`runs`](#exports).
- **`enqueue(input, { key })` enqueues once per key.** `EnqueueOptions` is
  `{ key?: string }`. The key is matched with the definition's name as an
  idempotency key in one database transaction, so any engine over the
  same store finds it. An enqueue whose name and key match an existing run
  returns that run's `{ id, result }`, whatever its status (queued,
  running, suspended, complete, failed, or cancelled) and whatever input the
  new call passed; `result` settles with that run's output or error. The
  match lasts as long as the run's record, which the CLI keeps and an
  embedding host removes with `engine.executions.prune`. A blank key throws
  `enqueue(): a key must be a non-blank string`. A key needs a definition
  the workspace's source declares by name; an anonymous definition, or one
  a plain script's engine runs, throws `enqueue(): a key is matched by
  the definition's name`. Inside a step body the ledger still applies, so a
  replayed body gets its run back by position and a retried attempt gets
  it back by key. `marbles enqueue <name> --key <key>` matches the same
  keys. See [Enqueue once per
  key](/marbles/concepts/steps-and-workflows#enqueue-once-per-key).
- **`step.enqueue(name, input?, options?)` and
  `workflow.enqueue(name, input?, options?)` enqueue by name.** Each is
  `<O = unknown>(name: string, input?: Record<string, unknown>, options?:
  EnqueueOptions) => Promise<Enqueued<O>>`. The name is looked up when the
  call runs, among the steps and workflows the hosting engine registered
  (`Engine.definition`, which leaves out monitors), and that definition is
  enqueued as its own `.enqueue()` would be: the same key space and the
  same ledger in a step body. Input is checked by
  the definition's schema, not by TypeScript. Each word refuses the other
  kind and names the call to use: `workflow.enqueue("build"): "build" is a
  step, not a workflow; use step.enqueue("build")`. An undeclared name, a
  monitor's key included, rejects with `this workspace declares no step or
  workflow named "<name>"`, and a blank or non-string name with a
  `TypeError`. A call during the source's own load rejects, and so does one
  after the workspace's host is disposed. The `step` and `workflow` a
  workspace's source imports enqueue into that workspace, even from a run
  of another workspace the same process hosts. In a script no workspace
  hosts, the name is found among the script's own declarations, from top
  level, a step body, or a monitor handler. See [Enqueue by
  name](/marbles/concepts/steps-and-workflows#enqueue-by-name).
## The builder

A builder ends with either `.do(body)` or `.exec(command)`. The forms below
show the available options, not a single executable chain.

```ts
step(name?)          // a builder
  .describe(text)    // optional: shown in the catalog and the launch form
  .input(schema)     // optional: any Standard Schema library (zod, valibot, arktype)
  .output(schema)    // optional
  .config({ retry?, timeout? }) // optional: how the step runs
  .do(fn)            // returns the definition
  // or, for a step that is one command:
  .exec("bun add $package", { check?, cwd?, environment?, sandbox? })
  // or options computed for each run:
  .exec("bun test", ({ input }) => ({ cwd: input.dir }))
```

- A string first argument makes the step launchable by that name. A repeated
  name fails at load. Without a name the step takes the name of the top-level
  `const` it is assigned to when the project's `typescript` 6 resolves from the
  workspace root; otherwise it is internal. See
  [names and the catalog](/marbles/reference/project#names-and-the-catalog).
- Schemas come before `.do()` so the body is typed from them. `.input()`
  gives the TypeScript type, validation at launch, a contract the catalog can read, and (with Standard JSON Schema support)
  structured fields in the dashboard launch form. Other input schemas use
  a JSON field. No input schema means no launch
  input. `.output()` validates the body's return.
- A parent declares its children's results in `.input()` like any other
  input. Each child's output is checked against the parent's key at lock.
- `do` receives one object; destructure it. It may return a value or a
  promise. Results must be plain JSON: a step whose result holds a `Date`,
  a `Map`, or a class instance fails with where it stops being JSON
  (`files[0].updatedAt is a Date`). Return an ISO string for a date.
- **`.config({ retry, timeout })`.** `timeout` bounds each attempt of the
  body (`"30s"`, `"10m"`, or milliseconds): when it passes the body's
  `signal` aborts, with everything Marbles opened for it, and the attempt
  fails. `retry` is the [Workflows](https://github.com/Francois-Esquire/foundry/blob/main/packages/workflows/README.md) policy, `{ maxAttempts,
  backoff?, maxElapsed?, shouldRetry? }`, with `backoff` one of `fixed`,
  `exponential`, `linear`, or `jittered`. A retried attempt runs the body
  again from the top, fresh: agent turns, sandboxes, artifact writes, and
  `run` calls it made are not replayed. Children that finished are not run
  again. `maxAttempts` includes the first attempt. Neither retries nor a
  timeout are enabled by default, and a parent's policy does not become
  its children's policy. Without `retry`, a throw fails the step.
- **`.exec(template, options?)`** ends a step whose work is one command.
  The template is split into arguments when the module loads, honouring
  quotes, and never read by a shell. `$name` fills one argument from the
  input, never split again, so `{"package":"two words"}` is one
  package argument; an array fills one argument per element. The program, the
  first word, must be written out, and each placeholder must be an input
  key, or the module fails to load. `.exec(({ input }) => argv)` computes
  the list instead. The step's output is `{ exitCode, stdout, stderr }`; a
  non-zero exit fails it unless `{ check: false }`. It runs like a body's
  `exec`. The options may be a function of the step's context, sync or
  async, called each run before the command starts.
- **`bail(error)`**, exported from `@foundry.sh/marbles`, is a failure as a
  value: return it from `do` to fail the step without a retry. It is not
  checked against the output schema.

`workflow` uses the same builder plus two short forms:

```ts
workflow(
  "weekly",
  publish.parallel({ findings: review({}), exitCode: test({}) })
);
workflow("nightly", () => publish({ findings: review({}, { target: "src" }) }));
workflow("ship")
  .input(z.object({ task: z.string() }))
  .do(({ input: { task } }) =>
    approve({ review: review({ branch: implement({}, { task }) }) })
  );
```

A workflow's `.do` is setup: it receives `{ input, log, run: { id } }` only
and returns the tree. It is not durable; see
[composition and durability](#composition-and-durability).

## Locking and trees

Calling a definition creates a node in the workflow tree. This operation is
called locking. It selects children and literal input without executing work.

```ts
checks(); // leaf: no children, no input
review({}, { target: "." }); // leaf: no children, literal input
publish({ findings: review({}) }, { exitCode: 0 }); // one child, one literal
publish.series({ a: x({}), b: y({}) }); // children in key order (default)
publish.parallel({ a: x({}), b: y({}) }); // children together
```

- **Children first.** An object of locked nodes keyed by name. A leaf passes
  `{}`, or nothing when the definition requires no input: `checks()`
  locks it, and `workflow("name", checks)` takes it uncalled. A definition
  with required input still needs its input, and so do `run` and
  `enqueue`. The keys name the children in the dashboard, in logs, on resume, and
  in the parent's input.
- **Input second, optional.** Literal values for the step's input. The
  literal takes the schema's input type, so defaulted fields are optional.
- The children's results and the literal input merge into the body's
  `input`. A key in both is an error at load, as is a child key the parent's
  schema does not declare.
- The parent runs last, after its children. Siblings are independent; data
  flows only from a child to its parent. A step that needs another's result
  takes it as a child.
- One definition can be locked many times; each lock is its own node.
- `.parallel` is the only combinator besides the default series. There is no
  race, branch, or loop yet.
- **A workflow locks like a step.** `weekly({})` locks it, as the root of a
  run (enqueued, scheduled, or returned by a monitor) or as a node in
  another tree. TypeScript checks each child's output against the
  workflow's input type where it is locked. When the node runs, its
  children run first; their results and the literal are validated against
  the workflow's input schema, then its setup is called with that input,
  and the tree it returns runs under the node as `$workflow`. A nested tree
  locked at `release.outcome` has its root step at
  `release.outcome.$workflow` and that step's children below it. The nested steps
  replay by path and answer to the run's approvals, pauses, adoption,
  cancellation, and `.parallel` sibling aborts as any other subtree. Pause
  and resume address the node that locks the workflow. The node has no
  `retry` of its own; a retried parent runs its failed steps again in place.
- **A workflow cannot nest inside itself.** Locked inside itself, directly
  or through others, it fails its node when the run reaches it with `a
  workflow cannot be locked inside itself ("ping" → "pong" → "ping"); to
  recurse, call it with .run() from a step`. Recursion goes through `.run()`
  from a step.
- **Nest or enqueue.** A nested workflow is part of its parent's run, and its
  result is the node's result. `.enqueue()` starts a separate top-level run
  on the queue, with its own id and status.

In a parallel group the first failure fails the run; the siblings are
aborted and awaited before the failure is reported. A sibling that suspends on
a question suspends the parent with it while the others finish.

## Context

Workflow setup receives only `{ input, log, run: { id } }`. Step bodies
receive the full context below. Monitor handlers extend it with change
data. See [Contexts](/marbles/concepts/steps-and-workflows#contexts) for when each is used.

| Property | Use |
| --- | --- |
| `input` | Validated literal input and child results. |
| `exec` | [Run a command](#commands). |
| `agents` | [Open an agent session](#agent-sessions). |
| `workspaces` | [Read files and create Git checkouts](#workspace-operations). |
| `sandboxes` | [Start and use an isolated environment](#sandbox-operations). |
| `artifacts` | [Write and read versioned outputs](#artifact-operations). |
| `ask` | [Wait for a person](#questions-and-approvals). |
| `report` | [Post results to the Feed](#reports). |
| `log`, `stream` | [Write output](#output-and-cancellation). |
| `signal` | Observe cancellation or pause of this step or its run. |
| `run` | [Identify or abort the run](#run-information). |

### Commands

```ts
const result = await exec(["bun", "test"], { check: false });
```

`exec(argv, { check?, cwd?, environment?, sandbox? })` returns
`{ exitCode, stdout, stderr }`. It runs an argument list in the step's working
directory, streams output, and stops with the step. A nonzero exit fails the
step unless `check: false`. Dry execution prints the command and substitutes
an empty successful result.

### Agent sessions

```ts
const session = await agents.session(reviewer);
const reply = await session.generate("Review the change.");
```

Use `{ cwd: checkout.root }` to select another host directory, or
`{ session: previousRef }` to continue a conversation.
[Agent sessions](/marbles/reference/agent-sessions) lists host and sandbox options.

A session's turns write to the step's stream and stop with the
step. `generate` returns the message with `text` (every text part of the
final turn), `output`, `usage`, and `result` (the AI SDK's result, absent
for Claude Code and Codex); `stream` returns the harness's stream, with
`output` and `partialOutputStream` beside `text` and `message`. `ref` is a
small serializable handle (`id`, and the `model` and `provider` it opened
with) for continuing the session later. Network-model sessions can use `compaction: true` to summarize older
history. Native CLI sessions manage compaction themselves and reject
explicit host compaction settings.

### Turn options

The second argument to `generate` and `stream` takes
`output` (an AI SDK `Output`), the AI SDK's model settings (`temperature`,
`maxOutputTokens`, `topP`, `topK`, `seed`, `stopSequences`, `stopWhen`,
`toolChoice`, `activeTools`, `reasoning`, `providerOptions`, …), `signal`,
and handlers such as `onText`. They override the agent's `settings`. A
turn whose `output` gets no matching value rejects with
`NoObjectGeneratedError` after the reply is committed. See
[structured output](/marbles/concepts/agents-and-sessions#structured-output).

### Workspace operations

```ts
const project = await workspaces.load({ path: "../website" });
await project.git.withWorktree(
  { base: "main", branch: "task/update" },
  async (checkout) => {
    // Use checkout.root for raw filesystem calls inside this callback.
  }
);
```

`workspaces.current` selects the current project. `load(definition)` or
`load({ path })` selects another one. A handle exposes `root`, `files`,
`entries`, `read`, `save`, `createFile`, `refresh`, `summary`, and `git`.

A handle is the [Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md) workspace, loaded
at its first call: `files()` returns file entries (`id`, `path`,
`extension`, `kind`, size, and modification time), `entries()` adds
directories, `read(file.id)` returns the content, and `save` and
`createFile` write through the workspace's confinement checks. A handle
from `load` also has its registry `id` and `source`. Renaming or removing
a workspace belongs to the host. `current.git` throws when the root is not
a Git repository.

`withWorktree({ base, branch?, home? }, body)` creates a checkout
under the workspace's state, runs `body` with the working directory
narrowed to it, and removes it on return; a `branch` outlives the worktree.
`worktree(options)` creates one you must remove yourself, under the same home.
Naming a `branch` that exists fails before creating the checkout; check first
with `hasBranch(name)`, which reads the repository even under
`--dry-run`.

### Sandbox operations

```ts
const environment = await sandboxes.start(box);
const result = await environment.exec(["bun", "test"]);
```

`start(definitionOrSpec)` returns a handle; `open(id)` reopens one. The handle
provides `id`, `exec`, `commands`, `files`, `processes`, `shell`, `ports`,
`services`, `volumes`, and `close()`. Its `exec` returns an exit code even on
failure. Use the context's `exec(argv, { sandbox: box })` for automatic checking.

A handle is the [Sandbox](https://github.com/Francois-Esquire/foundry/blob/main/packages/sandbox/README.md) container. In a step
every command and process carries the step's signal, and `exec` writes
`$ <command>` and its output to the step's stream. `exec` takes an argv
array, run directly, or a string, run by the guest's shell, and the
package's options (`cwd`, `environment`, `user`). Listing, removing, and
restarting containers are the host's.

### Questions and approvals

```ts
const decision = await ask.approval({
  title: "Publish this revision?",
  body: findings,
});
const region = await ask.question({
  title: "Which region?",
  choices: ["us", "eu"],
});
```

`approval({ title, body?, key? })` returns `{ approved, note? }`.
`question({ title, body?, choices?, key? })` returns a string.

`approval` is a hard block: the run shows as blocked until someone
decides. `question` is input: the step waits, siblings keep going. Both
need a process that can show them: an engine generation of the Marbles
process suspends the run for a dashboard to answer, while `--dry-run` cancels it at the ask. `choices` gives a pick list
of at most nine; without it the answer is free text. Both are identified
by position in the body; `key` is optional, for updating one entry across
steps.

### Artifact operations

| Method | Result |
| --- | --- |
| `write(definition, files, { replace?, metadata? })` | A new version of a declared artifact. |
| `create({ name, type, entries, metadata?, freeze? })` | A one-off artifact and its first version. |
| `get(definitionOrId)` | The artifact record. |
| `listContents(definitionOrId)` | Its versions. |
| `getContent(versionId)` | One version. |
| `readFile(versionId, path)`, `readRoot(versionId)` | Stored file content or its tree. |

A version is the [Artifacts](https://github.com/Francois-Esquire/foundry/blob/main/packages/artifacts/README.md) content record as
JSON: `id`, `artifactId`, `digest`, `state`, `tag`, `metadata`, `tree`,
and ISO timestamps. A version written in a step records the run and its
session in `metadata` (`runId`, `sessionId`). `write` replaces the files
unless `{ replace: false }`; a file is text, bytes, or the package's file
input (`{ bytes, mime }`, a stored `blobId`). Reads take the artifact's
declaration or its package id, and a version's `id`.

### Read across runs

`artifacts.latest(def)` (or `def.latest()`) is
the artifact's current version with `text(path)` and `bytes(path)`, or
`undefined` before the first write. A declared artifact belongs to the
workspace, so this is what the last run here kept. Under `--dry-run` it
reads what real runs kept while its own writes stay in memory. See the
[persistent reviewer](/marbles/use-cases/software-factory/revise#keep-the-reviewers-memory).

### Reports

```ts
report.milestone({ title: "Tests passed" });
report.result({ title: "Review", body: findings });
const version = await report.artifact(
  weeklyReport,
  { "report.md": findings },
  { body: findings }
);
```

`milestone` and `result` accept `{ title, body?, media?, key? }`.
`artifact(definition, files, entry?)` accepts optional entry settings.

Entries are fire-and-forget and land on the run and the feed.
`media` paths resolve from the workspace root and are copied into the
entry; refer to them in the body as `media/<file name>`. `report.artifact`
writes a version, posts a result entry titled after the artifact unless
`entry.title` says otherwise, and returns the version. The entry references
that exact version. Supply `entry.body` for readable Feed content; artifact
files are not automatically displayed by the Feed reader.

An artifact write by itself does not post to the Feed. Feed entries persist
too, using the artifact store internally. See
[Artifacts and the Feed](/marbles/concepts/workspaces-and-artifacts#artifacts-and-the-feed)
for choosing between stored outputs, messages, and returned results.

### Output and cancellation

`log(...values)` logs at info level; `log.debug`, `.info`, `.warn`, and
`.error` select another level. `stream.write(value)` and `stream.pipe(source)`
write to the step's live output. Pass `signal` to operations you own:

```ts
await fetch(url, { signal });
```

Everything Marbles owns is already cancelled with the
step and already writes to the step's stream. `signal` and `stream` are for
the author's own work: a raw `fetch`, a child process, a line of output.

### Run information

`run` exposes `{ id, path, session, signal, stream, abort(reason) }`. Use
`run.id` to associate an artifact or log entry with this execution.

`run.abort(reason)` fails the whole run. `run.session` is the
run's own session; agents opened in the run are children of it.
`run.stream` is the whole run's output.

### Monitor observations

A monitor's handler extends the step context with `files` or `response`,
plus `change`; its `input` is empty. Narrow `change.kind` before accessing
source-specific data. `files` is `{ added, modified, removed }`, each a
`{ path, checksum }[]` with `path` relative to the workspace root; read
one with `node:fs` from `resolve(workspaces.current.root, path)`. `response`
is a standard `Response` over the polled body, with the original's
`status`, `statusText`, `url`, and `redirected`. `change` carries the diff:
the file lists, or `{ status, previous, current }` for HTTP, where a body
that is not text is `{ bytes, contentType }`.

## Triggers

```ts
schedule(weekly).at({ weekday: "fri", hour: 16, minute: 0 }); // machine-local time
schedule(review({}, { target: "packages" })).every("6h"); // "30s" | "10m" | "6h" | "1d"

monitor("docs/**/*.md").do(({ change, log }) => {
  if (change.kind === "files") log(change.modified);
});
monitor("https://status.example.com/api")
  .every("5m")
  .do(async ({ response, report }) => {
    if (!response) return;
    const { status } = await response.json();
    report.milestone({ title: `Status: ${status}` });
  });
monitor("https://tracker.example.com/latest")
  .every("10m")
  .do(async ({ response }) => {
    if (!response) return;
    return ship({}, { task: (await response.json()).title });
  });
```

- **`schedule(target)`** takes a named step or workflow, bare or as a
  childless lock. A lock carries its input, so there is no input field. A
  lock with children throws `wrap it in a named workflow first`; a
  nameless target throws `has no name`. `.at(slot)` or `.every(interval)` is
  the terminal call. `weekday` is `"sun"` through `"sat"` or an array; omit
  it for every day. `minute` defaults to zero. An interval is a positive
  integer with `s`, `m`, `h`, or `d`; `"0s"` is refused.
- **`monitor(source)`** takes one string. `http://` or `https://` is polled
  and fires when the response changes: each poll hashes the body, as stable
  JSON when it parses, as text for another textual type, as bytes
  otherwise, together with the status when it is not 2xx, and compares it
  with the last hash. A body that carries noise such as a timestamp fires
  every poll; read `response` and return early when nothing of interest
  changed. Anything else is a glob over the workspace root, polled; `files`
  lists what was added, modified, or removed since the last poll. `.every`
  defaults to one minute. `.do(fn)` is terminal.
- **`.request(init)`** is for an HTTP source only (a glob throws at load):
  a `RequestInit` without `signal`, or a function returning one, sync or
  async, called at every poll. It is never part of the key, the stored
  state, `list`, or the feed. A `401` or `403` fails the
  poll and logs the status and the URL, never what was sent; any other
  status is a reading, so a move to `404` or `500` is a change. A network
  error fails the poll and keeps the last state.
- **A handler that returns a locked node starts it**, attributed to the
  monitor: `ship({}, { task })` or `nightly({})`. Return a childless lock of a
  named definition. A bare definition is ignored; `undefined` launches
  nothing. At most one node starts per poll, once the poll's run ends;
  the next poll is due the monitor's interval after that.
  The launch is held as pending until it has started, so a crash in
  between hands it out again; a target no longer registered is dropped after
  one failed poll; a started run that fails or is cancelled is not started
  again.
- **The first poll has no baseline.** Every matching file is `added`, or the
  first body counts as a change, so the handler runs once on first start. A
  glob that matches nothing fires nothing.
- **Keys.** A schedule is keyed `slug(target)[-sha8(input)]`, a monitor
  `slug(source)-sha6(source)`; an exact duplicate gets `-2`. `list` prints
  the keys. They name the state files and `marbles run <key>`.
- **`.name(key)`** gives a monitor its key instead, anywhere in the chain
  before `.do`. A key is one word: a blank one fails with `.name(): a name
  cannot be blank`, and one with whitespace with ``a name is one word, as
  `marbles run <name>` takes it``. Schedules and monitors share one key
  space; a taken key fails with `monitor "<key>": a schedule or monitor of
  that name is already registered; give each its own name`.

## Composition and durability

A step owns the input, output stream, cancellation, and managed operations
for its attempt. A worktree callback changes the working directory inherited
by new commands and sessions. Session options can select a different host
`cwd` or continue a recorded conversation.

| Situation | Rule |
| --- | --- |
| Continue the same run | Reuse completed step results. |
| Resume a suspended step | Replay its unfinished body from the top. Recorded managed operations are matched by call order. |
| Retry a failed attempt | Apply that step's policy with fresh managed operations; completed children keep their results. |
| Enqueue again | Create a new run and execute fresh work. An enqueue whose key matches an earlier run gets that run back instead. |
| Restart the host | Keep suspended runs answerable and resume each once answered. Interrupted queued or running work is not resumed. |
| Rebuild workflow setup | Recreate the tree; recovered nodes retain their recorded literal input. |

Keep managed call order stable. Branch on recorded input when it controls
those calls; branching on live values can change their replay positions.
An explicit session turn can execute again during replay. A one-shot agent
call can reuse its completed reply. Put an approval at the start of its
step, with non-repeatable work in a completed child or after the answer.

The CLI saves snapshots at suspension, resumption, and settlement. Newer
progress may not reach disk before a crash. The [durability guide](/marbles/concepts/durability)
describes each operation; [state](/marbles/reference/state#what-survives-a-restart)
lists the recovery conditions.

Pausing or cancelling signals owned operations. Custom work must honor
`signal`; a step cannot settle until its attempt stops. The dashboard
supports [steering, pause, and resume](/marbles/reference/cli#pause-resume-and-steer)
without authored control code.

## Exports

The main entry exports the factories above, the AI SDK's `Output`, `bail`,
`defineSkill`, `dispose`, `CommandError` (what a command that exits
non-zero throws unless `{ check: false }`, with its `result`), `models`,
whose `models.available(selection)` says whether a model selection
resolves on the running engine's providers (`false` with no engine), and
`usage`, the engine-scoped instance of
[`@foundry/usage`](https://github.com/Francois-Esquire/foundry/blob/main/packages/usage/README.md).
Marbles reconciles accounts automatically from the engine's configured
provider instances (such as `claude-code`, `codex`, or aliased instances like
`claude-work`), keeping each instance's scoped environment and binary path
while preserving its billing provider (`anthropic`, `openai`) and shared
billing identity. It also exports these types:

| Group | Types |
| --- | --- |
| Instances | `Agent`, `Runnable`, `WorkspaceInstance`, `SandboxInstance`, `ArtifactInstance` |
| Runs | `Enqueued`, `EnqueueOptions`, `RunReads`, `RunView`, `RunQuery` |
| Work | `StepDefinition`, `WorkflowDefinition`, `LockedNode` |
| Resource definitions | `AgentDefinition`, `AgentSettings`, `WorkspaceDefinition`, `SandboxDefinition`, `SandboxSpec`, `ArtifactDefinition`, `SkillSet` |
| Agents | `Agents`, `Session`, `SessionRef`, `SessionReply`, `TurnInput`, `TurnOptions` |
| Workspaces and sandboxes | `Workspaces`, `WorkspaceHandle`, `LoadedWorkspace`, `Sandboxes`, `SandboxHandle` |
| Artifacts | `Artifacts`, `ArtifactVersion`, `ArtifactShareEvent` |
| Tasks | `Task`, `TaskNode`, `TaskStatus`, `TaskAvailability`, `StartOptions`, `TaskToken`, `TaskDependenciesPatch`, `TaskUpdatePatch`, `TaskUpdateEntry`, `TaskQuery`, `TagQuery`, `TaskRelations`, `DepthOptions`, `CreateTaskInput`, `TaskEvent`, `TaskDelta` |
| Execution | `Context`, `Ask`, `Approval`, `Report`, `Stream`, `Run`, `Log`, `LogLevel` |
| Commands | `CommandResult`, `Exec`, `ExecOptions` |
| Queue | `QueueOptions` |
| Triggers | `Schedule`, `ScheduleBuilder`, `MonitorBuilder`, `CalendarSlot`, `Weekday`, `Trigger`, `MonitorContext`, `MonitorHandler`, `Change`, `FileChange`, `HttpChange`, `Observer`, `ObserveOptions`, `ObserveOrigin`, `ObserveContext`, `ObserveWorkspace`, `PropagateResult` |
| Usage | `Account`, `Snapshot`, `Identity`, `Limit`, `ProviderDetails`, `Window`, `SpendCap`, `Budget`, `Balance`, `CreditBalance`, `Headroom`, `Money`, `Credits`, `Duration`, `Span`, `Consumption`, `SessionConsumption`, `Quantities`, `Charge`, `QueryOptions`, `QueryAllOptions`, `DurationText`, `Usage` |

The main entry also exports `prompt`, `Prompt`, `RenderedPrompt`,
`PromptError`, `isPrompt`, `foundry`, `direct`, `assemble`, `ref`, `REFERENCE`,
and `isReferenceable`: author prompts directly in Foundry syntax (`$skill`,
`@file`, `@"agent (agent)"`) or interpolate handles like `${reviewer}`, and
Marbles compiles them against the resolved provider instance's dialect (or
semantic prose via `direct` for direct API providers). See [Prompts](/prompts).

The main entry also exports `tasks`, the workspace's backlog, with the
`Tasks` class, `MemoryTaskStore`, and `TaskError` beside it. A module imports
`tasks` to track what there is to do, what is ready, and what is done, or
ignores it. Under a host (the engine generation the Marbles process runs
for every workspace, or a program that hosts it with `hostWorkspace`) it is that
workspace's tasks, kept in the Marbles database (in memory under
`--dry-run`); every process on the machine reads and writes the same tasks,
and a change never lands between another's read and its write (see
[State](/marbles/reference/state#tasks)). A `tasks.json` an earlier Marbles
left is ignored. A host refuses them while
its source loads, so use them in a step, an `observe` handler, or after the
host starts, not at a module's top level; once the host's engine is
disposed they are refused too. In a script no host loaded, it is held in
memory and nothing in it outlives the process. The API is the
[Tasks](https://github.com/Francois-Esquire/foundry/blob/main/packages/tasks/README.md)
package's.

```ts
import { step, tasks } from "@foundry.sh/marbles";

step("triage").do(async () => {
  const next = (await tasks.ready({ limit: 1 })).items[0];
  if (!next) return "nothing ready";
  await tasks.start(next.id);
  // the work itself
  await tasks.complete(next.id);
  return next.title;
});
```

The main entry also exports `runs`, a read-only view of the workspace's
runs, bound per load as `tasks` is. `runs.get(runId)` returns a `RunView`
or `null`, and `runs.list({ name?, status? })` the matching runs, oldest
first; `status` is one `ExecutionStatus` or an array. A `RunView` is
`{ id, name, kind, status, input?, output?, error?, queuedAt, startedAt?,
endedAt? }`: `kind` is `"workflow"` or `"task"`, `status` is `queued`,
`running`, `suspended`, `complete`, `failed`, `cancelled`, or
`interrupted`, `output` is present once `complete`, and the timestamps are
ISO strings. It reads the stored Run first and the live execution record
second. `runs` never starts an engine to answer. Like `tasks`, it refuses
while a source loads and once its host is disposed, and an empty id is a
`TypeError`.

```ts
import { observe, runs, workflow } from "@foundry.sh/marbles";

observe(
  workflow,
  async ({ runId }) => {
    const run = await runs.get(runId);
    if (run?.status === "failed") await notify(run.name, run.error);
  },
  { name: "failures", types: ["run.failed"] }
);
```

`observe(source, handler, options?)` calls `handler` with each change fact
`source` commits in the workspace from now on. Each top-level word is a
source: `tasks` (`tasks.changed`, one per write, holding each task it put
or removed with its record `before` and `after`, and the dependency edges
it added and removed), `workflow` (each Run's `run.queued`, `run.started`,
`run.suspended`, `run.resumed`, `run.completed`, `run.failed`,
`run.cancelled`, `run.updated`), `artifact`
(`artifact.created`, `artifact.written`, ..., and `artifact.shared` and
`artifact.unshared` when this workspace shows one of its artifacts in
another workspace or stops, typed `ArtifactShareEvent`: `{ id, at, type,
artifactId, workspace }`, with the other workspace's id in `workspace`),
`sandbox`
(`sandbox.created`, `sandbox.started`, `sandbox.stopped`,
`sandbox.failed`, `sandbox.destroyed`), `workspace` (`workspace.created`,
`workspace.updated`, `workspace.entries.changed`, `workspace.removed`) and
`agent`, for its sessions (`session.created`, `session.updated`,
`session.messages.appended`). Every fact is `{ type, id, at, ... }` with
the ids of what it is about; read the object by id for anything more.
`options.types` hands the observer only facts of those types, and `options.from`
selects origin filtering: `"local"` (default, local facts only), `"inner"`
(propagated facts from inner orbits only), or `"all"` (both local and inner
facts). It returns the observer's identity, `{ kind: "observer", name, source }`
(plus `from`, `types`, and `timeout` when provided). `marbles list`, MCP `get`
(`resource: "workspace"`), and the engine's `describe()` list each declared
observer with its name, source, `from` (when set), and `types`; `list` prints
`[observer] <name> ← <source> (<from>) <types>`, omitting `(<from>)` for local
observers, where the `workflow` source reads `runs`.

```ts
import { observe, tasks, workflow } from "@foundry.sh/marbles";

export const reviewRequests = observe(tasks, async ({ tasks: changes }) => {
  for (const change of changes) {
    const added = change.after?.tags.includes("review");
    const before = change.before?.tags.includes("review") ?? false;
    if (added && !before) await requestReview(change.id);
  }
});

observe(workflow, async ({ runId }) => notifyFailure(runId), {
  name: "failures",
  types: ["run.failed"],
});
```

An observer is known by its name within the workspace and source:
`options.name`, else the top-level `const` the call is assigned to (found
with the project's own `typescript`; without it, give a name), else the
handler's function name; `observe` refuses one it cannot name, and a
second observer of a source under a name already declared. Editing a
handler keeps its place; renaming it makes a new observer. A new observer
starts from now: it is handed the facts committed after its first start,
never the ones before.

The host delivers from its start until it stops or retires, one host per
workspace at a time: across a switch the retiring generation gives
delivery up, and the next takes each observer up from the place the
retiring one left it. A host that declares no observer never delivers, so
it never stands in the way of one that does. Every fact is stored with its
change in the same write, whether or not anything observes it, with the
run that made it when a run did. An
observer is handed its source's facts in the order they were committed,
each once it completed the one before. Observers are delivered to
independently: one that is slow, failing or hung never delays another.
Each pass hands an observer the facts committed when the pass began, so
facts a handler writes to its own source go to the next pass.

One that throws keeps its place and is tried again on the same fact after a
backoff (a second, doubling to five minutes), and `marbles status` shows its
failures, its last error and when it is tried next. A call has a time limit:
`options.timeout`, in ms, else the host's (five minutes; `handlerTimeout`
on the engine). A call past it counts as a failure, recorded and shown the
same way, and the place does not move. The call is not abandoned: until it
settles, the observer is handed nothing, and `marbles status` says it is
stuck in a call and since when; its retry starts once the call settles.
When the host stops, or its engine retires, it waits for the calls in
flight ten seconds at most, then stops without them; an observer whose
call did not finish keeps its place, and is handed the fact again later.
One that completed but whose place was not saved is handed the fact again
too: delivery is at least once, so handle a fact more than once safely. The
handler takes `(fact, context)`—existing one-argument handlers keep working
unchanged—and nothing cancels a call past its limit. `context` is an
`ObserveContext`: `{ workspace: { id, root, name }, source, position, runId,
propagated, propagate() }`. `workspace` is the origin workspace that originally
committed the fact (preserved across multi-hop propagation), `runId` is the run
in the origin workspace that committed it (or `null`), and `position` is the
fact's monotonic position in the receiving workspace's change log (not the
origin log's position, which is kept internally for deduplication and not
exposed on `context`). Calling `await context.propagate()` appends the fact one orbit outward—to the
nearest registered workspace whose root is a strict ancestor of this workspace's
root (case-sensitive for POSIX roots, case-insensitive with normalized
separators and ignored trailing separators for Windows drive and UNC roots,
preserving the original stored root in `context.workspace`), skipping any
workspace excluded by the state-directory acceptance check—with the origin
workspace preserved, only when that nearest outer
workspace has at least one live observer opted in via `{ from: "inner" }` or
`{ from: "all" }` for that source (`seenAt` within the target log's retention
window, the same liveness rule compaction uses). If the nearest outer workspace
has no live opted-in listener for that source (including when it has never been
hosted, declares only local observers, or removed its listener longer ago than
the target log's retention window), `propagate()` appends nothing and resolves
to `{ propagated: false, reason: "no-listener" }` without skipping to a farther
ancestor. With no outer orbit—including when a host overrides `records` without
also supplying `orbits`, in which case automatically assembled database orbits
are not attached—it resolves to
`{ propagated: false, reason: "no-outer-orbit" }` (supplying both `records` and
`orbits` uses that pairing). Propagation requires the row
being propagated to remain retained in the propagating workspace's own change
log (above its compacted watermark; for multi-hop forwarding, the intermediate
workspace's own row) and delivery to remain active; calling `propagate()` after
the row has been compacted or after delivery has stopped rejects with an `Error`
naming the workspace and position without appending. Propagation is idempotent
per origin fact even after the outer row is compacted: deduplication keys
survive outer compaction and are pruned only once the origin workspace compacts
past the origin position and no other workspace still retains a propagated copy
(keys from an origin workspace that never compacts again are not reclaimed),
resolving to `{ propagated: true, target, position, deduplicated }`. Propagated
facts are delivered only to outer observers that opt in via `{ from: "inner" }`
or `{ from: "all" }`. Each target log owns one retention policy (configured via
`changeRetention`, seven days by default, persisted on a best-effort basis when
delivery starts and retried on subsequent compaction ticks if that write fails
so startup is not blocked) used by both scheduled compaction and append-time
pruning: each new propagated append
prunes at most a small bounded batch (64 rows) of expired rows in the target log
so an unhosted outer workspace with a recently seen listener cannot accumulate
rows indefinitely. An observer declared for the first time starts at the current
head and does not receive earlier facts, and changing `from` on an existing
observer keeps its stored position without replaying passed rows. A handler runs
outside any write and outside any run, even when a step's write woke delivery,
so a definition it calls starts a run of its own. It may change things itself.

Facts every observer has completed are removed a week after they
committed, in a workspace with no observers too: every running host
compacts, every ten minutes, whether it delivers or not. An observer a
running host has declared always holds them back, whether it is
delivering, waiting behind another host, idle, retrying or stuck in a
call. One no host has declared for a week is not waited for: when it next
moves on, it is told which facts it missed (once, in the host's output,
and in `marbles status`) and goes on after them.

`defineConfig(config)` returns a `MarblesConfig`. Export it as a source file's
`default` to configure `pools` and choose the file's `pool`:

```ts
import { defineConfig } from "@foundry.sh/marbles";

export default defineConfig({ pools: { review: 2 }, pool: "review" });
```

A pool config is a number or `{ limit: number }`, a positive integer or
`Infinity`. Unknown config keys, blank names, duplicate pool declarations,
and undeclared per-file pools fail source loading with the file name.
Hosted and script engines use limit 4 in `default`; raw `Engine` uses 1.
Programmatic `pools` override source config. Suspended runs release capacity.
Use `.run()` for inline awaiting or launch work in a separate pool.

`@foundry.sh/marbles/prebuilt` exports the
[prebuilt step factories](/marbles/reference/project#prebuilt-steps).

## Providers

A workspace detects Claude Code, Codex and Pi when their optional adapters
are installed alongside Marbles and their CLIs are on `PATH`.
Every other provider is available
only to a workspace whose source asks for it: import the provider from its
own entry and pass it to `defineProvider`, exported from
`@foundry.sh/marbles/providers` and from nowhere else.

```ts
import { defineProvider } from "@foundry.sh/marbles/providers";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

defineProvider(vercel);
```

| Import | Export | Provider |
| --- | --- | --- |
| `@foundry.sh/marbles/providers/claude-code` | `claudeCode` | Claude Code. A workspace has it without a call. |
| `@foundry.sh/marbles/providers/codex` | `codex` | Codex. A workspace has it without a call. |
| `@foundry.sh/marbles/providers/pi` | `pi` | Pi. Detected without a call when installed. |
| `@foundry.sh/marbles/providers/vercel` | `vercel` | Vercel AI Gateway. |
| `@foundry.sh/marbles/providers/gateway` | `gateway` | An OpenAI-compatible gateway. |

CLI SDKs load on demand, after discovery has checked their installation.
Other providers load when the workspace imports them.
`defineProvider(provider)` makes the provider available to the
workspace whose source is loading, the way `step()` registers a step with
it, and returns the provider it was given. Another workspace in the same
process does not get it, and a reload reads the source as it is now: remove
the call, and the provider is gone. A second definition under an id the
source already defined, the same provider or another, fails the load with
both places named, as a second step under a taken name does. Passing
`claudeCode`, `codex` or `pi` changes nothing, however often; another provider
under `claude-code`, `codex` or `pi` fails the load. Call it at the top level of the source: once the workspace's engine is
built its providers are fixed, and a call in a step is refused. In a script
no host loads, a call reaches the engine Marbles builds for that script, if
it comes before the first definition runs.

Defining a provider does not configure it. Configuration, the machine's and
each workspace's, stays in the Marbles database (see
[CLI](/marbles/reference/cli#pi-and-gateway-providers)). A saved entry that
names a provider the workspace does not define is kept, and the provider is
unavailable there. The engine prints, when it starts and when the
configuration changes, a line such as:

```text
[providers] provider "vercel" is unavailable: this workspace does not define it; to use it, add to the workspace's source: import { defineProvider } from "@foundry.sh/marbles/providers"; import { vercel } from "@foundry.sh/marbles/providers/vercel"; defineProvider(vercel);
```

Under `--dry-run` the command prints it. A workspace the Marbles process
hosts writes it to `daemon.log` in the state root, and the dashboard
(`marbles`) shows the lines printed while it is attached. A run whose agent asks for that
provider, by its id or in a model such as `"vercel/vendor/chat"`, fails with
the same text after `cannot use "vercel":`.

`ProviderConfiguration.list()` gives the entry that message as its
`problem`, with the state `unloadable`.

A provider of your own is an object of the same shape as the built-in ones,
typed with `ProviderPlugin`, `ProviderSetup` and `ProviderInstance` from
`@foundry.sh/marbles/providers`: an `id` (the `plugin` a configuration entry
names), a `label`, a `settings` schema, `catalog(settings)` for its models
and `create(setup)` for the instance, and optionally `detect`, `list`,
`secrets` and `accountEnv`.

## Not available yet

Do not write modules that depend on these.

- Race, branch, and loops between steps. Only series and parallel.
- A built-in model provider. No `provider` or `model` means the first installed CLI.
- Recovery of a step that was mid-body when the process stopped. A step
  suspended on an `ask` or a pause does survive a quit, a crash, or a kill.
- Scheduling a tree with children without wrapping it in `workflow`.
- Remote deployment commands, a remote dashboard, or distributed workers.

See [Installation](/marbles/get-started/installation) for package availability.
