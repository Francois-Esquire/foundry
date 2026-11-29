# Module contracts

Make the accepted modules or components implementation-precise without reshaping the
architecture.

## Work

For each important module, preserve its accepted boundary and define:

- its accepted purpose and the concepts or capabilities it owns;
- its precise public responsibilities and the complexity it hides;
- its explicit non-responsibilities;
- its accepted dependencies and what it requires from them;
- its internal conceptual parts only where they explain the public responsibility;
- its lifecycle, state, customization points, and test surface where relevant; and
- the callers or neighboring modules that pressure its shape.

For brownfield work, use the intended workspace home accepted by architecture and name the
existing code, asset, process, or system it touches, wraps, replaces, or leaves intact.
Describe concrete edges to neighboring modules through the interface and dependency
directions already accepted by architecture.

Prefer deep modules with small, coherent surfaces. Do not create a module merely to
mirror a domain noun, current folder, technical layer, or prospective Task.

If the necessary module, boundary, owner, workspace home, or dependency direction is
missing or must change, report the conflict.

## Use in a Spec

Keep public responsibilities, dependencies, hidden complexity, and non-responsibilities
together in the numbered Spec that owns the module contract. Do not create a module
artifact merely because this lens was used.

## Completion criterion

Every accepted module has precise behavior and obligations, dependencies obey
architecture, and no implementation choice must invent a new owner, boundary, or
public responsibility.
