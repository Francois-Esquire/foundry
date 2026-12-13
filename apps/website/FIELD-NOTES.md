# Field Notes

A practical guide to personal automation and agent husbandry. The reader starts with a small chore on their own machine and builds up to workflows a whole team can depend on. Marbles supplies the working parts. The Ranch is the voice and point of view throughout.

## Reading order

The seven stages appear in Contents. Give each stage one sentence the reader can say about what they can do now.

| Stage | Notes | What the reader takes away |
| --- | --- | --- |
| Independence | 01. You don't need a software factory. You need a ranch. · 02. The software you never ship. | I can build something for myself. |
| Judgment | 03. Eager to help. · 04. The gate was open. | I can give an agent part of the work. |
| Composition | 05. A whistle it already knows. · 06. What did you mean by "probably"? | I can make its judgment useful to ordinary software. |
| Autonomy | 07. While you were sleeping. · 08. The dinner bell. | I can let work begin without me. |
| Stewardship | 09. The well runs dry. · 10. The same mistake twice. | I can keep it healthy, bounded and trustworthy. |
| Coordination | 11. How many kites can you fly? · 12. Somebody still has to say yes. | Other people can depend on what I've built. |
| Continuity | 13. The things that happen twice. · 14. Back at the Ranch. | The work can survive my absence. |

Stages 1 through 5 stay close to the reader's own desk: local markdown notes, small scripts, and personal workflows. Stages 6 and 7 move explicitly into a shared team repository: review queues, approvals, retries, and clean handoffs. Reserve swarms for a later exploration.

## Three entrances

- **Contents** follows the guide in reading order. Each numbered page links to its neighbors, and both ends return to Contents.
- **Things to try** jumps straight to each chapter's exercise.
- **Index** groups notes by topic and links straight to every "In the margins" note. Someone arriving through a topic should be able to try the example without reading earlier chapters.

## Voice and craft

Open with a brief, recognizable image from life with animals, land, or hand tools: a curious creature at the fence, an eager dog fetching the wrong stick, a goat chewing whatever sits past an open gate, a pencil mark inside a water trough, six kite strings tangling in your hands. Keep the analogy loose and light. Never trap the technical examples inside a fictional soap opera.

Move quickly into real, concrete work. Give the reader a decision to make, a runnable file, or a small interactive check that proves a non-obvious point. Name each Marbles part when the reader has a real reason to reach for it, not before. Vary the length and rhythm across notes.

Keep the prose direct and opinionated. Avoid em dashes, mid-sentence colons, curly quotes, filler transitions, and paranoid legal disclaimers. One clear note up front explains that examples run locally and that agent steps call a configured provider; do not repeat that warning on every page.

## Naming Marbles parts

Use a single bold link at the point where the reader first needs a part, pointing straight to its Marbles documentation. A person reading straight through should hear a normal sentence. Keep repeated mentions in plain type. Save exact options and signatures for the code example.

Introduce `monitor` in Chapter 02 as the reader's first trigger right after they edit a local file by hand. Introduce `sandbox` in Chapter 04 when the reader first hands an agent tools. Introduce `workflow.results.get` in Chapter 06 alongside workflow composition. Introduce `durable` once in Chapter 13 where retries and replays make it obvious.

## Code on the page

Use `InkCode` for short fragments. When a note offers a file, pull teaching excerpts from that same source with `<Snippet passage source={source} start="..." end="..." />`. Put complete, runnable files right in the main exercise with `download`, tell the reader where to save them, how to run them with `marbles trigger`, and what output to look for. Never bury the chapter's main runnable file inside a collapsed disclosure.

Let the paper show through. Use blue-black for calls and linked parts, oxblood for the strings we give them, and carbon for the surrounding code. Reserve line numbers for longer listings.

## In the margins

Use `InMargins` for short, optional "under the hood" craft notes that a reader can skip without losing the thread:

- **03** `agent.extend()` for comparing models and harnesses with fixed instructions.
- **05** Portable `prompt` dialects across Claude Code, Codex, and Pi.
- **06** Ambient `run` and typed `workflow.results.get(step)` inference.
- **09** Dollar caps (`usage.budget`) and quota reset windows (`usage.query`).
- **14** Checking the full parallel verification and delivery workflow.

Use the Index to jump to these directly. Leave breathing room; most chapters do not need one.

Use the [authoring instructions](./README.md#adding-a-chapter-to-field-notes) for chapter metadata, illustrations, and source excerpts.
