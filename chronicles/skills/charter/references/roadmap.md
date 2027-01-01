# Roadmap

Use this format to maintain a lightweight Order roadmap inside Charter.

The roadmap is a flat text tree of possible product progression.

The Global map is required and canonical. Every placed Order belongs there. References
may point to a slice of the Global map, but a category view must not replace or fragment
it.

Each line is independently identifiable by its line position and should contain:

```text
<status> <Order name>
```

Use only these statuses:

```text
[✓] completed
[→] active / next
[ ] plotted
[?] exploratory
[×] dropped
```

Use tree structure to show progression and branching.

```text
[✓] Rate Negotiation
│
├─→ [→] Multi-round Negotiation
│    ├─ [ ] Negotiation History
│    └─ [ ] Expiration Rules
│
├─↳ [?] Negotiation Intelligence
│    ├─ [ ] Market Rate Guidance
│    └─ [ ] Suggested Counteroffers
│
└─↳ [?] Automated Negotiation
     ├─ [ ] Negotiation Policies
     └─ [ ] Agent Negotiation
```

Use:

```text
─→ progression
─↳ branch / possible expansion
```

Progression means the parent unlocks the child: the parent's "still do not know" is the
child's north star. A later Order on the same subject carries a version tag in its name,
such as `Rate Negotiation V2`, rather than a new subject. The questions themselves live in the
Charter's Order index, not here.

Branch means a plausible future direction without implying dependency or commitment.

Keep the roadmap lightweight:

- one Order per line;
- no descriptions unless absolutely necessary;
- no dates;
- no estimates;
- no implementation Steps;
- no technical detail;
- no forced sequencing beyond the tree relationship.

## Unplaced

`Unplaced` is optional. Keep ideas there when their category or relationship is not yet
clear, and move them into a category only when their position becomes confident.
Categories are optional arbitrary buckets for these unplaced ideas. They do not imply
dependency or progression. Use ordinary Markdown bullets rather than a tree:

```markdown
Unplaced

### Compensation

- [?] Negotiation Analytics
- [?] Employer Negotiation Presets

### Templates

- [ ] Saved Offer Templates
```

The roadmap represents **possible product direction**, not delivery planning. A subject
with a Vision keeps its own Map and Unplaced list in `vision-<subject>.md`, in this
same format with items beneath each Order; the
global map still lists every placed Order so the whole product reads in one tree, and
`Unplaced` holds only ideas with no subject Vision.
