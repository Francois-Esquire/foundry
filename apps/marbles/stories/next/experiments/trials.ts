export const trials = [
  {
    baseline: "??????",
    candidate: "··?··?",
    change: "Read the audience first. Ask on missing or conflicting briefs.",
    guard: "Keep publication approval manual.",
    name: "Release notes",
    project: "handbook",
    reason:
      "Two briefs still need a human. Four redundant questions disappear.",
    samples: [
      "Developer guide",
      "SDK changes",
      "No audience",
      "End-user tips",
      "Migration",
      "Conflicting brief",
    ],
    signal: "Four briefs named the audience. The writer asked anyway.",
  },
  {
    baseline: "↻·↻↻·◆",
    candidate: "··↻··◆",
    change: "Exercise restart and replay before the reviewer sees the patch.",
    guard: "Require review for changes to delivery semantics.",
    name: "Queue recovery",
    project: "foundry",
    reason: "Two revisions disappear. The race still needs investigation.",
    samples: ["Timeout", "Lease", "Race", "Replay", "Crash", "Policy gate"],
    signal: "A duplicate delivery survived review until the restart test.",
  },
  {
    baseline: "??????",
    candidate: "··×·×·",
    change: "Infer the locale from the nearest translation.",
    guard: "Reject any change that misses a locale exception.",
    name: "Locale fallback",
    project: "spyglass",
    reason: "Two wrong locales slip through. Keep the editor check.",
    samples: [
      "French",
      "German",
      "Swiss French",
      "Spanish",
      "Brazilian Portuguese",
      "Dutch",
    ],
    signal: "Every fallback goes to the editor team.",
  },
];

export type Trial = (typeof trials)[number];

export function measures(path: string) {
  const all = [...path];
  const questions = all.filter((s) => s === "?" || s === "◆").length;
  const wrong = all.filter((s) => s === "×").length;
  return [
    all.length - questions,
    all.length - wrong,
    all.filter((s) => s === "↻").length,
    questions,
  ];
}
