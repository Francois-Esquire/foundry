import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  compareStarts,
  lookProcesses,
  type ProcessIdentity,
  nodeStartedAt as startOf,
} from "@foundry/lib/node/process-identity";
import type { Channel } from "~/process/channel";
import {
  GENERATION_METHODS,
  GENERATION_STOP_TIMEOUT_MS,
  type GenerationRole,
  MAX_LINE_BYTES,
} from "~/process/protocol";
import { RUNTIME_FLAGS, runtime } from "~/process/runtime";
import { recordSpawned } from "~/process/spawned";

const STDERR_TAIL = 20;
const TRUNCATED = `[line truncated at ${String(MAX_LINE_BYTES)} bytes]`;

export interface GenerationProcess {
  channel?: Channel;
  readonly child: ChildProcess;
  exit?: { readonly clean: boolean; readonly why: string };
  readonly exited: Promise<void>;
  readonly id: string;
  identity?: ProcessIdentity;
  readonly registered: PromiseWithResolvers<Channel>;
  role: GenerationRole;
  since?: number;
  readonly spawnedAs: ProcessIdentity | undefined;
  readonly started: PromiseWithResolvers<void>;
  readonly tail: string[];
  readonly token: string;
}

export function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  what: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export function lines(onLine: (line: string) => void): (chunk: Buffer) => void {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let size = 0;
  let cut = false;
  const take = (piece: string): void => {
    if (cut || piece === "") {
      return;
    }
    const bytes = Buffer.byteLength(piece);
    if (size + bytes <= MAX_LINE_BYTES) {
      buf += piece;
      size += bytes;
      return;
    }
    const head = new StringDecoder("utf8").write(
      Buffer.from(piece).subarray(0, MAX_LINE_BYTES - size)
    );
    onLine(`${buf}${head} ${TRUNCATED}`);
    buf = "";
    size = 0;
    cut = true;
  };
  return (chunk) => {
    const text = decoder.write(chunk);
    let start = 0;
    for (
      let nl = text.indexOf("\n");
      nl !== -1;
      nl = text.indexOf("\n", start)
    ) {
      take(text.slice(start, nl));
      if (!cut) {
        onLine(buf);
      }
      buf = "";
      size = 0;
      cut = false;
      start = nl + 1;
    }
    take(text.slice(start));
  };
}

export function identityOf(gen: GenerationProcess): ProcessIdentity {
  return {
    pid: gen.identity?.pid ?? gen.spawnedAs?.pid ?? gen.child.pid ?? 0,
    started: gen.identity?.started ?? gen.spawnedAs?.started ?? null,
  };
}

function signalProven(
  gen: GenerationProcess,
  signal: NodeJS.Signals,
  print: (line: string) => void
): boolean {
  if (gen.exit !== undefined) {
    return false;
  }
  const known = gen.spawnedAs?.started === null ? gen.identity : gen.spawnedAs;
  const label = `engine generation ${gen.id}`;
  if (known === undefined || known.started === null) {
    print(
      `[marbles] ${label} is not sent ${signal}: its start was never read, so its pid cannot be proved to be it`
    );
    return false;
  }
  const seen = lookProcesses([known.pid]);
  if (seen === undefined) {
    print(
      `[marbles] ${label} is not sent ${signal}: the system cannot say what runs as pid ${String(known.pid)}`
    );
    return false;
  }
  const running = seen.get(known.pid);
  if (running === undefined) {
    return false;
  }
  if (compareStarts(running.started, known.started) !== "same") {
    print(
      `[marbles] ${label} is not sent ${signal}: pid ${String(known.pid)} is another process now`
    );
    return false;
  }
  try {
    process.kill(running.pgid === known.pid ? -known.pid : known.pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function spawnGenerationProcess(options: {
  readonly cwd: string;
  readonly home: string;
  readonly id: string;
  readonly onExit: (
    gen: GenerationProcess,
    exit: { readonly clean: boolean; readonly why: string }
  ) => void;
  readonly safePrint: (line: string) => void;
  readonly script: string;
  readonly socket: string;
}): GenerationProcess {
  const token = crypto.randomUUID();
  const child = spawn(
    runtime(),
    [
      ...RUNTIME_FLAGS,
      options.script,
      "--socket",
      options.socket,
      "--token",
      token,
    ],
    {
      cwd: options.cwd,
      detached: true,
      env: { ...process.env, FOUNDRY_ROOT: options.home },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  const gen: GenerationProcess = {
    child,
    exited: Promise.resolve(),
    id: options.id,
    registered: Promise.withResolvers<Channel>(),
    role: "candidate",
    spawnedAs:
      child.pid === undefined
        ? undefined
        : { pid: child.pid, started: startOf(child.pid) ?? null },
    started: Promise.withResolvers<void>(),
    tail: [],
    token,
  };
  gen.registered.promise.catch(() => undefined);
  gen.started.promise.catch(() => undefined);
  (gen as { exited: Promise<void> }).exited = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      const clean = code === 0;
      const why =
        gen.tail.length > 0 && !clean
          ? gen.tail.join("\n")
          : `exit ${code === null ? `signal ${String(signal)}` : String(code)}`;
      options.onExit(gen, { clean, why });
      resolve();
    });
    child.on("error", (error) => {
      if (child.pid !== undefined) {
        options.safePrint(`[generation ${options.id}] ${error.message}`);
        return;
      }
      options.onExit(gen, {
        clean: false,
        why: `the generation did not start: ${error.message}`,
      });
      resolve();
    });
  });
  const prefix = `[generation ${options.id}]`;
  child.stderr?.on(
    "data",
    lines((line) => {
      gen.tail.push(line);
      if (gen.tail.length > STDERR_TAIL) {
        gen.tail.shift();
      }
      options.safePrint(`${prefix} ${line}`);
    })
  );
  child.stdout?.on(
    "data",
    lines((line) => options.safePrint(`${prefix} ${line}`))
  );
  recordSpawned(child.pid, true, { recovery: false });
  return gen;
}

export async function stopGenerationProcess(
  gen: GenerationProcess,
  print: (line: string) => void
): Promise<void> {
  if (gen.exit !== undefined) {
    return;
  }
  try {
    if (gen.channel?.open) {
      await withTimeout(
        Promise.race([
          gen.channel.request(GENERATION_METHODS.stop),
          gen.exited,
        ]),
        GENERATION_STOP_TIMEOUT_MS,
        `stopping engine generation ${gen.id}`
      );
    } else if (!signalProven(gen, "SIGTERM", print)) {
      return;
    }
    await withTimeout(
      gen.exited,
      GENERATION_STOP_TIMEOUT_MS,
      `engine generation ${gen.id}'s exit`
    );
  } catch (error) {
    try {
      print(
        `[marbles] ${error instanceof Error ? error.message : String(error)}; killing it`
      );
    } finally {
      if (signalProven(gen, "SIGKILL", print)) {
        await gen.exited;
      }
    }
  }
}
