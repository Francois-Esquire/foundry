# Package documentation

A package documentary pass investigates the package broadly but publishes only what
its readers need. The output is a maintained documentation suite, not a repository
inventory or a dump of the investigation.

## Commission

Establish both reader tasks when they apply:

- a consumer needs to know what the package does and how to use it correctly;
- a contributor needs to know what it owns, how it works, and how to change it safely.

Identify the package boundary, public entries, adjacent owners, existing documentation,
and accepted intent before choosing files. Do not assume the directory contains every
owner or that every file in the directory belongs in the explanation.

Classify every existing package document before editing:

- **current authority** still describes the implemented or accepted package;
- **historical record** explains a surviving decision and is labeled as history;
- **superseded guidance** competes with current use or architecture; and
- **work artifact** records a review, refactor plan, or temporary investigation rather
  than maintained package truth.

Refresh current authorities. Preserve useful history only when it explains a surviving
constraint. When deletion is authorized, remove superseded guidance and obsolete work
artifacts instead of adding warnings about them to the README. When deletion is not
authorized, report the conflict and keep the new authority explicit.

## Documentary map

Account for:

- the package's purpose, exclusions, and consumers;
- public entries and the shortest representative use;
- important concepts, identities, terms, and collisions;
- responsibility, dependency, data, control, and event direction;
- one expected behavior and one materially different refusal, failure, interruption,
  or recovery path;
- configuration, persistence, runtime, and external boundaries;
- supported extension seams and compatibility obligations; and
- tests, scripts, examples, and unavailable proof.

The map may be larger than the published documentation. Completeness of investigation
does not justify exhaustive output.

## Documentation suite

Use the package's `README.md` as the canonical entry point. A full package audit creates
or refreshes these linked authorities when the package has material for them:

| Authority         | Reader task                    | Owns                                                                                                                                         |
| ----------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`       | Adopt and use the package      | Purpose, boundaries, shortest representative use, operating constraints, navigation, and commands                                            |
| `GLOSSARY.md`     | Use package language precisely | Supported terms, local meanings, collisions, state distinctions, and language boundaries                                                     |
| `ARCHITECTURE.md` | Change the package safely      | Implemented model, ownership, dependency direction, flows, adverse behavior, persistence or runtime edges, change sequence, and proof limits |

Do not make the README a compressed copy of the other two files. It introduces the
minimum model needed for use and links to the owning guide before detail begins.

A focused request may update only one authority. A compact package may keep glossary or
architecture content in the README when splitting it would create an empty or trivial
file. State that judgment in the completion report; do not create ceremonial files.

Preserve a useful existing README structure. Add only the sections the reader tasks
earn:

1. purpose and boundaries;
2. quick start or representative use;
3. minimum concepts and vocabulary;
4. architecture and ownership;
5. important behavior and one adverse path;
6. extension or change guidance; and
7. validation and proof limits.

The order may change. A reader must encounter a concept before an example or command
depends on it. Use examples from the real public contract, and execute or typecheck them
when proportionate.

## Glossary

A package glossary is reader-facing documentation of supported language. It may express
part of an ontology, but it does not establish new domain truth.

Include a term when a consumer or contributor needs it to reason correctly about
identity, behavior, ownership, or a package boundary. Favor terms that cross packages,
carry several contextual meanings, or are costly to confuse. Exact terms improve search
and agent navigation; extra synonyms make both worse. Exclude private helper names,
exhaustive type inventories, aliases that add no meaning, and unresolved candidates
presented as settled language.

For each term, state the local meaning, the distinction readers are likely to miss, and
the source that supports the definition. Include lifecycle states and coordination terms
when callers must act differently because of them. A compact table often works:

```text
| Term | Meaning here | Distinguish from | Authority |
```

Use multiple context-qualified entries when one word legitimately has several
meanings. Do not force one global definition across different models. When code,
accepted modeling, and existing documentation disagree, expose the disagreement and
route the semantic decision to its owner. Documentation can clarify evidence; it
cannot settle a disputed identity, rule, or boundary.

## Architecture

Package architecture documentation explains implemented shape and accepted intent at
their actual status. Show:

- what the package owns and excludes;
- public entry points and consumers;
- dependency direction and cross-package seams;
- representative data, control, event, and lifecycle flows;
- runtime, persistence, configuration, and external edges; and
- failure ownership, recovery, and known tensions.

Start with a small model diagram when identity, versioning, containment, selection, or
dependency direction is easier to understand visually. Trace at least one successful
operation and one materially different refusal, stale write, failure, interruption, or
recovery path. When implementation lives in another package, inspect and name that
owner. Do not imply that an interface package owns persistence merely because it defines
the contract.

End with how to change the package: which contract moves first, which implementation and
consumers follow, which invariants must survive, and which tests prove the claim. Keep
executed tests separate from source inspection and unavailable runtime or production
proof.

Do not infer ownership from directories or present a target architecture as current.
If accepted architecture differs from code, label both and state the consequence for
the reader. Route a needed redesign to Architecture instead of completing it in prose.

## Integration and completion

Keep one definition of each fact. The README summarizes and links; the glossary defines
terms; the architecture guide explains system shape and change obligations. Existing
specifications, models, and API references retain their own authority.

Validate the suite as one unit:

- check links, symbols, paths, formatting, and duplicated claims;
- run commands through the package's documented scripts;
- typecheck or execute representative examples when safe;
- run focused implementation-package tests when behavior lives across the package
  boundary; and
- state what no local test establishes.

The package documentation is ready when a new consumer can choose the correct entry and
verify a representative use, while a contributor can locate ownership, follow an
important flow, recognize a dangerous misuse, and run the package's documented checks
without reconstructing the architecture from filenames.
