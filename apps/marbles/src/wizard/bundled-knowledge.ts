import {
  listDocs,
  llmsPath,
  MissingKnowledgeError,
  readDoc,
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
  const skill = readSkill(root);
  return {
    documents: [
      { path: llmsPath(root), text: readLlmsIndex(root) },
      { path: skill.path, text: skill.raw },
      ...listDocs(root).map(({ path, topic }) => ({
        path,
        text: readDoc(topic, root).content,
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
        .catch((error) => {
          loading = undefined;
          throw error;
        });
      return loading;
    },
  };
}
