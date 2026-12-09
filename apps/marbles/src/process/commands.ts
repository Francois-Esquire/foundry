import { z } from "zod";
import {
  attachParamsSchema,
  CommandError,
  workspaceIdSchema,
  workspaceSummarySchema,
} from "~/process/protocol";

const definitions = {
  "workspaces.attach": {
    input: attachParamsSchema,
    result: workspaceSummarySchema,
  },
  "workspaces.detach": {
    input: workspaceIdSchema.strict(),
    result: z.null(),
  },
  "workspaces.list": {
    input: z.strictObject({
      cursor: z.int().nonnegative().optional(),
      hostedOnly: z.boolean().optional(),
      limit: z.int().min(1).max(200).optional(),
    }),
    result: z.strictObject({
      items: z.array(workspaceSummarySchema),
      nextCursor: z.int().positive().optional(),
      total: z.int().nonnegative(),
    }),
  },
  "workspaces.reload": {
    input: workspaceIdSchema.strict(),
    result: workspaceSummarySchema,
  },
} as const;

export type CommandName = keyof typeof definitions;
export type CommandInput<K extends CommandName> = z.input<
  (typeof definitions)[K]["input"]
>;
export type CommandResult<K extends CommandName> = z.output<
  (typeof definitions)[K]["result"]
>;

const commands: {
  [K in CommandName]: {
    input: z.ZodType<CommandInput<K>>;
    result: z.ZodType<CommandResult<K>>;
  };
} = definitions;

type Handlers = {
  [K in CommandName]: (input: CommandInput<K>) => Promise<CommandResult<K>>;
};

const envelope = z.strictObject({ input: z.unknown(), name: z.string() });

function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(commands, name);
}

export function readCommandResult<K extends CommandName>(
  name: K,
  value: unknown
): CommandResult<K> {
  const result = commands[name].result.safeParse(value);
  if (!result.success) {
    throw new CommandError(
      "invalid_result",
      `Invalid result for ${name}: ${result.error.message}`
    );
  }
  return result.data;
}

export async function executeCommand(raw: unknown, handlers: Handlers) {
  const request = envelope.safeParse(raw);
  if (!request.success) {
    throw new CommandError("invalid_argument", request.error.message);
  }
  const { name, input } = request.data;
  if (!isCommandName(name)) {
    throw new CommandError(
      "unknown_command",
      `Unknown Marbles command "${name}"`
    );
  }
  return await invoke(name, input, handlers);
}

async function invoke<K extends CommandName>(
  name: K,
  raw: unknown,
  handlers: Handlers
) {
  const input = commands[name].input.safeParse(raw);
  if (!input.success) {
    throw new CommandError("invalid_argument", input.error.message);
  }
  return readCommandResult(name, await handlers[name](input.data));
}
