# Vision to Map

Use this when creating or revising a `vision-<subject>.md`: a subject large enough to
spawn several Orders. The Vision is expansive; its Map is decisive.

> Extrapolate broadly; commit narrowly.

`product.md` remains the whole-product vision. A subject Vision sits beneath it and
above its Orders. Each committed Order on the Map is one chronicle.

## 1. Reconstruct the future state

Do not turn ideas into features. Ask what world the caller is trying to create and write
it as a capability statement. Name the core belief that makes the subject worth
pursuing. The future state is right when a reader could reject a plausible feature for
not serving it.

## 2. Classify intent

Sort the important ideas:

- **Explicit:** the caller stated or clearly chose it.
- **Implied:** it follows logically from explicit intent.
- **Extrapolated:** it becomes possible if earlier capabilities succeed.

Never let an extrapolated idea pass as intent. The classification stays visible in
either composition mode, and an Extrapolated idea stays Unplaced, never on the Map,
until the caller commits it.

## 3. Extract invariants

Write the principles that must survive every Order on this subject. Test each new
capability against them: does it advance the future state without violating an
invariant? Plan and Step Guardrails inherit from here; do not restate product-wide
principles that already live in `product.md`.

## 4. Capture everything, sharp or fog

Ask: if the future state became true, what would become newly possible? Follow
consequence chains, where each arrow means "A makes B meaningful", not "A sounds
related to B". Write every plausible capability into Unplaced. Nothing is lost for
being unplaced.

Each Unplaced entry has one of two shapes. The test is whether you can state its
question precisely now, not whether you can answer it:

- **Sharp:** the question is stated, with a size in version units and what it waits on.
- **Fog:** an area you can tell is coming but cannot yet phrase. Write it as loosely as
  the view allows. Do not pre-slice fog into items or Orders; one patch may become
  several Orders, or none, once the Map reaches it.

## 5. Hunt the gaps

Do not settle for what was given. Look at the Vision as it stands and ask what is
absent:

```text
People     someone in product.md this Vision never serves; deliberate or forgotten?
Surface    an Order with no surface, or a people-and-surface pair no Order reaches
Chain      an arrow where B does not obviously follow from A; what sits between?
Invariant  a future-state claim nothing protects; what must not break for it to hold?
Boundary   no stated "outside this Vision"; what adjacent subject is being assumed?
```

Each gap becomes an Unplaced entry: sharp when the question can be phrased, fog when
it cannot. Guess where a guess helps, label it Implied or Extrapolated, and keep the
question attached. In Interactive mode, ask the sharp questions now, one at a time,
breadth-first across the whole space before deepening any one Order. In Capture mode,
bank them until the caller pauses. In Extrapolation mode, return them for relay. A
Vision with unasked sharp questions is not complete.

## 6. Find the dependencies

For each capability ask what must exist before it becomes meaningful and what it makes
possible afterward. Distinguish dependency from convenience: if B could be built first
but would lack meaning or evidence without A, A is still the predecessor. Where two
capabilities both follow from A but not from each other, they are a branch, not a
sequence.

## 7. Commit the Map

The Map is the tree the caller is committing to now, not every plausible capability.
A piece clicks onto the Map when its consumes-arrow is real and its north star is
stated. Everything else stays Unplaced, sharp or fog; that is the Vision being honest,
not incomplete. For each candidate weigh, qualitatively:

```text
alignment      does it advance the future state directly?
dependency     must something exist first?
unlock value   how much later capability does it open?
readiness      is there enough foundation to build it responsibly?
distinctness   is it a new capability, or implementation of an existing one?
timing         is it the next logical capability, or just attractive?
```

Then decide. State what was selected and why, and what stays Unplaced and why. When two
candidates compete, lay out each one's benefits, dependencies, risks, and unlocks before
choosing. Map decisions are provisional, but while they stand they are decisions.

Place by size. Half a version becomes an item beneath an existing Order; one version
becomes an Order; two to three versions become that many Orders, each with its own
north star. An Order is one version by definition and carries no size of its own.

Serve the people from `product.md`: each Order names who it serves through which
surface, so one Vision can reach developers on the CLI in one version and
non-technical people on the desktop in another.

## 8. Form each Order

The next Order is the most important question the subject cannot answer yet but is now
prepared to answer. Give it one north star, what it consumes, what it unlocks, and who
it serves. The items placed beneath it on the Map are what it must enable. Name what it
does not do; the tempting capability that belongs later.

Order details live in the Vision's Orders section. `charter.md` keeps the product map
and the one-line index.

## 9. Bridge the Orders

Each Order's "still do not know" is the next Order's north star. If two Orders joined by
a progression arrow have no meaningful dependency, reconsider the arrow. The Map ends
when the future state holds; the next unresolved question outside it belongs to another
Vision.

The Map advances by graduation. An accepted Order's "now we know" sharpens fog into
questions, and an answered question clicks its piece onto the Map. Clear each graduated
entry from Unplaced so it lives in one place.

## Review

Before finalizing, check:

- Is the Map sequenced by capability dependency, not implementation convenience?
- Did any item accidentally become an Order, or any Order collapse into an item?
- Did any extrapolated idea get mistaken for explicit intent?
- Is any Unplaced idea committed prematurely, or any fog sliced into an Order?
- Has every sharp question been asked or returned for relay?
- Does every Order consume something earlier and unlock something later?
- Does each Order stop as soon as its north star is answered?
- Does each Order name who it serves and through which surface?
- Do the invariants still hold across every Order?
- Is `charter.md`'s Order index in step with the Map?

Stop when the Vision is understandable from beginning to end without reading any
chronicle.
