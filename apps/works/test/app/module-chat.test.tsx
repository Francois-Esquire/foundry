import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModuleChatPanel } from "~/app/modules/module-chat";
import type { ModuleChat } from "~/app/modules/use-module-chat";
import type { AuthoringConversationView } from "~/shared/authoring";

afterEach(cleanup);

function fakeChat(
  conversation: AuthoringConversationView | null,
  overrides: Partial<ModuleChat> = {}
): ModuleChat {
  return {
    accept: vi.fn(),
    answer: vi.fn(),
    cancel: vi.fn(),
    conversation,
    dismiss: vi.fn(),
    error: "",
    proposal: vi.fn(),
    resolveByHand: vi.fn(),
    resolveConflict: vi.fn(),
    send: vi.fn(async () => true),
    sending: false,
    stale: {},
    status: "",
    ...overrides,
  };
}

describe("ModuleChatPanel", () => {
  it("submits prompts, renders streamed turns, and triggers proposal review/accept/dismiss", async () => {
    const onSend = vi.fn(async () => true);
    const onReview = vi.fn();
    const accept = vi.fn();
    const dismiss = vi.fn();
    const chat = fakeChat(
      {
        moduleId: "mod-1",
        turns: [
          {
            createdAt: "2026-01-01T00:00:00.000Z",
            id: "turn-1",
            items: [
              {
                id: "tool-1",
                kind: "tool",
                name: "write_file",
                status: "complete",
              },
              { kind: "text", text: "Updated App.tsx." },
            ],
            prompt: "Change heading",
            proposal: {
              paths: ["packages/app/src/App.tsx"],
              status: "pending",
            },
            route: { model: "scripted/coder", provider: "scripted" },
            status: "complete",
            waiting: false,
          },
        ],
      },
      { accept, dismiss }
    );

    render(
      <ModuleChatPanel
        chat={chat}
        disabled={false}
        onReview={onReview}
        onSend={onSend}
      />
    );

    expect(screen.getByText("Change heading")).toBeDefined();
    expect(screen.getByText("Updated App.tsx.")).toBeDefined();
    expect(screen.getByText("Proposed changes to 1 file")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(onReview).toHaveBeenCalledWith("turn-1");

    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(accept).toHaveBeenCalledWith("turn-1");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledWith("turn-1");

    const input = screen.getByLabelText("Message");
    fireEvent.change(input, { target: { value: "Add a footer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("Add a footer");
  });

  it("renders open approval and question requests and submits answers", () => {
    const answer = vi.fn();
    const chat = fakeChat(
      {
        moduleId: "mod-1",
        turns: [
          {
            createdAt: "2026-01-01T00:00:00.000Z",
            id: "turn-2",
            items: [
              {
                id: "appr-1",
                kind: "approval",
                status: "open",
                summary: "Run bun test",
                toolName: "run_command",
              },
            ],
            prompt: "Run checks",
            route: { model: "scripted/coder", provider: "scripted" },
            status: "running",
            waiting: false,
          },
        ],
      },
      { answer }
    );

    render(
      <ModuleChatPanel
        chat={chat}
        disabled={false}
        onReview={vi.fn()}
        onSend={vi.fn(async () => true)}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(answer).toHaveBeenCalledWith("turn-2", "appr-1", {
      approved: true,
      kind: "approval",
    });
  });
});
