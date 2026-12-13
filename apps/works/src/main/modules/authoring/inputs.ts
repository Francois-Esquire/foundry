import type { AuthoringAnswer, AuthoringItem } from "~/shared/authoring";
import type {
  AuthoringApprovalHandler,
  AuthoringQuestionHandler,
} from "./agent";

export type OpenInputItem = Extract<
  AuthoringItem,
  { kind: "question" | "approval" }
>;

interface PendingEntry {
  answer(answer: AuthoringAnswer): void;
}

export interface InputCallbacks {
  open(item: OpenInputItem): Promise<void>;
  update(item: OpenInputItem, status: OpenInputItem["status"]): void;
}

export class PendingInputBroker {
  readonly #pending = new Map<string, PendingEntry>();

  answer(inputId: string, answer: AuthoringAnswer): void {
    const entry = this.#pending.get(inputId);
    if (!entry) {
      throw new Error("The agent is no longer waiting for this answer.");
    }
    entry.answer(answer);
  }

  question(callbacks: InputCallbacks): AuthoringQuestionHandler {
    return (request) =>
      this.#wait(
        request.signal,
        {
          id: request.toolCallId,
          kind: "question",
          questions: request.questions,
          status: "open",
        },
        callbacks
      ).then((answer) => {
        if (answer.kind === "answer") {
          return { answers: answer.answers, outcome: "answered" };
        }
        return {
          outcome: "declined",
          reason:
            answer.kind === "decline" && answer.reason
              ? answer.reason
              : "The user declined to answer.",
        };
      });
  }

  approval(callbacks: InputCallbacks): AuthoringApprovalHandler {
    return async (request) => {
      if (
        request.profile.mode !== "attended" ||
        request.profile.unresolved !== "ask"
      ) {
        return { decision: "defer" };
      }
      await request.publishLive();
      const answer = await this.#wait(
        request.signal,
        {
          id: request.approvalId,
          kind: "approval",
          status: "open",
          summary: request.inputSummary,
          toolName: request.toolName,
        },
        callbacks
      );
      if (answer.kind === "approval" && answer.approved) {
        return { decision: "allow", lifetime: "once" };
      }
      return {
        decision: "deny",
        ...(answer.kind === "approval" ? {} : { reason: "Declined." }),
      };
    };
  }

  async #wait(
    signal: AbortSignal,
    item: OpenInputItem,
    callbacks: InputCallbacks
  ): Promise<AuthoringAnswer> {
    signal.throwIfAborted();
    await callbacks.open(item);
    if (signal.aborted) {
      callbacks.update(item, "cancelled");
      signal.throwIfAborted();
    }
    return await new Promise<AuthoringAnswer>((resolve, reject) => {
      const stop = () => {
        this.#pending.delete(item.id);
        callbacks.update(item, "cancelled");
        reject(signal.reason);
      };
      signal.addEventListener("abort", stop, { once: true });
      this.#pending.set(item.id, {
        answer: (answer) => {
          if ((item.kind === "approval") !== (answer.kind === "approval")) {
            throw new Error("That answer does not fit this request.");
          }
          signal.removeEventListener("abort", stop);
          this.#pending.delete(item.id);
          callbacks.update(
            item,
            answer.kind === "decline" ? "declined" : "answered"
          );
          resolve(answer);
        },
      });
    });
  }
}
