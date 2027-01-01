# Architecture quality map

Use this after shaping the architecture to expose weak areas and drive another architecture
cycle where needed. This is structured self-critique, not a score, test report, or
approval gate.

## Map confidence

| Dimension    | Ask                                                                           | Record when weak                           |
| ------------ | ----------------------------------------------------------------------------- | ------------------------------------------ |
| Intent       | Does the architecture realize the required behavior without inventing intent? | Missing or assumed behavior                |
| Model        | Are vocabulary, identity, invariants, and boundaries preserved?               | Distortion or unresolved conflict          |
| Ownership    | Does each decision, fact, and failure have one clear owner?                   | Split, duplicate, or absent ownership      |
| Modules      | Does each module hide meaningful complexity behind a small surface?           | Shallow interface or overloaded owner      |
| Behavior     | Can normal, awkward, observation, and background paths be traced end to end?  | Broken or implicit route                   |
| Dependencies | Is direction deliberate and free of unexplained cycles?                       | Cycle, leakage, or misplaced interface     |
| Data         | Are sources of truth, consistency, and derived state explicit?                | Shadow state or undefined reconciliation   |
| Failure      | Are partial success, retry, and recovery owned where material?                | Orphaned failure responsibility            |
| Reality      | Can the target land against current constraints and consumers?                | Incidental inheritance or impossible break |
| Economy      | Can a module, seam, store, identity, or option be removed?                    | Unearned mechanism                         |

Use confidence labels only to direct attention:

- **Grounded.** Intent and evidence support the decision.
- **Exposed.** The architecture accepts a deliberate tradeoff or known risk.
- **Unknown.** Evidence or authority is missing.
- **Unsound.** The current shape contradicts required behavior or ownership.

Do not average labels or turn them into a score. One unsound load-bearing decision
matters more than many grounded details.

## Challenge the map

Apply the smallest useful set of challenges:

- **Deletion:** what breaks if this part disappears?
- **Alternative:** what credible shape preserves the same behavior with fewer costs?
- **Cold trace:** can a reader follow one behavior without private context?
- **Awkward case:** where does partial failure, ordering, or a second consumer land?
- **Change pressure:** which likely change crosses the most modules?
- **Reality check:** which claim about current code or operations remains inferred?

When a challenge exposes grown complexity — a layer, wrapper, indirection, option, or
widened surface — unwrap it first: collapse, inline, merge, or remove, and keep it only
when the simpler shape cannot carry the behavior. Do not justify complexity you have not
first tried to remove.

Feed any architectural weakness back into the ownership, module, interface, data, or
topology map. Keep unresolved items only when they do not prevent a coherent design;
state exactly what evidence or decision could change the shape.
