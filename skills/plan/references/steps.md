# Steps

A Step is one coherent implementation increment and the main validation, review, and
acceptance unit. Each Step answers one guiding question and ends by naming what it
unlocked and what remains unknown.

## What earns a Step

A Step should:

- answer one question the bounded implementation cannot answer without it;
- produce one recognizable implementation outcome;
- leave the workspace valid and meaningfully advanced;
- be understandable and ownable by one implementer;
- include the complete work needed for its outcome;
- support direct implementation checks and integrated validation;
- be reviewable and accept-or-reject-able as one result.

A Step is not a Spec heading, architecture boundary, technical layer, sprint bucket, or
collection of unrelated Tasks. Avoid names such as Backend, Frontend, Database, and
Testing unless that work alone produces an independently meaningful result. A Step
represents new capability; files, APIs, and commands belong to its Tasks.

## Cut by question, ground by delta

Start from the current-to-target deltas, then ask which question each group of changes
settles. A Step is the smallest group that answers one question with its own proof. A
Step may realize part of one Spec or obligations from several Specs. The accepted
architecture remains intact even when a Step crosses several of its seams.

Prefer fewer, richer Steps. Split when an intermediate result has its own question,
dependency gate, migration boundary, material risk, integrated proof, or review
decision. Keep setup and testing inside the Step whose outcome needs them.

Steps in a plan tend to climb a ladder: a foundation first, then work that builds
on it, then work that combines earlier results, then any decision or completion layer
the question requires. Use only the rungs the problem needs; do not force the ladder.

Each Step declares what it consumes from earlier Steps and what it introduces. Consumed
facts are not recomputed. Introduced capability is owned here and nowhere else in the
Plan. When the shape of a full Step is unclear, read [a worked
example](examples/worked-step.md).

## Sequence by what is unlocked

Order Steps so that each one's "now we know" is the next one's input. Then check the
order against actual execution constraints:

- contract or migration prerequisites;
- consumer dependencies and compatibility;
- reversibility and rollout safety;
- integration risk and uncertainty;
- when meaningful proof becomes available.

The written order is the default execution route. Record only real dependencies. Do not
claim that one Step logically depends on the preceding Step merely because it appears
next in the Plan. Test continuity the other way too: if this Step disappeared, would a
later Step lose information it needs? If not, it may not belong in the Plan.

Stop when the Plan's guiding question is answered. Do not add Steps because related
ideas exist; a later question belongs to separate accepted work.

## Keep later Steps later

Every Step names what it must not introduce: capability owned by a later Step or later
accepted work. Leaked scope is a defect at review even when the code works. The last
Step's "still do not know" belongs to the Plan's unlock section; it may seed later work,
but does not create or authorize it.

Every accepted Step should leave a sound base for later work. If a workable Step appears
to require a new behavior, seam, owner, interface, or contract, return the conflict
upstream instead of hiding it inside execution.
