import { withAbort } from "@foundry/lib/abort";
import { globToRegExp } from "@foundry/lib/glob";
import { startScript } from "@foundry/lib/testing";
import { describe, expect, it } from "vitest";

describe("withAbort", () => {
  it("passes work through, and rejects with the signal's or a supplied reason, even one that throws", async () => {
    const { signal } = new AbortController();
    const failure = new Error("failed");
    await expect(
      withAbort(Promise.resolve("done"), signal),
      "result"
    ).resolves.toBe("done");
    await expect(
      withAbort(Promise.reject(failure), signal),
      "rejection"
    ).rejects.toBe(failure);

    const never = new Promise<never>(() => undefined);
    const controller = new AbortController();
    const stopped = new Error("stopped");
    const racing = withAbort(never, controller.signal);
    controller.abort(stopped);
    await expect(racing, "mid-flight").rejects.toBe(stopped);

    const custom = new Error("custom");
    const other = new AbortController();
    const supplied = withAbort(never, other.signal, () => custom);
    const boom = new Error("reason failed");
    const throwing = withAbort(never, other.signal, () => {
      throw boom;
    });
    other.abort();
    await expect(supplied, "supplied reason").rejects.toBe(custom);
    await expect(throwing, "reason that throws").rejects.toBe(boom);
  });

  it("rejects an already aborted signal and absorbs the work's later rejection", async () => {
    const reason = new Error("already stopped");
    const late = Promise.reject(new Error("late"));
    await expect(withAbort(late, AbortSignal.abort(reason))).rejects.toBe(
      reason
    );
  });
});

describe("globToRegExp", () => {
  function sequence(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
  }
  const PATTERN_PIECES = [
    "a",
    "b",
    ".",
    "/",
    "*",
    "**",
    "**/",
    "?",
    "{a,b}",
    "{a*,**/b}",
    "{x}",
    "{",
    "}",
    ",",
  ];
  const PATH_PIECES = ["a", "b", ".", "/", "x", "{", "}", ",", "\n"];

  it("matches exactly what the equivalent backtracking regex matches", () => {
    const next = sequence(7);
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)] as T;
    for (let round = 0; round < 3000; round += 1) {
      const pattern = Array.from({ length: 1 + Math.floor(next() * 6) }, () =>
        pick(PATTERN_PIECES)
      ).join("");
      const glob = globToRegExp(pattern);
      const reference = new RegExp(glob.source);
      for (let probe = 0; probe < 8; probe += 1) {
        const path = Array.from({ length: Math.floor(next() * 8) }, () =>
          pick(PATH_PIECES)
        ).join("");
        expect([pattern, path, glob.test(path)]).toEqual([
          pattern,
          path,
          reference.test(path),
        ]);
      }
    }
  });

  it("reads a path one UTF-16 code unit at a time, as the regex does", () => {
    for (const [pattern, path] of [
      ["file?.ts", "file\u{1F600}.ts"],
      ["file??.ts", "file\u{1F600}.ts"],
      ["*.ts", "\u{1F600}.ts"],
      ["**", "a\nb"],
      ["**/*.ts", "a b/c.ts"],
      ["*", "a\rb"],
    ] as const) {
      const glob = globToRegExp(pattern);
      expect([pattern, glob.test(path)]).toEqual([
        pattern,
        new RegExp(glob.source).test(path),
      ]);
    }
  });

  it("keeps matching linear when wildcards overlap", () => {
    const path = Array.from({ length: 16 }, () => "a".repeat(255)).join("/");
    expect(globToRegExp("**a**a**a**a**b").test(path)).toBe(false);
    expect(globToRegExp("*a*a*a*a*a*a*b").test("a".repeat(255))).toBe(false);
  });

  it("matches a brace with more alternatives than one call takes arguments", () => {
    const glob = globToRegExp(`a{${",".repeat(200_000)}}b`);
    expect([glob.test("ab"), glob.test("axb")]).toEqual([true, false]);
  });
});

describe("startScript", () => {
  it("reads lines in order, then the exit", async () => {
    const child = await startScript(
      'console.log("one"); console.log(process.argv[2]);',
      ["two"]
    );
    try {
      expect([await child.line(), await child.line()]).toEqual(["one", "two"]);
      await child.exited();
    } finally {
      await child.stop();
    }
  });

  it("rejects the wait at once for a script that fails before printing", async () => {
    const child = await startScript('throw new Error("broken");', []);
    try {
      await expect(child.line(), "line").rejects.toThrow("exited with 1");
      await expect(child.exited(), "exit").rejects.toThrow("exited with 1");
    } finally {
      await child.stop();
    }
  });

  it("kills, after a grace period, a script that ignores SIGTERM", async () => {
    const child = await startScript(
      'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
      []
    );
    try {
      expect(await child.line()).toBe("ready");
      await child.stop(200);
      await expect(child.exited(1000)).rejects.toThrow("exited with null");
    } finally {
      await child.stop(0);
    }
  });

  it("leaves the next line to the next wait after a wait times out, and bounds a wait on a script that hangs", async () => {
    const child = await startScript(
      'setTimeout(() => console.log("late"), 300); setInterval(() => {}, 1000);',
      []
    );
    try {
      await expect(child.line(50), "timed out").rejects.toThrow(
        "child script: no line in 50 ms"
      );
      expect(await child.line(), "next wait").toBe("late");
      await expect(child.exited(50), "exit wait").rejects.toThrow(
        "child script: no exit in 50 ms"
      );
    } finally {
      await child.stop();
    }
    await expect(child.exited(1000), "killed").rejects.toThrow(
      "exited with null"
    );
  });
});
