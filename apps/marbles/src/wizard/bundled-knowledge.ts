import {
  llmsPath,
  MissingKnowledgeError,
  readDocs,
  readLlmsIndex,
  readSkill,
  resolvePackageRoot,
} from "~/knowledge";
import {
  FALLBACK_KNOWLEDGE,
  type WizardKnowledge,
  type WizardKnowledgeSource,
} from "~/wizard/knowledge";

function readBundled(root: string): WizardKnowledge {
  const index = readLlmsIndex(root);
  const skill = readSkill(root);
  return {
    documents: [
      { path: llmsPath(root), text: index },
      { path: skill.path, text: skill.raw },
      ...readDocs(root, index).map(({ content, path }) => ({
        path,
        text: content,
      })),
    ],
    origin: "bundled",
  };
}

function loadFrom(root: string): WizardKnowledge {
  try {
    return readBundled(root);
  } catch (error) {
    if (error instanceof MissingKnowledgeError) {
      return FALLBACK_KNOWLEDGE;
    }
    throw error;
  }
}

export function bundledKnowledge(root?: string): WizardKnowledgeSource {
  let loading: Promise<WizardKnowledge> | undefined;
  return {
    load() {
      loading ??= Promise.resolve()
        .then(() => loadFrom(root ?? resolvePackageRoot()))
        .catch((error: unknown) => {
          loading = undefined;
          throw error;
        });
      return loading;
    },
  };
}
