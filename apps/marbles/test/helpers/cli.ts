import { resolve } from "node:path";
import type { CliIo } from "~/cli/context";

export function cliArgs(...args: readonly string[]): string[] {
  return [resolve(import.meta.dirname, "../../src/cli.ts"), ...args];
}

export interface CapturedIo {
  readonly io: CliIo;
  readonly stderr: () => string;
  readonly stdout: () => string;
}

export function captureIo(): CapturedIo {
  let out = "";
  let err = "";
  return {
    io: {
      diagnose(line) {
        err += `${line}\n`;
      },
      print(line) {
        out += `${line}\n`;
      },
      stderr(text) {
        err += text;
      },
      stdout(text) {
        out += typeof text === "string" ? text : new TextDecoder().decode(text);
      },
    },
    stderr: () => err,
    stdout: () => out,
  };
}
