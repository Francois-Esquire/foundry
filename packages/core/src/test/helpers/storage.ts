import { type Storage, StorageConflictError } from "@foundry/core/storage";

export interface StorageFixture {
  failNextDirectoryRead: () => void;
  failNextReplacement: () => void;
  readonly root: string;
  readonly storage: Storage;
}

export interface StorageCheck {
  readonly name: string;
  run(fixture: StorageFixture): Promise<void>;
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function sameBytes(actual: Uint8Array, expected: Uint8Array): boolean {
  return (
    actual.length === expected.length &&
    actual.every((byte, index) => byte === expected[index])
  );
}

async function rejects(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch {
    return;
  }
  throw new Error("Expected storage operation to reject");
}

async function names(storage: Storage, root: string): Promise<string> {
  return (await storage.readDirectory(root))
    .map((entry) => entry.name)
    .sort()
    .join(",");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", copy)
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  );
}

export const coreStorageChecks: readonly StorageCheck[] = [
  {
    name: "creates files and round trips UTF-8 text and detached bytes",
    async run({ storage, root }) {
      const textPath = `${root}/created/text.txt`;
      await storage.writeFile(textPath, "café");
      check(
        sameBytes(
          await storage.readFile(textPath),
          new Uint8Array([99, 97, 102, 195, 169])
        ),
        "Text must be UTF-8 encoded"
      );
      const binaryPath = `${root}/created/binary.dat`;
      const bytes = new Uint8Array([0, 1, 127, 255]);
      await storage.writeFile(binaryPath, bytes);
      bytes[0] = 42;
      const read = await storage.readFile(binaryPath);
      check(
        sameBytes(read, new Uint8Array([0, 1, 127, 255])),
        "Storage must own its written bytes"
      );
      read[0] = 99;
      check(
        sameBytes(
          await storage.readFile(binaryPath),
          new Uint8Array([0, 1, 127, 255])
        ),
        "Reading must not expose mutable storage"
      );
    },
  },
  {
    name: "lists immediate children and classifies files and directories",
    async run({ storage, root }) {
      const entries = await storage.readDirectory(root);
      check(
        entries.find((entry) => entry.name === "kept.txt")?.type === "file",
        "Regular files must be classified"
      );
      check(
        entries.find((entry) => entry.name === "nested")?.type === "directory",
        "Directories must be classified"
      );
      check(
        entries.find((entry) => entry.name === "empty")?.type === "directory",
        "Empty directories must be classified"
      );
      check(
        (await storage.readDirectory(`${root}/empty`)).length === 0,
        "Empty directories must produce an empty list"
      );
    },
  },
  {
    name: "rejects missing paths and invalid file or directory reads",
    async run({ storage, root }) {
      await rejects(() => storage.readFile(`${root}/missing`));
      await rejects(() => storage.lstat(`${root}/missing`));
      await rejects(() => storage.readDirectory(`${root}/missing`));
      await rejects(() => storage.readDirectory(`${root}/kept.txt`));
      await rejects(() => storage.readFile(`${root}/nested`));
    },
  },
  {
    name: "replaces an existing file without leaving staging files",
    async run({ storage, root }) {
      const before = await names(storage, root);
      const bytes = new Uint8Array([0, 128, 255]);
      await storage.replaceFile(`${root}/kept.txt`, bytes);
      check(
        sameBytes(await storage.readFile(`${root}/kept.txt`), bytes),
        "Replacement must preserve exact bytes"
      );
      check(
        (await names(storage, root)) === before,
        "Replacement must leave no staging files"
      );
    },
  },
  {
    name: "refuses replacement of missing files and directories",
    async run({ storage, root }) {
      const before = await storage.readFile(`${root}/kept.txt`);
      const entries = await names(storage, root);
      for (const name of ["missing", "nested"]) {
        await rejects(() =>
          storage.replaceFile(`${root}/${name}`, new Uint8Array([9]))
        );
      }
      check(
        sameBytes(await storage.readFile(`${root}/kept.txt`), before),
        "Refused replacements must leave the original bytes intact"
      );
      check(
        (await names(storage, root)) === entries,
        "Refused replacements must not change directory entries"
      );
    },
  },
  {
    name: "preserves original bytes and removes staging files when replacement fails",
    async run({ storage, root, failNextReplacement }) {
      const before = await storage.readFile(`${root}/kept.txt`);
      const entries = await names(storage, root);
      failNextReplacement();
      await rejects(() =>
        storage.replaceFile(`${root}/kept.txt`, new Uint8Array([9]))
      );
      check(
        sameBytes(await storage.readFile(`${root}/kept.txt`), before),
        "Failed replacement must leave the original bytes intact"
      );
      check(
        (await names(storage, root)) === entries,
        "Failed replacement must leave no staging files"
      );
    },
  },
  {
    name: "rejects directory observation failures instead of returning a partial list",
    async run(fixture) {
      fixture.failNextDirectoryRead();
      await rejects(() =>
        fixture.storage.readDirectory(`${fixture.root}/nested`)
      );
    },
  },
];

export const symlinkStorageChecks: readonly StorageCheck[] = [
  {
    name: "lists immediate children completely without following symbolic links",
    async run({ storage, root }) {
      check(
        (await names(storage, root)) === "empty,kept.txt,link,nested",
        "Directory entries must contain names of immediate children"
      );
      const entries = await storage.readDirectory(root);
      const link = entries.find((entry) => entry.name === "link");
      check(
        link?.type === "symlink",
        "Listing must inspect a symbolic link itself"
      );
    },
  },
  {
    name: "inspects symbolic links and resolves their canonical targets",
    async run({ storage, root }) {
      check(
        storage.realpath !== undefined && storage.readLink !== undefined,
        "Symlink-capable storage must provide realpath and readLink"
      );
      const { readLink, realpath } = storage;
      await rejects(() => realpath.call(storage, `${root}/missing`));
      const link = await storage.lstat(`${root}/link`);
      check(
        link.type === "symlink",
        "lstat must not follow the final symbolic link"
      );
      check(
        (await readLink.call(storage, `${root}/link`)).length > 0,
        "readLink must report the symbolic link target"
      );
      check(
        (await realpath.call(storage, `${root}/link`)) ===
          (await realpath.call(storage, `${root}/kept.txt`)),
        "realpath must resolve symbolic links"
      );
      check(
        sameBytes(
          await storage.readFile(`${root}/link`),
          await storage.readFile(`${root}/kept.txt`)
        ),
        "Reads must resolve symbolic links"
      );
    },
  },
  {
    name: "refuses replacement of symbolic links",
    async run({ storage, root }) {
      const before = await storage.readFile(`${root}/kept.txt`);
      const entries = await names(storage, root);
      await rejects(() =>
        storage.replaceFile(`${root}/link`, new Uint8Array([9]))
      );
      check(
        sameBytes(await storage.readFile(`${root}/kept.txt`), before),
        "Refused symlink replacement must leave the target bytes intact"
      );
      check(
        (await names(storage, root)) === entries,
        "Refused symlink replacement must not change directory entries"
      );
    },
  },
];

export const casStorageChecks: readonly StorageCheck[] = [
  {
    name: "enforces expectedDigest compare-and-swap on replaceFile",
    async run({ storage, root }) {
      const target = `${root}/kept.txt`;
      const before = await storage.readFile(target);
      const beforeDigest = await sha256Hex(before);
      const wrongDigest = "0".repeat(64);
      const mismatchDigest =
        beforeDigest === wrongDigest ? "1".repeat(64) : wrongDigest;
      const next = new Uint8Array([10, 20, 30]);

      let conflict: unknown;
      try {
        await storage.replaceFile(target, next, mismatchDigest);
      } catch (error) {
        conflict = error;
      }
      check(
        conflict instanceof StorageConflictError,
        "Mismatched expectedDigest must reject with StorageConflictError"
      );
      if (conflict.current !== undefined) {
        check(
          sameBytes(conflict.current, before),
          "StorageConflictError.current must match stored bytes when provided"
        );
      }
      if (conflict.currentDigest !== undefined) {
        check(
          conflict.currentDigest === beforeDigest,
          "StorageConflictError.currentDigest must match stored digest when provided"
        );
      }
      check(
        sameBytes(await storage.readFile(target), before),
        "Failed CAS replacement must leave stored bytes intact"
      );

      await storage.replaceFile(target, next, beforeDigest);
      check(
        sameBytes(await storage.readFile(target), next),
        "Matching expectedDigest must replace stored bytes"
      );
    },
  },
];

export const storageChecks: readonly StorageCheck[] = [
  ...coreStorageChecks,
  ...symlinkStorageChecks,
];
