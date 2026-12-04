import { describe, expect, it, vi } from "vitest";
import {
  type QuitHost,
  type QuitWindow,
  QuitWindows,
  registerQuitCleanup,
} from "~/main/quit";

type Listener = Parameters<QuitHost["on"]>[1];

function fakeHost() {
  let listener: Listener | undefined;
  const host: QuitHost = {
    on: (_event, handler) => {
      listener = handler;
    },
    quit: vi.fn(),
  };
  async function requestQuit(): Promise<boolean> {
    if (!listener) {
      throw new Error("before-quit listener was not registered");
    }
    const preventDefault = vi.fn();
    await listener({ preventDefault });
    return preventDefault.mock.calls.length === 0;
  }
  return { host, requestQuit };
}

function deferredCleanup() {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  return { reject, resolve, shutdown: vi.fn(() => promise) };
}

describe("registerQuitCleanup", () => {
  it("runs every cleanup in stages, reports failures, and quits once they settle", async () => {
    const { host, requestQuit } = fakeHost();
    const report = vi.fn();
    const order: string[] = [];
    const failing = {
      shutdown: vi.fn(() => {
        order.push("failing");
        return Promise.reject(new Error("vm"));
      }),
    };
    const working = {
      shutdown: vi.fn(() => {
        order.push("working");
        return Promise.resolve();
      }),
    };
    const later = {
      shutdown: vi.fn(() => {
        order.push("later");
        return Promise.resolve();
      }),
    };
    registerQuitCleanup(host, [[failing, working], [later]], report);

    expect(await requestQuit()).toBe(false);

    expect(failing.shutdown).toHaveBeenCalledOnce();
    expect(working.shutdown).toHaveBeenCalledOnce();
    expect(later.shutdown).toHaveBeenCalledOnce();
    expect(order.at(-1)).toBe("later");
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]?.[0]).toMatchObject({ message: "vm" });
    expect(host.quit).toHaveBeenCalledOnce();
  });

  it("holds repeat quit requests during cleanup without starting it twice", async () => {
    const { host, requestQuit } = fakeHost();
    const cleanup = deferredCleanup();
    registerQuitCleanup(host, [[cleanup]], () => undefined);

    const first = requestQuit();
    expect(await requestQuit()).toBe(false);
    expect(cleanup.shutdown).toHaveBeenCalledOnce();
    expect(host.quit).not.toHaveBeenCalled();

    cleanup.resolve();
    expect(await first).toBe(false);
    expect(host.quit).toHaveBeenCalledOnce();
  });

  it("lets the quit proceed once cleanup has settled, even after a failure", async () => {
    const { host, requestQuit } = fakeHost();
    const cleanup = deferredCleanup();
    registerQuitCleanup(host, [[cleanup]], () => undefined);

    const first = requestQuit();
    cleanup.reject(new Error("stuck"));
    await first;

    expect(await requestQuit()).toBe(true);
    expect(cleanup.shutdown).toHaveBeenCalledOnce();
    expect(host.quit).toHaveBeenCalledOnce();
  });

  it("confirms dirty windows before running backend shutdown stages", async () => {
    const { host, requestQuit } = fakeHost();
    const backend = { shutdown: vi.fn(() => Promise.resolve()) };
    let allowUnload = false;
    const closedListeners = new Set<() => void>();
    const unloadListeners = new Set<
      (event: { preventDefault(): void }) => void
    >();
    let destroyed = false;
    const window: QuitWindow = {
      close() {
        let prevented = false;
        for (const listener of unloadListeners) {
          listener({
            preventDefault() {
              prevented = true;
            },
          });
        }
        if (prevented) {
          destroyed = true;
          for (const listener of [...closedListeners]) {
            closedListeners.delete(listener);
            listener();
          }
        }
      },
      isDestroyed: () => destroyed,
      once: (_event, listener) => {
        closedListeners.add(listener);
      },
      removeListener: (_event, listener) => {
        closedListeners.delete(listener);
      },
      webContents: {
        on: (_event, listener) => {
          unloadListeners.add(listener);
        },
      },
    };
    const quitWindows = new QuitWindows(() => allowUnload);
    quitWindows.track(window);
    registerQuitCleanup(
      host,
      [[backend]],
      () => undefined,
      () => quitWindows.confirmQuit()
    );

    expect(await requestQuit()).toBe(false);
    expect(destroyed).toBe(false);
    expect(backend.shutdown).not.toHaveBeenCalled();
    expect(host.quit).not.toHaveBeenCalled();

    allowUnload = true;
    expect(await requestQuit()).toBe(false);
    expect(destroyed).toBe(true);
    expect(backend.shutdown).toHaveBeenCalledOnce();
    expect(host.quit).toHaveBeenCalledOnce();
  });

  it("stops closing windows as soon as one window is kept open, and holds repeat quit requests while confirming", async () => {
    const { host, requestQuit } = fakeHost();
    const backend = { shutdown: vi.fn(() => Promise.resolve()) };
    const createWindow = (options: { deferred?: boolean; dirty: boolean }) => {
      const closedListeners = new Set<() => void>();
      const unloadListeners = new Set<
        (event: { preventDefault(): void }) => void
      >();
      let destroyed = false;
      const runClose = () => {
        if (!options.dirty) {
          destroyed = true;
          for (const listener of [...closedListeners]) {
            closedListeners.delete(listener);
            listener();
          }
          return;
        }
        let prevented = false;
        for (const listener of unloadListeners) {
          listener({
            preventDefault() {
              prevented = true;
            },
          });
        }
        if (prevented) {
          destroyed = true;
          for (const listener of [...closedListeners]) {
            closedListeners.delete(listener);
            listener();
          }
        }
      };
      const close = vi.fn(() => {
        if (!options.deferred) {
          runClose();
        }
      });
      const window: QuitWindow = {
        close,
        isDestroyed: () => destroyed,
        once: (_event, listener) => {
          closedListeners.add(listener);
        },
        removeListener: (_event, listener) => {
          closedListeners.delete(listener);
        },
        webContents: {
          on: (_event, listener) => {
            unloadListeners.add(listener);
          },
        },
      };
      return { close, finishClose: runClose, window };
    };

    const first = createWindow({ deferred: true, dirty: true });
    const second = createWindow({ dirty: false });
    let allowUnload = false;
    const quitWindows = new QuitWindows(() => allowUnload);
    quitWindows.track(first.window);
    quitWindows.track(second.window);

    registerQuitCleanup(
      host,
      [[backend]],
      () => undefined,
      () => quitWindows.confirmQuit()
    );

    const firstQuit = requestQuit();
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();

    // Repeat quit while confirmation is still pending must not restart confirmation.
    expect(await requestQuit()).toBe(false);
    expect(first.close).toHaveBeenCalledOnce();
    expect(backend.shutdown).not.toHaveBeenCalled();

    first.finishClose();
    expect(await firstQuit).toBe(false);
    expect(second.close).not.toHaveBeenCalled();
    expect(backend.shutdown).not.toHaveBeenCalled();
    expect(host.quit).not.toHaveBeenCalled();

    allowUnload = true;
    const confirmedQuit = requestQuit();
    expect(first.close).toHaveBeenCalledTimes(2);

    // Repeat quit while the confirmed close is still settling starts cleanup only once.
    expect(await requestQuit()).toBe(false);
    expect(first.close).toHaveBeenCalledTimes(2);
    expect(backend.shutdown).not.toHaveBeenCalled();

    first.finishClose();
    expect(await confirmedQuit).toBe(false);
    expect(second.close).toHaveBeenCalledOnce();
    expect(backend.shutdown).toHaveBeenCalledOnce();
    expect(host.quit).toHaveBeenCalledOnce();
  });

  it("reports confirmation errors and keeps the app running", async () => {
    const { host, requestQuit } = fakeHost();
    const backend = { shutdown: vi.fn(() => Promise.resolve()) };
    const report = vi.fn();
    registerQuitCleanup(host, [[backend]], report, () =>
      Promise.reject(new Error("dialog failed"))
    );

    expect(await requestQuit()).toBe(false);
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]?.[0]).toMatchObject({
      message: "dialog failed",
    });
    expect(backend.shutdown).not.toHaveBeenCalled();
    expect(host.quit).not.toHaveBeenCalled();
  });
});
