import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorksApi } from "~/app/api/client";
import {
  guardsEditorFrame,
  useEditorFrameState,
} from "~/app/modules/editor-frame-state";
import {
  createEditorStateConnect,
  type EditorStateConnect,
  isEditorStateReady,
  parseEditorStateReport,
} from "~/app/modules/editor-state";
import { ModuleBuilds } from "~/main/modules/builds/controller";
import { ModuleSessions } from "~/main/modules/runtime/controller";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
import { publishStrict, successfulBuildRuntime } from "../helpers/module-build";
import { createModuleLibrary } from "../helpers/module-library";
import { renderApp } from "../helpers/render-app";
import { unrecordedSaves } from "../helpers/source-saves";

const active = vi.hoisted(() => ({ api: undefined as WorksApi | undefined }));
vi.mock("~/app/api/client", () => ({ worksApi: () => active.api }));

afterEach(cleanup);

const ORIGIN = "module-app://view-token";
const MOUNT = { binding: "binding-1", origin: ORIGIN, view: "editor" };
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIRTY_RUNTIME_CHANGED_PATTERN = /copy any unsaved work/i;
const CLEAN_RUNTIME_RESTARTED_PATTERN =
  /runtime restarted\. reload to reconnect/i;
const RESTARTING_STATUS_PATTERN = /restarting your module/i;

function postedConnections(postMessage: { mock: { calls: unknown[][] } }) {
  return postMessage.mock.calls.map(([message, origin, transfer]) => ({
    message: message as EditorStateConnect,
    origin: origin as string,
    port: (transfer as MessagePort[])[0] as MessagePort,
  }));
}

function createFakeFrame() {
  const contentWindow = { postMessage: vi.fn() };
  const frame = new EventTarget() as EventTarget & {
    contentWindow: typeof contentWindow;
  };
  frame.contentWindow = contentWindow;
  return {
    connections: () => postedConnections(contentWindow.postMessage),
    element: frame as unknown as HTMLIFrameElement,
    load: () => frame.dispatchEvent(new Event("load")),
    window: contentWindow,
  };
}

function connectRenderedFrame(iframe: HTMLIFrameElement) {
  const postMessage = vi.fn();
  Object.defineProperty(iframe, "contentWindow", {
    configurable: true,
    value: { postMessage },
  });
  fireEvent.load(iframe);
  const last = postedConnections(postMessage).at(-1);
  if (!last) {
    throw new Error("expected connect message from ModuleAppPage");
  }
  return last;
}

function isUnloadPrevented(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function flushMessagePorts(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(undefined);
  });
}

describe("editor state protocol", () => {
  it("accepts literal Sheets and Documents wire payloads and rejects malformed messages", () => {
    const nonce = crypto.randomUUID();
    const connect = createEditorStateConnect({
      binding: "binding-1",
      nonce,
      view: "editor",
    });

    expect(Object.keys(connect).sort(), "exact 5-key connect shape").toEqual([
      "binding",
      "nonce",
      "type",
      "version",
      "view",
    ]);
    expect(connect.nonce, "UUID nonce").toMatch(UUID_PATTERN);
    expect(
      isEditorStateReady({ type: "foundry.editor-state/ready", version: 1 }),
      "ready message"
    ).toBe(true);
    expect(
      isEditorStateReady({ type: "foundry.editor-state/ready", version: 2 }),
      "wrong ready version"
    ).toBe(false);
    expect(
      isEditorStateReady({ type: "other/ready", version: 1 }),
      "wrong ready type"
    ).toBe(false);

    expect(
      parseEditorStateReport({
        binding: "binding-1",
        dirty: false,
        nonce: "11111111-1111-4111-8111-111111111111",
        type: "foundry.editor-state/report",
        version: 1,
        view: "editor",
      }),
      "literal Sheets/Documents clean report"
    ).toEqual({ dirty: false });

    expect(
      parseEditorStateReport({
        binding: "binding-1",
        dirty: true,
        nonce: "11111111-1111-4111-8111-111111111111",
        type: "foundry.editor-state/report",
        version: 1,
        view: "editor",
      }),
      "literal Sheets/Documents dirty report"
    ).toEqual({ dirty: true });

    expect(
      parseEditorStateReport({
        binding: null,
        dirty: true,
        nonce: "22222222-2222-4222-8222-222222222222",
        type: "foundry.editor-state/report",
        version: 1,
        view: "home",
      }),
      "literal unbound dirty report"
    ).toEqual({ dirty: true });

    for (const invalid of [
      { type: "foundry.editor-state/report", version: 1 },
      { dirty: "yes", type: "foundry.editor-state/report", version: 1 },
      { dirty: false, type: "foundry.editor-state/report", version: 2 },
      { dirty: false, type: "other/report", version: 1 },
      null,
    ]) {
      expect(parseEditorStateReport(invalid)).toBeNull();
    }
  });
});

describe("editor frame state lifecycle", () => {
  it("tracks a bound editor through mount, reports, reload, and unmount cleanup", async () => {
    const frame = createFakeFrame();
    const { result, rerender, unmount } = renderHook(
      ({ element }) => useEditorFrameState(element, MOUNT),
      { initialProps: { element: null as HTMLIFrameElement | null } }
    );

    expect(result.current, "before iframe mounts").toBe("none");
    expect(guardsEditorFrame(result.current)).toBe(false);

    rerender({ element: frame.element });
    expect(result.current, "bound iframe starts unknown").toBe("unknown");
    expect(guardsEditorFrame(result.current)).toBe(true);

    act(() => frame.load());
    const [first] = frame.connections();
    if (!first) {
      throw new Error("expected connect message on load");
    }
    expect(first.origin).toBe(ORIGIN);
    expect(first.message).toEqual({
      binding: "binding-1",
      nonce: expect.stringMatching(UUID_PATTERN),
      type: "foundry.editor-state/connect",
      version: 1,
      view: "editor",
    });

    first.port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: first.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(result.current, "reported clean").toBe("clean"));
    expect(guardsEditorFrame(result.current)).toBe(false);

    first.port.postMessage({
      binding: "binding-1",
      dirty: true,
      nonce: first.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(result.current, "reported dirty").toBe("dirty"));
    expect(guardsEditorFrame(result.current)).toBe(true);

    // Malformed reports on the active port are ignored.
    first.port.postMessage({
      dirty: false,
      type: "foundry.editor-state/report",
      version: 2,
    });
    first.port.postMessage({
      dirty: "false",
      type: "foundry.editor-state/report",
      version: 1,
    });
    await flushMessagePorts();
    expect(result.current, "malformed reports ignored").toBe("dirty");

    first.port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: first.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() =>
      expect(result.current, "recovered to clean").toBe("clean")
    );

    act(() => frame.load());
    expect(result.current, "reloaded clean frame returns to unknown").toBe(
      "unknown"
    );
    const second = frame.connections().at(-1);
    if (!second) {
      throw new Error("expected reconnect on reload");
    }
    expect(second.message.nonce).not.toBe(first.message.nonce);

    first.port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: first.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await flushMessagePorts();
    expect(result.current, "stale closed port ignored").toBe("unknown");

    second.port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: second.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(result.current).toBe("clean"));

    unmount();
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "foundry.editor-state/ready", version: 1 },
        origin: ORIGIN,
        source: frame.window as never,
      })
    );
    expect(frame.connections(), "no reconnect after unmount").toHaveLength(2);
  });

  it("leaves silent unbound frames unguarded while tracking unbound editors that speak the protocol", async () => {
    const frame = createFakeFrame();
    const { result } = renderHook(() =>
      useEditorFrameState(frame.element, { ...MOUNT, binding: null })
    );

    expect(result.current, "unbound frame starts unguarded").toBe("none");
    act(() => frame.load());
    expect(result.current, "silent load stays unguarded").toBe("none");

    const postReady = (init: MessageEventInit) =>
      window.dispatchEvent(new MessageEvent("message", init));
    const ready = { type: "foundry.editor-state/ready", version: 1 };

    postReady({
      data: ready,
      origin: "module-app://other",
      source: frame.window as never,
    });
    postReady({ data: ready, origin: ORIGIN, source: {} as never });
    postReady({
      data: { ...ready, version: 2 },
      origin: ORIGIN,
      source: frame.window as never,
    });
    expect(result.current, "unverified ready ignored").toBe("none");

    act(() => {
      postReady({
        data: ready,
        origin: ORIGIN,
        source: frame.window as never,
      });
    });
    expect(result.current, "verified ready guards until first report").toBe(
      "unknown"
    );

    const activeConnection = frame.connections().at(-1);
    if (!activeConnection) {
      throw new Error("expected connect on ready");
    }
    expect(activeConnection.message.binding).toBeNull();

    activeConnection.port.postMessage({
      binding: null,
      dirty: false,
      nonce: activeConnection.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(result.current).toBe("clean"));

    activeConnection.port.postMessage({
      binding: null,
      dirty: true,
      nonce: activeConnection.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(result.current).toBe("dirty"));

    act(() => frame.load());
    const reconnected = frame.connections().at(-1);
    if (!reconnected) {
      throw new Error("expected reconnect on reload");
    }
    activeConnection.port.postMessage({
      binding: null,
      dirty: false,
      nonce: activeConnection.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await flushMessagePorts();
    expect(
      result.current,
      "dirty unbound editor ignores closed port after reload"
    ).toBe("dirty");

    reconnected.port.postMessage({
      binding: "created-binding",
      dirty: false,
      nonce: reconnected.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() =>
      expect(
        result.current,
        "report over active port accepted even if editor acquired a binding"
      ).toBe("clean")
    );
  });

  it("resets cleanly when the iframe element or mount changes", async () => {
    const firstFrame = createFakeFrame();
    const secondFrame = createFakeFrame();
    const { result, rerender } = renderHook(
      (props: {
        binding: string | null;
        element: HTMLIFrameElement | null;
        origin: string;
        view: string;
      }) =>
        useEditorFrameState(props.element, {
          binding: props.binding,
          origin: props.origin,
          view: props.view,
        }),
      {
        initialProps: {
          binding: "binding-1" as string | null,
          element: firstFrame.element as HTMLIFrameElement | null,
          origin: ORIGIN,
          view: "editor",
        },
      }
    );

    act(() => firstFrame.load());
    const [first] = firstFrame.connections();
    if (!first) {
      throw new Error("expected connect");
    }
    first.port.postMessage({
      binding: "binding-1",
      dirty: true,
      nonce: first.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(result.current).toBe("dirty"));

    rerender({
      binding: "binding-1",
      element: secondFrame.element,
      origin: ORIGIN,
      view: "home",
    });
    expect(result.current, "fresh iframe resets dirty state").toBe("unknown");

    first.port.postMessage({
      binding: "binding-1",
      dirty: true,
      nonce: first.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await flushMessagePorts();
    expect(result.current, "closed port ignored after iframe swap").toBe(
      "unknown"
    );

    rerender({
      binding: null,
      element: secondFrame.element,
      origin: "module-app://restarted",
      view: "home",
    });
    expect(result.current, "unbound origin switch resets to none").toBe("none");

    rerender({
      binding: "binding-2",
      element: secondFrame.element,
      origin: "",
      view: "editor",
    });
    expect(result.current, "empty origin resets to none").toBe("none");
  });
});

describe("module editor navigation and unload guards", () => {
  async function openEditorApp(options?: {
    pathSuffix?: string;
    startRuntime?: (
      startCount: number
    ) => Promise<{ close(): Promise<void>; origin: string }>;
    views?: Record<string, { path: string; title: string }>;
  }) {
    const pathSuffix = options?.pathSuffix ?? "?binding=binding-1&view=editor";
    const views = options?.views ?? {
      editor: { path: "/editor", title: "Docs editor" },
      home: { path: "/", title: "Docs" },
    };
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const created = await library.create("Docs");
    const version = await publishStrict(library, created.id, "0.1.0", {
      capabilities: [],
      views,
    });

    let startCount = 0;
    const sessions = new ModuleSessions({
      execution: inlineExecution,
      library,
      runtime: {
        revoked: () => undefined,
        shutdown: () => Promise.resolve(),
        start: async () => {
          startCount += 1;
          if (options?.startRuntime) {
            return options.startRuntime(startCount);
          }
          return {
            close: () => Promise.resolve(),
            origin: `http://127.0.0.1:${31_000 + startCount}`,
          };
        },
      },
    });
    const builds = new ModuleBuilds({
      execution: inlineExecution,
      library,
      runtime: successfulBuildRuntime,
    });
    active.api = fakeApi(await openFakeVault(), library, { builds, sessions });

    const locations: string[] = [];
    const rendered = renderApp(
      `/m/${encodeURIComponent(created.id)}${pathSuffix}${pathSuffix ? "&" : "?"}release=${encodeURIComponent(version.contentId)}`,
      { onLocation: (location) => locations.push(location) }
    );
    const initialTitle =
      Object.values(views).find((v) => v.title === "Docs editor")?.title ??
      Object.values(views)[0]?.title ??
      "Docs";
    const iframe = (await screen.findByTitle(
      initialTitle
    )) as HTMLIFrameElement;

    const clickHome = () =>
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "Main" })).getByRole(
          "link",
          { name: "Home" }
        )
      );

    return {
      clickHome,
      iframe,
      locations,
      moduleId: created.id,
      releaseId: version.contentId,
      rendered,
      sessions,
    };
  }

  it("guards a bound editor across navigation, view switching, and unload, and clears a blocked dialog once clean", async () => {
    const editor = await openEditorApp();
    expect(new URL(editor.iframe.src).searchParams.get("binding")).toBe(
      "binding-1"
    );
    expect(isUnloadPrevented(), "guarded before first report").toBe(true);

    editor.clickHome();
    const initialDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    expect(initialDialog.textContent).toContain("may have unsaved changes");
    fireEvent.click(
      within(initialDialog).getByRole("button", { name: "Stay" })
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTitle("Docs editor")).toBe(editor.iframe);

    const { message, port } = connectRenderedFrame(editor.iframe);
    expect(message.binding).toBe("binding-1");
    expect(message.view).toBe("editor");

    port.postMessage({
      binding: "binding-1",
      dirty: true,
      nonce: message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });

    const oldSrc = editor.iframe.src;
    fireEvent.change(screen.getByRole("combobox", { name: "View" }), {
      target: { value: "home" },
    });
    const viewDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    await waitFor(() =>
      expect(viewDialog.textContent).toContain("has unsaved changes")
    );
    expect(viewDialog.textContent).toContain("Switching views");
    fireEvent.click(within(viewDialog).getByRole("button", { name: "Stay" }));
    expect(screen.getByTitle("Docs editor")).toBe(editor.iframe);
    expect(editor.iframe.src).toBe(oldSrc);

    // Block navigation while dirty, then report clean in the background.
    editor.clickHome();
    await screen.findByRole("dialog", { name: "Unsaved changes" });

    port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(isUnloadPrevented(), "unguarded once clean").toBe(false);
    });

    editor.clickHome();
    await waitFor(() => expect(editor.locations.at(-1)).toBe("/"));
    expect(screen.queryByTitle("Docs editor")).toBeNull();
    await editor.sessions.shutdown();
  });

  it("switches views and navigates across bindings only after explicit confirmation", async () => {
    const editor = await openEditorApp();
    const oldSrc = editor.iframe.src;
    const oldToken = new URL(oldSrc).host;
    const { message, port } = connectRenderedFrame(editor.iframe);
    port.postMessage({
      binding: "binding-1",
      dirty: true,
      nonce: message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });

    fireEvent.change(screen.getByRole("combobox", { name: "View" }), {
      target: { value: "home" },
    });
    const viewDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    await waitFor(() =>
      expect(viewDialog.textContent).toContain("has unsaved changes")
    );
    fireEvent.click(
      within(viewDialog).getByRole("button", { name: "Leave anyway" })
    );
    const homeFrame = (await screen.findByTitle("Docs")) as HTMLIFrameElement;
    expect(homeFrame).not.toBe(editor.iframe);
    expect(homeFrame.src).not.toBe(oldSrc);

    const nextBindingRoute = `/m/${encodeURIComponent(editor.moduleId)}?binding=binding-2&view=editor&release=${encodeURIComponent(editor.releaseId)}`;
    await act(async () => {
      await editor.rendered.router.navigate(nextBindingRoute);
    });
    const navDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    fireEvent.click(within(navDialog).getByRole("button", { name: "Stay" }));
    expect(editor.locations.at(-1)).not.toBe(nextBindingRoute);

    await act(async () => {
      await editor.rendered.router.navigate(nextBindingRoute);
    });
    const confirmNavDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    fireEvent.click(
      within(confirmNavDialog).getByRole("button", { name: "Leave anyway" })
    );

    await waitFor(() => expect(editor.locations.at(-1)).toBe(nextBindingRoute));
    const replacement = (await screen.findByTitle(
      "Docs editor"
    )) as HTMLIFrameElement;
    expect(replacement).not.toBe(homeFrame);
    await waitFor(() => {
      expect(new URL(replacement.src).host).not.toBe(oldToken);
      expect(new URL(replacement.src).searchParams.get("binding")).toBe(
        "binding-2"
      );
      expect(editor.sessions.endpoint(oldToken)).toBeUndefined();
    });
    await editor.sessions.shutdown();
  });

  it("remounts the iframe and re-establishes reporting when switching between views that share a path", async () => {
    const editor = await openEditorApp({
      views: {
        editor: { path: "/app", title: "Docs editor" },
        preview: { path: "/app", title: "Docs preview" },
      },
    });
    const firstFrame = editor.iframe;
    const firstSrc = firstFrame.src;
    const firstConnection = connectRenderedFrame(firstFrame);
    firstConnection.port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: firstConnection.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(isUnloadPrevented()).toBe(false));

    fireEvent.change(screen.getByRole("combobox", { name: "View" }), {
      target: { value: "preview" },
    });

    const previewFrame = (await screen.findByTitle(
      "Docs preview"
    )) as HTMLIFrameElement;
    expect(
      previewFrame,
      "distinct iframe mounted for shared-path view"
    ).not.toBe(firstFrame);
    expect(previewFrame.src, "same URL path").toBe(firstSrc);

    const previewConnection = connectRenderedFrame(previewFrame);
    expect(previewConnection.message.view).toBe("preview");
    previewConnection.port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: previewConnection.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "preview",
    });
    await waitFor(() => expect(isUnloadPrevented()).toBe(false));

    previewConnection.port.postMessage({
      binding: "binding-1",
      dirty: true,
      nonce: previewConnection.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "preview",
    });
    await waitFor(() => expect(isUnloadPrevented()).toBe(true));

    await editor.sessions.shutdown();
  });

  it("preserves a dirty or bound editor across runtime restart and reconnects with accurate copy", async () => {
    const editor = await openEditorApp();
    const { message, port } = connectRenderedFrame(editor.iframe);
    port.postMessage({
      binding: "binding-1",
      dirty: true,
      nonce: message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(isUnloadPrevented()).toBe(true));

    const firstSrc = editor.iframe.src;
    const firstToken = new URL(firstSrc).hostname;

    await act(async () => {
      await editor.sessions.restart(editor.moduleId);
    });

    await screen.findByText(DIRTY_RUNTIME_CHANGED_PATTERN);
    expect(screen.getByTitle("Docs editor"), "iframe preserved").toBe(
      editor.iframe
    );
    expect(editor.iframe.src, "origin preserved while dirty").toBe(firstSrc);
    expect(editor.sessions.endpoint(firstToken)).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Reload editor" }));
    const reloadDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    expect(reloadDialog.textContent).toContain("Reloading connects");
    fireEvent.click(within(reloadDialog).getByRole("button", { name: "Stay" }));
    expect(editor.iframe.src, "stays on preserved session").toBe(firstSrc);

    fireEvent.click(screen.getByRole("button", { name: "Reload editor" }));
    const confirmReload = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    fireEvent.click(
      within(confirmReload).getByRole("button", { name: "Reload anyway" })
    );

    let reloadedFrame: HTMLIFrameElement | undefined;
    await waitFor(() => {
      reloadedFrame = screen.getByTitle("Docs editor") as HTMLIFrameElement;
      expect(reloadedFrame).not.toBe(editor.iframe);
      expect(reloadedFrame.src).not.toBe(firstSrc);
      expect(screen.queryByText(DIRTY_RUNTIME_CHANGED_PATTERN)).toBeNull();
    });

    const secondFrame = reloadedFrame as HTMLIFrameElement;
    const secondSrc = secondFrame.src;
    const secondConnection = connectRenderedFrame(secondFrame);
    secondConnection.port.postMessage({
      binding: "binding-1",
      dirty: false,
      nonce: secondConnection.message.nonce,
      type: "foundry.editor-state/report",
      version: 1,
      view: "editor",
    });
    await waitFor(() => expect(isUnloadPrevented()).toBe(false));

    await act(async () => {
      await editor.sessions.restart(editor.moduleId);
    });

    await screen.findByText(CLEAN_RUNTIME_RESTARTED_PATTERN);
    expect(
      screen.queryByText(DIRTY_RUNTIME_CHANGED_PATTERN),
      "clean bound banner does not warn to copy unsaved work"
    ).toBeNull();
    expect(
      screen.getByTitle("Docs editor"),
      "clean bound editor still awaits explicit reload"
    ).toBe(secondFrame);
    expect(secondFrame.src).toBe(secondSrc);

    fireEvent.click(screen.getByRole("button", { name: "Reload editor" }));
    expect(
      screen.queryByRole("dialog"),
      "clean reload needs no confirmation"
    ).toBeNull();
    await waitFor(() => {
      const thirdFrame = screen.getByTitle("Docs editor") as HTMLIFrameElement;
      expect(thirdFrame).not.toBe(secondFrame);
      expect(thirdFrame.src).not.toBe(secondSrc);
      expect(screen.queryByText(CLEAN_RUNTIME_RESTARTED_PATTERN)).toBeNull();
    });

    await editor.sessions.shutdown();
  });

  it("shows restarting and failed states directly for an unbound clean app instead of pinning a dead iframe", async () => {
    const secondStart = Promise.withResolvers<{
      close(): Promise<void>;
      origin: string;
    }>();
    const editor = await openEditorApp({
      pathSuffix: "",
      startRuntime: async (startCount) => {
        if (startCount === 2) {
          return secondStart.promise;
        }
        return {
          close: () => Promise.resolve(),
          origin: `http://127.0.0.1:${32_000 + startCount}`,
        };
      },
    });
    const firstSrc = editor.iframe.src;

    const restartPromise = editor.sessions.restart(editor.moduleId);

    await screen.findByText(RESTARTING_STATUS_PATTERN);
    expect(
      screen.queryByTitle("Docs editor"),
      "dead iframe unmounted during unbound restart"
    ).toBeNull();

    secondStart.reject(new Error("start exploded"));
    await act(async () => {
      await restartPromise;
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("start exploded");
    expect(
      screen.queryByTitle("Docs editor"),
      "dead iframe not hiding restart failure"
    ).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      const recovered = screen.getByTitle("Docs editor") as HTMLIFrameElement;
      expect(recovered.src).not.toBe(firstSrc);
    });
    expect(screen.queryByRole("alert")).toBeNull();

    await editor.sessions.shutdown();
  });

  it("leaves a bound route unguarded when the module runtime fails to open", async () => {
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const created = await library.create("Broken Docs");
    await publishStrict(library, created.id, "0.1.0", {
      capabilities: [],
      views: { editor: { path: "/editor", title: "Docs editor" } },
    });
    active.api = fakeApi(await openFakeVault(), library);

    const locations: string[] = [];
    renderApp(
      `/m/${encodeURIComponent(created.id)}?binding=binding-1&view=editor`,
      { onLocation: (location) => locations.push(location) }
    );

    await screen.findByText("Module runtime is unavailable");
    expect(isUnloadPrevented()).toBe(false);

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole(
        "link",
        { name: "Home" }
      )
    );
    await waitFor(() => expect(locations.at(-1)).toBe("/"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
