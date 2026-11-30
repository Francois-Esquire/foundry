# Documentation validation

Validation matches proof to claim. A formatter can prove Markdown structure; it cannot
prove behavior. A unit test can prove a contract in its harness; it cannot prove a
packaged runtime or production operation.

## Claim sweep

For every consequential statement, identify its evidence and proof scope:

| Claim class      | Preferred evidence                                                        | Common overclaim to avoid                                                   |
| ---------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Current behavior | Owning code plus focused tests or runtime observation                     | Treating an interface or test fixture as full runtime behavior              |
| architecture     | Owners, imports/calls, data/control flow, accepted architecture           | Inferring ownership from directory placement alone                          |
| API or command   | Public definition plus executed example or owning test                    | Publishing a plausible invocation that was never run                        |
| Operations       | Runtime signals, recovery harness, runbook rehearsal, production evidence | Calling planned recovery steps proven                                       |
| Compatibility    | Current consumers, fixtures, migration/version paths, broad validation    | Assuming compilation covers persisted or external consumers                 |
| Intent           | Accepted requirements, architecture, decision, policy, or caller ruling   | Treating current code or a plan as intended authority                       |
| Source status    | The source's own status, version, and implementation labels               | Upgrading draft, historical, or awaiting-clarification material to accepted |

Re-read the final prose after validation. Qualify the claim itself when proof is narrow;
do not hide the limitation only in a closing caveat.

## Authority and evidence audit

Before completion, search the draft for authority-bearing language such as `accepted`,
`current`, `production`, `proves`, `verified`, and `implemented`. For each occurrence,
confirm all of the following:

- the governing document's status is quoted or paraphrased without promotion;
- current implementation is separated from proposed or historical design;
- the existence of a test is separated from a test executed during this assignment;
- harness proof is separated from live, packaged, credentialed, and production proof;
  and
- the limitation appears beside the claim it qualifies.

When sources disagree, prefer the call graph and executed evidence for current behavior,
but report the contradiction; do not erase either source or silently declare the intent
accepted.

## Mechanical checks

Run what the repository provides for the changed form:

- Markdown or documentation lint and formatting;
- local-link and anchor resolution;
- referenced path and symbol existence;
- code-block syntax or typechecking when supported;
- documented command and example execution when safe;
- generated-site or package build when the document participates in one; and
- `git diff --check` or the repository equivalent.

Do not normalize unrelated documents merely to make a broad formatter pass in a shared
checkout.

## Reader-task attack

Approach the document cold and attempt the declared task:

- Can the reader find the correct entry without already knowing the repository?
- Are prerequisites and ownership clear before action?
- Does the representative scenario match the actual call and lifecycle path?
- Are failure, interruption, cleanup, and recovery explained where they matter?
- Can the reader distinguish current behavior from intent and proposal?
- Does every link or escalation lead to an owning authority?

The attack passes when the document supports the reader's task without requiring
undocumented architectural guesses.

## Reporting proof

Report focused checks, broad static gates, rendered or generated-document checks, and
live/runtime evidence separately. Name anything not run, inaccessible, credentialed,
or environment-dependent. Planned proof remains a recommendation, not a result.
