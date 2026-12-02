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
import { ModuleBuilds } from "~/main/modules/builds/controller";
import { ModuleSessions } from "~/main/modules/runtime/controller";
import {
  createEditorStateConnect,
  EDITOR_STATE_VERSION,
  type EditorStateConnect,
  isEditorStateReady,
  isValidEditorOrigin,
  matchesEditorOrigin,
  parseEditorStateReport,
} from "~/shared/editor-state";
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
const RUNTIME_CHANGED_PATTERN = /runtime stopped or restarted/i;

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

function buildReport(
  connect: EditorStateConnect,
  fields: Record<string, unknown>
) {
  return {
    binding: connect.binding,
    nonce: connect.nonce,
    type: "foundry.editor-state/report",
    version: EDITOR_STATE_VERSION,
    view: connect.view,
    ...fields,
  };
}

const flushMessages = () => new Promise((resolve) => setTimeout(resolve, 15));

describe("editor state protocol", () => {
  it("accepts Sheets and Documents ready, connect, and report payloads alongside extended save statuses", () => {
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
      parseEditorStateReport(buildReport(connect, { dirty: false })),
      "legacy clean report"
    ).toEqual({
      ...connect,
      dirty: false,
      status: "clean",
      type: "foundry.editor-state/report",
    });
    expect(
      parseEditorStateReport(buildReport(connect, { dirty: true })),
      "legacy dirty report"
    ).toEqual({
      ...connect,
      dirty: true,
      status: "dirty",
      type: "foundry.editor-state/report",
    });
    expect(
      parseEditorStateReport(
        buildReport(connect, { dirty: false, status: "saving" })
      ),
      "saving status report"
    ).toMatchObject({ dirty: false, status: "saving" });
    expect(
      parseEditorStateReport(buildReport(connect, { status: "conflict" })),
      "status-only conflict report"
    ).toMatchObject({ dirty: true, status: "conflict" });
    expect(
      parseEditorStateReport(buildReport(connect, { status: "error" })),
      "status-only error report"
    ).toMatchObject({ dirty: true, status: "error" });
  });

  it("rejects malformed reports, contradictory status flags, and invalid origins", () => {
    const connect = createEditorStateConnect({
      binding: "binding-1",
      nonce: crypto.randomUUID(),
      view: "editor",
    });

    expect(
      isEditorStateReady({ type: "foundry.editor-state/ready", version: 2 }),
      "wrong ready version"
    ).toBe(false);
    expect(
      isEditorStateReady({
        extra: true,
        type: "foundry.editor-state/ready",
        version: 1,
      }),
      "extra key in ready"
    ).toBe(false);

    for (const invalid of [
      buildReport(connect, {}),
      buildReport(connect, { dirty: true, status: "clean" }),
      buildReport(connect, { dirty: false, status: "dirty" }),
      buildReport(connect, { dirty: false, extra: true }),
      buildReport(connect, { dirty: false, status: "unknown" }),
      buildReport(connect, { binding: "", dirty: false }),
      buildReport(connect, { dirty: false, nonce: "" }),
      buildReport(connect, { dirty: false, view: "" }),
      buildReport(connect, { dirty: false, version: 2 }),
    ]) {
      expect(parseEditorStateReport(invalid)).toBeNull();
    }

    expect(isValidEditorOrigin("module-app://view-token")).toBe(true);
    expect(isValidEditorOrigin("http://127.0.0.1:3000")).toBe(true);
    expect(
      matchesEditorOrigin("module-app://view-token", "module-app://view-token")
    ).toBe(true);
    expect(
      matchesEditorOrigin("module-app://view-token", "module-app://other")
    ).toBe(false);

    for (const badOrigin of [
      "",
      "null",
      "*",
      "module-app://",
      "module-app://view-token/",
      "module-app://view-token/editor",
      "module-app://user:pass@view-token",
      "javascript:alert(1)",
      "file:///tmp/index.html",
    ]) {
      expect(isValidEditorOrigin(badOrigin), badOrigin).toBe(false);
      expect(matchesEditorOrigin(badOrigin, badOrigin), badOrigin).toBe(false);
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

    first.port.postMessage(buildReport(first.message, { dirty: false }));
    await waitFor(() => expect(result.current, "reported clean").toBe("clean"));
    expect(guardsEditorFrame(result.current)).toBe(false);

    first.port.postMessage(buildReport(first.message, { dirty: true }));
    await waitFor(() => expect(result.current, "reported dirty").toBe("dirty"));
    expect(guardsEditorFrame(result.current)).toBe(true);

    first.port.postMessage(
      buildReport(first.message, { dirty: true, status: "saving" })
    );
    await waitFor(() =>
      expect(result.current, "reported saving").toBe("saving")
    );
    expect(guardsEditorFrame(result.current)).toBe(true);

    first.port.postMessage(buildReport(first.message, { status: "conflict" }));
    await waitFor(() =>
      expect(result.current, "reported conflict").toBe("conflict")
    );
    expect(guardsEditorFrame(result.current)).toBe(true);

    first.port.postMessage(buildReport(first.message, { status: "error" }));
    await waitFor(() => expect(result.current, "reported error").toBe("error"));
    expect(guardsEditorFrame(result.current)).toBe(true);

    first.port.postMessage(buildReport(first.message, { dirty: false }));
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

    first.port.postMessage(buildReport(first.message, { dirty: false }));
    await flushMessages();
    expect(result.current, "stale port report ignored").toBe("unknown");

    second.port.postMessage(buildReport(second.message, { dirty: false }));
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

    activeConnection.port.postMessage(
      buildReport(activeConnection.message, { dirty: false })
    );
    await waitFor(() => expect(result.current).toBe("clean"));

    activeConnection.port.postMessage(
      buildReport(activeConnection.message, { dirty: true })
    );
    await waitFor(() => expect(result.current).toBe("dirty"));

    act(() => frame.load());
    const reconnected = frame.connections().at(-1);
    if (!reconnected) {
      throw new Error("expected reconnect on reload");
    }
    activeConnection.port.postMessage(
      buildReport(activeConnection.message, { dirty: false })
    );
    reconnected.port.postMessage(
      buildReport(reconnected.message, {
        binding: "created-binding",
        dirty: false,
      })
    );
    await flushMessages();
    expect(
      result.current,
      "dirty unbound editor stays guarded across rejected reconnect"
    ).toBe("dirty");
  });

  it("ignores reports with mismatched nonce, binding, view, or malformed fields", async () => {
    const frame = createFakeFrame();
    const { result } = renderHook(() =>
      useEditorFrameState(frame.element, MOUNT)
    );

    act(() => frame.load());
    const [first] = frame.connections();
    if (!first) {
      throw new Error("expected connect");
    }

    first.port.postMessage(buildReport(first.message, { dirty: true }));
    await waitFor(() => expect(result.current).toBe("dirty"));

    for (const override of [
      { nonce: crypto.randomUUID() },
      { binding: "binding-2" },
      { view: "home" },
      { version: 2 },
      { extra: true },
      { dirty: true, status: "clean" },
    ]) {
      first.port.postMessage(
        buildReport(first.message, { dirty: false, ...override })
      );
    }
    await flushMessages();
    expect(result.current).toBe("dirty");
  });

  it("resets cleanly when origin, view, binding, or iframe changes", async () => {
    const frame = createFakeFrame();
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
          element: frame.element as HTMLIFrameElement | null,
          origin: ORIGIN,
          view: "editor",
        },
      }
    );

    act(() => frame.load());
    const [first] = frame.connections();
    if (!first) {
      throw new Error("expected connect");
    }
    first.port.postMessage(buildReport(first.message, { dirty: true }));
    await waitFor(() => expect(result.current).toBe("dirty"));

    rerender({
      binding: "binding-1",
      element: frame.element,
      origin: ORIGIN,
      view: "home",
    });
    expect(result.current, "view switch resets dirty state").toBe("unknown");

    first.port.postMessage(buildReport(first.message, { dirty: true }));
    await flushMessages();
    expect(result.current, "closed port ignored after view switch").toBe(
      "unknown"
    );

    rerender({
      binding: null,
      element: frame.element,
      origin: "module-app://restarted",
      view: "home",
    });
    expect(result.current, "unbound origin switch resets to none").toBe("none");

    rerender({
      binding: "binding-2",
      element: frame.element,
      origin: "",
      view: "editor",
    });
    expect(result.current, "empty origin resets to none").toBe("none");
  });
});

describe("module editor navigation and unload guards", () => {
  async function openEditorApp(pathSuffix = "?binding=binding-1&view=editor") {
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const created = await library.create("Docs");
    const version = await publishStrict(library, created.id, "0.1.0", {
      capabilities: [],
      views: {
        editor: { path: "/editor", title: "Docs editor" },
        home: { path: "/", title: "Docs" },
      },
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
    const iframe = (await screen.findByTitle(
      "Docs editor"
    )) as HTMLIFrameElement;

    const postMessage = vi.fn();
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage },
    });

    const connect = () => {
      fireEvent.load(iframe);
      const last = postedConnections(postMessage).at(-1);
      if (!last) {
        throw new Error("expected connect message from ModuleAppPage");
      }
      return last;
    };

    const clickHome = () =>
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "Main" })).getByRole(
          "link",
          { name: "Home" }
        )
      );

    return {
      clickHome,
      connect,
      iframe,
      locations,
      moduleId: created.id,
      releaseId: version.contentId,
      rendered,
      sessions,
    };
  }

  it("guards a bound editor across navigation, view switching, and unload until clean", async () => {
    const editor = await openEditorApp();
    expect(new URL(editor.iframe.src).searchParams.get("binding")).toBe(
      "binding-1"
    );

    const initialUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(initialUnload);
    expect(initialUnload.defaultPrevented, "guarded before first report").toBe(
      true
    );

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

    const { message, port } = editor.connect();
    expect(message.binding).toBe("binding-1");
    expect(message.view).toBe("editor");

    port.postMessage(buildReport(message, { dirty: true }));
    await flushMessages();

    const oldSrc = editor.iframe.src;
    fireEvent.change(screen.getByRole("combobox", { name: "View" }), {
      target: { value: "home" },
    });
    const viewDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    expect(viewDialog.textContent).toContain("Switching views");
    fireEvent.click(within(viewDialog).getByRole("button", { name: "Stay" }));
    expect(screen.getByTitle("Docs editor")).toBe(editor.iframe);
    expect(editor.iframe.src).toBe(oldSrc);

    port.postMessage(buildReport(message, { dirty: true, status: "saving" }));
    await flushMessages();
    editor.clickHome();
    const savingDialog = await screen.findByRole("dialog", {
      name: "Save in progress",
    });
    expect(savingDialog.textContent).toContain("still saving");
    fireEvent.click(within(savingDialog).getByRole("button", { name: "Stay" }));

    port.postMessage(buildReport(message, { dirty: false }));
    await flushMessages();
    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented, "unguarded once clean").toBe(false);

    editor.clickHome();
    await waitFor(() => expect(editor.locations.at(-1)).toBe("/"));
    expect(screen.queryByTitle("Docs editor")).toBeNull();
    await editor.sessions.shutdown();
  });

  it("switches views and navigates across bindings only after explicit confirmation", async () => {
    const editor = await openEditorApp();
    const oldSrc = editor.iframe.src;
    const oldToken = new URL(oldSrc).host;
    const { message, port } = editor.connect();
    port.postMessage(buildReport(message, { dirty: true }));
    await flushMessages();

    fireEvent.change(screen.getByRole("combobox", { name: "View" }), {
      target: { value: "home" },
    });
    const viewDialog = await screen.findByRole("dialog", {
      name: "Unsaved changes",
    });
    fireEvent.click(
      within(viewDialog).getByRole("button", { name: "Leave anyway" })
    );
    await screen.findByTitle("Docs");
    expect(editor.iframe.src).not.toBe(oldSrc);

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
    expect(replacement).not.toBe(editor.iframe);
    await waitFor(() => {
      expect(new URL(replacement.src).host).not.toBe(oldToken);
      expect(new URL(replacement.src).searchParams.get("binding")).toBe(
        "binding-2"
      );
      expect(editor.sessions.endpoint(oldToken)).toBeUndefined();
    });
    await editor.sessions.shutdown();
  });

  it("preserves a dirty or bound editor across runtime restart and reconnects on explicit reload", async () => {
    const editor = await openEditorApp();
    const { message, port } = editor.connect();
    port.postMessage(buildReport(message, { dirty: true }));
    await flushMessages();

    const firstSrc = editor.iframe.src;
    const firstToken = new URL(firstSrc).hostname;

    await act(async () => {
      await editor.sessions.restart(editor.moduleId);
    });

    await screen.findByText(RUNTIME_CHANGED_PATTERN);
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

    await waitFor(() => {
      expect(editor.iframe.src).not.toBe(firstSrc);
      expect(screen.queryByText(RUNTIME_CHANGED_PATTERN)).toBeNull();
    });

    const secondSrc = editor.iframe.src;
    const secondConnection = editor.connect();
    secondConnection.port.postMessage(
      buildReport(secondConnection.message, { dirty: false })
    );
    await flushMessages();

    await act(async () => {
      await editor.sessions.restart(editor.moduleId);
    });

    await screen.findByText(RUNTIME_CHANGED_PATTERN);
    expect(
      editor.iframe.src,
      "clean bound editor still awaits explicit reload"
    ).toBe(secondSrc);

    fireEvent.click(screen.getByRole("button", { name: "Reload editor" }));
    expect(
      screen.queryByRole("dialog"),
      "clean reload needs no confirmation"
    ).toBeNull();
    await waitFor(() => {
      expect(editor.iframe.src).not.toBe(secondSrc);
      expect(screen.queryByText(RUNTIME_CHANGED_PATTERN)).toBeNull();
    });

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
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);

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
