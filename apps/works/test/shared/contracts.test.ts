import { describe, expect, it, vi } from "vitest";
import { forwardRpcPort, RPC_CHANNELS } from "~/shared/rpc";
import {
  isThemeAppearance,
  isThemeMode,
  THEME_APPEARANCES,
  THEME_MODES,
} from "~/shared/theme";
import {
  createWindowBridge,
  WINDOW_CHANNELS,
  type WindowInvoke,
} from "~/shared/window-bridge";

describe("theme validators", () => {
  it("accepts only declared theme modes", () => {
    for (const mode of THEME_MODES) {
      expect(isThemeMode(mode), mode).toBe(true);
    }
    for (const invalid of ["system", "sepia", "", null, undefined, 0]) {
      expect(isThemeMode(invalid), String(invalid)).toBe(false);
    }
  });

  it("accepts only declared theme appearances", () => {
    for (const appearance of THEME_APPEARANCES) {
      expect(isThemeAppearance(appearance), appearance).toBe(true);
    }
    for (const invalid of ["auto", "system", "", null, undefined, 1]) {
      expect(isThemeAppearance(invalid), String(invalid)).toBe(false);
    }
  });
});

describe("createWindowBridge", () => {
  it("routes each operation to its channel", async () => {
    const invoke = vi.fn<WindowInvoke>(async () => undefined);
    const bridge = createWindowBridge(invoke);

    await bridge.minimize();
    await bridge.close();
    await bridge.setFullscreen(true);

    expect(invoke.mock.calls).toEqual([
      [WINDOW_CHANNELS.minimize],
      [WINDOW_CHANNELS.close],
      [WINDOW_CHANNELS.setFullscreen, { fullscreen: true }],
    ]);
  });

  it("returns the reported mode and falls back to normal", async () => {
    const reported = createWindowBridge(async () => "fullscreen");
    const garbage = createWindowBridge(async () => "sideways");

    expect(await reported.mode()).toBe("fullscreen");
    expect(await garbage.mode()).toBe("normal");
  });
});

const ownWindow = { name: "own" };
const port = { name: "port" } as unknown as MessagePort;

describe("forwardRpcPort", () => {
  it("forwards the port from the window's own start message", () => {
    const forward = vi.fn();

    const result = forwardRpcPort(
      { data: RPC_CHANNELS.clientStart, ports: [port], source: ownWindow },
      ownWindow,
      forward
    );

    expect(result).toBe(true);
    expect(forward).toHaveBeenCalledWith(port);
  });

  it("ignores messages from another source, name, or port count", () => {
    const forward = vi.fn();
    const cases = [
      { data: RPC_CHANNELS.clientStart, ports: [port], source: { name: "x" } },
      { data: "something-else", ports: [port], source: ownWindow },
      { data: RPC_CHANNELS.clientStart, ports: [], source: ownWindow },
      {
        data: RPC_CHANNELS.clientStart,
        ports: [port, port],
        source: ownWindow,
      },
    ];

    for (const event of cases) {
      expect(forwardRpcPort(event, ownWindow, forward)).toBe(false);
    }
    expect(forward).not.toHaveBeenCalled();
  });
});
