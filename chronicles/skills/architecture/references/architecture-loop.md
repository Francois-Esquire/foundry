# Cyclic architecture

Use an architecture loop when the architecture contains consequential uncertainty, competing
shapes, or a proposal that has not survived real behavior. The loop improves one
architecture; it is not a sequence of workflow phases.

```text
map -> propose -> trace -> stress -> revise -> compress
  ^                                              |
  +----------------------------------------------+
```

## Map

Identify the intent, model, current obligations, reusable mechanisms, and unknowns.
Keep evidence separate from inference.

## Propose

Draw a concrete ownership and module map. Make interfaces and dependency direction
specific enough to challenge. Vague architecture cannot be disproved or improved.

## Trace

Run representative behavior through the proposed structure. Include a normal route,
an awkward route, and any material background or observation path.

## Stress

Attack the architecture at its highest-risk seams:

- change one important requirement;
- introduce partial failure or retry;
- add a second caller or implementation;
- remove a proposed module;
- test a lifecycle or consistency edge; or
- compare one credible alternative topology.

Choose stresses that could change the architecture. Do not manufacture exhaustive
scenarios.

## Revise

Move misplaced decisions, narrow interfaces, clarify owners, remove shadows, or split
responsibilities whose lifecycles and failure models diverge. When evidence cannot
resolve a consequential fork, record the deciding fact instead of selecting silently.

## Compress

Remove mechanisms, seams, concepts, and prose that no longer carry a decision. The
architecture is improving when its explanatory map becomes smaller while preserving behavior
and constraints.

Repeat only while a new trace or stress changes ownership, interfaces, dependencies,
state, or failure responsibility. Stop when further cycles merely add detail that
belongs to implementation.
