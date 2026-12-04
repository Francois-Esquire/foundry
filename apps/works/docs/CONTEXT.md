# Works

Foundry Works is the local desktop application and control plane for authoring, running, and auditing Modules and working with Artifacts.

Shared framework terms are defined by their owning contexts rather than redefined here—see the [Context Map](../../../docs/CONTEXT-MAP.md) and each context's glossary:

- [Modules glossary](../../../packages/modules/GLOSSARY.md): `Module`, `Module ID`, `Module Artifact`, `Version`, `Module Manifest`, `Module Package`, `Installation`, `Program`, `Capability`, `Capability provider`, `Module Gateway`, `Development session`, `Runtime session`, `Development source binding`, `Module setting`, `Host ceiling`, `Effective settings`.
- [Authorization context](../../../packages/authorization/CONTEXT.md): `Principal`, `Scope`, `Constraint Bound`, `Grant`, `Restriction`, `Access Request`, `Decision`, `Invocation Claim`, `Permit`, `Grant Path`.
- [Sandbox context](../../../packages/sandbox/CONTEXT.md): `Sandbox`, `Container`, `Containers`, `Driver`, `Facet`, `Network policy`, `Endpoint`, `Mount`, `Transfer`, `Lifetime`.
- [Queue context](../../../packages/queue/CONTEXT.md): `Job`, `Run`, `Concurrency pool`, `Slot`, `Suspension`, `Recovery`.
- [Artifacts contracts](../../../packages/artifacts/README.md): `Artifact`, `Content`, `WriteFence`.
- [Marbles context](../../marbles/CONTEXT.md): `Run environment`, `Session activity`.

The UI label **Releases** refers to `Version`s; it introduces no separate entity.

## Language

### Authoring and editing

**Draft**:
Unsaved edits to working `Content` (a `Module`'s source or one `File Artifact` entry) held against the saved base they started from.
_Avoid_: working copy, buffer, unsaved source

**Authoring conversation**:
A Module-scoped chat thread in which a person and an authoring agent inspect and propose changes to a Module's `Draft`.
_Avoid_: chat session, coding thread

**Agent session**:
The durable conversation and message transcript owned by the agent harness for an `Authoring conversation` or `Registered workflow`.
_Avoid_: Gateway session, Development session, Runtime session

**Edit proposal**:
A set of suggested changes captured relative to a base `Draft` snapshot, awaiting explicit acceptance into the `Draft` before a fenced save commits them.
_Avoid_: patch, pending save, auto-commit, approval

**Agentic command**:
A natural-language instruction a person gives an editor View, which a governed model run turns into an `Edit proposal` or read-only answer without mutating saved `Content`.
_Avoid_: AI action, auto-edit, magic edit

**Command scope**:
The region of a `Draft` an `Agentic command` may edit: the active selection or range, or the whole `File Artifact`.
_Avoid_: prompt context, target range

**Agentic plane**:
The editor View surface displaying an `Agentic command`'s live run, its `Edit proposal`, and controls to accept or discard it.
_Avoid_: AI sidebar, chat drawer, approval panel

**Companion Artifact**:
A new `File Artifact` an `Agentic command` proposes creating alongside the edited `File Artifact`.
_Avoid_: sidecar file, generated attachment

**File Artifact**:
A user-facing `Artifact` whose primary `Content` is one or more addressable files (such as a Markdown document), distinct from a `Module Artifact`.
_Avoid_: workspace file, host file

**Editor registration**:
A Module's manifest declaration of the `Artifact` MIME types and access modes (`read` or `write`) that a named View can open.
_Avoid_: file handler, viewer plugin

**Editor binding**:
A host-owned, opaque association between one opened `File Artifact` entry and a specific running editor View, scoping read and save authority to that runtime.
_Avoid_: file token, open handle

### Host boundary and policy

**Control plane**:
The headless host composition that wires persistence, `Authorization`, the execution engine, `Module` lifecycle, sandboxes, authoring, and auditing independently of desktop UI chrome.
_Avoid_: Electron backend, main service

**Desktop bridge**:
The narrow seam between desktop OS and window primitives (window chrome, native theme, dialogs, encrypted credential storage, protocol handling) and the headless `Control plane`.
_Avoid_: window IPC, preload glue

**System slice**:
A bounded, versioned, read-only projection of host-owned system state (such as appearance mode) shared reactively with an authorized `Program`.
_Avoid_: shared state, host context, environment variable

**Module power**:
The user-controlled on/off state for one `Module`. Turning a `Module` off stops its running `Program` and releases its authoring/build `Container`; while it is on, its authoring/build `Container` remains available even when idle.
_Avoid_: runtime toggle, idle timeout

**Approval dock**:
The host-owned bottom region of a `Module`'s page where that `Module`'s pending `Access Request`s are decided.
_Avoid_: permission banner, module prompt, proposal bar

### Execution and evidence

**Registered workflow**:
A versioned, host-provided workflow that an authorized `Program` can start, observe, and cancel by identity without submitting executable workflow definitions to the host.
_Avoid_: manifest workflow, custom pipeline

**Execution activity**:
Durable evidence of work performed by Works-owned engines and runtimes—including authoring turns, `Registered workflow`s, builds, saves, access/settings changes, and `Program` lifetimes—along with failed save attempts.
_Avoid_: telemetry, debug logs

**Execution run**:
One durable engine run admitted to a named `Concurrency pool`, tracking start, progress, observations, and terminal outcome correlated to its `Module` and, when applicable, `Agent session`. Works keeps no wrapper run record.
_Avoid_: wrapper run, task log

**Execution pool**:
A named Works `Concurrency pool` in the execution engine: `system` for control-plane actions (unbounded admission, FIFO ordering per resource), and per-Module `authoring` and `workflows` pools bounded by `Effective settings`.
_Avoid_: lane, channel, capacity-capped queue

**Call observation**:
Recorded evidence of a model turn, tool call, or `Module Gateway` `Invocation` attached to its owning `Execution run`, tagged with its source kind and redacted of secrets and raw file bodies.
_Avoid_: HTTP log, trace span

**Artifact save**:
A committed in-place edit of working `Content` (for Module source or a `File Artifact`), recorded as a typed result on an `Execution run`. A release/freeze is a separate action; an `Edit proposal` or failed attempt is not a save.
_Avoid_: release, freeze, proposal

**Save origin**:
Host-bound attribution stamped on committed `Content` metadata identifying the actor (`user`, `disk`, `build`, or authorized runtime) and its owning `Execution run` so committed saves remain explainable and recoverable if result recording fails.
_Avoid_: client actor, caller claim

**Audit observation**:
Retained read-only evidence of an action or outcome, strictly separate from `Grant`s and `Restriction`s that govern authority to act.
_Avoid_: policy record, permission log
