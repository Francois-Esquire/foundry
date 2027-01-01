---
title: Spyglass Domains & CI Checks
description: Model workspace domains, write architecture rules in .foundry/spyglass/config.json, inspect lenses, and fail CI with spyglass check.
sidebar:
  label: Domains and CI checks
date: 2026-12-05
lastModified: 2027-01-01
---

By default, Spyglass scans a workspace with zero configuration and reports what
the code actually does. When you want to compare that observed structure against
your team's intended boundaries — or enforce rules automatically in CI — add a
static JSON file at `.foundry/spyglass/config.json`.

Configuration is pure JSON; Spyglass never executes workspace code when
scanning.

## 1. Declare domains

A domain names a logical area of your codebase and lists its **facets** — the
packages, folders, files, or `path#Symbol` declarations that belong to it.
Domains can nest up to 64 levels deep and may span multiple packages.

Create `.foundry/spyglass/config.json` at the workspace root:

```json
{
  "exclude": ["packages/fixtures"],
  "domains": [
    {
      "name": "billing",
      "reason": "Invoices and payment flows share one domain model.",
      "facets": [
        "packages/billing",
        "packages/core/src/ids.ts#InvoiceId"
      ]
    },
    {
      "name": "checkout",
      "facets": ["apps/checkout/src/payments"]
    }
  ]
}
```

Scan the workspace and inspect the `domains` lens:

```sh
spyglass scan .
spyglass lens domains .
```

The `domains` lens records which places each facet matched, any unmatched
facets, and a domain label beside every observed placement from the `placement`
lens (`spyglass lens placement .`). Domains never hide or distort the
underlying analysis — they place your declared model right beside what Spyglass
observed.

## 2. Add architecture rules

Add a `rules` array to `.foundry/spyglass/config.json` to state what must hold
under a subject (a package, folder, file, or `path#Symbol` facet):

```json
{
  "rules": [
    {
      "operator": "internalize",
      "subject": "packages/core",
      "effect": "require"
    },
    {
      "operator": "internalize",
      "subject": "packages/lib/src/ids.ts#InvoiceId",
      "effect": "permit"
    }
  ]
}
```

- `operator`: `"internalize"` targets package-public symbols that are not used
  outside their own package.
- `effect: "require"`: requires that no package-public symbol under `subject` is
  unused outside its package. Any violation fails `spyglass check`.
- `effect: "permit"`: marks places where applying the operator is permitted
  without failing `spyglass check`.

See the [Configuration reference](/research/spyglass/reference/configuration)
for full facet syntax, validation rules, and edge cases.

## 3. Run `spyglass check` locally and in CI

Re-scan after editing `.foundry/spyglass/config.json`, then run `check`:

```sh
spyglass scan . --quiet
spyglass check .
```

`spyglass check` reads `lenses/rules.json` from the saved dataset and exits with
a deterministic status code:

| Exit code | Meaning |
| --- | --- |
| `0` | All `require` rules passed (or no rules are declared) |
| `3` | One or more `require` rules were violated |
| `1` | Runtime failure (no saved dataset, invalid config, or a required check could not run) |

Pass `--format markdown` for pull-request comments or `--json` / `--format json`
for machine-readable output:

```sh
spyglass check . --format markdown
spyglass check . --json
```

### Example GitHub Actions job

For a project that uses Bun, add Spyglass with `bun add --dev @foundry.sh/spyglass` and commit the manifest and lockfile. The job uses that installation to scan the checkout and check the saved results.

```yaml
name: Spyglass check

on: [pull_request]

jobs:
  architecture:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2
        with:
          bun-version-file: package.json
      - run: bun install --frozen-lockfile
      - run: ./node_modules/.bin/spyglass scan . --state "$RUNNER_TEMP/spyglass" --quiet
      - run: ./node_modules/.bin/spyglass check . --state "$RUNNER_TEMP/spyglass" --format markdown
```

The example reads Bun's version from the project's `packageManager` field. Both commands use the same temporary dataset directory. If the job also needs Git history, set `fetch-depth: 0` on the checkout step.

## Useful companion commands

- `spyglass report .` or `spyglass report @acme/core .` — print a workspace or
  package summary (`--format markdown` or `--json`).
- `spyglass lens rules .` — print the full `rules` lens payload, including
  unmatched subjects and missing checks.
- `spyglass lens <id> .` — inspect any of the 10 built-in lenses (`domains`,
  `file-roles`, `frequent-change`, `import-traffic`, `nesting`,
  `package-sizes`, `placement`, `proximity`, `responsibility-groups`, `rules`).
