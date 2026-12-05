// @vitest-environment happy-dom
import { createDeferred } from "@foundry/agentic-kit/testing";
import type { AgentRunResult } from "@foundry/agentic-kit/view";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DocumentsApp } from "../editor/app";
import { setupMarkdownGateway } from "./helpers";

const NO_RECONNECT_DELAY = () => Promise.resolve();

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
  document.body.removeAttribute("data-ready");
  document.body.removeAttribute("data-dirty");
});

describe("Documents React UI sweep", () => {
  it("drives CommandBar submit -> RunToast -> AgenticPlane diff -> toggle -> Accept into Draft -> Save + theme + waiting notice", async () => {
    const { doc, fake, saves } = setupMarkdownGateway({
      name: "Roadmap.md",
      text: "# Roadmap\n\nDraft intro.\n\n## Q4\n\nShip beta.",
    });
    fake.queueWatchStream();
    const themeStream = fake.queueThemeStream();

    render(
      <DocumentsApp
        gateway={fake.client}
        initialBinding={doc.binding}
        reconnectDelay={NO_RECONNECT_DELAY}
      />
    );

    await waitFor(() => {
      expect(
        screen.getByText("Roadmap.md"),
        "header shows doc name"
      ).toBeTruthy();
      expect(document.body.dataset.ready, "body dataset ready").toBe("true");
    });

    themeStream.push({ effective: "dark", mode: "dark", revision: 1 });
    await waitFor(() => {
      expect(document.documentElement.dataset.theme, "dark theme applied").toBe(
        "dark"
      );
    });

    const channel = new MessageChannel();
    const hostMessages: unknown[] = [];
    channel.port1.addEventListener(
      "message",
      (event: MessageEvent<unknown>) => {
        hostMessages.push(event.data);
      }
    );
    channel.port1.start();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          binding: doc.binding,
          nonce: "n-1",
          type: "foundry.editor-state/connect",
          version: 1,
          view: "editor",
        },
        ports: [channel.port2],
        source: window.parent,
      })
    );

    channel.port1.postMessage({
      capabilities: ["works.agents.run"],
      type: "foundry.approvals/waiting",
      version: 1,
    });
    await waitFor(() => {
      expect(
        screen.getByText("Waiting for your approval in Works…"),
        "waiting pill shown"
      ).toBeTruthy();
    });
    channel.port1.postMessage({
      capabilities: [],
      type: "foundry.approvals/waiting",
      version: 1,
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Waiting for your approval in Works…")
      ).toBeNull();
    });

    fake.queueAgentRun(() => ({
      execution: "exec-ui-1",
      retried: false,
      status: "running",
    }));
    const agentStream = fake.queueAgentStream("exec-ui-1");

    const promptInput = screen.getByLabelText("Agentic command");
    fireEvent.change(promptInput, {
      target: { value: "Polish intro and Q4 milestone" },
    });
    fireEvent.keyDown(promptInput, { key: "Enter", shiftKey: false });

    await waitFor(() => {
      expect(
        screen.getByText("Stop"),
        "Stop visible while running"
      ).toBeTruthy();
      expect(
        screen.getByText("Open Agentic Plane"),
        "RunToast visible while streaming"
      ).toBeTruthy();
    });

    const script = [
      "Rewriting intro and Q4 milestone.",
      JSON.stringify({
        block: "b2",
        op: "replace",
        text: "Polished intro paragraph.",
      }),
      JSON.stringify({
        block: "b4",
        op: "replace",
        text: "Ship GA release.",
      }),
    ].join("\n");
    agentStream.push({
      delta: "Rewriting intro and Q4 milestone.\n",
      execution: "exec-ui-1",
      kind: "delta",
    });
    agentStream.push({
      execution: "exec-ui-1",
      kind: "status",
      status: "complete",
      text: script,
    });
    agentStream.complete();

    await waitFor(() => {
      expect(screen.getByText("Ready to review"), "toast ready").toBeTruthy();
      expect(
        screen.getByText("2 edits"),
        "toast shows edit count"
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Open Agentic Plane"));
    await waitFor(() => {
      expect(
        screen.getByLabelText("Agentic Plane"),
        "Agentic Plane opened"
      ).toBeTruthy();
      expect(
        screen.queryByText("Open Agentic Plane"),
        "RunToast hidden while plane is open"
      ).toBeNull();
    });

    expect(screen.getByText("Polished intro paragraph.")).toBeTruthy();
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes.length, "2 selectable change cards").toBe(2);
    fireEvent.click(checkboxes[1] as HTMLElement);
    expect(
      screen.getByText("1 of 2 edits"),
      "summary updated to 1 of 2"
    ).toBeTruthy();

    fireEvent.click(screen.getByText("Accept selected (1)"));
    await waitFor(() => {
      expect(screen.queryByLabelText("Agentic Plane")).toBeNull();
      const editor = screen.getByLabelText("Markdown") as HTMLTextAreaElement;
      expect(editor.value, "first edit applied").toContain(
        "Polished intro paragraph."
      );
      expect(editor.value, "unchecked second edit skipped").toContain(
        "Ship beta."
      );
      expect(document.body.dataset.dirty, "dirty before save").toBe("true");
    });

    const newButton = screen.getByRole("button", {
      name: "New",
    }) as HTMLButtonElement;
    expect(newButton.disabled, "New disabled while dirty").toBe(true);
    expect(newButton.title, "New tooltip explains unsaved guard").toContain(
      "Save or discard unsaved changes"
    );

    const saveButton = screen.getByRole("button", { name: "Save" });
    fireEvent.click(saveButton);
    await waitFor(() => {
      expect(saves.length, "fenced save executed").toBe(1);
      expect(document.body.dataset.dirty, "clean after save").toBe("false");
      expect(newButton.disabled, "New re-enabled after save").toBe(false);
    });

    expect(
      hostMessages.every(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { type?: string }).type === "foundry.editor-state/report"
      ),
      "module only posts editor-state reports"
    ).toBe(true);

    channel.port1.close();
  });

  it("survives StrictMode double-invoke with live listeners and cancels active host command runs on unmount", async () => {
    const { doc, fake } = setupMarkdownGateway({
      name: "Strict.md",
      text: "# Strict\n\nBody text.",
    });
    fake.queueWatchStream();
    fake.queueWatchStream();
    fake.queueThemeStream();
    fake.queueThemeStream();

    const { unmount } = render(
      <StrictMode>
        <DocumentsApp
          gateway={fake.client}
          initialBinding={doc.binding}
          reconnectDelay={NO_RECONNECT_DELAY}
        />
      </StrictMode>
    );

    await waitFor(() => {
      expect(
        screen.getByText("Strict.md"),
        "rendered under StrictMode after dispose/remount"
      ).toBeTruthy();
      expect(
        (screen.getByLabelText("Markdown") as HTMLTextAreaElement).value,
        "draft loaded with active subscriber"
      ).toBe("# Strict\n\nBody text.");
    });

    const editor = screen.getByLabelText("Markdown") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "# Strict\n\nEdited text." } });
    expect(editor.value, "session listeners stayed subscribed").toBe(
      "# Strict\n\nEdited text."
    );

    const runGate = createDeferred<AgentRunResult>();
    fake.queueAgentRun(() => runGate.promise);
    const promptInput = screen.getByLabelText("Agentic command");
    fireEvent.change(promptInput, { target: { value: "Rewrite body" } });
    fireEvent.keyDown(promptInput, { key: "Enter", shiftKey: false });

    await waitFor(() => {
      expect(fake.agentRuns.length, "host run started").toBe(1);
    });

    unmount();

    await waitFor(() => {
      expect(
        fake.agentCancels.length,
        "unmount cancelled active host command run"
      ).toBeGreaterThanOrEqual(1);
    });

    runGate.resolve({
      execution: "exec-unmounted",
      retried: false,
      status: "cancelled",
    });
    await Promise.resolve();
  });
});
