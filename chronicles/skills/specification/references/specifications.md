# Contract lenses

Use a lens when a public contract needs deeper reasoning. A lens changes what you
inspect, not which artifact you create. Keep the result in the owning numbered Spec.

| Lens       | Questions it sharpens                                                           | Guide                                    |
| ---------- | ------------------------------------------------------------------------------- | ---------------------------------------- |
| Modules    | What does the owner promise, hide, require, and refuse?                         | [modules](specs/module-design.md)        |
| Interfaces | What must callers know across the accepted seam?                                | [interfaces](specs/interfaces.md)        |
| Patterns   | Which repeated pressure requires one bounded implementation rule?               | [patterns](specs/patterns.md)            |
| Components | How do composition, state, actions, and data entry form one UI contract?        | [components](specs/components.md)        |
| Data       | Who owns meaning, identity, consistency, lifecycle, and representation changes? | [data](specs/data-design.md)             |
| Experience | What must people observe, understand, control, and recover from?                | [experience](specs/experience-design.md) |
| Security   | What crosses trust boundaries, who controls it, and how does it fail safely?    | [security](specs/security-design.md)     |
| Operations | How is the contract operated, observed, degraded, and recovered?                | [operations](specs/operations-design.md) |
| Migration  | What remains true through current, transitional, and target states?             | [migration](specs/migration-design.md)   |

Load only lenses that expose a real contract question. Several lenses may shape one
Spec, and one lens may inform several Specs. Never create a document because a lens
exists. Name Specs after their public contracts, not these categories.
