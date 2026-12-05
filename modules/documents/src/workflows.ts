import { editorState, serverSentEvents } from "@foundry/agentic-kit/view";
import { allFiles } from "./files";

interface Execution {
  readonly error: { readonly code: string; readonly message?: string } | null;
  readonly execution: string;
  readonly output: unknown;
  readonly progress: { readonly count?: number; readonly tick?: number } | null;
  readonly status: string;
  readonly workflow: string;
}

interface Listed {
  readonly items: readonly {
    readonly artifactId: string;
    readonly name: string;
  }[];
  readonly next: string | null;
}

const SETTLED = new Set(["complete", "failed", "cancelled", "interrupted"]);
const MAX_SUMMARY_LENGTH = 65_536;
const MAX_READ_ATTEMPTS = 4;
const MAX_RECONNECT_ATTEMPTS = 5;

const element = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const statusView = element<HTMLParagraphElement>("status");
const runView = element<HTMLParagraphElement>("run");
const cancelButton = element<HTMLButtonElement>("cancel");
const filesView = element<HTMLUListElement>("files");
const summaryView = element<HTMLParagraphElement>("summary");

let current: string | undefined;
let startGeneration = 0;

editorState({
  binding: () => new URLSearchParams(location.search).get("binding"),
  dirty: () => false,
});

async function request<T>(
  path: string,
  alias: string,
  input: unknown
): Promise<T> {
  const response = await fetch(path, {
    body: JSON.stringify({ alias, input }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  const answer = (await response.json()) as
    | { code: string; ok: false }
    | { ok: true; output: T };
  if (!answer.ok) {
    throw new Error(answer.code);
  }
  return answer.output;
}

function report(message: string, error?: string): void {
  statusView.textContent = message;
  document.body.dataset.error = error ?? "";
}

function show(run: Execution): void {
  const { progress, status } = run;
  const ticks =
    progress?.tick === undefined
      ? ""
      : ` · tick ${progress.tick} of ${progress.count}`;
  runView.textContent = `${run.workflow}: ${status}${ticks}`;
  cancelButton.disabled = SETTLED.has(status);
  document.body.dataset.status = status;
  document.body.dataset.tick = String(progress?.tick ?? 0);
  const summary = (run.output as { summary?: unknown } | null)?.summary;
  if (status === "complete" && typeof summary === "string") {
    summaryView.textContent = summary;
  }
  if (run.error) {
    report(`The workflow ${status}: ${run.error.message ?? run.error.code}`);
  }
}

async function followOnce(
  execution: string,
  generation: number
): Promise<"done" | "reconnect" | "unwatched"> {
  let heard = false;
  try {
    const response = await fetch(
      `/_module/execution/watch?${new URLSearchParams({ execution })}`,
      { headers: { accept: "text/event-stream" } }
    );
    for await (const frame of serverSentEvents<Execution>(response)) {
      if (generation !== startGeneration || current !== execution) {
        return "done";
      }
      if (frame.kind === "gateway-error") {
        document.body.dataset.status = "unwatched";
        report("This app can no longer follow the workflow", frame.code);
        return "done";
      }
      if (frame.kind !== "gateway-event") {
        continue;
      }
      const run = frame.event;
      heard = true;
      show(run);
      if (SETTLED.has(run.status)) {
        return "done";
      }
    }
  } catch {
    if (generation !== startGeneration || current !== execution) {
      return "done";
    }
    return heard ? "reconnect" : "unwatched";
  }
  if (generation !== startGeneration || current !== execution) {
    return "done";
  }
  return heard ? "reconnect" : "unwatched";
}

async function follow(execution: string, generation: number): Promise<void> {
  let reconnects = 0;
  for (;;) {
    if (generation !== startGeneration || current !== execution) {
      return;
    }
    const outcome = await followOnce(execution, generation);
    if (outcome === "done") {
      return;
    }
    if (outcome === "unwatched" || reconnects >= MAX_RECONNECT_ATTEMPTS) {
      if (generation === startGeneration && current === execution) {
        document.body.dataset.status = "unwatched";
        report("This app can no longer follow the workflow");
      }
      return;
    }
    reconnects += 1;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function start(workflow: string, input: unknown): Promise<void> {
  startGeneration += 1;
  const generation = startGeneration;
  report("Starting…");
  summaryView.textContent = "";
  current = undefined;
  cancelButton.disabled = true;
  document.body.dataset.status = "starting";
  document.body.dataset.tick = "0";
  try {
    const started = await request<{ execution: string; status: string }>(
      "/_module/execution",
      "start",
      { input, request: crypto.randomUUID(), version: 1, workflow }
    );
    if (generation !== startGeneration) {
      return;
    }
    current = started.execution;
    document.body.dataset.execution = started.execution;
    report("Started");
    await follow(started.execution, generation);
  } catch (error) {
    if (generation !== startGeneration) {
      return;
    }
    report(
      `Could not start: ${(error as Error).message}`,
      (error as Error).message
    );
  }
}

async function readText(artifactId: string): Promise<string> {
  for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt += 1) {
    const parts: string[] = [];
    let offset: number | null = 0;
    let expectedDigest: string | undefined;
    let changed = false;
    while (offset !== null) {
      const read: { data: string; digest?: string; next: number | null } =
        await request("/_module/artifacts", "read", { artifactId, offset });
      if (read.digest !== undefined) {
        if (expectedDigest === undefined) {
          expectedDigest = read.digest;
        } else if (read.digest !== expectedDigest) {
          changed = true;
          break;
        }
      }
      parts.push(read.data);
      offset = read.next;
    }
    if (!changed) {
      const bytes = parts.flatMap((part) =>
        Array.from(atob(part), (character) => character.charCodeAt(0))
      );
      return new TextDecoder().decode(Uint8Array.from(bytes));
    }
  }
  throw new Error("concurrent-change");
}

async function list(): Promise<void> {
  try {
    const items = await allFiles((input) =>
      request<Listed>("/_module/artifacts", "files", input)
    );
    filesView.replaceChildren(
      ...items.map(({ artifactId, name }) => {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `Summarize ${name}`;
        button.dataset.artifact = artifactId;
        button.addEventListener("click", () => {
          summaryView.textContent = "";
          readText(artifactId)
            .then((text) => {
              const trimmed = text.trim();
              if (trimmed.length === 0) {
                report("Cannot summarize an empty file", "empty-file");
                return;
              }
              if (trimmed.length > MAX_SUMMARY_LENGTH) {
                report(
                  `File exceeds the ${MAX_SUMMARY_LENGTH}-character summary limit`,
                  "too-large"
                );
                return;
              }
              return start("works.text.summarize", { text });
            })
            .catch((error: Error) =>
              report(`Could not read ${name}: ${error.message}`, error.message)
            );
        });
        item.append(button);
        return item;
      })
    );
    document.body.dataset.files = String(items.length);
    report(`${items.length} Markdown files`);
  } catch (error) {
    filesView.replaceChildren();
    document.body.dataset.files = "";
    report(
      `Could not list files: ${(error as Error).message}`,
      (error as Error).message
    );
  }
}

element("ticker").addEventListener("click", () => {
  start("works.examples.ticker", {
    count: element<HTMLInputElement>("count").valueAsNumber,
    intervalMs: element<HTMLInputElement>("interval").valueAsNumber,
  }).catch(() => undefined);
});
cancelButton.addEventListener("click", () => {
  if (current) {
    request("/_module/execution", "cancel", { execution: current }).catch(
      (error: Error) =>
        report(`Could not cancel: ${error.message}`, error.message)
    );
  }
});
element("list").addEventListener("click", () => {
  list().catch(() => undefined);
});
document.body.dataset.ready = "true";
