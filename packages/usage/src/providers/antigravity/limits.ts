import type { Readable } from "node:stream";

import { type ReportedLimit, window } from "../../limit";
import type { Reading } from "../../snapshot";
import { type Env, within } from "../machine";
import { dateFrom, finite, record, text } from "../payload";

export interface AntigravityEnvBillingDetection {
  readonly billing: "allowance" | "metered";
  readonly reason: string;
}

interface AntigravityProcess {
  kill(signal?: NodeJS.Signals): boolean;
  off?(
    event: "error",
    listener: (error: Error & { code?: string }) => void
  ): unknown;
  off?(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  on(
    event: "error",
    listener: (error: Error & { code?: string }) => void
  ): unknown;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  readonly stderr: Readable | null;
  readonly stdout: Readable | null;
}

export type SpawnAntigravity = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string> }
) => AntigravityProcess;

const FIVE_HOURS = 5;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const KILL_GRACE_MS = 250;
const SIGN_IN_PATTERN = /please sign in/i;
const UNEXPECTED_USAGE_PATTERN = /unexpected argument "usage"/i;

const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const UPDATE_MESSAGE = "Update Antigravity to 1.5.22 or newer to see limits.";

const isNonEmptyEnv = (value: string | undefined): boolean =>
  Boolean(value?.trim());

const isTruthyEnv = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
};

export const detectAntigravityEnvBilling = (
  env: Env,
  authMethod?: string
): AntigravityEnvBillingDetection | undefined => {
  if (authMethod === "gemini-api-key" || authMethod === "agent-platform") {
    return {
      billing: "metered",
      reason:
        "This Antigravity instance uses API-key or Agent Platform billing, which has no plan limits.",
    };
  }
  if (authMethod === "oauth-personal" || authMethod === "oauth-business") {
    return undefined;
  }
  if (
    isTruthyEnv(env.GOOGLE_GENAI_USE_VERTEXAI) ||
    isNonEmptyEnv(env.GOOGLE_APPLICATION_CREDENTIALS)
  ) {
    return {
      billing: "metered",
      reason:
        "This Antigravity instance uses Google Cloud or Vertex AI billing, which has no plan limits.",
    };
  }
  if (isNonEmptyEnv(env.GEMINI_API_KEY) || isNonEmptyEnv(env.GOOGLE_API_KEY)) {
    return {
      billing: "metered",
      reason:
        "This Antigravity instance uses an API key, which has no plan limits.",
    };
  }
  return undefined;
};

const parseResetDate = (value: unknown): Date | undefined => {
  const parsed = dateFrom(value);
  return parsed !== undefined && parsed.getTime() > 0 ? parsed : undefined;
};

const decodeBucketLimit = (
  rawBucket: unknown,
  groupName: string | undefined
): ReportedLimit | undefined => {
  const bucket = record(rawBucket);
  if (!finite(bucket.remaining_fraction)) {
    return undefined;
  }
  const span = text(bucket.window);
  const usedPercent = (1 - bucket.remaining_fraction) * 100;
  const model = groupName ?? text(bucket.name);
  const resetsAt = parseResetDate(bucket.reset_time);
  const fields = {
    ...(model === undefined ? {} : { model }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    usedPercent,
  };
  if (span === "5h") {
    return window.hourly({ ...fields, hours: FIVE_HOURS });
  }
  if (span === "weekly") {
    return window.weekly(fields);
  }
  return undefined;
};

export const decodeAntigravityUsageOutput = (stdout: string): Reading => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch (error) {
    throw new Error("Antigravity returned invalid JSON usage output.", {
      cause: error,
    });
  }
  const root = record(parsed);
  const command = record(root.command);
  const data = record(command.data);
  if (
    root.status !== "SUCCESS" ||
    command.name !== "usage" ||
    !Array.isArray(data.groups)
  ) {
    throw new Error("Antigravity returned an unexpected usage payload.");
  }

  const limits: ReportedLimit[] = [];
  for (const rawGroup of data.groups) {
    const group = record(rawGroup);
    const groupName = text(group.name);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const rawBucket of buckets) {
      const limit = decodeBucketLimit(rawBucket, groupName);
      if (limit !== undefined) {
        limits.push(limit);
      }
    }
  }

  if (limits.length === 0) {
    throw new Error("Antigravity did not return usable quota information.");
  }
  return {
    billing: "allowance",
    limits,
  };
};

const collectStream = (
  stream: Readable | null,
  maxBytes: number
): Promise<string> =>
  new Promise((resolve) => {
    if (stream === null) {
      resolve("");
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      resolve(Buffer.concat(chunks, bytes).toString("utf8"));
    };
    stream.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const remaining = maxBytes - bytes;
      if (remaining > 0) {
        const slice =
          buffer.byteLength <= remaining
            ? buffer
            : buffer.subarray(0, remaining);
        chunks.push(slice);
        bytes += slice.byteLength;
      }
    });
    stream.on("error", finish);
    stream.on("end", finish);
    stream.on("close", finish);
  });

const safeKill = (
  child: AntigravityProcess,
  signal: NodeJS.Signals
): boolean => {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
};

const terminateChild = async (
  child: AntigravityProcess,
  hasExited: () => boolean
): Promise<void> => {
  if (hasExited()) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off?.("exit", finish);
      child.off?.("error", finish);
      resolve();
    };
    const timer = setTimeout(() => {
      if (!hasExited()) {
        safeKill(child, "SIGKILL");
      }
      finish();
    }, KILL_GRACE_MS);
    timer.unref?.();
    child.on("exit", finish);
    child.on("error", finish);
    safeKill(child, "SIGTERM");
    if (hasExited()) {
      finish();
    }
  });
};

export const readAntigravityLimits = async (options: {
  readonly binPath?: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly spawn: SpawnAntigravity;
  readonly timeoutMs: number;
}): Promise<Reading> => {
  options.signal?.throwIfAborted();
  const child = options.spawn(options.binPath ?? "agy", ["usage", "--json"], {
    cwd: options.cwd,
    env: options.env,
  });
  let exited = false;
  const stdoutPromise = collectStream(child.stdout, MAX_STDOUT_BYTES);
  const stderrPromise = collectStream(child.stderr, MAX_STDERR_BYTES);
  const exitPromise = new Promise<number>((resolve, reject) => {
    child.on("error", (error) => {
      exited = true;
      reject(
        error.code === "ENOENT"
          ? new Error("Antigravity is not installed: no `agy` on PATH.")
          : error
      );
    });
    child.on("exit", (code) => {
      exited = true;
      resolve(code ?? 1);
    });
  });

  const run = async (): Promise<Reading> => {
    const [exitCode, stdout, stderr] = await Promise.all([
      exitPromise,
      stdoutPromise,
      stderrPromise,
    ]);
    if (exitCode === 0) {
      return decodeAntigravityUsageOutput(stdout);
    }
    if (SIGN_IN_PATTERN.test(stderr)) {
      return { limits: [], unsupported: SIGN_IN_MESSAGE };
    }
    if (UNEXPECTED_USAGE_PATTERN.test(stderr)) {
      return { limits: [], unsupported: UPDATE_MESSAGE };
    }
    throw new Error(
      `Antigravity usage command failed with exit code ${String(exitCode)}.`
    );
  };

  try {
    return await within(
      run(),
      options.timeoutMs,
      `Antigravity did not report usage within ${options.timeoutMs} ms.`,
      options.signal
    );
  } finally {
    child.stdout?.destroy();
    child.stderr?.destroy();
    await terminateChild(child, () => exited);
  }
};
