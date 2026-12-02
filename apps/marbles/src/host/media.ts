import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { classifyFile } from "@foundry/lib/file-classification";

const OPENERS: Readonly<Record<string, string>> = {
  darwin: "open",
  linux: "xdg-open",
};
const MAX_IMAGE_BYTES = 8_000_000;
const PLAYABLE = new Set(["image", "video", "audio"]);
const WEB = new Set(["http:", "https:"]);

export function mediaTarget(source: string): string | undefined {
  if (isAbsolute(source)) {
    return PLAYABLE.has(classifyFile(source).kind) ? source : undefined;
  }
  if (!URL.canParse(source)) {
    return;
  }
  const url = new URL(source);
  return WEB.has(url.protocol) ? url.href : undefined;
}

export function openMedia(source: string): boolean {
  const target = mediaTarget(source);
  const opener = OPENERS[process.platform];
  if (target === undefined || opener === undefined) {
    return false;
  }
  const child = spawn(opener, [target], { detached: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
  return true;
}

export async function readImage(
  source: string
): Promise<Uint8Array | undefined> {
  if (!isAbsolute(source) || classifyFile(source).kind !== "image") {
    return;
  }
  const size = await stat(source).then(
    (file) => file.size,
    () => Number.POSITIVE_INFINITY
  );
  if (size > MAX_IMAGE_BYTES) {
    return;
  }
  return await readFile(source).catch(() => undefined);
}
