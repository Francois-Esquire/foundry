---
name: test-discipline
description: Write a package's tests as a few large tests that use the domain the way it is really used, aiming for 100% coverage with as few tests as possible. Use when writing, reviewing, or reorganizing tests in a package, when a change breaks many tests at once, or when a suite has grown too large to maintain.
---

# Test discipline

Test a package through the work it does for its callers, with its parts
running together. A few large tests that use the domain for real cover more
code, and break less often, than many small tests that each check one part
in isolation. Aim for 100% coverage with the fewest tests that reach it.

## Find the largest seam

Before writing a test, find the entry point that pulls the most code
through it: the engine, the top-level class, the function other callers
build on. Test there. Each part beneath it runs as a side effect of the
real work, so it needs no test of its own.

A smaller seam earns its own tests only when the largest one cannot reach
it with ordinary use.

## Test files

Each package has two main test files:

- **`<domain>.test.ts`**, named after the domain: `tasks.test.ts`,
  `authorization.test.ts`. This is the main entry point. It holds the sweep
  and the scenarios, and carries the bulk of the coverage.
- **`behavior.test.ts`** holds regression cases: one-off cases that pin
  behavior which must not change, such as a bug that was fixed, a race, a
  limit, or data written by an older version. Coverage doesn't matter here.
  Each test exists because the behavior matters, even when the domain file
  already reaches the same lines.

Anything that belongs to neither, such as concerns specific to one adapter,
goes in its own file or folder named for what it covers.

## Sweep tests

A sweep test drives the largest seam through real usage, end to end, in one
test. Create many entities that cover the variants the domain supports, then
update, query, move, and delete them in the same test, asserting what a
caller would see after each stage.

One sweep test should account for most of the package's coverage. When it
runs against several adapters, such as a memory store and a SQLite store,
use `describe.each` so the same story runs against each.

Label each assertion with its stage, `expect(actual, "after delete")`, so a
failure names the stage that broke.

## Scenario tests

After the sweep, add scenario tests for what it did not reach: real-world
cases and real edge cases, such as a conflicting write, a restart midway, or
a concurrent update. Each scenario tells one story a user of the package
would recognize. Add one only when it covers behavior the sweep does not.

## Real infrastructure

Git, the file system, child processes, and databases run for real. Set them
up in the test, such as a temporary repository or directory or an in-memory
database, and clean them up afterwards. They count toward coverage like
anything else.

Tests that need credentials or a paid external service stay out of the
default `test` script.

## Coverage

Coverage comes from Vitest. Run the package's `test:coverage` script, or
`vitest run --coverage <files>` to see what particular tests reach. 100% is
the goal, not a threshold that fails the build.

Read the report for the lines a test does not reach, then ask why. If the
answer is behavior the sweep should cover, extend the sweep. If it is a
real edge case, write a scenario. If nothing real reaches it, see the
warning signs below.

## Warning signs

Each of these is a cue to look at the source again, not just the test:

- Code that no real use of the package reaches.
- A test that has to import an internal module to reach what it tests.
- One change that breaks many tests.
- A mock of the package's own code.
- A test that rebuilds the implementation to compute its expected value.

## Example

`packages/tasks/src/test/` has three files:

- `tasks.test.ts`: a sweep run on both stores, then scenarios for refusals,
  the parent gate, two engines sharing one store, events, the published
  schemas, availability over a snapshot, and a large plan in SQLite.
- `behavior.test.ts`: regression cases, such as availability of data
  written outside the engine, a 20,000-deep chain, races between two
  instances, `inUse` during a delete, ordering within one millisecond, and
  metadata that is not plain JSON.
- `sqlite.test.ts`: what only the SQLite store does, such as locking across
  connections and processes, the commit hook, unstorable text, and
  parameter limits.

Together they reach 98.1% of lines and 92.3% of branches in the package's
code. The 13 files they replaced reached 96.8% and 90.7%.
