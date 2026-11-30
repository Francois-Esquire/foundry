# Code and implementation

Use these tests for scoped diffs, completed implementation units, refactors, modules,
generated outputs, and code that claims to realize an accepted behavior or design.

## Establish the subject

- Resolve the fixed comparison point or supplied scope fence.
- Separate target changes from pre-existing and concurrent workspace changes.
- Trace the intended behavior and architectural constraints into the touched owners,
  consumers, tests, and generated artifacts.
- Read surrounding code as judgment context, not as unrestricted territory to fix.

## Correctness tests

- Walk success, failure, interruption, retry, cancellation, cleanup, and terminal
  states relevant to the change.
- Test boundary values, invalid input, missing dependencies, stale or concurrent work,
  and permission changes where applicable.
- Trace every affected consumer and integration seam rather than sampling the nearest
  import.
- Compare implementation ownership, dependency direction, interface semantics, data
  shape, lifecycle, and errors with the accepted design.
- Distinguish a legacy conflict from authority to repeat it.

## Hardening tests

Search the scoped diff for duplicated policy, missed canonical helpers, unnecessary
branching, weak types, leaky boundaries, dead paths, mixed responsibilities, and
conditions whose growth will make the next change dangerous. Test whether the code's
shape communicates its invariants and whether focused units can be understood and
tested independently.

In Audit, report these issues. In an explicitly authorized Correct pass, apply only
corrections that preserve behavior, ownership, interfaces, and the accepted approach
inside the scope fence. Re-run the relevant proof after every applied correction.
Escalate any remedy that would redesign the work.

## Evidence separation

Report static checks, focused behavior tests, integration tests, rendered inspection,
accessibility evidence, and live or packaged runtime proof separately. A clean diff or
passing build does not establish behavioral acceptance.
