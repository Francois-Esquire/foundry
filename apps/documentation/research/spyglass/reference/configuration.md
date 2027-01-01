---
title: Spyglass Configuration
description: "Reference for .foundry/spyglass/config.json static JSON configuration: exclusions, domains, architecture rules, and inputs."
sidebar:
  label: Configuration
date: 2026-12-05
lastModified: 2027-01-01
---

Spyglass takes its runtime options from the command line. What a workspace
declares to Spyglass, its configuration, lives in a static JSON file at
`.foundry/spyglass/config.json` at the workspace root. A workspace without one
scans with the defaults.

## The configuration file

`.foundry/spyglass/config.json` holds a single JSON object:

```json
{
  "exclude": ["packages/fixtures"],
  "domains": [],
  "rules": []
}
```

- Configuration is static JSON only — Spyglass never executes workspace code
  when scanning.
- A configuration directory or file reached through a symbolic link, at
  `.foundry`, `.foundry/spyglass`, or `.foundry/spyglass/config.json`, is
  refused.
- Legacy executable files under `.foundry/spyglass/` (such as `index.ts`,
  `domains.ts`, or `rules.ts`) and a legacy `semantics` key in
  `foundry.config.json` are rejected with a migration error pointing to
  `.foundry/spyglass/config.json`.

## Settings

| Setting | Type | Default | Effect |
| --- | --- | --- | --- |
| `domains` | list of domains | `[]` | The workspace's own model, which the `domains` lens reads at every scan; no analysis reads it. See [Domains](#domains). |
| `exclude` | `string[]` | `[]` | Workspace-relative unit directories to skip, matched exactly, such as `packages/fixtures`. A leading `./` and a trailing slash are dropped; an absolute path, `.`, or a path with a `..` segment is an error. The manifest lists each excluded unit with the reason `excluded`, and an exclusion that matched no unit under `discovery.excludeUnmatched`. Excluding a unit that would otherwise be analyzed leaves the workspace's coverage `partial`. |
| `rules` | list of rules | `[]` | What the workspace permits or requires of its own structure; no analysis reads it. See [Rules](#rules). |

Unknown keys are errors. Which directories are packages is not a setting:
the workspace declaration decides it (see
[What else Spyglass reads](#what-else-spyglass-reads)). Analysis thresholds are not
configuration either; they are built in.

## Domains

A domain is a named part of the workspace's own model: the places it names
as its own, its facets, which may span packages, and the domains nested
inside it. Spyglass uses domains to tell an intended placement from an
accidental one, without hiding either: the `domains` lens saves, in
`lenses/domains.json`, the places each domain's facets name, the facets
that name none, and a domain label for every place the `placement` lens
lists inside a domain. See [the dataset](/research/spyglass/reference/output).

```json
{
  "domains": [
    {
      "name": "finances",
      "reason": "Money moves through one model.",
      "domains": [
        {
          "name": "billing",
          "facets": ["packages/billing", "packages/core/src/ids.ts#InvoiceId"],
          "weight": 0.8
        },
        { "name": "payments", "facets": ["apps/checkout/src/payments"] }
      ]
    }
  ]
}
```

| Field | Type | Effect |
| --- | --- | --- |
| `name` | string | The domain's id: lowercase letters, digits, and hyphens, starting with a letter. Unique across every domain, nested ones included. |
| `facets` | `string[]` | The places the domain names: a package, folder, or file by its workspace-relative path, or a symbol as `path#name`. |
| `domains` | list of domains | Domains nested inside this one. A place in a nested domain is in its parent too. |
| `reason` | string | Why the domain exists, as written. Non-empty, with no leading or trailing whitespace. |
| `weight` | number from 0 to 1 | The workspace's own emphasis, reported as written. |

A domain needs at least one facet or one nested domain. A facet:

- is relative to the workspace root and uses `/`, with no empty, `.`, or
  `..` segment, no trailing `/`, and no leading or trailing whitespace. It
  is matched exactly as written, case included;
- may name one top-level symbol after `#`, by the name its file declares
  it with: `packages/core/src/ids.ts#InvoiceId`;
- may not use `*`, `?`, or a leading `!`, which are kept for patterns;
- need not exist yet. A facet that matches nothing is kept, and the
  `domains` lens lists it as unmatched.

The same facet may appear in several domains; listed twice in one domain,
it is an error. Domains nest at most 64 deep, and a domain may not contain
itself. `domains` is declared inside `.foundry/spyglass/config.json`.

A place is in a domain when one of the domain's facets covers it: a path
facet covers everything at or below its path, a symbol facet only its
symbol. A place in a nested domain is in its parents too.

Domains are not an analysis input: they are evaluated only when deriving the
`domains` lens and do not alter package-level analysis.

## Rules

A rule says what the workspace wants to be true of its own structure: that
an operator may be applied to the places under a subject, or that its
outcome must hold there.

```json
{
  "rules": [
    { "operator": "internalize", "subject": "packages/core", "effect": "require" },
    {
      "operator": "internalize",
      "subject": "packages/lib/src/ids.ts#InvoiceId",
      "effect": "permit"
    }
  ]
}
```

| Field | Type | Effect |
| --- | --- | --- |
| `operator` | string | The kind of change the rule is about. `internalize`, a package-public symbol leaving its package's public surface, is the only one so far; others are added as Spyglass learns to apply them. |
| `subject` | string | The place the rule names, written as a facet: a package, folder, or file by its workspace-relative path, or a symbol as `path#name`. The rule covers the subject and everything below it. |
| `effect` | string | `permit`: a plan to apply the operator to a place under the subject may be authorized. `require`: under the subject, the operator's outcome must hold; for `internalize`, no package-public symbol is unused outside its package. A `require` permits too. |

A subject follows the facet rules of [Domains](#domains): relative to the
workspace root, `/` as the separator, no empty, `.`, or `..` segment, no
trailing `/`, no `*`, `?`, or leading `!`, and at most one symbol after
`#`. It covers by whole segments, so `packages/co` does not cover
`packages/core`, and it need not exist yet.

A rule is named by its index, as errors name it: `rules[0]`. Reordering the
list renames every rule. One operator and subject take one rule: the same
rule twice is an error, and so is a `permit` beside a `require` of the same
subject, since the `require` already permits. `rules` is declared in one
configuration file, like every key. `foundry.config.json` does not accept
rules.

Rules are not an analysis input: they are evaluated only when deriving the
`rules` lens and do not alter package-level analysis. That lens,
`lenses/rules.json`, holds the rules as declared and every place that
breaks a `require`; [`spyglass check`](/research/spyglass/reference/cli#check)
prints it and exits `3` when a rule is broken.

## Errors

The configuration is checked before anything is analyzed. Invalid JSON,
non-object roots, symlinked `.foundry` / `.foundry/spyglass` paths, legacy
`.foundry/spyglass/*.ts` files, or a legacy `semantics` key in
`foundry.config.json` fail the scan with an explicit message before any
analysis runs.

## Reading the configuration

Configuration is static JSON, so scanning never executes workspace code:

- Only `spyglass scan`, the default `spyglass` command, and the library's `scan`,
  `scan.workspace`, and `scan.package` read `.foundry/spyglass/config.json`.
- `spyglass serve`, the library's `serve`, and reading a saved dataset never
  read it.

## What else Spyglass reads

- The workspace declaration: the `packages` list in `pnpm-workspace.yaml`
  when that file has one, or else `workspaces` in the root `package.json`,
  as an array or as `{ "packages": [] }`. Its package patterns decide the
  units and the TypeScript program. Without a workspace declaration, a named
  package with TypeScript sources is scanned as a standalone package.
  How Spyglass reads a pattern:
  - A pattern without `*` (`docs`) matches that directory.
  - A pattern is expanded at its first `*`, one level: Spyglass lists the child
    directories of the path before it. `apps/*` matches every child of
    `apps`, and so do `apps/**` and `apps/*/lib`; a `*` inside a name, as in
    `packages/ui-*`, matches nothing.
  - A leading `./` and a trailing slash are dropped.
  - `!` negations are ignored; put negated directories under `exclude`
    instead.
  - A pattern that resolves to the workspace root (`.`) or escapes it
    (`../*`) is ignored, and is not reported as unmatched.
- The root `package.json`'s `name`, as the workspace name.
- Each unit's `package.json`: `name`, `exports`, `main`, `module`, and
  `private`, to decide what the package exposes.
- Each unit's `tsconfig.json`: `paths` that point inside the package, and
  `references`.
- Every `.gitignore` between the root and a file. Global excludes are not
  read.
- Git, when the directory is a repository: the full log with renames, and
  the tracked file list.

No environment variables are read.
