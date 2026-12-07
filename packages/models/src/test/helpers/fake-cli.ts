import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_CLI_FIXTURE = fileURLToPath(
  new URL("../fixtures/fake-cli.ts", import.meta.url)
);

export interface FakeCli {
  readonly bin: string;
  configure(config: Record<string, unknown>): void;
  env(): Record<string, string> | undefined;
  pids(): number[];
  records(): string[];
  remove(): void;
  readonly root: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function fakeCli(
  config: Record<string, unknown>,
  name: "claude" | "codex"
): FakeCli {
  const root = mkdtempSync(join(tmpdir(), `models-${name}-`));
  const bin = join(root, name);
  writeFileSync(
    bin,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(FAKE_CLI_FIXTURE)} ${shellQuote(root)} ${shellQuote(name)} "$@"\n`
  );
  chmodSync(bin, 0o755);
  const configure = (value: Record<string, unknown>) =>
    writeFileSync(join(root, "config.json"), JSON.stringify(value));
  configure(config);
  return {
    bin,
    configure,
    env: () => {
      const file = join(root, "env.json");
      return existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>)
        : undefined;
    },
    pids: () => {
      const file = join(root, "pids");
      return existsSync(file)
        ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number)
        : [];
    },
    records: () => {
      const dir = join(root, "processes");
      return existsSync(dir)
        ? readdirSync(dir).filter((entry) => entry.endsWith(".json"))
        : [];
    },
    remove: () => rmSync(root, { force: true, recursive: true }),
    root,
  };
}

export function fakeCodexCli(config: Record<string, unknown> = {}): FakeCli {
  return fakeCli({ reply: "hello from codex", ...config }, "codex");
}

export function fakeClaudeCli(config: Record<string, unknown> = {}): FakeCli {
  return fakeCli({ reply: "hello from claude", ...config }, "claude");
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
