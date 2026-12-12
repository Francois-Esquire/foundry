import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { holdsLock } from "@foundry/lib/node/file-lock";
import { isGone } from "@foundry/lib/node/process-identity";
import type { Layout } from "~/layout";
import { Channel, socketTransport } from "~/process/channel";
import {
  type GenerationProcess,
  identityOf,
  spawnGenerationProcess,
  stopGenerationProcess,
  withTimeout,
} from "~/process/child";
import {
  claimProcess,
  readProcessGenerations,
  STATE_MODE,
} from "~/process/instance";
import {
  CLIENT_NOTIFICATIONS,
  DAEMON_METHODS,
  GENERATION_METHODS,
  GENERATION_NOTIFICATIONS,
  GENERATION_STOP_TIMEOUT_MS,
  type HelloResult,
  lineParamsSchema,
  loadResultSchema,
  PEER_GONE_CODE,
  PROTOCOL,
  RemoteError,
  registerParamsSchema,
  STEWARD_METHODS,
  STEWARD_NOTIFICATIONS,
  STEWARD_RETRY_RETIRING_CODE,
  type StewardGeneration,
  type StewardPeer,
  type StewardReloadResult,
  type StewardStatus,
  startResultSchema,
  stewardPeerCallParamsSchema,
  stewardReloadParamsSchema,
  subscriptionParamsSchema,
} from "~/process/protocol";
import { version } from "../../package.json";

export interface DaemonClock {
  clearTimeout(handle: unknown): void;
  setTimeout(work: () => void, ms: number): unknown;
}

export interface DaemonOptions {
  readonly clock?: DaemonClock;
  readonly generationEntry?: string;
  readonly layout: Layout;
  readonly print?: (line: string) => void;
}

export interface Daemon {
  close(): Promise<void>;
  readonly closed: Promise<void>;
  idle(): Promise<{ readonly scheduled: boolean }>;
  readonly pid: number;
  readonly socket: string;
}

interface Client {
  readonly channel: Channel;
  readonly subscriptions: Set<string>;
}

interface SwapRequest {
  readonly ensureOnly?: boolean;
  readonly fingerprint?: string;
  readonly force?: boolean;
  readonly params?: unknown;
  readonly reason: string;
  readonly sender?: GenerationProcess;
}

const STOP_MS = GENERATION_STOP_TIMEOUT_MS;
const READY_MS = 120_000;
const REPLACE_MIN_MS = 1000;
const REPLACE_MAX_MS = 30_000;
const STABLE_MS = 30_000;
const CLAIM_CHECK_MS = 5000;
const STOPPING_MSG =
  "the Marbles process is stopping; retry once it has exited";

const defaultEntry = (): string =>
  fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "./generation.ts" : "./generation.js",
      import.meta.url
    )
  );

const msg = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const codedError = (code: string, text: string): Error =>
  Object.assign(new Error(text), { code });

async function everyOf<T>(
  items: readonly T[],
  step: (item: T) => unknown
): Promise<void> {
  const settled = await Promise.allSettled(items.map((item) => step(item)));
  const failed = settled.find(
    (r): r is PromiseRejectedResult => r.status === "rejected"
  );
  if (failed !== undefined) {
    throw failed.reason;
  }
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const { layout } = options;
  const print = options.print ?? (() => undefined);
  const safePrint = (line: string): void => {
    try {
      print(line);
      // biome-ignore lint/suspicious/noEmptyBlockStatements: background log callbacks must not cause unhandled rejections.
    } catch {}
  };
  const script = options.generationEntry ?? defaultEntry();
  mkdirSync(dirname(layout.state), { mode: STATE_MODE, recursive: true });
  mkdirSync(layout.state, { mode: STATE_MODE, recursive: true });
  chmodSync(layout.state, STATE_MODE);
  const priorGenerations = readProcessGenerations(layout.state);
  const claim = claimProcess(layout.state, {
    artifacts: layout.artifacts,
    host: "daemon",
    socket: layout.socket,
    version,
  });
  const clock: DaemonClock = options.clock ?? {
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
  };

  let nextId = 1;
  const orphans: StewardGeneration[] = [];
  for (const prior of priorGenerations) {
    if (
      prior.pid > 0 &&
      prior.started !== null &&
      !isGone({ pid: prior.pid, started: prior.started })
    ) {
      orphans.push({ ...prior, role: "retiring" });
      const numericId = Number(prior.id);
      if (Number.isInteger(numericId) && numericId >= nextId) {
        nextId = numericId + 1;
      }
    }
  }
  const generations = new Set<GenerationProcess>();
  let current: GenerationProcess | undefined;
  let refusedFingerprint: string | undefined;
  let lastFailure: string | undefined;
  const clients = new Set<Client>();
  const sockets = new Set<Socket>();
  let closing: Promise<void> | undefined;
  let stopping = false;
  let swapRunning = false;
  let replaceTimer: unknown;
  let replaceDelay = REPLACE_MIN_MS;
  let turn: Promise<unknown> = Promise.resolve();
  let ensuring: Promise<GenerationProcess> | undefined;
  const lockPath = join(layout.state, "locks", "process");

  const hello: HelloResult = {
    artifacts: layout.artifacts,
    pid: process.pid,
    protocol: PROTOCOL,
    startedAt: claim.startedAt,
    state: layout.state,
    version,
  };

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = turn.then(work);
    turn = next.catch(() => undefined);
    return next;
  };

  const liveList = (): GenerationProcess[] =>
    [...generations]
      .filter((gen) => gen.exit === undefined)
      .sort((a, b) => Number(b.id) - Number(a.id));

  const pruneOrphans = (): boolean => {
    const before = orphans.length;
    for (let i = orphans.length - 1; i >= 0; i -= 1) {
      const orphan = orphans[i];
      if (
        orphan === undefined ||
        orphan.started === null ||
        isGone({ pid: orphan.pid, started: orphan.started })
      ) {
        orphans.splice(i, 1);
      }
    }
    return orphans.length !== before;
  };

  const liveSnapshots = (): StewardGeneration[] => {
    pruneOrphans();
    return [
      ...liveList().map((gen) => ({
        id: gen.id,
        ...identityOf(gen),
        role: gen.role,
      })),
      ...orphans,
    ];
  };

  const retiringPeers = (exclude?: GenerationProcess): StewardPeer[] =>
    liveList()
      .filter((gen) => gen !== exclude && gen.role === "retiring")
      .map((gen) => ({ id: gen.id, ...identityOf(gen) }));

  const claimGone = (): boolean => {
    if (holdsLock(lockPath)) {
      return false;
    }
    safePrint("[marbles] the claim at the state root is gone; stopping");
    close({ claimLost: true }).catch(() => undefined);
    return true;
  };

  const syncStatus = (): void => {
    if (closing !== undefined) {
      return;
    }
    try {
      if (!claim.updateGenerations(liveSnapshots())) {
        safePrint("[marbles] the claim at the state root is gone; stopping");
        close({ claimLost: true }).catch(() => undefined);
      }
      // biome-ignore lint/suspicious/noEmptyBlockStatements: mirroring to process.json is best-effort.
    } catch {}
  };

  const notifyPeers = (): void => {
    current?.channel?.notify(STEWARD_NOTIFICATIONS.peers, {
      peers: retiringPeers(current),
    });
  };

  const ask = (gen: GenerationProcess, method: string, params?: unknown) => {
    if (gen.exit !== undefined || !gen.channel?.open) {
      return Promise.reject(
        new Error(
          `engine generation ${gen.id} is gone${gen.exit ? `: ${gen.exit.why}` : ""}`
        )
      );
    }
    return gen.channel.request(method, params).catch((error: unknown) => {
      if (gen.exit !== undefined) {
        throw new Error(`engine generation ${gen.id} exited: ${gen.exit.why}`, {
          cause: error,
        });
      }
      throw error;
    });
  };

  function scheduleReplace(reason: string, died?: GenerationProcess): void {
    if (stopping || closing !== undefined || claimGone()) {
      return;
    }
    if (died?.since !== undefined && Date.now() - died.since >= STABLE_MS) {
      replaceDelay = REPLACE_MIN_MS;
    }
    const delay = replaceDelay;
    replaceDelay = Math.min(replaceDelay * 2, REPLACE_MAX_MS);
    clock.clearTimeout(replaceTimer);
    safePrint(
      `[marbles] ${reason}; the next engine generation starts in ${String(delay)}ms`
    );
    replaceTimer = clock.setTimeout(() => {
      replaceTimer = undefined;
      runSwap({ force: true, reason }).catch((error: unknown) =>
        safePrint(`[marbles] no switch: ${msg(error)}`)
      );
    }, delay);
  }

  function onExit(
    gen: GenerationProcess,
    exit: { readonly clean: boolean; readonly why: string }
  ): void {
    if (gen.exit !== undefined) {
      return;
    }
    gen.exit = exit;
    gen.channel?.close();
    gen.channel = undefined;
    gen.registered.reject(new Error(exit.why));
    gen.started.reject(new Error(exit.why));
    generations.delete(gen);
    syncStatus();
    if (closing !== undefined || stopping) {
      return;
    }
    if (gen === current && gen.role !== "retiring") {
      current = undefined;
      safePrint(`[marbles] engine generation ${gen.id} exited: ${exit.why}`);
      scheduleReplace("the engine generation exited", gen);
    } else if (gen.role === "retiring") {
      notifyPeers();
      if (!exit.clean) {
        safePrint(
          `[marbles] retired engine generation ${gen.id} died: ${exit.why}`
        );
        scheduleReplace("a retired engine generation died");
      }
    }
  }

  function spawnGeneration(): GenerationProcess {
    const id = String(nextId);
    nextId += 1;
    const gen = spawnGenerationProcess({
      cwd: layout.state,
      home: layout.home,
      id,
      onExit,
      safePrint,
      script,
      socket: layout.socket,
    });
    generations.add(gen);
    syncStatus();
    return gen;
  }

  async function loadCandidate(
    candidate: GenerationProcess,
    previousAlive: boolean
  ) {
    try {
      await withTimeout(
        Promise.race([
          candidate.registered.promise,
          candidate.exited.then(() => {
            throw new Error(candidate.exit?.why ?? "it exited");
          }),
        ]),
        READY_MS,
        "starting the engine generation"
      );
      const loaded = loadResultSchema.parse(
        await withTimeout(
          ask(candidate, GENERATION_METHODS.load, { replacing: previousAlive }),
          READY_MS,
          "loading the workspaces"
        )
      );
      if (loaded.identity !== undefined) {
        candidate.identity = loaded.identity;
        syncStatus();
      }
      return loaded.ok
        ? { ok: true as const }
        : {
            details: loaded.details,
            error: loaded.error ?? "candidate failed to load",
            fingerprint: loaded.fingerprint,
            ok: false as const,
          };
    } catch (error) {
      return { error: msg(error), ok: false as const };
    }
  }

  async function retirePrevious(
    previous: GenerationProcess,
    successor: StewardPeer
  ): Promise<void> {
    previous.role = "retiring";
    syncStatus();
    try {
      await withTimeout(
        ask(previous, GENERATION_METHODS.retire, { successor }),
        STOP_MS,
        `retiring engine generation ${previous.id}`
      );
    } catch (error) {
      safePrint(`[marbles] ${msg(error)}; stopping it`);
      await stopGenerationProcess(previous, safePrint);
    }
  }

  async function failStart(
    candidate: GenerationProcess,
    why: string,
    details?: unknown
  ): Promise<StewardReloadResult> {
    candidate.started.reject(new Error(why));
    const replacing = current === candidate;
    if (replacing) {
      current = undefined;
    }
    await stopGenerationProcess(candidate, safePrint);
    if (replacing) {
      lastFailure = why;
      scheduleReplace("the engine generation did not start");
    }
    return {
      ...(details === undefined ? {} : { details }),
      error: why,
      ok: false,
    };
  }

  async function startCandidate(
    candidate: GenerationProcess,
    params: unknown
  ): Promise<StewardReloadResult> {
    let outcome: ReturnType<typeof startResultSchema.parse>;
    try {
      outcome = startResultSchema.parse(
        await withTimeout(
          ask(candidate, GENERATION_METHODS.start, {
            ...(params === undefined ? {} : { params }),
            peers: retiringPeers(candidate),
          }),
          READY_MS,
          "starting the workspaces"
        )
      );
    } catch (error) {
      return await failStart(candidate, msg(error));
    }
    if (!outcome.ok) {
      return await failStart(
        candidate,
        outcome.error ?? "candidate failed to start",
        outcome.details
      );
    }
    candidate.since = Date.now();
    lastFailure = undefined;
    candidate.started.resolve();
    syncStatus();
    notifyPeers();
    safePrint(`[marbles] engine generation ${candidate.id} is current`);
    if (outcome.retry === true) {
      scheduleReplace(
        outcome.error ?? "the engine generation requested a retry"
      );
    }
    return {
      ...(outcome.details === undefined ? {} : { details: outcome.details }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      id: candidate.id,
      ok: true,
      ...identityOf(candidate),
    };
  }

  async function swapOnce(request: SwapRequest): Promise<StewardReloadResult> {
    const previous = current;
    const previousAlive = previous !== undefined && previous.exit === undefined;
    const candidate = spawnGeneration();
    safePrint(
      `[marbles] engine generation ${candidate.id} starting: ${request.reason}`
    );
    const loaded = await loadCandidate(candidate, previousAlive);
    if (!loaded.ok) {
      refusedFingerprint = previousAlive
        ? (request.fingerprint ?? loaded.fingerprint)
        : undefined;
      safePrint(
        `[marbles] engine generation ${candidate.id} did not take over: ${loaded.error}`
      );
      await stopGenerationProcess(candidate, safePrint);
      if (!previousAlive) {
        lastFailure = loaded.error;
        scheduleReplace("the engine generation did not load");
      }
      return {
        ...(loaded.details === undefined ? {} : { details: loaded.details }),
        error: loaded.error,
        ok: false,
      };
    }
    refusedFingerprint = undefined;
    current = candidate;
    candidate.role = "current";
    const peer: StewardPeer = { id: candidate.id, ...identityOf(candidate) };
    if (previousAlive && previous !== undefined) {
      await retirePrevious(previous, peer);
    } else {
      syncStatus();
    }
    return await startCandidate(candidate, request.params);
  }

  function runSwap(request: SwapRequest): Promise<StewardReloadResult> {
    return inTurn(async () => {
      if (stopping) {
        throw codedError("not_ready", STOPPING_MSG);
      }
      if (request.ensureOnly === true) {
        const alive = await readyCurrent();
        if (alive !== undefined) {
          return { id: alive.id, ok: true, ...identityOf(alive) };
        }
      }
      if (request.sender !== undefined && request.sender !== current) {
        return { ok: false, superseded: true };
      }
      if (
        request.force !== true &&
        request.fingerprint !== undefined &&
        request.fingerprint === refusedFingerprint
      ) {
        return {
          error: "fingerprint previously refused",
          ok: false,
          refused: true,
        };
      }
      swapRunning = true;
      try {
        return await swapOnce(request);
      } finally {
        swapRunning = false;
      }
    });
  }

  async function readyCurrent(): Promise<GenerationProcess | undefined> {
    const target = current;
    if (target === undefined || target.exit !== undefined) {
      return undefined;
    }
    try {
      await target.started.promise;
    } catch {
      return undefined;
    }
    return current === target && target.exit === undefined ? target : undefined;
  }

  async function recoverCurrent(): Promise<GenerationProcess> {
    if (stopping) {
      throw codedError("not_ready", STOPPING_MSG);
    }
    if (swapRunning) {
      await turn;
      const afterSwap = await readyCurrent();
      if (afterSwap !== undefined) {
        return afterSwap;
      }
    }
    if (stopping) {
      throw codedError("not_ready", STOPPING_MSG);
    }
    if (replaceTimer !== undefined) {
      throw codedError(
        "not_ready",
        lastFailure ??
          "no engine generation is running; replacement is scheduled"
      );
    }
    const outcome = await runSwap({
      ensureOnly: true,
      force: true,
      reason: "serving client request",
    });
    const started = outcome.ok ? await readyCurrent() : undefined;
    if (started === undefined) {
      throw codedError(
        "not_ready",
        outcome.error ?? "no engine generation is running"
      );
    }
    return started;
  }

  async function ensureCurrent(): Promise<GenerationProcess> {
    if (stopping) {
      if (
        current !== undefined &&
        current.exit === undefined &&
        current.channel?.open
      ) {
        return current;
      }
      throw codedError("not_ready", STOPPING_MSG);
    }
    const existing = await readyCurrent();
    if (existing !== undefined) {
      return existing;
    }
    if (ensuring === undefined) {
      ensuring = recoverCurrent().finally(() => {
        ensuring = undefined;
      });
    }
    return await ensuring;
  }

  async function forwardToCurrent(
    method: string,
    params: unknown
  ): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const target = await ensureCurrent();
      try {
        return await ask(target, GENERATION_METHODS.clientRequest, {
          method,
          ...(params === undefined ? {} : { params }),
        });
      } catch (error) {
        if (
          attempt === 0 &&
          error instanceof RemoteError &&
          error.code === STEWARD_RETRY_RETIRING_CODE
        ) {
          if (swapRunning) {
            await turn;
          }
          continue;
        }
        throw error;
      }
    }
    throw codedError(
      "not_ready",
      "request could not be delivered to an engine generation"
    );
  }

  async function handlePeerCall(params: unknown): Promise<unknown> {
    const parsed = stewardPeerCallParamsSchema.parse(params);
    const peer = liveList().find((gen) => gen.id === parsed.genId);
    if (peer === undefined || !peer.channel?.open) {
      throw codedError(
        PEER_GONE_CODE,
        `peer generation ${parsed.genId} is gone`
      );
    }
    try {
      const request = peer.channel.request(GENERATION_METHODS.peerRequest, {
        method: parsed.method,
        ...(parsed.params === undefined ? {} : { params: parsed.params }),
      });
      const timeoutMs = parsed.timeoutMs ?? READY_MS;
      return await (timeoutMs === 0
        ? request
        : withTimeout(
            request,
            timeoutMs,
            `peer call ${parsed.method} to generation ${parsed.genId}`
          ));
    } catch (error) {
      if (peer.exit !== undefined || !peer.channel?.open) {
        throw codedError(
          PEER_GONE_CODE,
          `peer generation ${parsed.genId} exited before replying`
        );
      }
      throw error;
    }
  }

  function notifySubscribers(
    id: string,
    method: string,
    payload: unknown
  ): void {
    for (const each of clients) {
      if (each.subscriptions.has(id)) {
        each.channel.notify(method, payload);
      }
    }
  }

  function relayNotification(
    gen: GenerationProcess,
    method: string,
    params: unknown
  ): void {
    if (method === GENERATION_NOTIFICATIONS.line) {
      const parsed = lineParamsSchema.safeParse(params);
      if (!parsed.success) {
        return;
      }
      safePrint(
        `[${parsed.data.id ?? `generation ${gen.id}`}] ${parsed.data.line}`
      );
      if (parsed.data.id !== undefined) {
        notifySubscribers(
          parsed.data.id,
          CLIENT_NOTIFICATIONS.line,
          parsed.data
        );
      }
      return;
    }
    if (method === GENERATION_NOTIFICATIONS.workspace) {
      const parsed = subscriptionParamsSchema.safeParse(params);
      if (parsed.success) {
        notifySubscribers(
          parsed.data.id,
          CLIENT_NOTIFICATIONS.workspace,
          params
        );
      }
    }
  }

  function handleGenRequest(
    gen: GenerationProcess,
    method: string,
    params: unknown
  ): Promise<unknown> {
    if (method === STEWARD_METHODS.reload) {
      const parsed = stewardReloadParamsSchema.parse(params ?? {});
      return runSwap({
        ...(parsed.fingerprint === undefined
          ? {}
          : { fingerprint: parsed.fingerprint }),
        ...(parsed.force === undefined ? {} : { force: parsed.force }),
        ...(parsed.params === undefined ? {} : { params: parsed.params }),
        reason: parsed.reason ?? "reload requested",
        sender: gen,
      });
    }
    if (method === STEWARD_METHODS.peerCall) {
      return handlePeerCall(params);
    }
    return Promise.reject(
      codedError("unknown_command", `unknown steward method "${method}"`)
    );
  }

  function answerClient(
    client: Client,
    method: string,
    params: unknown
  ): Promise<unknown> {
    switch (method) {
      case DAEMON_METHODS.hello:
        return Promise.resolve(hello);
      case DAEMON_METHODS.status:
        return Promise.resolve({
          generations: liveSnapshots(),
          pid: process.pid,
          startedAt: claim.startedAt,
        } satisfies StewardStatus);
      case DAEMON_METHODS.subscribe:
        client.subscriptions.add(subscriptionParamsSchema.parse(params).id);
        return Promise.resolve(undefined);
      case DAEMON_METHODS.unsubscribe:
        client.subscriptions.delete(subscriptionParamsSchema.parse(params).id);
        return Promise.resolve(undefined);
      case DAEMON_METHODS.shutdown:
        stopping = true;
        current?.channel?.notify(STEWARD_NOTIFICATIONS.stopping);
        setImmediate(() => {
          close().catch(() => undefined);
        });
        return Promise.resolve(undefined);
      default:
        return forwardToCurrent(method, params);
    }
  }

  function registerGeneration(
    token: string,
    channel: Channel
  ): GenerationProcess {
    const found = [...generations].find((gen) => gen.token === token);
    if (found === undefined) {
      throw new Error("no engine generation was spawned with this token");
    }
    if (found.channel !== undefined) {
      throw new Error(`engine generation ${found.id} has registered already`);
    }
    found.channel = channel;
    found.registered.resolve(channel);
    return found;
  }

  function onConnection(socket: Socket): void {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let gen: GenerationProcess | undefined;
    const client: Client = {
      channel: new Channel(socketTransport(socket), {
        notification(method, params) {
          if (gen?.channel === client.channel) {
            relayNotification(gen, method, params);
          }
        },
        request(method, params) {
          if (gen !== undefined) {
            return handleGenRequest(gen, method, params);
          }
          if (method === DAEMON_METHODS.register) {
            gen = registerGeneration(
              registerParamsSchema.parse(params).token,
              client.channel
            );
            clients.delete(client);
            return Promise.resolve({ id: gen.id });
          }
          return answerClient(client, method, params);
        },
      }),
      subscriptions: new Set(),
    };
    clients.add(client);
    client.channel.closed
      .then((reason) => {
        clients.delete(client);
        if (reason !== undefined) {
          safePrint(
            gen === undefined
              ? `[marbles] a client's connection failed: ${reason.message}`
              : `[generation ${gen.id}] its connection failed: ${reason.message}`
          );
        }
      })
      .catch(() => undefined);
  }

  const closed = Promise.withResolvers<void>();
  const server: Server = createServer(onConnection);
  const claimCheck = setInterval(() => {
    if (!claimGone() && pruneOrphans()) {
      syncStatus();
    }
  }, CLAIM_CHECK_MS);
  claimCheck.unref();
  if (orphans.length > 0) {
    syncStatus();
  }

  try {
    if (existsSync(layout.socket)) {
      rmSync(layout.socket, { force: true });
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(layout.socket, () => {
        server.off("error", reject);
        resolve();
      });
    });
    chmodSync(layout.socket, 0o600);
    print(`[marbles] pid ${String(process.pid)} · ${layout.socket}`);
    runSwap({ force: true, reason: "the Marbles process started" }).catch(
      (error: unknown) => safePrint(`[marbles] not hosted again: ${msg(error)}`)
    );
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }

  function close({ claimLost = false } = {}): Promise<void> {
    closing ??= (async () => {
      stopping = true;
      clearInterval(claimCheck);
      clock.clearTimeout(replaceTimer);
      replaceTimer = undefined;
      let failure: { readonly error: unknown } | undefined;
      const attempt = async (step: () => unknown): Promise<void> => {
        try {
          await step();
        } catch (error) {
          failure ??= { error };
        }
      };
      await attempt(() => print("[marbles] stopping"));
      await attempt(() =>
        everyOf([...generations], (gen) => stopGenerationProcess(gen, print))
      );
      await attempt(() =>
        everyOf([...clients], (client) => client.channel.close())
      );
      await attempt(() => everyOf([...sockets], (socket) => socket.destroy()));
      if (claimLost) {
        await attempt(() => server.unref());
      } else {
        await attempt(
          () => new Promise<void>((resolve) => server.close(() => resolve()))
        );
        await attempt(() => rmSync(layout.socket, { force: true }));
      }
      await attempt(() => claim.release());
      closed.resolve();
      if (failure !== undefined) {
        throw failure.error;
      }
    })();
    return closing;
  }

  return {
    close: () => close(),
    closed: closed.promise,
    async idle() {
      for (;;) {
        const waited = turn;
        await waited;
        if (turn === waited) {
          return { scheduled: replaceTimer !== undefined };
        }
      }
    },
    pid: process.pid,
    socket: layout.socket,
  };
}
