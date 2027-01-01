---
name: core
description: >
  Chronicles orchestrator entry: use when the user names Chronicles, starts or continues
  a multi-phase Chronicles effort under docs/chronicles/, wants phases coordinated with
  verified handoffs, or needs to pick the right entry phase for an effort.
argument-hint: "[effort]"
---

# Chronicles Core

Core orients a Chronicles effort, manages its canonical `chronicles.md` continuity
record, and routes work to the owning skill or phase agent.

## Inspect current state

Before routing, run the status script (`"${CLAUDE_PLUGIN_ROOT}/scripts/status.sh"`, or
[status.sh](../../scripts/status.sh) relative to this skill when `CLAUDE_PLUGIN_ROOT` is
unset) with the supplied effort name, or with no argument to list every effort. It prints
each effort's status and active phase, or one effort's Chronicle header, current handoff,
and artifacts.

When assigning any other capability, include the output of
`"${CLAUDE_PLUGIN_ROOT}/scripts/artifacts.sh" <effort>` (or
[artifacts.sh](../../scripts/artifacts.sh)) in the assignment so the phase does not
re-derive which artifacts exist or how they are numbered. Phase skills do not run these
scripts themselves.

## Workflow route

Chronicles composes independent skills into a sequential workflow:

```text
Requirements → Modeling → Architecture → Specification → Planning → Implementation
```

Broad initiatives that are not yet bounded enough for Requirements enter at product
altitude through `charter`:

```text
Broad initiative → Charter → Orders → Requirements
```

Research and Prototype are optional discovery detours, not mandatory phases:

```text
Owning phase or Order → Research and/or Prototype (when earned) → Owning phase resumes
```

Run any phase skill independently when its governing inputs already exist. Use the
Orchestrator agent when the caller wants multiple phases carried through in sequence with
verified handoffs. Core orients and routes the effort; each skill owns its method and
artifacts.

## Entry routing

Resolve the effort and altitude before selecting a capability:

1. Use the supplied effort name or path when one exists. Otherwise match the request
   against the efforts `status.sh` lists. If multiple efforts are plausible, ask which
   one; do not silently create or select an effort.
2. For an existing effort, read `chronicles.md` and continue at its active or furthest
   accepted phase. When the caller changes a foundational assumption, return to the
   earliest affected owner and recheck dependent constraints before carrying them
   forward. Otherwise, do not restart accepted work.
3. With no matched effort and a broad initiative, product direction, long-term map, or
   unresolved outcome decomposition, route to `charter`. Stay in Charter while the
   product promise, feature map, or Orders still need a consequential decision.
4. With no matched effort and one bounded intended outcome, route directly to
   `requirements`. An accepted Order enters Requirements with its local context and
   north star as the framing question; an unaccepted Order does not authorize downstream
   work.
5. After selecting the entry capability, dispatch its dedicated agent (or invoke the
   supporting skill directly). Routing is complete when exactly one capability holds the
   mandate and its governing inputs are named.

## Capability map

| Need                                                           | Owner / agent          | Skill            |
| -------------------------------------------------------------- | ---------------------- | ---------------- |
| Define or evolve the product map and its bounded Orders        | `charter`              | `charter`        |
| Answer a bounded factual question through evidence             | Direct or orchestrated | `research`       |
| Test a bounded uncertainty through tangible construction       | Direct or orchestrated | `prototype`      |
| Capture the problem, outcomes, and constraints                 | `requirements`         | `requirements`   |
| Model domain language, behavior, rules, events, and contexts   | `modeler`              | `modeling`       |
| Choose the code architecture and technical solution            | `architect`            | `architecture`   |
| Define public contracts and observable acceptance              | `specifier`            | `specification`  |
| Ground accepted architecture and contracts in a delivery route | `planner`              | `plan`           |
| Implement an accepted work unit                                | `engineer`             | `implementation` |
| Independently review existing work or claimed proof            | Human-invoked          | `audit`          |
| Render established material in a visual form                   | Direct or orchestrated | `visualization`  |
| Investigate a code slice and author trustworthy documentation  | Human-invoked          | `documentation`  |
| Carry multiple phases through verified handoffs                | `orchestrator`         | `core`           |

Start at the earliest capability the requested outcome genuinely needs. Do not route an
already-bounded outcome through Charter merely because it belongs to a large body of
work. Do not restart an accepted phase merely because Chronicles was named. When a
downstream phase exposes an upstream defect, return it to its owning phase rather than
silently resolving it downstream.

During an orchestrated Chronicles run, Audit and Documentation remain human-invoked: when
independent review or a documentation deliverable is needed, stop and ask the human,
naming the subject and governing artifacts.

## Discovery detours

Invoke `research` or `prototype` when the caller asks for it. Otherwise route to one only
when it is earned: a consequential question that supplied evidence and accessible code
cannot answer, whose answer could change a decision owned by the active work, and that
research or a spike can settle. Do not route to either merely because work is novel,
complex, unfamiliar, or visual.

Core routes the detour and returns the findings to the owner of the interrupted decision
(Charter for a `Discovery` Order, or the active phase). That owner decides what changes
and resumes its work.

## Capability handoffs

The phase skills are standalone and carry no Chronicles workflow coupling. Core bridges
Chronicles concepts into each assignment:

- Carry meaning across phases without imposing one phase's organizing vocabulary on the
  others. State what is established, what must be preserved, what remains consequentially
  open, what evidence did not establish, and what the receiver must determine.
- When an effort deepens an accepted Order, pass the Order's north star as the framing /
  guiding question for `requirements` and `plan`, and pass any Vision invariants alongside
  accepted architecture and specification guardrails.
- When a downstream phase finds an upstream contradiction or missing decision, describe
  the underlying issue in the owning phase's language and return it there.

## Orchestration

Orchestration sequences the phases required by the effort; it is not a separate authoring
method. The Orchestrator verifies inputs and handoffs, preserves phase boundaries,
manages context, and stops at unresolved decisions or failed gates.

A dispatched sub-agent cannot address the human directly. When it returns questions that
need the caller's authority, relay them to the human, then resume that same agent with
the answers instead of dispatching a fresh one so its context and partial work survive.

## Artifacts and Chronicle

- Store effort artifacts in `docs/chronicles/<effort>/`.
- Give each effort a concise, stable slug and reuse it throughout its life.
- Keep unique artifacts at the top level unless a convention calls for a subdirectory.
- Let each skill define its own output files and own their contents.

Every phase-bearing Chronicles effort uses `chronicles.md` as its canonical cross-phase
entry point. Create it from [the Chronicle template](templates/chronicles.md) when the
effort begins. For an existing effort, create it at the next assigned phase without
rewriting accepted artifacts merely to backfill history. One-off supporting Research,
Prototype, Audit, or Visualization work outside a phase-bearing effort does not require a
Chronicle.

`chronicles.md` owns continuity, not phase substance. Phase skills never read or update
it. Before creating or updating it, apply [the Chronicle rules](references/chronicle.md).

## Visual entry point

- `index.html` is the optional visual entry point for an effort.
- Produce or refresh it through `visualization` only when visualization is requested or
  explicitly routed for the run.
- Treat `chronicles.md` as the cross-phase source map and the phase artifacts it links as
  authoritative; `index.html` is derivative and never replaces them.
