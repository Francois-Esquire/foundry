# Step 02: Expose run status

> **Status:** ready
> **Plan:** `plan.md`

**Guiding question:** _Can callers inspect a run through the public API?_

## Purpose

Expose the accepted run state through one public read path after Step 01 establishes
the canonical run record and state transitions.

This Step moves the system from:

```text
run state exists only inside the execution package
->
callers can retrieve the current state through the public API
```

## Consumes

```text
Step 01 -> canonical run record and state transitions
Run API Spec -> public identifier, response, and error contracts
```

## Introduces

```text
public run lookup
-> response mapping from the canonical record
-> contract evidence for every accepted run state
```

## Governing specifications

- `spec-01-run-api.md`. Lookup input, response fields, and errors.
- `spec-02-run-state.md`. Accepted states and transition meanings.

## Workspace

- **Current:** The execution package stores runs, but the API has no read operation.
- **Change:** Add the route, application query, response mapping, and contract tests.
- **Target:** A caller can retrieve any stored run without bypassing the execution owner.

## Tasks

### Task 1: Add the application query

- **Change:** Resolve a run by its public identifier and return the specified read model.
- **Where:** Execution application boundary and focused tests.
- **Governing Spec:** Run API Spec.
- **Result:** The execution owner supplies the data required by the public contract.
- **Direct check:** Query tests cover each accepted state and a missing run.

### Task 2: Expose the public route

- **Change:** Bind the public request and response to the application query.
- **Where:** API route, schema, and contract tests.
- **Governing Spec:** Run API Spec.
- **Result:** Callers can retrieve a run through one documented operation.
- **Direct check:** Contract tests cover valid identifiers, malformed identifiers, and missing runs.

## Witness

```text
GET /runs/run_7M4Q
-> 200 { "id": "run_7M4Q", "status": "running" }
```

## Out of scope

Do not introduce:

- run cancellation;
- run listing or filtering; or
- new state transitions.

## Guardrails

```text
The execution package remains the owner of run state.
The API maps accepted state without deriving or mutating it.
```

## Validation

- Run the execution and API package test scripts.
- **Representative cases:** queued, running, completed, failed, malformed identifier, and missing run.

Report surprising results rather than tuning them away.

## Review

- Check ownership, response mapping, and public error behavior.
- Look for duplicated state logic or route-layer mutation.

## Exit criteria

This Step is accepted when:

- every accepted run state has the specified response;
- malformed identifiers and missing runs produce their specified errors;
- the route reads through the execution application boundary; and
- API code does not own or mutate run state.

## What this unlocks next

```text
Now we know:
  callers can inspect one run through the public API

We still do not know:
  how callers should find runs without already knowing an identifier
```

Therefore: Can callers list their runs with stable ordering and bounded pagination?
