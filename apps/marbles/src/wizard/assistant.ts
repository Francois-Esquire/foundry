import type { RunInfo, WorkspaceConnection } from "~/model/connection";
import { excerpt, type WizardKnowledge } from "~/wizard/knowledge";
import { redact } from "~/wizard/redact";

export type WizardAgentConnection = Pick<
  WorkspaceConnection,
  "dispatchAgent" | "getRun"
>;

export interface WizardAssistantOptions {
  readonly knowledge: WizardKnowledge;
  readonly pollMs?: number;
  readonly provider?: string;
  readonly secrets?: readonly string[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const POLL_MS = 1000;
const TIMEOUT_MS = 180_000;
const MAX_TURNS = 4;
const INSTRUCTIONS = [
  "You are the Marbles Wizard, helping an operator configure and troubleshoot Marbles.",
  "Answer from the documentation excerpts and context you are given.",
  "Do not edit files, run commands, or retry runs: the operator approves every change themselves.",
  "Separate what the context shows from what you infer, and keep the answer short.",
].join("\n");

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });
}

function settledAnswer(
  run: RunInfo,
  secrets: readonly string[] | undefined
): string | undefined {
  if (run.status === "completed") {
    return redact(run.text ?? JSON.stringify(run.output ?? ""), secrets);
  }
  if (run.status === "failed" || run.status === "cancelled") {
    throw new Error(
      redact(run.error ?? `The agent run ${run.status}.`, secrets)
    );
  }
  if (run.status === "awaiting_approval") {
    throw new Error(
      "The agent asked for an approval; answer it in the Feed, the Wizard will not approve it for you."
    );
  }
  return undefined;
}

export function connectionAssistant(
  connection: WizardAgentConnection,
  options: WizardAssistantOptions
): (question: string) => Promise<string> {
  const pollMs = options.pollMs ?? POLL_MS;
  const deadline = options.timeoutMs ?? TIMEOUT_MS;
  return async (question) => {
    const docs = excerpt(options.knowledge, question);
    const prompt = redact(
      [
        question,
        ...(docs.length > 0 ? ["", "Marbles documentation:", ...docs] : []),
      ].join("\n"),
      options.secrets
    );
    const started = Date.now();
    const dispatched = await connection.dispatchAgent({
      instructions: INSTRUCTIONS,
      maxTurns: MAX_TURNS,
      prompt,
      ...(options.provider === undefined ? {} : { provider: options.provider }),
      timeoutMs: deadline,
    });
    for (;;) {
      const run = await connection.getRun(dispatched.runId);
      const answer = settledAnswer(run, options.secrets);
      if (answer !== undefined) {
        return answer;
      }
      if (Date.now() - started > deadline) {
        throw new Error("The agent did not answer in time.");
      }
      await sleep(pollMs, options.signal);
    }
  };
}
