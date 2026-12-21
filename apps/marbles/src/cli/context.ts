import type { Triggers } from "~/create";
import { type Layout, layout as resolveLayout } from "~/layout";
import type {
  TaskCommand,
  TaskCommandKind,
  TaskCommandResult,
} from "~/model/tasks";
import type { AttachToProcessOptions, Hosted } from "~/process/access";
import { attachToProcess } from "~/process/access";
import { connect, type MarblesClient } from "~/process/client";
import { resolveClientWorkspace } from "~/process/scope";
import type { HostOptions, OpenedWorkspace } from "~/workspace/open";
import { findWorkspace, hostTriggers, openWorkspace } from "~/workspace/open";
import { DEFAULT_SOURCE, resolveSource } from "~/workspace/source";

export interface GlobalFlags extends HostOptions {
  readonly directory: string;
  readonly json: boolean;
  readonly sourceExplicit?: boolean;
}

export interface CliIo {
  readonly diagnose: (line: string) => void;
  readonly print: (line: string) => void;
  readonly stderr: (text: string) => void;
  readonly stdout: (text: string | Uint8Array) => void;
}

export interface CliContext {
  readonly argv: readonly string[];
  attachWorkspace(
    run: (hosted: Hosted) => Promise<void>,
    options?: AttachToProcessOptions
  ): Promise<void>;
  readonly entry?: string;
  findWorkspace(): OpenedWorkspace;
  readonly flags: GlobalFlags;
  readonly interactive: boolean;
  readonly io: CliIo;
  readonly layout: Layout;
  openTriggers(): Promise<{
    readonly opened: OpenedWorkspace;
    readonly triggers: Triggers;
  }>;
  output<T>(data: T, render: (value: T) => string): void;
  runTask<K extends TaskCommandKind>(
    command: TaskCommand<K>,
    workspace?: string
  ): Promise<TaskCommandResult<K>>;
}

export interface CliContextOptions {
  readonly argv: readonly string[];
  readonly entry?: string;
  readonly flags: GlobalFlags;
  readonly interactive?: boolean;
  readonly io?: CliIo;
  readonly layout?: Layout;
}

export function defaultCliIo(): CliIo {
  return {
    diagnose(line: string) {
      process.stderr.write(`${line}\n`);
    },
    print(line: string) {
      process.stdout.write(`${line}\n`);
    },
    stderr(text: string) {
      process.stderr.write(text);
    },
    stdout(text: string | Uint8Array) {
      process.stdout.write(text);
    },
  };
}

async function printErrors(
  automations: Triggers["automations"],
  print: (line: string) => void
): Promise<void> {
  for (const [id, error] of Object.entries(await automations.errors())) {
    print(`[automation] ${id}: ${error}`);
  }
}

function resolveBase(flags: GlobalFlags, workspace?: string) {
  return {
    cwd: flags.directory,
    ...(workspace === undefined ? {} : { selector: workspace }),
    ...(workspace === undefined && flags.sourceExplicit
      ? { source: flags.config }
      : {}),
  };
}

function resolveReadWorkspace(
  client: MarblesClient,
  flags: GlobalFlags,
  workspace: string | undefined,
  allowMissing: boolean
): Promise<string | undefined> {
  return resolveClientWorkspace(
    (method, input) => client.command(method, input),
    {
      ...resolveBase(flags, workspace),
      allowMissing,
      mode: "read",
    }
  );
}

function ensureHostedWorkspace(
  client: MarblesClient,
  flags: GlobalFlags,
  workspace?: string
): Promise<string> {
  return resolveClientWorkspace(
    (method, input) => client.command(method, input),
    {
      ...resolveBase(flags, workspace),
      attach: async ({ config, exactSource, root }) => {
        const source =
          config ??
          resolveSource(
            workspace === undefined ? flags.config : DEFAULT_SOURCE,
            root
          );
        const attached = await client.attach(source, {
          ...(exactSource || (workspace === undefined && flags.sourceExplicit)
            ? { exactSource: true }
            : {}),
          root,
        });
        return attached.id;
      },
      mode: "write",
    }
  );
}

type TaskHandler<K extends TaskCommandKind> = (
  client: MarblesClient,
  flags: GlobalFlags,
  command: TaskCommand<K>,
  workspace: string | undefined
) => Promise<TaskCommandResult<K>>;

function taskPage<T>(page: {
  readonly items: readonly { readonly task: T }[];
  readonly nextCursor?: number;
  readonly total: number;
}) {
  return {
    items: page.items.map(({ task }) => task),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    total: page.total,
  };
}

const DAEMON_TASK_HANDLERS: {
  readonly [K in TaskCommandKind]: TaskHandler<K>;
} = {
  async create(client, flags, command, workspace) {
    const ws = await ensureHostedWorkspace(client, flags, workspace);
    const { tasks } = await client.command("tasks.create", {
      tasks: [...command.tasks],
      workspace: ws,
    });
    return tasks;
  },
  async dependencies(client, flags, command, workspace) {
    const ws = await resolveReadWorkspace(client, flags, workspace, true);
    const { dependents, dependsOn } = await client.command(
      "tasks.dependencies",
      { id: command.id, ...(ws === undefined ? {} : { workspace: ws }) }
    );
    return { dependents, dependsOn };
  },
  async get(client, flags, command, workspace) {
    const ws = await resolveReadWorkspace(client, flags, workspace, true);
    const { item } = await client.command("tasks.get", {
      ...(command.depth === undefined ? {} : { depth: command.depth }),
      id: command.id,
      ...(ws === undefined ? {} : { workspace: ws }),
    });
    return item.task;
  },
  async inspect(client, flags, command, workspace) {
    const ws = await resolveReadWorkspace(client, flags, workspace, true);
    const { item } = await client.command("tasks.get", {
      ...(command.depth === undefined ? {} : { depth: command.depth }),
      id: command.id,
      relations: true,
      ...(ws === undefined ? {} : { workspace: ws }),
    });
    return {
      ...item.task,
      dependents: item.dependents ?? [],
      dependsOn: item.dependsOn ?? [],
    };
  },
  async list(client, flags, command, workspace) {
    const ws = await resolveReadWorkspace(client, flags, workspace, false);
    const page = await client.command("tasks.list", {
      query: command.query,
      ...(ws === undefined ? {} : { workspace: ws }),
    });
    return taskPage(page);
  },
  async ready(client, flags, command, workspace) {
    const ws = await resolveReadWorkspace(client, flags, workspace, false);
    const page = await client.command("tasks.ready", {
      query: command.query,
      ...(ws === undefined ? {} : { workspace: ws }),
    });
    return taskPage(page);
  },
  async remove(client, flags, command, workspace) {
    const ws = await ensureHostedWorkspace(client, flags, workspace);
    return await client.command("tasks.remove", {
      ...(command.expectedRevision === undefined
        ? {}
        : { expectedRevision: command.expectedRevision }),
      id: command.id,
      workspace: ws,
    });
  },
  async update(client, flags, command, workspace) {
    const ws = await ensureHostedWorkspace(client, flags, workspace);
    const { tasks } = await client.command("tasks.update", {
      updates: [...command.updates],
      workspace: ws,
    });
    return tasks;
  },
};

const READ_TASK_KINDS: ReadonlySet<TaskCommandKind> = new Set([
  "dependencies",
  "get",
  "inspect",
  "list",
  "ready",
]);

async function runDaemonTask<K extends TaskCommandKind>(
  layout: Layout,
  flags: GlobalFlags,
  command: TaskCommand<K>,
  workspace?: string
): Promise<TaskCommandResult<K>> {
  const client = await connect({
    layout,
    replace: !READ_TASK_KINDS.has(command.kind),
    start: true,
  });
  try {
    const handler: TaskHandler<K> = DAEMON_TASK_HANDLERS[command.kind];
    return await handler(client, flags, command, workspace);
  } finally {
    client.close();
  }
}

export function createCliContext(options: CliContextOptions): CliContext {
  const io = options.io ?? defaultCliIo();
  const { flags } = options;
  const interactive =
    options.interactive ?? Boolean(process.stdout.isTTY && process.stdin.isTTY);
  const resolvedLayout = options.layout ?? resolveLayout();
  return {
    argv: options.argv,
    attachWorkspace: (run, attachOptions) =>
      attachToProcess(flags, run, attachOptions),
    ...(options.entry === undefined ? {} : { entry: options.entry }),
    findWorkspace: () => findWorkspace(flags),
    flags,
    interactive,
    io,
    layout: resolvedLayout,
    async openTriggers() {
      const log = flags.json ? io.diagnose : io.print;
      const opened = await openWorkspace(flags, { print: log });
      const triggers = hostTriggers(flags, opened);
      await printErrors(triggers.automations, log);
      return { opened, triggers };
    },
    output<T>(data: T, render: (value: T) => string): void {
      if (flags.json) {
        io.print(JSON.stringify(data, null, 2));
        return;
      }
      const text = render(data);
      if (text.length > 0) {
        io.print(text);
      }
    },
    runTask: (command, workspace) =>
      runDaemonTask(resolvedLayout, flags, command, workspace),
  };
}
