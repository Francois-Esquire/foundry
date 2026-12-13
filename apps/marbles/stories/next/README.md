# Next — Future Design Explorations

This folder holds **unbuilt** TUI design explorations for Marbles in Textbook. All data and actions in `stories/next/` are simulated.

> **Graduation rule:** Once an exploration ships in `src/`, its `stories/next/` prototype is deleted so Textbook never drifts into duplicate views.

## Active Explorations

| Story Group | Folder | What It Explores |
| --- | --- | --- |
| `Next/Experiments` | [`experiments/`](./experiments/experiments.stories.tsx) | Workflow A/B replay lab comparing candidate policies against saved cases before shadow testing. |
| `Next/Operations` | [`ops/`](./ops/ops.stories.tsx) | Horizontal multi-workspace time-ruler `Timeline`, "While you were away" `Briefing`, and future operational analytics (`Environments`, `Quality`, `Autonomy`, `Progress`, `Capacity`, `Health`). |
| `Next/Skills Library` | [`skills-library/`](./skills-library/skills-library.stories.tsx) | Browsing Global (`~/.foundry`) vs. Workspace skills & definitions with scope badges and inline `RecentRunsList` history in detail view. |
