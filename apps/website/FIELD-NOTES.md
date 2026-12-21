# Field Notes

A handbook for running coding agents on your own machine without lowering your standards. The reader builds one `.foundry/marbles` folder across twelve notes. Each note adds one working part and one engineering habit that keeps the part honest. Marbles supplies the parts. The Ranch is the point of view.

## The two strands

Every note carries both. Tools without the habits produce slop faster, and the guide says so on the first page.

How the ranch runs:

- Code owns the routine, and agents own the judgment.
- Limits come before freedom.
- A person decides what ships.
- Work starts without you and leaves a record.
- Run only what you can look after.

How the work stays good:

- A machine checks before a model does.
- Each rule lives in the strongest place it fits (type, lint or boundary rule, test, skill, prompt).
- The workflow decides what is done.
- Every mistake becomes a check.
- Changes stay small and carry their evidence.

## Reading order

Three parts of the handbook appear in Contents, followed by Other work. Each handbook part ends with something the reader can run.

| Part | Notes | What the reader has |
| --- | --- | --- |
| Your own machine | 01 You don't need a software factory. · 02 Chores. · 03 Judgment. · 04 The whistle. · 05 Fences. | Checks, one agent and its limits, written down as code. |
| One change | 06 The bell. · 07 Build and check. · 08 A second opinion. · 09 The gate. | A task goes from filed to shipped, and a machine checks it before a model or a person does. |
| The herd | 10 The herd. · 11 The trough. · 12 Back at the ranch. | Several agents at once, inside what one person can review and afford. |

| Note | File the reader saves | The practice |
| --- | --- | --- |
| 01 The ranch | none | Decide what good means before anything runs without you. |
| 02 Chores | `checks.ts` | One command says whether the repository is healthy. |
| 03 Judgment | `explain.ts` | Never ask a model what a tool can tell you. |
| 04 The whistle | `rules.ts` | Put each rule in the strongest place it fits. |
| 05 Fences | `fences.ts` | Give the least access the job needs. |
| 06 The bell | `bell.ts` | Write the acceptance criteria before the work starts. |
| 07 Build and check | `change.ts` | The workflow decides what is done. |
| 08 A second opinion | `review.ts` | Review in order. A machine, then a model from another vendor, then a person. |
| 09 The gate | `deliver.ts` | Checking is not approving. |
| 10 The herd | `herd.ts` | Keep changes small and work in flight low. |
| 11 The trough | `budget.ts` | Spend model calls last. |
| 12 Back at the ranch | `upkeep.ts` | Every mistake becomes a check. |

Later files import earlier ones, so the downloads form one working folder. Change a file in one note and check every note that imports it.

## Other work

A fourth part, Other work (`stage: Elsewhere`), follows the handbook. Its notes point the same Marbles parts at design and research work. Each stands alone, with its own download, and imports nothing from the ranch folder. Leave the ranch words and metaphors out of these notes. Keep the rest of the craft. Open with the reader's problem, give a file to save and a command to run, state one practice and link the matching blueprint under `/marbles/use-cases`. The handbook and Other work each turn pages within their own part and end with Where next.

## Ranch words

Each word names one Marbles part and keeps that meaning everywhere. The Index lists them.

| Word | Meaning |
| --- | --- |
| Chore | A step |
| Whistle | A skill |
| Fence | What an agent can touch |
| Bell | What starts a run |
| Rounds | Checks on a schedule |
| Gate | An approval |
| Herd | Several agents at once |
| Trough | The budget |

## Three entrances

- **Contents** follows the guide in reading order. Each numbered page links to its neighbors, and both ends return to Contents.
- **Things to try** jumps straight to each note's exercise.
- **Index** lists every practice, the ranch words and the notes by topic.

## Voice and craft

No invented story. The guide used to open each note with a scene from life with animals, and it read as decoration. The ranch survives as a vocabulary and a point of view. Open each note with the problem the reader has, in plain words.

Give the reader a file to save, a command to run and something to look for in the output. Every claim about what Marbles does needs a line in `apps/marbles` source behind it. Every command has to be one the reader has. Do not invent customers, numbers or first-person events.

Keep the prose direct and opinionated. Avoid em dashes, mid-sentence colons, curly quotes and filler transitions. Say once, in the note where an agent first writes code, that the reader should try it in a repository they can afford to make a mess of.

## Naming Marbles parts

Use a single bold link at the point where the reader first needs a part, pointing to its Marbles documentation. Keep repeated mentions in plain type. Save exact options and signatures for the code.

## Code on the page

Each note's main file lives beside it as a `.txt` and appears in the exercise with `download`. Pull teaching excerpts from the same file with `<Snippet passage source={source} start="..." end="..." />`, so the page can't drift from the download. Use a fenced block for a fragment that belongs in another file, such as the pool in `index.ts`.

Downloads carry no comments. They must type-check against `@foundry.sh/marbles` and pass Biome. Check them by copying them as `.ts` into a scratch folder under `apps/marbles` and running `tsc` from there, with one deliberately broken file to prove the check is looking.

## The practice

Every note has exactly one `Practice` block, placed after the exercise. Its title repeats the `practice` line in the front matter word for word. The block states the habit, says why it holds without Marbles, and ties it to the file the reader just saved.

Most notes end with "Where to draw the line", which says when not to use the part.

Use the [authoring instructions](./README.md#adding-a-chapter-to-field-notes) for chapter metadata, illustrations and source excerpts.
