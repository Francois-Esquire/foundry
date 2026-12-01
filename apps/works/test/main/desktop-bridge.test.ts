import {
  access,
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { contentIdSchema } from "@foundry/artifacts";
import {
  installationIdSchema,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type { ModuleCapabilityInvocationContext } from "@foundry/modules/gateway";
import type { BrowserWindow } from "electron";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createUnavailableDesktopBridge,
  DESKTOP_LIMITS,
  type DesktopBridge,
  DesktopBridgeError,
  type DesktopNotifyRequest,
} from "~/main/desktop/bridge";
import {
  createElectronDesktopBridge,
  type ElectronDesktopRuntime,
} from "~/main/desktop/electron-bridge";
import type { ExecutionHost } from "~/main/execution/capabilities";
import {
  DESKTOP_CAPABILITIES,
  desktopCapabilities,
} from "~/main/gateway/desktop";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import {
  capabilityProviders,
  worksCapabilities,
  worksCapabilityCatalog,
} from "~/main/modules/capabilities";
import type { ThemeFeed } from "~/main/modules/theme-capability";

const ELECTRON_IMPORT = /from\s+["']electron["']/;
const ELECTRON_REQUIRE = /require\(["']electron["']\)/;

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

function makeContext(
  installation = "inst-1",
  module = "mod-1",
  signal: AbortSignal = new AbortController().signal
): ModuleCapabilityInvocationContext {
  return {
    constraints: null,
    invocationId: `inv-${installation}`,
    principal: {
      contentId: contentIdSchema.parse("content-1"),
      generation: 1,
      installationId: installationIdSchema.parse(installation),
      moduleId: moduleIdSchema.parse(module),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-1"),
    },
    signal,
  };
}

function unary(capabilities: readonly WorksCapability[], name: string) {
  const found = capabilities.find((cap) => cap.capability === name)?.provider
    ?.registration;
  if (found?.mode !== "unary") {
    throw new Error(`Expected unary capability ${name}`);
  }
  return {
    call: (input: unknown, ctx = makeContext()) =>
      found.invoke(found.input.parse(input), ctx),
    parseInput: (input: unknown) => found.input.parse(input),
  };
}

function stream(capabilities: readonly WorksCapability[], name: string) {
  const found = capabilities.find((cap) => cap.capability === name)?.provider
    ?.registration;
  if (found?.mode !== "stream") {
    throw new Error(`Expected stream capability ${name}`);
  }
  return {
    observe: (input: unknown, ctx = makeContext()) =>
      found.invoke(found.input.parse(input), ctx),
  };
}

describe("DesktopBridge and works.desktop.* capabilities", () => {
  it("keeps the bridge contract and Gateway providers free of electron imports", async () => {
    for (const rel of [
      "../../src/main/desktop/bridge.ts",
      "../../src/main/gateway/desktop.ts",
    ]) {
      const source = await readFile(
        path.resolve(import.meta.dirname, rel),
        "utf8"
      );
      expect(source, rel).not.toMatch(ELECTRON_IMPORT);
      expect(source, rel).not.toMatch(ELECTRON_REQUIRE);
    }
  });

  it("publishes works.desktop.* + works.system.theme compat, rate-limits notifications, sanitizes dialog bytes, and splits clipboard access", async () => {
    let clock = 1000;
    const shown: DesktopNotifyRequest[] = [];
    let clipboardText = "initial clipboard";

    const bridge: DesktopBridge = {
      available: () => true,
      clipboard: {
        read: () => Promise.resolve({ text: clipboardText, truncated: false }),
        write: (text) => {
          clipboardText = text;
          return Promise.resolve({
            bytesWritten: Buffer.byteLength(text, "utf8"),
            written: true,
          });
        },
      },
      dialogs: {
        open: () =>
          Promise.resolve({
            canceled: false,
            files: [
              {
                contentBase64: Buffer.from("hello world", "utf8").toString(
                  "base64"
                ),
                name: "/Users/alice/private/report.md",
                sizeBytes: 11,
              },
            ],
          }),
        save: (request) =>
          Promise.resolve({
            bytesWritten: Buffer.from(request.contentBase64, "base64")
              .byteLength,
            canceled: false,
            name: "C:\\Users\\alice\\exports\\saved.txt",
            saved: true,
          }),
      },
      notifications: {
        show: (request) => {
          shown.push(request);
          return Promise.resolve({
            delivered: true,
            id: `notif-${shown.length}`,
          });
        },
      },
      theme: {
        async *watch() {
          await Promise.resolve();
          yield { effective: "dark", mode: "dark", revision: 1 };
        },
      },
    };

    const capabilities = desktopCapabilities(bridge, {
      now: () => clock,
      rateLimit: { maxPerWindow: 2, windowMs: 1000 },
    });
    const catalog = worksCapabilityCatalog(capabilityProviders(capabilities));
    expect(catalog.capabilities.map((cap) => cap.capability)).toEqual([
      DESKTOP_CAPABILITIES.theme,
      DESKTOP_CAPABILITIES.legacyTheme,
      DESKTOP_CAPABILITIES.notify,
      DESKTOP_CAPABILITIES.dialogOpen,
      DESKTOP_CAPABILITIES.dialogSave,
      DESKTOP_CAPABILITIES.clipboardRead,
      DESKTOP_CAPABILITIES.clipboardWrite,
    ]);

    // Theme works under both works.desktop.theme and works.system.theme
    for (const themeName of [
      DESKTOP_CAPABILITIES.theme,
      DESKTOP_CAPABILITIES.legacyTheme,
    ]) {
      const iter = stream(capabilities, themeName)
        .observe({})
        [Symbol.asyncIterator]();
      expect((await iter.next()).value).toEqual({
        effective: "dark",
        mode: "dark",
        revision: 1,
      });
    }

    // Notifications attribute module + enforce per-installation rate limit
    const notify = unary(capabilities, DESKTOP_CAPABILITIES.notify);
    const modA = makeContext("inst-a", "mod-a");
    const modB = makeContext("inst-b", "mod-b");
    expect(
      await notify.call(
        { body: "Build finished", route: "/builds/1", title: "Done" },
        modA
      )
    ).toEqual({ delivered: true, id: "notif-1" });
    expect(await notify.call({ title: "Second" }, modA)).toEqual({
      delivered: true,
      id: "notif-2",
    });
    expect(shown[0]).toMatchObject({
      body: "Build finished",
      installationId: "inst-a",
      moduleId: "mod-a",
      route: "/builds/1",
      title: "Done",
    });

    await expect(notify.call({ title: "Third" }, modA)).rejects.toMatchObject({
      code: "capacity-exceeded",
    });
    // Another installation has its own bucket
    expect(await notify.call({ title: "From B" }, modB)).toEqual({
      delivered: true,
      id: "notif-3",
    });
    // Advancing past the window restores capacity
    clock += 1001;
    expect(await notify.call({ title: "After window" }, modA)).toEqual({
      delivered: true,
      id: "notif-4",
    });
    // Notification route allows root and in-module paths, rejects network-path references
    expect(notify.parseInput({ route: "/", title: "Root" })).toEqual({
      route: "/",
      title: "Root",
    });
    expect(() =>
      notify.parseInput({ route: "//example.com/phish", title: "Bad route" })
    ).toThrow();
    expect(() =>
      notify.parseInput({ route: "//", title: "Bad route" })
    ).toThrow();

    // Dialog open & save strip any host path segments and enforce validation
    const dialogOpen = unary(capabilities, DESKTOP_CAPABILITIES.dialogOpen);
    expect(
      await dialogOpen.call({
        accept: [{ extensions: ["md"], name: "Markdown" }],
        title: "Pick note",
      })
    ).toEqual({
      canceled: false,
      files: [
        {
          contentBase64: Buffer.from("hello world", "utf8").toString("base64"),
          name: "report.md",
          sizeBytes: 11,
        },
      ],
    });

    const dialogSave = unary(capabilities, DESKTOP_CAPABILITIES.dialogSave);
    expect(
      await dialogSave.call({
        contentBase64: Buffer.from("saved!", "utf8").toString("base64"),
        suggestedName: "notes.txt",
      })
    ).toEqual({
      bytesWritten: 6,
      canceled: false,
      name: "saved.txt",
      saved: true,
    });

    expect(() =>
      dialogSave.parseInput({
        contentBase64: "",
        suggestedName: "../escape.txt",
      })
    ).toThrow();
    await expect(
      dialogSave.call({ contentBase64: "not valid base64!!!" })
    ).rejects.toMatchObject({ code: "invalid-input" });

    // Split clipboard capabilities work independently and enforce byte cap
    const clipRead = unary(capabilities, DESKTOP_CAPABILITIES.clipboardRead);
    const clipWrite = unary(capabilities, DESKTOP_CAPABILITIES.clipboardWrite);
    expect(await clipRead.call({})).toEqual({
      text: "initial clipboard",
      truncated: false,
    });
    expect(await clipWrite.call({ text: "updated" })).toEqual({
      bytesWritten: 7,
      written: true,
    });
    expect(await clipRead.call({})).toEqual({
      text: "updated",
      truncated: false,
    });
    await expect(
      clipWrite.call({ text: "a".repeat(DESKTOP_LIMITS.maxClipboardBytes + 1) })
    ).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("returns desktop-unavailable cleanly in headless mode and when a desktop surface detaches", async () => {
    const headless = desktopCapabilities(createUnavailableDesktopBridge());
    // Legacy works.system.theme is omitted in headless mode; works.desktop.* stay registered
    expect(headless.map((cap) => cap.capability)).toEqual([
      DESKTOP_CAPABILITIES.theme,
      DESKTOP_CAPABILITIES.notify,
      DESKTOP_CAPABILITIES.dialogOpen,
      DESKTOP_CAPABILITIES.dialogSave,
      DESKTOP_CAPABILITIES.clipboardRead,
      DESKTOP_CAPABILITIES.clipboardWrite,
    ]);

    const themeIter = stream(headless, DESKTOP_CAPABILITIES.theme)
      .observe({})
      [Symbol.asyncIterator]();
    await expect(themeIter.next()).rejects.toMatchObject({
      code: "provider-failure",
      message: expect.stringContaining("desktop-unavailable"),
    });
    await expect(
      unary(headless, DESKTOP_CAPABILITIES.notify).call({ title: "Hi" })
    ).rejects.toMatchObject({
      code: "provider-failure",
      message: expect.stringContaining("desktop-unavailable"),
    });
    await expect(
      unary(headless, DESKTOP_CAPABILITIES.dialogOpen).call({})
    ).rejects.toMatchObject({
      code: "provider-failure",
      message: expect.stringContaining("desktop-unavailable"),
    });
    await expect(
      unary(headless, DESKTOP_CAPABILITIES.dialogSave).call({
        contentBase64: "",
      })
    ).rejects.toMatchObject({
      code: "provider-failure",
      message: expect.stringContaining("desktop-unavailable"),
    });
    await expect(
      unary(headless, DESKTOP_CAPABILITIES.clipboardRead).call({})
    ).rejects.toMatchObject({
      code: "provider-failure",
      message: expect.stringContaining("desktop-unavailable"),
    });
    await expect(
      unary(headless, DESKTOP_CAPABILITIES.clipboardWrite).call({ text: "x" })
    ).rejects.toMatchObject({
      code: "provider-failure",
      message: expect.stringContaining("desktop-unavailable"),
    });
  });

  it("adapts Electron dialogs, notifications, and clipboard with bounded host file I/O and click-to-focus", async () => {
    const dir = await tempDir("works-electron-bridge-");
    const samplePath = path.join(dir, "sample.txt");
    const bigPath = path.join(dir, "big.bin");
    const savePath = path.join(dir, "exported.bin");
    await writeFile(samplePath, "Foundry desktop!", "utf8");
    await writeFile(bigPath, Buffer.alloc(256, 0x41));

    let clickHandler: (() => void) | undefined;
    let supported = true;
    const shownCalls: unknown[] = [];
    let clipboardBuf = "";

    const fakeWindow = {
      focus: vi.fn(),
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(),
      show: vi.fn(),
    } as unknown as BrowserWindow;

    const clicks: { moduleId: string; route?: string }[] = [];
    let nextOpenPaths: string[] = [samplePath];

    const runtime: ElectronDesktopRuntime = {
      clipboard: {
        readText: () => Promise.resolve(clipboardBuf),
        writeText: (value: string) => {
          clipboardBuf = value;
          return Promise.resolve();
        },
      },
      dialog: {
        showOpenDialog: vi.fn(async () => ({
          canceled: nextOpenPaths.length === 0,
          filePaths: nextOpenPaths,
        })) as unknown as ElectronDesktopRuntime["dialog"]["showOpenDialog"],
        showSaveDialog: vi.fn(async () => ({
          canceled: false,
          filePath: savePath,
        })) as unknown as ElectronDesktopRuntime["dialog"]["showSaveDialog"],
      },
      Notification: class FakeNotification {
        static isSupported() {
          return supported;
        }
        constructor(options: unknown) {
          shownCalls.push(options);
        }
        on(_event: "click", listener: () => void) {
          clickHandler = listener;
        }
        show() {
          // Recorded in constructor
        }
      },
    };

    const bridge = createElectronDesktopBridge({
      onNotificationClick: (target) => clicks.push(target),
      parentWindow: () => fakeWindow,
      runtime,
      theme: {
        async *watch() {
          await Promise.resolve();
          yield { effective: "light", mode: "auto", revision: 1 };
        },
      },
    });

    // Open dialog reads real file bytes and exposes ONLY basename
    const opened = await bridge.dialogs?.open({
      maxBytes: 128,
      maxFiles: 1,
      maxTotalBytes: 256,
      multiple: false,
    });
    expect(opened).toEqual({
      canceled: false,
      files: [
        {
          contentBase64: Buffer.from("Foundry desktop!", "utf8").toString(
            "base64"
          ),
          name: "sample.txt",
          sizeBytes: 16,
        },
      ],
    });
    expect(JSON.stringify(opened)).not.toContain(dir);

    // Oversized file is refused before reading
    nextOpenPaths = [bigPath];
    await expect(
      bridge.dialogs?.open({
        maxBytes: 128,
        maxFiles: 1,
        maxTotalBytes: 256,
        multiple: false,
      })
    ).rejects.toMatchObject({ code: "file-too-large" });

    // Save dialog writes real bytes to disk, overwrites atomically without leaving temp files, and returns only basename
    const saved = await bridge.dialogs?.save({
      contentBase64: Buffer.from("hello disk", "utf8").toString("base64"),
      suggestedName: "exported.bin",
    });
    expect(saved).toEqual({
      bytesWritten: 10,
      canceled: false,
      name: "exported.bin",
      saved: true,
    });
    expect(await readFile(savePath, "utf8")).toBe("hello disk");
    if (process.platform !== "win32") {
      await chmod(savePath, 0o600);
    }
    const overwritten = await bridge.dialogs?.save({
      contentBase64: Buffer.from("updated disk", "utf8").toString("base64"),
      suggestedName: "exported.bin",
    });
    expect(overwritten).toEqual({
      bytesWritten: 12,
      canceled: false,
      name: "exported.bin",
      saved: true,
    });
    expect(await readFile(savePath, "utf8")).toBe("updated disk");
    if (process.platform !== "win32") {
      expect((await stat(savePath)).mode % 0o1000).toBe(0o600);
    }
    expect(
      (await readdir(dir)).filter((entry) => entry.startsWith(".works-save-"))
    ).toEqual([]);

    // Notification focuses window and routes click callback
    const notified = await bridge.notifications?.show({
      body: "Ready",
      installationId: "inst-1",
      moduleId: "mod-42",
      route: "/inbox",
      title: "Ping",
    });
    expect(notified?.delivered).toBe(true);
    expect(shownCalls).toEqual([{ body: "Ready", title: "Ping" }]);
    clickHandler?.();
    expect(fakeWindow.restore).toHaveBeenCalledTimes(1);
    expect(fakeWindow.show).toHaveBeenCalledTimes(1);
    expect(fakeWindow.focus).toHaveBeenCalledTimes(1);
    expect(clicks).toEqual([{ moduleId: "mod-42", route: "/inbox" }]);

    // Unsupported Notification surface fails with desktop-unavailable
    supported = false;
    await expect(
      bridge.notifications?.show({
        installationId: "inst-1",
        moduleId: "mod-42",
        title: "No support",
      })
    ).rejects.toBeInstanceOf(DesktopBridgeError);

    // Clipboard round-trip and UTF-8 boundary truncation
    await bridge.clipboard?.write("こんにちは");
    expect(await bridge.clipboard?.read()).toEqual({
      text: "こんにちは",
      truncated: false,
    });
    // Oversized multi-byte UTF-8 text truncates cleanly without broken code points
    clipboardBuf = "あ".repeat(
      Math.ceil(DESKTOP_LIMITS.maxClipboardBytes / 3) + 5
    );
    const readBack = await bridge.clipboard?.read();
    expect(readBack?.truncated).toBe(true);
    expect(Buffer.byteLength(readBack?.text ?? "", "utf8")).toBeLessThanOrEqual(
      DESKTOP_LIMITS.maxClipboardBytes
    );
    expect(readBack?.text.includes("\uFFFD")).toBe(false);

    // Multi-chunk read within limits succeeds and aggregate byte cap is enforced across files
    const chunkedPath = path.join(dir, "chunked.bin");
    const chunkedBytes = Buffer.alloc(70 * 1024, 0x42);
    await writeFile(chunkedPath, chunkedBytes);
    nextOpenPaths = [chunkedPath];
    const chunkedOpened = await bridge.dialogs?.open({
      maxBytes: 80 * 1024,
      maxFiles: 1,
      maxTotalBytes: 80 * 1024,
      multiple: false,
    });
    expect(chunkedOpened?.files[0]?.sizeBytes).toBe(chunkedBytes.byteLength);

    const partA = path.join(dir, "part-a.bin");
    const partB = path.join(dir, "part-b.bin");
    await writeFile(partA, Buffer.alloc(90, 0x43));
    await writeFile(partB, Buffer.alloc(90, 0x44));
    nextOpenPaths = [partA, partB];
    await expect(
      bridge.dialogs?.open({
        maxBytes: 128,
        maxFiles: 2,
        maxTotalBytes: 150,
        multiple: true,
      })
    ).rejects.toMatchObject({ code: "file-too-large" });
  });

  it("aborts pending dialogs and prevents file or clipboard side effects when permission is revoked", async () => {
    const dir = await tempDir("works-revoke-dialog-");
    const revokedSavePath = path.join(dir, "revoked.txt");
    const openSourcePath = path.join(dir, "secret.txt");
    await writeFile(openSourcePath, "sensitive", "utf8");

    const saveDeferred = Promise.withResolvers<{
      canceled: boolean;
      filePath?: string;
    }>();
    const openDeferred = Promise.withResolvers<{
      canceled: boolean;
      filePaths: string[];
    }>();
    const clipboardWrite = vi.fn(() => Promise.resolve());
    const notificationShow = vi.fn();

    const runtime: ElectronDesktopRuntime = {
      clipboard: {
        readText: () => Promise.resolve("secret"),
        writeText: clipboardWrite,
      },
      dialog: {
        showOpenDialog: vi.fn(
          () => openDeferred.promise
        ) as unknown as ElectronDesktopRuntime["dialog"]["showOpenDialog"],
        showSaveDialog: vi.fn(
          () => saveDeferred.promise
        ) as unknown as ElectronDesktopRuntime["dialog"]["showSaveDialog"],
      },
      Notification: class FakeNotification {
        static isSupported() {
          return true;
        }
        on() {
          // No-op
        }
        show() {
          notificationShow();
        }
      },
    };

    const bridge = createElectronDesktopBridge({
      runtime,
      theme: {
        async *watch() {
          await Promise.resolve();
          yield { effective: "dark", mode: "dark", revision: 1 };
        },
      },
    });
    const capabilities = desktopCapabilities(bridge, {
      rateLimit: { maxPerWindow: 1, windowMs: 10_000 },
    });

    // Revoke while save picker is still open -> rejects immediately and never writes file
    const saveController = new AbortController();
    const savePending = unary(
      capabilities,
      DESKTOP_CAPABILITIES.dialogSave
    ).call(
      {
        contentBase64: Buffer.from("should not write", "utf8").toString(
          "base64"
        ),
        suggestedName: "revoked.txt",
      },
      makeContext("inst-1", "mod-1", saveController.signal)
    );
    saveController.abort("Grant revoked");
    await expect(savePending).rejects.toMatchObject({ code: "cancelled" });
    saveDeferred.resolve({ canceled: false, filePath: revokedSavePath });
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(access(revokedSavePath)).rejects.toThrow();

    // Revoke while open picker is still open -> rejects immediately
    const openController = new AbortController();
    const openPending = unary(
      capabilities,
      DESKTOP_CAPABILITIES.dialogOpen
    ).call({}, makeContext("inst-1", "mod-1", openController.signal));
    openController.abort("Grant revoked");
    await expect(openPending).rejects.toMatchObject({ code: "cancelled" });
    openDeferred.resolve({ canceled: false, filePaths: [openSourcePath] });

    // Pre-aborted clipboard write and notification perform no side effects and do not burn rate limit
    const aborted = new AbortController();
    aborted.abort("Revoked");
    await expect(
      unary(capabilities, DESKTOP_CAPABILITIES.clipboardWrite).call(
        { text: "blocked" },
        makeContext("inst-1", "mod-1", aborted.signal)
      )
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(clipboardWrite).not.toHaveBeenCalled();

    await expect(
      unary(capabilities, DESKTOP_CAPABILITIES.notify).call(
        { title: "Blocked" },
        makeContext("inst-rate", "mod-1", aborted.signal)
      )
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(notificationShow).not.toHaveBeenCalled();
    // Rate limit bucket was untouched by the pre-aborted call
    expect(
      await unary(capabilities, DESKTOP_CAPABILITIES.notify).call(
        { title: "Allowed" },
        makeContext("inst-rate", "mod-1")
      )
    ).toMatchObject({ delivered: true });

    // Aborting mid-save preserves existing destination file contents and cleans up temp files
    const existingPath = path.join(dir, "existing.txt");
    await writeFile(existingPath, "original-intact-content", "utf8");
    const midSaveController = new AbortController();
    const midSaveBridge = createElectronDesktopBridge({
      runtime: {
        ...runtime,
        dialog: {
          ...runtime.dialog,
          showSaveDialog: vi.fn(async () => {
            queueMicrotask(() =>
              queueMicrotask(() =>
                queueMicrotask(() =>
                  midSaveController.abort("Revoked mid-write")
                )
              )
            );
            return { canceled: false, filePath: existingPath };
          }) as unknown as ElectronDesktopRuntime["dialog"]["showSaveDialog"],
        },
      },
      theme: {
        async *watch() {
          await Promise.resolve();
          yield { effective: "dark", mode: "dark", revision: 1 };
        },
      },
    });
    await expect(
      midSaveBridge.dialogs?.save(
        {
          contentBase64: Buffer.alloc(256 * 1024, 0x58).toString("base64"),
          suggestedName: "existing.txt",
        },
        midSaveController.signal
      )
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(await readFile(existingPath, "utf8")).toBe(
      "original-intact-content"
    );
    expect(
      (await readdir(dir)).filter((entry) => entry.startsWith(".works-save-"))
    ).toEqual([]);
  });

  it("keeps a separately supplied legacy ThemeFeed available when desktop surfaces are detached", async () => {
    const theme: ThemeFeed = {
      async *watch() {
        await Promise.resolve();
        yield { effective: "dark", mode: "dark", revision: 3 };
      },
    };
    const execution = {
      modules: {} as ExecutionHost["modules"],
      workflows: {} as ExecutionHost["workflows"],
    };

    for (const desktop of [
      createUnavailableDesktopBridge(),
      {
        available: () => false,
        clipboard: createUnavailableDesktopBridge().clipboard,
        dialogs: createUnavailableDesktopBridge().dialogs,
        notifications: createUnavailableDesktopBridge().notifications,
      } satisfies DesktopBridge,
      undefined,
    ]) {
      const capabilities = worksCapabilities({
        ...(desktop === undefined ? {} : { desktop }),
        execution,
        theme,
      });

      expect(capabilities.map((cap) => cap.capability)).toEqual(
        expect.arrayContaining([
          DESKTOP_CAPABILITIES.theme,
          DESKTOP_CAPABILITIES.legacyTheme,
        ])
      );

      for (const name of [
        DESKTOP_CAPABILITIES.theme,
        DESKTOP_CAPABILITIES.legacyTheme,
      ]) {
        const iter = stream(capabilities, name)
          .observe({})
          [Symbol.asyncIterator]();
        expect((await iter.next()).value).toEqual({
          effective: "dark",
          mode: "dark",
          revision: 3,
        });
      }

      // Non-theme desktop surfaces remain unavailable
      await expect(
        unary(capabilities, DESKTOP_CAPABILITIES.notify).call({ title: "Hi" })
      ).rejects.toMatchObject({
        code: "provider-failure",
        message: expect.stringContaining("desktop-unavailable"),
      });
      await expect(
        unary(capabilities, DESKTOP_CAPABILITIES.clipboardRead).call({})
      ).rejects.toMatchObject({
        code: "provider-failure",
        message: expect.stringContaining("desktop-unavailable"),
      });
    }
  });
});
