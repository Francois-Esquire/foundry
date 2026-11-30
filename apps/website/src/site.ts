export const site = {
  description:
    "Foundry builds Marbles and the local, open-source TypeScript libraries that power it.",
  docs: "https://francois-esquire.github.io/foundry/",
  repository: "https://github.com/Francois-Esquire/foundry",
};

export const navigation = [
  { href: "/tools/", label: "Tools" },
  { href: "/research/", label: "Research" },
];

export const libraries = [
  {
    description: "Steps, workflows, runs, and queues.",
    path: "workflows",
  },
  {
    description: "Agent sessions, tools, and authorization.",
    path: "agents",
  },
  {
    description: "One registry for providers, CLI harnesses, and local models.",
    path: "models",
  },
  {
    description: "A durable catalog over your files.",
    path: "workspaces",
  },
  {
    description: "Versioned outputs with a stable identity.",
    path: "artifacts",
  },
  {
    description: "A portable filesystem and command runner.",
    path: "sandbox",
  },
];
