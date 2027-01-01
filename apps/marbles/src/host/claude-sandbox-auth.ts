import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { NODE_OWNER_LIVENESS } from "@foundry/lib/node/process-identity";
import { execFileRecorded } from "@foundry/lib/node/spawn-record";
import type {
  Container,
  ContainerMount,
  Containers,
  SandboxPipedProcess,
  SandboxReadable,
} from "@foundry/sandbox";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { allowedMountRoots } from "~/host/mounts";
import { prepareSandbox } from "~/host/sandbox/prepare";
import { TRUSTED_PREPARE_ENVIRONMENT } from "~/lib/managers/cli-harnesses";
import { AUTH_LABEL, parseRowSpec } from "~/lib/managers/sandbox-policy";
import { containerHolder } from "~/lib/sandbox/holders";
import type {
  ClaudeSandboxLoginMode,
  ClaudeSandboxLoginResult,
  ClaudeSandboxLoginState,
} from "~/model/claude-login";
import { layout } from "~/paths";

export type {
  ClaudeSandboxLoginMode,
  ClaudeSandboxLoginState,
} from "~/model/claude-login";

export const CLAUDE_SANDBOX_AUTH_MOUNT_ID = "claude-auth";
export const CLAUDE_SANDBOX_AUTH_TARGET = "/var/lib/foundry/auth/claude";
const DEFAULT_CLAUDE_ACCOUNT = "default";

const SAFE_ACCOUNT_KEY = /^[a-zA-Z0-9._-]{1,64}$/;
const ALLOWED_CLAUDE_AUTH_HOSTS = new Set([
  "claude.ai",
  "claude.com",
  "platform.claude.com",
  "console.anthropic.com",
]);
const CLAUDE_OAUTH_URL =
  /https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)\/[^\s"'<>]*oauth\/authorize[^\s"'<>]*/;
const CLAUDE_FALLBACK_URL =
  /https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)\/[^\s"'<>]+/;
const TRAILING_PUNCTUATION = /[.,;)\]]+$/;

export interface ClaudeSandboxAuthStatus {
  readonly accountKey: string;
  readonly dir: string;
  readonly signedIn: boolean;
}

export interface ClaudeSandboxLoginSession {
  readonly cancel: () => Promise<void>;
  readonly done: Promise<ClaudeSandboxLoginResult>;
  readonly submitCode: (code: string) => void;
  readonly url: Promise<{
    readonly browserOpened: boolean;
    readonly url: string;
  }>;
}

export interface StartClaudeSandboxLoginOptions {
  readonly containers?: () => Promise<Containers>;
  readonly email?: string;
  readonly foundryRoot: string;
  readonly image?: string;
  readonly loginMode?: ClaudeSandboxLoginMode;
  readonly onState?: (state: ClaudeSandboxLoginState) => void;
  readonly openBrowser?: boolean | ((url: string) => Promise<boolean>);
  readonly prepareSandbox?: typeof prepareSandbox;
  readonly providerInstanceId?: string;
  readonly signal?: AbortSignal;
}

export function foundryRootFrom(options: {
  readonly baseDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly marblesDir?: string;
}): string {
  if (options.baseDir?.trim()) {
    return resolvePath(options.baseDir.trim());
  }
  const marblesDir = options.marblesDir?.trim();
  if (marblesDir) {
    const resolved = resolvePath(marblesDir);
    return basename(resolved) === "marbles" ? dirname(resolved) : resolved;
  }
  return layout({ ...(options.env === undefined ? {} : { env: options.env }) })
    .baseDir;
}

export function claudeAuthRoot(foundryRoot: string): string {
  return join(foundryRoot, "auth", "claude-code");
}

function claudeAuthMetaRoot(foundryRoot: string): string {
  return join(foundryRoot, "auth", "claude-code-meta");
}

function claudeAuthMetaPath(foundryRoot: string, accountKey: string): string {
  return join(claudeAuthMetaRoot(foundryRoot), `${accountKey}.json`);
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function claudeAccountKey(providerInstanceId?: string): string {
  const trimmed = providerInstanceId?.trim();
  if (!trimmed || trimmed === "claude-code" || trimmed === "default") {
    return DEFAULT_CLAUDE_ACCOUNT;
  }
  const withoutPrefix = trimmed.startsWith("claude-code:")
    ? trimmed.slice("claude-code:".length)
    : trimmed;
  if (
    withoutPrefix &&
    withoutPrefix !== "." &&
    withoutPrefix !== ".." &&
    SAFE_ACCOUNT_KEY.test(withoutPrefix)
  ) {
    return withoutPrefix;
  }
  return `acct-${createHash("sha256").update(withoutPrefix).digest("hex").slice(0, 16)}`;
}

export function claudeAccountAuthDir(
  foundryRoot: string,
  providerInstanceId?: string
): string {
  return join(
    claudeAuthRoot(foundryRoot),
    claudeAccountKey(providerInstanceId)
  );
}

export function claudeSandboxConfigDir(providerInstanceId?: string): string {
  return `${CLAUDE_SANDBOX_AUTH_TARGET}/${claudeAccountKey(providerInstanceId)}`;
}

function hasLoginMarker(foundryRoot: string, accountKey: string): boolean {
  const dir = join(claudeAuthRoot(foundryRoot), accountKey);
  return (
    isRegularFile(join(dir, ".credentials.json")) ||
    isRegularFile(claudeAuthMetaPath(foundryRoot, accountKey))
  );
}

export function hasClaudeSandboxLogin(
  foundryRoot: string,
  providerInstanceId?: string
): boolean {
  return hasLoginMarker(foundryRoot, claudeAccountKey(providerInstanceId));
}

export function hasAnyClaudeSandboxLogin(foundryRoot: string): boolean {
  const root = claudeAuthRoot(foundryRoot);
  if (existsSync(root)) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && hasLoginMarker(foundryRoot, entry.name)) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  const metaRoot = claudeAuthMetaRoot(foundryRoot);
  if (existsSync(metaRoot)) {
    try {
      for (const entry of readdirSync(metaRoot, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".json")) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function claudeSandboxAuthStatus(
  foundryRoot: string,
  providerInstanceId?: string
): ClaudeSandboxAuthStatus {
  const accountKey = claudeAccountKey(providerInstanceId);
  const dir = join(claudeAuthRoot(foundryRoot), accountKey);
  return {
    accountKey,
    dir,
    signedIn: hasLoginMarker(foundryRoot, accountKey),
  };
}

export function claudeSandboxAuthMounts(
  foundryRoot: string,
  authRef?: string
): readonly ContainerMount[] {
  const trimmed = authRef?.trim();
  if (!trimmed) {
    return [];
  }
  if (!(trimmed === "claude-code" || trimmed.startsWith("claude-code:"))) {
    throw new Error(
      `Unsupported sandbox auth "${trimmed}". Use "claude-code" or "claude-code:<account>".`
    );
  }
  const accountKey = claudeAccountKey(trimmed);
  if (!hasLoginMarker(foundryRoot, accountKey)) {
    throw new Error(
      `Claude Code sandbox auth "${trimmed}" is not signed in. Run "marbles providers login claude-code${accountKey === DEFAULT_CLAUDE_ACCOUNT ? "" : ` --id ${accountKey}`}" first.`
    );
  }
  const accountDir = join(claudeAuthRoot(foundryRoot), accountKey);
  return [
    {
      access: "read-write",
      executable: false,
      id: CLAUDE_SANDBOX_AUTH_MOUNT_ID,
      source: { kind: "host-directory", path: accountDir },
      target: claudeSandboxConfigDir(trimmed),
    },
  ];
}

export async function clearClaudeSandboxLogin(
  foundryRoot: string,
  providerInstanceId?: string
): Promise<boolean> {
  const accountKey = claudeAccountKey(providerInstanceId);
  const dir = join(claudeAuthRoot(foundryRoot), accountKey);
  const metaPath = claudeAuthMetaPath(foundryRoot, accountKey);
  const existed = existsSync(dir) || existsSync(metaPath);
  await Promise.all([
    rm(dir, { force: true, recursive: true }),
    rm(metaPath, { force: true }),
  ]);
  return existed;
}

function mountedAuthAccount(container: Container): string | undefined {
  const specJson = container.row?.spec;
  if (!specJson) {
    return undefined;
  }
  const parsed = parseRowSpec(specJson);
  const label = parsed.labels[AUTH_LABEL];
  if (!label) {
    return undefined;
  }
  const expectedTarget = claudeSandboxConfigDir(label);
  const hasMatchingMount = parsed.mounts.some(
    (mount) =>
      mount.id === CLAUDE_SANDBOX_AUTH_MOUNT_ID &&
      mount.target === expectedTarget
  );
  return hasMatchingMount ? label : undefined;
}

export async function resolveClaudeSandboxAuthDir(input: {
  readonly authAccount?: string;
  readonly container: Container;
  readonly foundryRoot: string | undefined;
  readonly harness: string;
  readonly providerInstanceId?: string;
  readonly signal: AbortSignal;
}): Promise<string | undefined> {
  if (input.harness !== "claude-code" || input.foundryRoot === undefined) {
    return undefined;
  }
  const account =
    mountedAuthAccount(input.container) ??
    input.authAccount ??
    input.providerInstanceId;
  if (!hasClaudeSandboxLogin(input.foundryRoot, account)) {
    return undefined;
  }
  const configDir = claudeSandboxConfigDir(account);
  const present = await input.container.commands
    .exec(
      [
        "test",
        "-f",
        `${configDir}/.credentials.json`,
        "-o",
        "-f",
        `${configDir}/.claude.json`,
      ],
      {
        environment: TRUSTED_PREPARE_ENVIRONMENT,
        signal: input.signal,
      }
    )
    .then((result) => result.exitCode === 0)
    .catch(() => false);
  return present ? configDir : undefined;
}

function isAllowedClaudeAuthUrl(candidate: string): boolean {
  const parsed = URL.parse(candidate);
  return Boolean(
    parsed &&
      parsed.protocol === "https:" &&
      ALLOWED_CLAUDE_AUTH_HOSTS.has(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
  );
}

export function extractClaudeLoginUrl(
  text: string,
  options?: {
    readonly allowFallback?: boolean;
    readonly requireTerminated?: boolean;
  }
): string | undefined {
  const clean = stripVTControlCharacters(text);
  const allowFallback =
    options?.allowFallback ?? !(options?.requireTerminated ?? false);
  const match =
    CLAUDE_OAUTH_URL.exec(clean) ??
    (allowFallback ? CLAUDE_FALLBACK_URL.exec(clean) : null);
  if (!match) {
    return undefined;
  }
  if (options?.requireTerminated) {
    const endIndex = match.index + match[0].length;
    if (endIndex >= clean.length) {
      return undefined;
    }
  }
  const candidate = match[0].replace(TRAILING_PUNCTUATION, "");
  return isAllowedClaudeAuthUrl(candidate) ? candidate : undefined;
}

function browserOpenerFor(
  setting: StartClaudeSandboxLoginOptions["openBrowser"]
): ((url: string) => Promise<boolean>) | undefined {
  if (setting === false) {
    return undefined;
  }
  if (typeof setting === "function") {
    return setting;
  }
  return openUrlInBrowser;
}

async function assertNotSymlinkDirectory(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(
        `Refusing to use non-directory or symlink path for Claude sandbox auth: ${path}`
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
}

async function ensureAuthDirectory(
  authRoot: string,
  accountDir: string,
  metaRoot: string
): Promise<void> {
  await assertNotSymlinkDirectory(authRoot);
  await mkdir(authRoot, { mode: 0o700, recursive: true });
  await chmod(authRoot, 0o700).catch(() => undefined);
  await assertNotSymlinkDirectory(accountDir);
  await mkdir(accountDir, { mode: 0o700, recursive: true });
  await chmod(accountDir, 0o700).catch(() => undefined);
  await assertNotSymlinkDirectory(metaRoot);
  await mkdir(metaRoot, { mode: 0o700, recursive: true });
  await chmod(metaRoot, 0o700).catch(() => undefined);
}

function loginArgumentsFor(
  loginMode: ClaudeSandboxLoginMode | undefined,
  email: string | undefined
): readonly string[] {
  const args = ["auth", "login"];
  if (loginMode === "console") {
    args.push("--console");
  } else if (loginMode === "sso") {
    args.push("--sso");
  }
  const trimmedEmail = email?.trim();
  if (trimmedEmail) {
    args.push("--email", trimmedEmail);
  }
  return args;
}

async function buildLoginCommand(
  container: Container,
  executable: string,
  loginArgs: readonly string[],
  env: Readonly<Record<string, string>>,
  signal: AbortSignal
): Promise<{ readonly argv: readonly string[]; readonly usePty: boolean }> {
  const scriptCheck = await container.commands.exec(
    ["sh", "-c", "script -qefc true /dev/null >/dev/null 2>&1"],
    { environment: env, signal }
  );
  const usePty = scriptCheck.exitCode === 0;
  const quotedCommand = [executable, ...loginArgs]
    .map(shellSingleQuote)
    .join(" ");
  const argv = usePty
    ? [
        "script",
        "-qefc",
        `stty cols 2048 2>/dev/null; exec ${quotedCommand}`,
        "/dev/null",
      ]
    : [executable, ...loginArgs];
  return { argv, usePty };
}

function stopProcessIfRunning(proc: SandboxPipedProcess | undefined): void {
  if (proc && proc.exitCode === null) {
    try {
      proc.kill("SIGTERM");
    } catch {
      // Process already exited.
    }
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function openUrlInBrowser(url: string): Promise<boolean> {
  if (!isAllowedClaudeAuthUrl(url)) {
    return false;
  }
  try {
    if (process.platform === "darwin") {
      await execFileRecorded("open", [url], { timeout: 5000 });
      return true;
    }
    if (process.platform === "win32") {
      await execFileRecorded("rundll32", ["url.dll,FileProtocolHandler", url], {
        timeout: 5000,
      });
      return true;
    }
    await execFileRecorded("xdg-open", [url], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function createDefaultLoginContainers(
  foundryRoot: string
): Promise<Containers> {
  const authRoot = claudeAuthRoot(foundryRoot);
  const { createMicrosandboxDriver } = await import(
    "@foundry/sandbox/providers/microsandbox"
  );
  return createContainers({
    driver: createMicrosandboxDriver({
      allowedMountRoots: () => allowedMountRoots([authRoot]),
    }),
    holder: containerHolder(NODE_OWNER_LIVENESS),
    instanceLabel: "marbles-claude-login",
    store: new MemoryContainerStore(),
  });
}

async function readStreamChunks(
  stream: SandboxReadable,
  onChunk: (text: string) => void
): Promise<void> {
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream) {
      onChunk(decoder.decode(chunk, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) {
      onChunk(tail);
    }
  } catch {
    // Stream closed or aborted during teardown.
  }
}

async function checkSandboxAuthStatus(
  container: Container,
  executable: string,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal
): Promise<{
  readonly authMethod?: string;
  readonly email?: string;
  readonly loggedIn: boolean;
  readonly subscriptionType?: string;
}> {
  const result = await container.commands.exec(
    [executable, "auth", "status", "--json"],
    { environment: env, signal }
  );
  try {
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    return {
      ...(typeof parsed.authMethod === "string"
        ? { authMethod: parsed.authMethod }
        : {}),
      ...(typeof parsed.email === "string" ? { email: parsed.email } : {}),
      loggedIn: parsed.loggedIn === true,
      ...(typeof parsed.subscriptionType === "string"
        ? { subscriptionType: parsed.subscriptionType }
        : {}),
    };
  } catch {
    return { loggedIn: result.exitCode === 0 };
  }
}

interface LoginProcessContext {
  readonly accountDir: string;
  readonly accountKey: string;
  readonly container: Container;
  readonly emit: (state: ClaudeSandboxLoginState) => void;
  readonly executable: string;
  readonly foundryRoot: string;
  readonly loginArgs: readonly string[];
  readonly loginEnv: Readonly<Record<string, string>>;
  readonly onProcess: (proc: SandboxPipedProcess, usePty: boolean) => void;
  readonly onUrl: (url: string) => void;
  readonly providerInstanceId?: string;
  readonly signal: AbortSignal;
}

async function runLoginProcess(
  ctx: LoginProcessContext
): Promise<ClaudeSandboxLoginResult> {
  const spawn = ctx.container.processes?.spawn;
  if (!spawn) {
    throw new Error(
      "Sandbox driver does not support interactive process spawning for Claude Code sign-in."
    );
  }
  const command = await buildLoginCommand(
    ctx.container,
    ctx.executable,
    ctx.loginArgs,
    ctx.loginEnv,
    ctx.signal
  );
  const child = await spawn(command.argv, {
    environment: ctx.loginEnv,
    signal: ctx.signal,
  });
  ctx.onProcess(child, command.usePty);

  let buffer = "";
  let detectedUrl: string | undefined;
  const handleOutput = (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 32_768) {
      buffer = buffer.slice(-16_384);
    }
    if (detectedUrl !== undefined) {
      return;
    }
    const found = extractClaudeLoginUrl(buffer, { requireTerminated: true });
    if (found) {
      detectedUrl = found;
      ctx.onUrl(found);
    }
  };

  const stdoutDone = readStreamChunks(child.stdout, handleOutput);
  const stderrDone = readStreamChunks(child.stderr, handleOutput);
  const { exitCode } = await child.exited;
  await Promise.all([stdoutDone, stderrDone]);

  if (ctx.signal.aborted) {
    throw new Error("Claude Code sandbox sign-in was cancelled.");
  }
  if (exitCode !== 0) {
    throw new Error(
      `Claude Code sign-in exited with code ${String(exitCode)}.`
    );
  }

  ctx.emit({
    message: "Verifying Claude Code sandbox sign-in...",
    phase: "verifying",
  });
  const status = await checkSandboxAuthStatus(
    ctx.container,
    ctx.executable,
    ctx.loginEnv,
    ctx.signal
  );
  if (!status.loggedIn) {
    await rm(claudeAuthMetaPath(ctx.foundryRoot, ctx.accountKey), {
      force: true,
    }).catch(() => undefined);
    throw new Error(
      "Claude Code sign-in completed, but authentication verification reported logged out."
    );
  }
  await writeFile(
    claudeAuthMetaPath(ctx.foundryRoot, ctx.accountKey),
    JSON.stringify({
      ...(status.authMethod === undefined
        ? {}
        : { authMethod: status.authMethod }),
      signedInAt: new Date().toISOString(),
    }),
    { mode: 0o600 }
  ).catch(() => undefined);
  return {
    accountKey: ctx.accountKey,
    dir: ctx.accountDir,
    ...(status.email === undefined ? {} : { email: status.email }),
    ...(status.subscriptionType === undefined
      ? {}
      : { subscriptionType: status.subscriptionType }),
  };
}

export function startClaudeSandboxLogin(
  options: StartClaudeSandboxLoginOptions
): ClaudeSandboxLoginSession {
  const accountKey = claudeAccountKey(options.providerInstanceId);
  const authRoot = claudeAuthRoot(options.foundryRoot);
  const accountDir = join(authRoot, accountKey);
  const configDir = claudeSandboxConfigDir(options.providerInstanceId);
  const abort = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, abort.signal])
    : abort.signal;

  const emit = (state: ClaudeSandboxLoginState) => {
    options.onState?.(state);
  };

  let resolveUrl!: (value: {
    readonly browserOpened: boolean;
    readonly url: string;
  }) => void;
  let rejectUrl!: (error: Error) => void;
  let urlSettled = false;
  const urlPromise = new Promise<{
    readonly browserOpened: boolean;
    readonly url: string;
  }>((resolve, reject) => {
    resolveUrl = (value) => {
      if (!urlSettled) {
        urlSettled = true;
        resolve(value);
      }
    };
    rejectUrl = (error) => {
      if (!urlSettled) {
        urlSettled = true;
        reject(error);
      }
    };
  });
  // Prevent unhandled rejection when callers only await `done`.
  urlPromise.catch(() => undefined);

  let activeProcess: SandboxPipedProcess | undefined;
  let usePty = false;
  let pendingCode: string | undefined;

  const writeCodeToProcess = (code: string) => {
    if (!activeProcess || activeProcess.exitCode !== null) {
      return;
    }
    emit({ message: "Completing Claude Code sign-in...", phase: "verifying" });
    const suffix = usePty ? "\r" : "\n";
    activeProcess.stdin.write(`${code}${suffix}`);
    if (!usePty) {
      activeProcess.stdin.end();
    }
  };

  const submitCode = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return;
    }
    if (activeProcess && activeProcess.exitCode === null) {
      writeCodeToProcess(trimmed);
    } else {
      pendingCode = trimmed;
    }
  };

  let settled = false;
  const opener = browserOpenerFor(options.openBrowser);
  const handleFoundUrl = (found: string) => {
    const opened = opener
      ? opener(found).catch(() => false)
      : Promise.resolve(false);
    opened.then((browserOpened) => {
      if (signal.aborted || settled) {
        return;
      }
      emit({ browserOpened, phase: "awaiting-code", url: found });
      resolveUrl({ browserOpened, url: found });
      if (pendingCode !== undefined) {
        const queued = pendingCode;
        pendingCode = undefined;
        writeCodeToProcess(queued);
      }
    });
  };

  const run = async (): Promise<ClaudeSandboxLoginResult> => {
    let containers: Containers | undefined;
    const ownsContainers = options.containers === undefined;
    let container: Container | undefined;

    try {
      emit({
        message: "Starting sandbox for Claude Code sign-in...",
        phase: "preparing",
      });
      await ensureAuthDirectory(
        authRoot,
        accountDir,
        claudeAuthMetaRoot(options.foundryRoot)
      );
      signal.throwIfAborted();

      containers = options.containers
        ? await options.containers()
        : await createDefaultLoginContainers(options.foundryRoot);
      container = await containers.start(
        {
          ...(options.image === undefined ? {} : { image: options.image }),
          mounts: [
            {
              access: "read-write",
              executable: false,
              id: CLAUDE_SANDBOX_AUTH_MOUNT_ID,
              source: { kind: "host-directory", path: accountDir },
              target: configDir,
            },
          ],
          network: "open",
        },
        signal
      );

      emit({
        message: "Preparing Claude Code inside sandbox...",
        phase: "preparing",
      });
      const prepare = options.prepareSandbox ?? prepareSandbox;
      const prepared = await prepare(container, {
        auth: { configDir, kind: "sandbox-login" },
        harness: "claude-code",
        sessionId: `claude-login-${randomUUID()}`,
        signal,
      });

      const loginEnv: Record<string, string> = {
        BROWSER: "false",
        CLAUDE_CONFIG_DIR: configDir,
        COLUMNS: "2048",
        HOME: prepared.environment.HOME || "/root",
        LANG: "C.UTF-8",
        LINES: "40",
        NO_COLOR: "1",
        PATH: prepared.environment.PATH || "/opt/foundry/bin:/usr/bin:/bin",
        TERM: "xterm-256color",
      };

      const result = await runLoginProcess({
        accountDir,
        accountKey,
        container,
        emit,
        executable: prepared.executable,
        foundryRoot: options.foundryRoot,
        loginArgs: loginArgumentsFor(options.loginMode, options.email),
        loginEnv,
        onProcess: (proc, pty) => {
          activeProcess = proc;
          usePty = pty;
        },
        onUrl: handleFoundUrl,
        ...(options.providerInstanceId === undefined
          ? {}
          : { providerInstanceId: options.providerInstanceId }),
        signal,
      });
      settled = true;
      emit({ ...result, phase: "authenticated" });
      return result;
    } catch (error) {
      settled = true;
      const failure = error instanceof Error ? error : new Error(String(error));
      emit({ message: failure.message, phase: "failed" });
      rejectUrl(failure);
      throw failure;
    } finally {
      settled = true;
      stopProcessIfRunning(activeProcess);
      activeProcess = undefined;
      if (container !== undefined) {
        await container.close().catch(() => undefined);
      }
      if (ownsContainers && containers !== undefined) {
        await containers.shutdown().catch(() => undefined);
      }
    }
  };

  const done = run();

  return {
    cancel: async () => {
      abort.abort(new Error("Claude Code sandbox sign-in was cancelled."));
      stopProcessIfRunning(activeProcess);
      await done.catch(() => undefined);
    },
    done,
    submitCode,
    url: urlPromise,
  };
}
