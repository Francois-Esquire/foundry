import { spawn } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { classifyFile } from "@foundry/lib/file-classification";

const OPENERS: Readonly<Record<string, string>> = {
  darwin: "open",
  linux: "xdg-open",
};
const MAX_IMAGE_BYTES = 8_000_000;
const PLAYABLE = new Set(["image", "video", "audio"]);
const WEB = new Set(["http:", "https:"]);

async function mediaFile(
  source: string,
  wanted?: (size: number) => boolean
): Promise<{ readonly bytes?: Uint8Array; readonly path: string } | undefined> {
  if (!isAbsolute(source)) {
    return;
  }
  const path = await realpath(source).catch(() => undefined);
  if (path === undefined || !PLAYABLE.has(classifyFile(path).kind)) {
    return;
  }
  const regular = await stat(path).then(
    (file) => file.isFile(),
    () => false
  );
  const handle = regular
    ? await open(path, "r").catch(() => undefined)
    : undefined;
  if (handle === undefined) {
    return;
  }
  const read = async () => {
    const file = await handle.stat();
    if (!file.isFile()) {
      return;
    }
    if (!wanted?.(file.size)) {
      return { path };
    }
    const { buffer, bytesRead } = await handle.read(
      Buffer.alloc(file.size),
      0,
      file.size,
      0
    );
    return { bytes: buffer.subarray(0, bytesRead), path };
  };
  return await read()
    .catch(() => undefined)
    .finally(() => handle.close());
}

export async function mediaTarget(source: string): Promise<string | undefined> {
  if (isAbsolute(source)) {
    return (await mediaFile(source))?.path;
  }
  if (!URL.canParse(source)) {
    return;
  }
  const url = new URL(source);
  return WEB.has(url.protocol) ? url.href : undefined;
}

export async function openMedia(source: string): Promise<boolean> {
  const target = await mediaTarget(source);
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
  if (classifyFile(source).kind !== "image") {
    return;
  }
  const file = await mediaFile(source, (size) => size <= MAX_IMAGE_BYTES);
  return file?.bytes;
}
