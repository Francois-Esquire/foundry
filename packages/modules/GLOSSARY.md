# Modules glossary

This glossary defines language used by `@foundry/modules`. It separates Module-domain
terms from Artifact storage, host orchestration, and transport representations.

## Identity and version terms

| Term               | Meaning here                                                                                                               | Distinguish from                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Module             | Stable control-plane identity for one Module Artifact                                                                      | The Artifact, a version, or a running Program               |
| Module ID          | Identifier preserved across versions and Installations                                                                     | Artifact ID, Content ID, or Installation ID                 |
| Module Artifact    | The `application/vnd.foundry.module` Artifact that owns a Module's changing Content                                        | Module identity, which remains a separate Store record      |
| Version            | A frozen, SemVer-tagged Content of the Module Artifact with a valid Manifest, resolved on demand by `contentId`            | A persisted record; none exists                             |
| Module Manifest    | Canonical declaration of compatibility, one Program entry, Views, capability requests, and optional data paths; the strict `foundry.module-manifest/1` format adds resource, network, persistence, settings, and editor requests | Host policy, granted authority, or runtime state            |
| Embedded manifest  | `source/foundry.module.json` inside a Content; the manifest of every built version                                         | The retained manifest                                       |
| Retained manifest  | Store copy for a Content that cannot supply its own (output-only import, legacy disagreement); outranks embedded           | A cache; it is the only copy, and frozen bytes never change |
| Module Package     | Canonical `foundry.module/3` transport envelope for one version and its bytes                                              | A workspace, npm package, or second version model           |
| Program checkout   | Host directory holding one version's verified `outputs/`, named by Content digest, mounted read-only                       | An Artifact directory, which follows the active Content     |
| Selected checkout  | Host directory at a fixed per-Module path holding the selected version's verified `outputs/`, swapped on selection, mounted read-only | A digest-named Program checkout, which never changes in place |
| Installation files | Host directory owned by one Installation, mounted read-write; holds `data.sqlite`, its `.bak`, or an empty-baseline marker | The checkout, which Installations share                     |

Gateway protocol 1 still names the pinned Content `releaseId` in its hello frame. That
is a wire obligation, not domain vocabulary.

## Installation and runtime terms

| Term                | Meaning here                                                                                     | Consequence                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Installation        | Durable selection and lifecycle record for one Module                                            | It owns its selected `contentId`, enabled flag, status, start attempts, generation, and Grants    |
| Enabled             | The user's decision that an Installation should run                                              | Only creation, a user start, and a user stop write it; hosts and recovery never do                |
| Installation status | What the runtime is doing: `idle`, `starting`, `active`, `detached`, `stopping`, or `failed`     | Each status fixes which ownership fields are set; it never records the user's decision            |
| Owned status        | `starting`, `active`, or `stopping`: one holder is responsible for the runtime                   | Only its holder settles it; a host that finds the holder dead takes it over as `stopping`         |
| Holder              | Host identity written on an Installation in an owned status, with an optional lease expiry       | Every owned status has one; `idle`, `detached`, and `failed` have none                            |
| Take-over           | A host claiming an owned Installation whose holder is dead, to tear down what that host left     | It never changes Enabled; a take-over of `starting` spends one start attempt                      |
| Start attempts      | Failed or interrupted starts and failed Programs since the last user start or version selection  | Reaching `MAX_START_ATTEMPTS` settles the next teardown `failed` instead of `idle`                |
| Generation          | Compare-and-set token for Installation transitions and runtime identity currency                 | Starts, stops, take-overs, and version selection increment it; settlement, attach, and renewal do not |
| Runtime identity    | Host-bound Installation, Content, runtime instance ID, and generation of one running Program     | It is stale after selection or generation changes; never accepted from the guest                  |
| Program             | Released executable content that connects through the Gateway                                    | The host runtime, Module identity, or workspace application UI                                    |

Enabled and status are separate axes on purpose: `idle` and enabled means "any host
may start it", which no status says on its own. See the lifecycle table in
[Architecture](ARCHITECTURE.md#installation-lifecycle).

## Capability and Gateway terms

| Term                | Meaning here                                                                                | Distinguish from                                                   |
| ------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Capability          | Versioned, owner-namespaced host action with unary or stream mode                           | A Manifest alias or a Grant                                        |
| Capability request  | Manifest declaration that a Program wants one Capability                                    | Approval; a request grants nothing                                 |
| Capability alias    | Installation-local name used by the Program to invoke a requested Capability                | The owner-namespaced Capability name                               |
| Capability catalog  | Immutable portable description of host registrations at one generation                      | Provider implementations or Installation Grants                    |
| Capability provider | Host registration plus constraint resolution and effect implementation                      | The portable catalog descriptor exposed to Programs                |
| Grant               | Stored approval for one capability, version, and constraints digest on an Installation      | A Manifest request or provider registration                        |
| Network Grant       | Grant named `network`, version 1, whose digest is that of the strict Manifest's normalized destinations; it becomes the Program's sandbox allowlist at start | A Capability; network is not invoked through the Gateway |
| Constraints digest  | Content-derived identity used to match resolved host policy to a Grant                      | The constraints object itself                                      |
| Module Gateway      | Host-owned framed connection and session boundary for development catalogs or runtime calls | A transport, provider, or lifecycle supervisor                     |
| Principal           | The runtime identity plus the Module ID, given to a provider                                | Program-supplied input                                             |
| Invocation          | One Gateway request admitted to a provider under a Principal and Grant                      | Durable evidence; this package does not persist invocation records |

## Settings terms

| Term               | Meaning here                                                                                           | Distinguish from                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Module setting     | A limit or preference named by a dot-notation key, such as `queues.workflows.concurrency`              | A Grant; settings never grant authority              |
| Host ceiling       | The largest value a host allows a setting; a requirement above it is unmet and refused                 | A default, which applies when nothing else is chosen |
| Effective settings | User values, else Manifest defaults, else host defaults, raised to Manifest minimums, capped by ceilings | Stored user values                                   |

## Workspace terms

| Term                       | Meaning here                                                                               | Distinguish from                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Module base                | Application file tree, with `id`, `name`, and optional `instructions`, a workspace starts from | A catalog entry; choosing which bases to offer is outside this package |
| Module Template            | Composed workspace built from an eligible Module base plus composer-owned files            | A Module Package or released Content                                  |
| Module SDK pack            | Integrity-checked files injected into a generated workspace as local `@foundry/module-sdk` | The `src/sdk/` modules that build the pack; workspaces never import them |
| Development session        | Gateway session bound to a development ID and capability catalog                           | Runtime session; it cannot dispatch provider effects                  |
| Development source binding | Artifact ID, Content ID, and `updatedAt` captured when a workspace opens                   | A save may advance this binding only after passing its conflict check |
| Runtime session            | Gateway session bound to one runtime identity                                              | Installation lifecycle control or Program process ownership           |

See [Architecture](ARCHITECTURE.md) for ownership and flows and the
[README](README.md) for package use.
