import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { holdsLock } from "@foundry/lib/node/file-lock";
import { isGone } from "@foundry/lib/node/process-identity";
import { distUrl } from "~/dist-layout";
import { type Layout, layoutEnvironment } from "~/paths";
import {
  Channel,
  type RequestOptions,
  socketTransport,
} from "~/process/channel";
import {
  type GenerationProcess,
  identityOf,
  spawnGenerationProcess,
  stopGenerationProcess,
} from "~/process/child";
import {
  claimProcess,
  readProcessGenerations,
  STORAGE_MODE,
} from "~/process/instance";
import {
  DAEMON_METHODS,
  GENERATION_METHODS,
  GENERATION_STOP_TIMEOUT_MS,
  type HelloResult,
  loadResultSchema,
  MAX_LINE_BYTES,
  PEER_GONE_CODE,
  PEER_TIMEOUT_CODE,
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
  stewardLogParamsSchema,
  stewardNotifyParamsSchema,
  stewardPeerCallParamsSchema,
  stewardReloadParamsSchema,
} from "~/process/protocol";
import { codedError, errorMessage, withTimeout } from "~/process/transport";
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
  readonly id: string;
  readonly socket: Socket;
}

interface SwapRequest {
  readonly ensureOnly?: boolean;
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
const MAX_RETIRING_RETRIES = 3;
const MAX_START_RETRIES = 5;
const MAX_CLIENT_BUFFER_BYTES = 2 * MAX_LINE_BYTES;
const STOPPING_MSG =
  "the Marbles process is stopping; retry once it has exited";

const defaultEntry = (): string => {
  if (import.meta.url.endsWith(".ts")) {
    return fileURLToPath(new URL("./generation.ts", import.meta.url));
  }
  return fileURLToPath(distUrl(import.meta.url, "generation.js"));
};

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
  mkdirSync(dirname(layout.marblesDir), {
    mode: STORAGE_MODE,
    recursive: true,
  });
  mkdirSync(layout.marblesDir, { mode: STORAGE_MODE, recursive: true });
  chmodSync(layout.marblesDir, STORAGE_MODE);
  mkdirSync(dirname(layout.workspacesDir), {
    mode: STORAGE_MODE,
    recursive: true,
  });
  mkdirSync(layout.workspacesDir, { mode: STORAGE_MODE, recursive: true });
  chmodSync(layout.workspacesDir, STORAGE_MODE);
  const priorGenerations = readProcessGenerations(layout.marblesDir);
  const claim = claimProcess(layout.marblesDir, {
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
  let lastFailure: string | undefined;
  let nextClientId = 1;
  const clients = new Map<string, Client>();
  const sockets = new Set<Socket>();
  let closing: Promise<void> | undefined;
  let stopping = false;
  let swapRunning = false;
  let replaceTimer: unknown;
  let replaceDelay = REPLACE_MIN_MS;
  let startRetryCount = 0;
  let turn: Promise<unknown> = Promise.resolve();
  let ensuring: Promise<GenerationProcess> | undefined;
  const lockPath = layout.lockFile("process");

  const hello: HelloResult = {
    artifacts: layout.artifacts,
    pid: process.pid,
    protocol: PROTOCOL,
    startedAt: claim.startedAt,
    state: layout.marblesDir,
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
    safePrint("[marbles] the claim at the Marbles directory is gone; stopping");
    close({ claimLost: true }).catch(() => undefined);
    return true;
  };

  const syncStatus = (): void => {
    if (closing !== undefined) {
      return;
    }
    try {
      if (!claim.updateGenerations(liveSnapshots())) {
        safePrint(
          "[marbles] the claim at the Marbles directory is gone; stopping"
        );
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

  const ask = (
    gen: GenerationProcess,
    method: string,
    params?: unknown,
    requestOptions?: RequestOptions
  ) => {
    if (gen.exit !== undefined || !gen.channel?.open) {
      return Promise.reject(
        new Error(
          `engine generation ${gen.id} is gone${gen.exit ? `: ${gen.exit.why}` : ""}`
        )
      );
    }
    return gen.channel
      .request(method, params, requestOptions)
      .catch((error: unknown) => {
        if (gen.exit !== undefined) {
          throw new Error(
            `engine generation ${gen.id} exited: ${gen.exit.why}`,
            {
              cause: error,
            }
          );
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
        safePrint(`[marbles] no switch: ${errorMessage(error)}`)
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
      }
    }
  }

  function spawnGeneration(): GenerationProcess {
    const id = String(nextId);
    nextId += 1;
    const gen = spawnGenerationProcess({
      cwd: layout.marblesDir,
      env: layoutEnvironment(layout),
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
        await ask(
          candidate,
          GENERATION_METHODS.load,
          { replacing: previousAlive },
          {
            makeTimeoutError: () =>
              new Error("loading the workspaces timed out"),
            timeoutMs: READY_MS,
          }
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
            ok: false as const,
          };
    } catch (error) {
      return { error: errorMessage(error), ok: false as const };
    }
  }

  async function retirePrevious(
    previous: GenerationProcess,
    successor: StewardPeer
  ): Promise<void> {
    previous.role = "retiring";
    syncStatus();
    if (!previous.channel?.open) {
      return;
    }
    try {
      await ask(
        previous,
        GENERATION_METHODS.retire,
        { successor },
        {
          makeTimeoutError: () =>
            new Error(`retiring engine generation ${previous.id} timed out`),
          timeoutMs: STOP_MS,
        }
      );
    } catch (error) {
      safePrint(
        `[marbles] ${errorMessage(error)}; leaving engine generation ${previous.id} to finish retiring`
      );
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
        await ask(
          candidate,
          GENERATION_METHODS.start,
          {
            ...(params === undefined ? {} : { params }),
            peers: retiringPeers(candidate),
          },
          {
            makeTimeoutError: () =>
              new Error("starting the workspaces timed out"),
            timeoutMs: READY_MS,
          }
        )
      );
    } catch (error) {
      return await failStart(candidate, errorMessage(error));
    }
    if (!outcome.ok) {
      return await failStart(
        candidate,
        outcome.error ?? "candidate failed to start",
        outcome.details
      );
    }
    candidate.since = Date.now();
    clock.clearTimeout(replaceTimer);
    replaceTimer = undefined;
    candidate.started.resolve();
    syncStatus();
    notifyPeers();
    safePrint(`[marbles] engine generation ${candidate.id} is current`);
    if (outcome.retry === true) {
      startRetryCount += 1;
      const reason = outcome.error ?? "the engine generation requested a retry";
      lastFailure = reason;
      if (startRetryCount <= MAX_START_RETRIES) {
        scheduleReplace(reason);
      } else {
        safePrint(
          `[marbles] ${reason}; stopping automatic replacement retries after ${String(MAX_START_RETRIES)} attempts`
        );
      }
    } else {
      lastFailure = undefined;
      if (startRetryCount > 0) {
        startRetryCount = 0;
        replaceDelay = REPLACE_MIN_MS;
      }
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
    const previousAlive =
      previous !== undefined &&
      previous.exit === undefined &&
      previous.channel?.open === true;
    const candidate = spawnGeneration();
    safePrint(
      `[marbles] engine generation ${candidate.id} starting: ${request.reason}`
    );
    const loaded = await loadCandidate(candidate, previousAlive);
    if (!loaded.ok) {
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
    current = candidate;
    candidate.role = "current";
    const peer: StewardPeer = { id: candidate.id, ...identityOf(candidate) };
    if (previousAlive && previous !== undefined) {
      await retirePrevious(previous, peer);
    } else {
      if (previous !== undefined && previous.exit === undefined) {
        previous.role = "retiring";
      }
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
      if (request.sender !== undefined) {
        startRetryCount = 0;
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
    if (
      target === undefined ||
      target.exit !== undefined ||
      !target.channel?.open
    ) {
      return undefined;
    }
    try {
      await target.started.promise;
    } catch {
      return undefined;
    }
    return current === target &&
      target.exit === undefined &&
      target.channel?.open
      ? target
      : undefined;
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

  const isRetiringRetry = (error: unknown): boolean =>
    error instanceof RemoteError && error.code === STEWARD_RETRY_RETIRING_CODE;

  async function sendToCurrent(
    clientId: string,
    method: string,
    params: unknown
  ): Promise<unknown> {
    const target = await ensureCurrent();
    if (!clients.has(clientId)) {
      throw codedError("closed", "client disconnected");
    }
    return await ask(target, GENERATION_METHODS.clientRequest, {
      clientId,
      method,
      ...(params === undefined ? {} : { params }),
    });
  }

  async function forwardToCurrent(
    clientId: string,
    method: string,
    params: unknown
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await sendToCurrent(clientId, method, params);
      } catch (error) {
        if (!isRetiringRetry(error) || attempt >= MAX_RETIRING_RETRIES) {
          throw error;
        }
        if (swapRunning) {
          await turn;
        }
      }
    }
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
      return await peer.channel.request(
        GENERATION_METHODS.peerRequest,
        {
          method: parsed.method,
          ...(parsed.params === undefined ? {} : { params: parsed.params }),
        },
        {
          makeTimeoutError: () =>
            codedError(
              PEER_TIMEOUT_CODE,
              `peer call ${parsed.method} to generation ${parsed.genId} timed out`
            ),
          timeoutMs: parsed.timeoutMs ?? READY_MS,
        }
      );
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

  function relayNotification(method: string, params: unknown): void {
    if (method === STEWARD_NOTIFICATIONS.log) {
      const parsed = stewardLogParamsSchema.safeParse(params);
      if (parsed.success) {
        safePrint(parsed.data.line);
      }
      return;
    }
    if (method !== STEWARD_NOTIFICATIONS.notify) {
      return;
    }
    const parsed = stewardNotifyParamsSchema.safeParse(params);
    if (!parsed.success) {
      return;
    }
    const targets =
      parsed.data.to === "*" ? clients.values() : [clients.get(parsed.data.to)];
    for (const target of targets) {
      if (target === undefined) {
        continue;
      }
      if (target.socket.writableLength > MAX_CLIENT_BUFFER_BYTES) {
        target.channel.close();
        continue;
      }
      target.channel.notify(parsed.data.method, parsed.data.params);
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
      case DAEMON_METHODS.shutdown:
        stopping = true;
        current?.channel?.notify(STEWARD_NOTIFICATIONS.stopping);
        setImmediate(() => {
          close().catch(() => undefined);
        });
        return Promise.resolve(undefined);
      default:
        return forwardToCurrent(client.id, method, params);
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

  function onGenerationDisconnected(
    gen: GenerationProcess,
    channel: Channel
  ): void {
    if (gen.channel === channel) {
      gen.channel = undefined;
    }
    if (
      stopping ||
      closing !== undefined ||
      gen !== current ||
      gen.role !== "current" ||
      gen.since === undefined ||
      gen.exit !== undefined
    ) {
      return;
    }
    gen.role = "retiring";
    current = undefined;
    syncStatus();
    safePrint(
      `[marbles] engine generation ${gen.id} disconnected; retiring it and starting a replacement`
    );
    scheduleReplace(`engine generation ${gen.id} disconnected`, gen);
  }

  function onChannelClosed(
    client: Client,
    gen: GenerationProcess | undefined,
    reason: Error | undefined
  ): void {
    if (clients.delete(client.id)) {
      for (const live of liveList()) {
        live.channel?.notify(STEWARD_NOTIFICATIONS.clientClosed, {
          clientId: client.id,
        });
      }
    }
    if (reason !== undefined) {
      safePrint(
        gen === undefined
          ? `[marbles] a client's connection failed: ${reason.message}`
          : `[generation ${gen.id}] its connection failed: ${reason.message}`
      );
    }
    if (gen !== undefined) {
      onGenerationDisconnected(gen, client.channel);
    }
  }

  function onConnection(socket: Socket): void {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const id = String(nextClientId);
    nextClientId += 1;
    let gen: GenerationProcess | undefined;
    const client: Client = {
      channel: new Channel(socketTransport(socket), {
        notification(method, params) {
          if (gen?.channel === client.channel) {
            relayNotification(method, params);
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
            clients.delete(client.id);
            return Promise.resolve({ id: gen.id });
          }
          return answerClient(client, method, params);
        },
      }),
      id,
      socket,
    };
    clients.set(client.id, client);
    client.channel.closed
      .then((reason) => onChannelClosed(client, gen, reason))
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
      (error: unknown) =>
        safePrint(`[marbles] not hosted again: ${errorMessage(error)}`)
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
        everyOf([...clients.values()], (client) => client.channel.close())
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
