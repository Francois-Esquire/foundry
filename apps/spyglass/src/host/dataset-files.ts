import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isMissingPath } from "@foundry/lib/node/atomic-file";
import type {
  DatasetReader,
  DatasetTransport,
} from "../web/data/dataset-reader";
import {
  DatasetNotFoundError,
  datasetReader,
} from "../web/data/dataset-reader";
import type { DatasetManifest } from "../web/data/wire-types";
import { recoverDirectory } from "./directory-publication";
import type { WorkspaceState } from "./state";
import { workspaceState } from "./state";

export function fileTransport(output: string): DatasetTransport {
  return async (path) => {
    let text: string;
    try {
      text = await readFile(join(output, path), "utf8");
    } catch (error) {
      if (isMissingPath(error)) {
        return;
      }
      throw error;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new Error(
        `Could not parse ${path} in ${output}. Run spyglass scan again.`,
        { cause: error }
      );
    }
  };
}

export async function savedDataset(
  root: string,
  state?: string
): Promise<{
  manifest: DatasetManifest;
  reader: DatasetReader;
  workspace: WorkspaceState;
}> {
  const workspace = await workspaceState(root, state);
  recoverDirectory(workspace.output);
  const reader = datasetReader(fileTransport(workspace.output));
  try {
    const manifest = await reader.manifest();
    return { manifest, reader, workspace };
  } catch (error) {
    if (error instanceof DatasetNotFoundError) {
      throw new DatasetNotFoundError(
        `No dataset found for ${workspace.root}. Run spyglass scan to save one.`,
        { cause: error }
      );
    }
    throw error;
  }
}
