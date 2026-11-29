import type { StorageSubscription } from "@foundry/core/storage";
import { ReentrantCallError } from "@foundry/lib/turns";
import {
  type CapabilitiesOf,
  InvalidWorkspaceInputError,
  type ObservedFacts,
  type WorkspaceExtension,
  type WorkspaceFile,
  WorkspaceNotFoundError,
  type WorkspaceRegistration,
  type WorkspaceSourceAdapter,
  Workspaces,
  type WriteOutcome,
} from "@foundry/workspaces";
import { directory } from "@foundry/workspaces/node";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { describe, expect, expectTypeOf, it } from "vitest";
import { memorySource } from "./helpers/catalog";
import { makeRoot } from "./helpers/disk";
import { digestOf, host, memory, one as single } from "./helpers/host";

describe("extensions", () => {
  it("composes extensions in order, starts and stops them around each open, and unwinds a failed start", async () => {
    const events: string[] = [];
    const reported: string[] = [];
    const tag = Symbol("tag");
    const failing: { start: boolean } = { start: false };
    const hub = new Workspaces({
      onError: (error) => {
        reported.push((error as Error).message);
      },
    })
      .extend(memorySource({ "a.md": "a" }))
      .extend({
        applies: () => true,
        attach: ({ registration }) => ({
          capabilities: { [tag]: registration.name, label: "first" },
          start: () => {
            events.push("first:start");
          },
          stop: () => {
            events.push("first:stop");
            if (failing.start) {
              throw new Error("first stop failed");
            }
          },
        }),
        name: "first",
      })
      .extend({
        applies: () => true,
        attach: ({ capabilities }) => ({
          capabilities: { seen: `saw ${String(capabilities.label)}` },
          start: () => {
            events.push("second:start");
            if (failing.start) {
              throw new Error("second start failed");
            }
          },
          stop: () => {
            events.push("second:stop");
          },
        }),
        name: "second",
      })
      .extend({ applies: () => false, name: "inert", ref: "mem" });

    const one = await hub.load({ mem: "one" });
    expect(one.seen, "later sees earlier").toBe("saw first");
    expect(Reflect.get(one, tag), "symbol capability").toBe("one");
    expect(events, "started").toEqual(["first:start", "second:start"]);
    await hub.close(one.id);
    await hub.close(one.id);
    expect(events.slice(2), "stopped in reverse").toEqual([
      "second:stop",
      "first:stop",
    ]);
    const reopened = await hub.open(one.id);
    expect(reopened, "reopen builds a new instance").not.toBe(one);
    await hub.closeAll();

    events.length = 0;
    failing.start = true;
    await expect(hub.load({ mem: "two" }), "failed start").rejects.toThrow(
      "second start failed"
    );
    expect(events, "unwound").toEqual([
      "first:start",
      "second:start",
      "second:stop",
      "first:stop",
    ]);
    expect(reported, "cleanup failure reported").toEqual(["first stop failed"]);
    expect(
      (await hub.get({ path: "mem:two" }))?.name,
      "the failed open stays registered"
    ).toBe("two");
  });

  it("lets a start hook close or remove its own workspace, and refuses a bare close", async () => {
    const store = new MemoryWorkspaceStore();
    const stops: string[] = [];
    let mode: "close" | "remove" | "bare" | undefined;
    const hub: Workspaces<
      [ReturnType<typeof memorySource>, WorkspaceExtension]
    > = new Workspaces({ store }).extend(memorySource({})).extend({
      applies: () => true,
      attach: () => ({
        start: async (workspace) => {
          const action = mode;
          mode = undefined;
          if (action === "close") {
            await workspace.close();
          } else if (action === "remove") {
            await workspace.remove();
          } else if (action === "bare") {
            await hub.close(workspace.id);
          }
        },
        stop: (workspace) => {
          stops.push(workspace.source.path);
        },
      }),
      name: "self",
    });

    mode = "close";
    const closed = await hub.load({ mem: "closed" });
    expect(stops, "closed from start").toEqual(["mem:closed"]);
    expect(await hub.open(closed.id), "reopens").not.toBe(closed);

    mode = "remove";
    const removed = await hub.load({ mem: "removed" });
    expect(stops, "removed from start").toEqual(["mem:closed", "mem:removed"]);
    await expect(hub.open(removed.id), "gone").rejects.toThrow(
      WorkspaceNotFoundError
    );

    mode = "bare";
    await expect(hub.load({ mem: "bare" }), "bare close").rejects.toThrow(
      ReentrantCallError
    );
    await hub.closeAll();
  });
});

describe("extension composition", () => {
  it("lets a later extension see earlier capabilities and refuses collisions and class instances", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const labelled = await host()
      .extend({
        applies: () => true,
        attach: ({ capabilities }) => ({
          capabilities: { label: `dir:${String(capabilities.root)}` },
        }),
        name: "labelled",
      })
      .load({ path: root });
    expect(labelled, "sees root").toHaveProperty("label", `dir:${root}`);

    class Greeter {
      readonly greeting = "hi";
    }
    for (const capabilities of [
      { refresh: "nope" },
      { root: "again" },
      new Greeter(),
    ]) {
      await expect(
        host()
          .extend({
            applies: () => true,
            attach: () => ({ capabilities }),
            name: "colliding",
          })
          .load({ path: await makeRoot({}) }),
        JSON.stringify(capabilities)
      ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
    }
  });

  it("skips an extension that names a ref it cannot identify", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const workspaces = new Workspaces()
      .extend({ applies: () => true, name: "lifecycle-only", ref: "path" })
      .extend(directory());

    expect((await workspaces.load({ path: root })).root).toBe(root);
    await workspaces.closeAll();
  });

  it("calls a class-based source adapter with its own receiver", async () => {
    class StatefulAdapter implements WorkspaceSourceAdapter {
      readonly files = new Map<string, string>([["a.txt", "before"]]);
      readonly calls: string[] = [];

      async scan(): Promise<readonly ObservedFacts[]> {
        return Promise.all(
          [...this.files].map(async ([path, text]) => ({
            bytes: new TextEncoder().encode(text).byteLength,
            digest: await digestOf(text),
            extension: "txt",
            kind: "document" as const,
            mime: "text/plain",
            name: path,
            path,
            type: "file" as const,
          }))
        );
      }

      watch(): Promise<StorageSubscription> {
        this.calls.push("watch");
        return Promise.resolve({ close: () => Promise.resolve() });
      }

      writeFile(
        target: WorkspaceFile,
        bytes: Uint8Array
      ): Promise<WriteOutcome> {
        this.files.set(target.path, new TextDecoder().decode(bytes));
        return Promise.resolve({ kind: "written" });
      }

      insertFile(path: string, bytes: Uint8Array): Promise<WriteOutcome> {
        this.files.set(path, new TextDecoder().decode(bytes));
        return Promise.resolve({ kind: "written" });
      }
    }
    const adapter = new StatefulAdapter();
    const workspaces = new Workspaces({ observe: true }).extend(
      memory(() => adapter)
    );

    const workspace = await workspaces.load({ memory: "stateful" });
    const file = single(await workspace.files());
    await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "after",
    });
    await workspace.createFile({ path: "b.txt", text: "created" });

    expect(adapter.calls).toEqual(["watch"]);
    expect(Object.fromEntries(adapter.files)).toEqual({
      "a.txt": "after",
      "b.txt": "created",
    });
    await workspaces.closeAll();
  });

  it("types a conditional extension's capabilities as optional and keeps a capability union intact", async () => {
    const workspaces = new Workspaces().extend(memory()).extend({
      applies: (record: WorkspaceRegistration) => record.source.kind === "x",
      attach: () => ({
        capabilities: { token: "t" } as { readonly token: string },
      }),
      name: "conditional",
    });
    const loaded = await workspaces.load({ memory: "plain" });
    const [listed] = (await workspaces.list()).items;
    expectTypeOf(loaded.token).toEqualTypeOf<string | undefined>();
    expectTypeOf(listed?.token).toEqualTypeOf<string | undefined>();
    expect(loaded.token).toBeUndefined();

    const either: WorkspaceExtension<
      never,
      unknown,
      { readonly alpha: string } | { readonly beta: number },
      true
    > = {
      applies: () => true,
      attach: () => ({ capabilities: { alpha: "a" } }),
      name: "either",
    };
    expectTypeOf<CapabilitiesOf<[typeof either]>>().toEqualTypeOf<
      { readonly alpha: string } | { readonly beta: number }
    >();
    const required: WorkspaceExtension<
      never,
      unknown,
      { readonly token: string }
    > = {
      applies: () => true,
      // @ts-expect-error -- a required capability must be returned by attach()
      attach: () => ({}),
      name: "missing-required",
    };
    expect([either.name, required.name]).toEqual([
      "either",
      "missing-required",
    ]);
    await workspaces.closeAll();
  });
});
