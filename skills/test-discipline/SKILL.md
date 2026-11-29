---
name: test-discipline
description: Write tests as the guide a new user of the code would read, through its interface, with a few large suites that use it the way it is really used. Covers packages, utilities, and applications, the kinds of test, where test files go, and how to write helpers and harnesses. Use when writing, reviewing, or reorganizing tests, when deciding whether a change needs a test or where a test belongs, when a change breaks many tests at once, or when a suite has grown too large to maintain.
---

# Test discipline

Tests are the guide to a piece of code, written for whoever uses it. Find
out who that is, then write what they would need to read: how to use it,
what it does for them, what it refuses, and what it survives. The tests use
the code the way it is really used, with its parts running together, and
they say nothing about how it works inside.

Four terms, used the same way throughout:

- A **module** is anything with an interface and an implementation. Here it
  usually means a package.
- Its **interface** is everything a caller must know to use it: the
  functions and types, and also the order calls go in, what it refuses, the
  errors it returns, and its limits.
- A module is **deep** when a lot of behavior sits behind a small interface.
- A **seam** is a place where callers meet the module: an entry point they
  import and call.

## Principles

### The tests are the guide

Write for a reader who has never opened the source and only wants to use
the module. Every choice about a test follows from what that reader needs.

- The test titles are the table of contents. Someone who reads only the
  titles should learn what the module does for them.
- Titles and helpers use the domain's words, from the project's glossary
  when it has one.
- A test reads top to bottom as a story: what the caller did, then what
  they saw.
- Order follows how a caller learns the module. Ordinary use comes first,
  then what it refuses, then what it survives.

### Test the interface

Callers and tests cross the same line. A test imports what a caller can
import and asserts what a caller can observe. A change that no caller can
see must not force a test edit. When it does, the test is what needs
fixing.

Test at the largest seam: the engine, the top-level class, the function
other callers build on. Each part beneath it runs as a side effect of the
real work and needs no test of its own. A smaller seam earns its own tests
only when the largest one cannot reach it with ordinary use.

### A test needs a reason a caller would recognize

New code is not a reason for a test. Before adding one, ask two questions:

1. Would a caller notice if this broke?
2. Does a test that already exists reach it?

If a caller would notice and nothing reaches it, extend the sweep or add a
named case. If a test already reaches it, add nothing. If no caller would
notice, there is nothing to test, and the code may not need to exist.

### A hard test is a finding about the module

When a test needs long setup or has to reach inside the module, a real
caller meets the same difficulty. Raise the interface as the problem before
writing a helper to hide it.

### Who the reader is

The principles hold everywhere. What changes is who uses the code.

- **A deep module**, such as a domain package or an engine, is used by other
  code through one entry point. Its guide is a story told through that
  entry point. Most of this skill describes this case.
- **A utility package** has no single entry point. Each function is its own
  interface, and its reader wants a reference page. Test each function
  directly with a small file of inputs and expected outputs. This is the
  one place for a plain unit test.
- **An application** is used by a person or another program through the
  ways in that it offers: commands, a configuration file, screens, routes,
  tools it exposes to an agent. Its guide shows each of those in use. Code
  that no way in reaches directly needs no test of its own. When part of an
  application has grown its own interface and many tests, it wants to be a
  package.

## Kinds of test

A deep module has four kinds. The first two together are its guide.

### Sweep

A sweep is a set of large tests that together cover how the module is
really used. Each test follows something through its whole life the way a
user would take it there. A task is created, picked up, changed, moved,
finished, and removed, with an `expect` after each step to show what the
caller sees at that point. Another test does the same for a plan that is
reshaped while work is under way, and so on, until the set covers what
callers do with the module.

The goal is to show how the module is used and what its objects go through.
The set also reaches a large part of the code, and most of a package's
coverage comes from it, but coverage is the result and not the aim. A sweep
is the opposite of a unit test: each test checks complete behavior, not one
function.

Put the set in a `describe` block and use the block to keep it legible:

```ts
describe("task lifecycle", () => {
  let tasks: Tasks;

  beforeEach(async () => {
    tasks = new Tasks({ store: await openStore() });
  });

  it("creates, starts, completes, and deletes a task", async () => {
    const task = await tasks.create({ title: "Draft" });
    expect(task.status, "created").toBe("open");

    const started = await tasks.start(task.id);
    expect(started.status, "started").toBe("active");

    const finished = await tasks.complete(task.id);
    expect(finished.status, "completed").toBe("completed");

    await tasks.delete(task.id);
    expect(await tasks.get(task.id), "deleted").toBeNull();
  });

  it("moves tasks and rewires dependencies", ...);
});
```

- **Look for places `describe.each` or `it.each` would help**, such as the
  same story on each store. Use one only when the result is clearer to the
  reader than the tests written out. If a reader has to work out what a row
  means, write the tests out.
- **Setup goes in `beforeEach` inside the block**, written with the
  module's real calls. A test body then holds only the story. A test that
  opens with a screen of setup is the thing to avoid.
- **Each test is one whole lifecycle**, not one step of it. Do not cut a
  lifecycle into a test per step, and do not pack every lifecycle into one
  test.
- **Assert as you go.** Label each `expect` with the step it follows, so a
  failure names where the story broke.
- **Cover the variants along the way.** Create the different kinds of
  entity the domain supports and take each through what it can do.
- **Run the block against every adapter.** When the module has a memory
  store and a SQLite store, use `describe.each` so the same stories run on
  both.

### Scenario

A scenario is a named case of ordinary use that no sweep reached, such as a
refusal or a second caller sharing the same store. It tells one story a
caller would recognize. Add one only when it covers behavior the sweep does
not.

### Guard

A guard covers what ordinary use never does: races, limits, faults, a
restart midway, data written by an older version, and bugs that were fixed.
State it the way a caller would care about it, such as "one of two racing
creates wins". A fixed bug that can only be described in terms of internals
does not get one.

### Integration

An integration test needs credentials or an outside service. It stays out
of the default test run.

## Layout

All of a package's tests live under one folder. Where that folder sits is
the repository's choice, and this skill writes it as `<tests>/`.

```
<tests>/
  tasks.test.ts        the sweep and scenarios, named after the domain
  sqlite.test.ts       what only one adapter does, named after the adapter
  guards/
    tasks.test.ts      guards
  integration/         integration tests
  helpers/             helpers and harnesses
  fixtures/            data files
```

Every test file is at the top level or in one of these four folders. A
package with no guards has no `guards/` folder.

A file stays whole until one subject takes up most of it. Then that subject
moves to its own file, named for the subject, and the rest stays where it
was. If the gateway makes up most of `modules.test.ts`, it moves to
`gateway.test.ts`. If it makes up most of the guards, it moves to
`guards/gateway.test.ts`.

- The subject is something a caller knows by name, never a source file.
- Do not split ahead of need.

## Setup and helpers

A helper is a function in `<tests>/helpers/` that sets something up for a
test. How much a test may lean on helpers depends on its kind.

**The sweep and scenarios set up by hand.** The module's own setup is part of
what the reader came to learn. Open the store and build the module with the
real calls, written out in the `beforeEach` of their `describe` block. A
helper is fine for what is not the module, such as a temporary directory or
another package's harness.

**Guards and adapter tests take the short way.** Their reader wants to
reach one hard condition quickly, so they use helpers for wiring, for
default values a test does not care about, and for opening and closing
resources.

This is safe because every step a helper takes has already been written
out and asserted in a sweep.

## Harnesses

A harness is a larger helper that a consumer runs their own tests against.
It comes in three forms:

- **A fake**: a working stand-in for something slow or external that the
  module depends on, such as a container driver that boots nothing.
- **A contract suite**: one set of tests that every adapter of a port must
  pass, called once per adapter.
- **A world**: the module built and wired with its stores and dependencies,
  returned ready to use.

A package exports its harnesses so that packages and applications building
on it do not copy its setup.

- **Build one when the setup has repeated.** The signal is the same setup
  written out in two or more places, in this package's guards or in a
  consumer's tests. Do not design one ahead of that.
- **Build it on the interface.** A harness uses only what a caller can
  import. One that reaches inside the module breaks when the internals
  change and takes every consumer's tests with it.
- **Hold a fake to the real thing.** Run the same contract suite against the
  fake and the real adapter, so the fake cannot drift.
- **Test it.** A harness is part of the interface and gets its own
  top-level test file.
- **Keep it out of this package's sweep.** The sweep is where the by-hand
  path is tested. Guards may use it, and consumers should.

## Real infrastructure

Git, the file system, child processes, and databases run for real. Set them
up in the test, such as a temporary repository or directory or an in-memory
database, and clean them up afterwards.

## Coverage

100% coverage is a goal, not a deal breaker. Cover the paths that matter
most to a caller first: the ones they use every day, and the ones where a
failure loses their data or leaves them stuck. A suite at 90% that covers
those is better than one at 100% that reached the last lines with tests
nobody would read.

- No coverage number fails the build.
- Do not write a test only to raise the number.
- An uncovered line is a question, not a fault. Leaving it uncovered is a
  fine answer when no meaningful path reaches it.

Coverage comes from Vitest. Run the package's `test:coverage` script, or
`vitest run --coverage <files>` to see what particular tests reach. For
each line a test does not reach, ask why. If a sweep should cover it,
extend the sweep. If it is ordinary use the sweep missed, write a
scenario. If only a hard condition reaches it, write a guard.

## Do's and don'ts

- Naming
  - Do name a `describe` for the thing: `task lifecycle`, `dependencies`.
  - Do start a test with a verb the interface uses: `moves tasks and
    rewires dependencies`.
  - Don't write a block and a test that only make sense read as one
    sentence.
  - Don't mention internals, or use "should", "works", "handles",
    "correctly".
- Helpers and harnesses
  - Do set up when called, and register your own cleanup.
  - Don't register lifecycle hooks: `beforeEach`, `afterEach`, `beforeAll`,
    `afterAll`.
  - Don't run code on import, or keep state at the top of the file.
  - Don't set fake timers, environment variables, or globals.
  - Don't hold the action under test or the assertion.
  - Don't mock the package's own code.
  - Don't keep command-line scripts in `helpers/`.
- Tests
  - Do import through the package's exports, never from inside it.
  - Don't add a test because code was added.

## Warning signs

Each of these is a cue to look at the source again, not just the test:

- Code that no real use of the package reaches.
- One change that breaks many tests.
- A test that rebuilds the implementation to compute its expected value.
- A test whose setup is longer than its story.
- A title a caller would not understand.

## Example

The tests of a task backlog package:

- `tasks.test.ts`: a sweep run on both stores, then scenarios for the
  parent gate, shorthands, refusals, the events a store receives, the
  published schemas, and availability over a snapshot.
- `guards/tasks.test.ts`: data written outside the engine, a 20,000-deep
  chain, races between two instances, `inUse` during a delete, ordering
  within one millisecond, and the limit on sibling paths.
- `sqlite.test.ts`: what only the SQLite store does, such as locking across
  connections and processes, the commit hook, unstorable text, and
  parameter limits.
- `helpers/`: a contract suite every task store passes, exported for
  consumers that bring their own store.

Together they reach 98.1% of lines and 92.3% of branches in the package's
code. The 13 files they replaced reached 96.8% and 90.7%.
