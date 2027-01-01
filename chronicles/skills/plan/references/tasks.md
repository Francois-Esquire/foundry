# Tasks

A Task is a concrete piece of work inside one Step. It helps an Engineer execute the
Step; it does not earn a separate acceptance gate.

## What a Task carries

Each Task should answer:

```text
What changes?
Where does it change?
Which Spec governs it?
What result does it leave behind?
How can the implementer check it directly?
```

Use exact workspace locations when inspected. Qualify likely locations instead of
presenting guesses as facts. Keep the governing Spec reference short and specific.

## Cut Tasks by result

Group files, tests, migrations, and consumers that change for one reason. Split a Task
when its result is consumed by later work, has a real dependency, uses a distinct tool
or approval, or needs separate direct feedback.

Do not create one-file Tasks, generic Testing or Cleanup Tasks, speculative extension
work, or line-by-line coding instructions. Keep tests and proof near the behavior they
validate.

If a body of work deserves integrated validation, independent review, and its own
acceptance decision, make it a Step instead.

## Parallel Tasks

Default to simple ordering. Use parallel Tasks only when their contracts are settled,
their work does not depend on hidden choices in another lane, and each lane can be
checked before convergence.

When parallel work materially helps, record inside the Step:

- opening conditions;
- independent lanes and owners;
- direct checks for each lane;
- shared or conflicting work locations;
- the convergence point;
- integration responsibility.

All lanes rejoin before the Step's validation, review, and acceptance. Do not create a
separate topology artifact or treat Task structure as permission to dispatch work.
