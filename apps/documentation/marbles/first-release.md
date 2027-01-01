---
title: Introducing Marbles
description: Marbles runs local TypeScript automations from your CLI. Combine steps, workflows, and coding agents, then add monitors or schedules.
seo:
  noindex: true
sidebar:
  hidden: true
date: 2026-11-12
lastModified: 2027-01-01
---

Marbles is a standalone CLI for local TypeScript automations. Define work
with `step` and `workflow`, supply resources with `agent`, `workspace`,
`sandbox`, `artifact`, and `skills`, then add `schedule` or `monitor` when
it should run automatically.

Automations run once or stay active in the Marbles process, one per machine.
Claude Code and Codex perform model turns. Disk-backed run files, schedule records, monitor
observations, and agent sessions carry context between invocations. Step
bodies stay ordinary TypeScript.

- **Composition.** steps with typed input and output, composed to
  run in series or in parallel, named as workflows.
- **Observation.** file and HTTP change detection on a cadence, with handlers
  that can start a workflow.
- **Continuity.** a run suspended on a question survives a quit or a crash and is
  answered from the next dashboard; sessions continue by reference; declared
  artifacts gain a version per write.
- **Local operation.** one-shot execution, a dashboard that can answer, steer,
  pause, and cancel, dry runs that echo agent turns, git, and sandbox
  commands, and status inspection.
- **Working examples.** a development loop of implementation and review steps,
  and prebuilt read-only steps for review, prototyping, and orientation.
