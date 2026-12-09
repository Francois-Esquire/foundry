import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

// Stop Marbles writers before running this once against their state directory.
const [stateArg, ...extra] = process.argv.slice(2);
if (!stateArg || extra.length > 0) {
  throw new Error("Usage: bun move-run-output.ts <marbles-state-directory>");
}
const state = resolve(stateArg);
if (!lstatSync(state).isDirectory()) {
  throw new Error(`Expected a state directory at ${state}`);
}
const output = join(state, "output");
const existing = lstatSync(output, { throwIfNoEntry: false });
if (existing && !existing.isDirectory()) {
  throw new Error(`Expected a directory at ${output}`);
}

const sources = new Map<string, string>();
const oldDirectories: string[] = [];
const workspaceId = /^[a-f0-9]{12}$/;
const transcript = /^[a-zA-Z0-9_-]+\.jsonl$/;
for (const scope of readdirSync(state, { withFileTypes: true })) {
  if (!(scope.isDirectory() && workspaceId.test(scope.name))) {
    continue;
  }
  const old = join(state, scope.name, "output");
  if (!lstatSync(old, { throwIfNoEntry: false })?.isDirectory()) {
    continue;
  }
  oldDirectories.push(old);
  for (const file of readdirSync(old, { withFileTypes: true })) {
    if (!(file.isFile() && transcript.test(file.name))) {
      continue;
    }
    const source = join(old, file.name);
    const target = join(output, file.name);
    const previous = sources.get(target);
    if (previous !== undefined) {
      throw new Error(`Conflicting transcripts: ${previous} and ${source}`);
    }
    sources.set(target, source);
  }
}

const linked = new Set<string>();
for (const [target, source] of sources) {
  const destination = lstatSync(target, { throwIfNoEntry: false });
  if (destination) {
    const from = lstatSync(source);
    if (from.dev !== destination.dev || from.ino !== destination.ino) {
      throw new Error(
        `Transcript already exists at ${target} (from ${source})`
      );
    }
    linked.add(target);
  }
}
if (sources.size > 0) {
  mkdirSync(output, { recursive: true });
  for (const [target, source] of sources) {
    if (!linked.has(target)) {
      linkSync(source, target);
    }
    unlinkSync(source);
  }
}
for (const old of oldDirectories) {
  if (readdirSync(old).length === 0) {
    rmdirSync(old);
    const scope = dirname(old);
    if (readdirSync(scope).length === 0) {
      rmdirSync(scope);
    }
  }
}
console.log(`Moved ${sources.size} run transcript(s) to ${output}`);
