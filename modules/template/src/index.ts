import { digestJson } from "@foundry/lib/digest";
import {
  isPortableRelativePath,
  MODULE_MANIFEST_SOURCE_PATH,
} from "@foundry/modules";
import { assertModuleSdkPack, type ModuleSdkPack } from "@foundry/modules/sdk";

import { MODULE_TEMPLATE_FILES } from "./files.generated";

export const MODULE_STARTER_ID = "react-starter" as const;
export const MODULE_TEMPLATE_FORMAT = "foundry.module-template/14" as const;

const PLACEHOLDER_PREFIX = "__MODULE_";
const DISPLAY_NAME_PLACEHOLDER = `${PLACEHOLDER_PREFIX}DISPLAY_NAME__`;
const QUOTED_DISPLAY_NAME_PLACEHOLDER = `"${DISPLAY_NAME_PLACEHOLDER}"`;

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/;

let cachedTemplateDigest: Promise<string> | undefined;

function getTemplateDigest(): Promise<string> {
  cachedTemplateDigest ??= digestJson({
    files: MODULE_TEMPLATE_FILES,
    id: MODULE_STARTER_ID,
  });
  return cachedTemplateDigest;
}

export interface ComposeModuleStarterInput {
  readonly id: string;
  readonly name: string;
  readonly packageName?: string;
  readonly sdk: ModuleSdkPack;
}

export class ModuleStarterError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModuleStarterError";
  }
}

export async function composeModuleStarter(
  input: ComposeModuleStarterInput
): Promise<Readonly<Record<string, string>>> {
  const identity = resolveIdentity(input);
  try {
    await assertModuleSdkPack(input.sdk);
  } catch (error) {
    throw new ModuleStarterError(
      error instanceof Error ? error.message : "Invalid Module SDK pack",
      { cause: error }
    );
  }

  const templateDigest = await getTemplateDigest();
  assertAuthoredTemplatePlaceholders(MODULE_TEMPLATE_FILES);

  const files: Record<string, string> = { ...MODULE_TEMPLATE_FILES };

  files["package.json"] = updateJsonFile(files, "package.json", (manifest) => ({
    ...manifest,
    name: identity.packageName,
  }));

  files["packages/app/package.json"] = updateJsonFile(
    files,
    "packages/app/package.json",
    (manifest) => ({
      ...manifest,
      name: `${identity.packageName}-app`,
    })
  );

  files[MODULE_MANIFEST_SOURCE_PATH] = updateJsonFile(
    files,
    MODULE_MANIFEST_SOURCE_PATH,
    (manifest) => {
      const views = isRecord(manifest.views) ? manifest.views : {};
      const home = isRecord(views.home) ? views.home : { path: "/" };
      return {
        ...manifest,
        views: {
          ...views,
          home: {
            ...home,
            title: identity.displayName,
          },
        },
      };
    }
  );

  files["README.md"] = requireFile(files, "README.md").replaceAll(
    DISPLAY_NAME_PLACEHOLDER,
    () => identity.displayName
  );

  files["packages/app/src/App.tsx"] = requireFile(
    files,
    "packages/app/src/App.tsx"
  ).replaceAll(QUOTED_DISPLAY_NAME_PLACEHOLDER, () =>
    JSON.stringify(identity.displayName)
  );

  files[".foundry/provenance.json"] = formatJson({
    format: MODULE_TEMPLATE_FORMAT,
    sdk: {
      digest: input.sdk.digest,
      version: input.sdk.version,
    },
    template: {
      digest: templateDigest,
      id: MODULE_STARTER_ID,
    },
  });

  injectFiles(files, "packages/module-sdk", input.sdk.files);

  return Object.freeze(files);
}

function resolveIdentity(input: ComposeModuleStarterInput): {
  readonly displayName: string;
  readonly id: string;
  readonly packageName: string;
} {
  if (!PROJECT_ID_PATTERN.test(input.id)) {
    throw new ModuleStarterError(
      `Invalid Module project id ${JSON.stringify(input.id)}`
    );
  }
  const displayName = input.name.trim();
  if (displayName.length === 0) {
    throw new ModuleStarterError(
      "Module project display name must not be empty"
    );
  }
  const packageName = input.packageName ?? input.id;
  if (!PACKAGE_NAME_PATTERN.test(packageName)) {
    throw new ModuleStarterError(
      `Invalid Module package name ${JSON.stringify(packageName)}`
    );
  }
  return { displayName, id: input.id, packageName };
}

function requireFile(
  files: Readonly<Record<string, string>>,
  filePath: string
): string {
  const value = files[filePath];
  if (value === undefined) {
    throw new ModuleStarterError(
      `Module template is missing required file ${JSON.stringify(filePath)}`
    );
  }
  return value;
}

function updateJsonFile(
  files: Readonly<Record<string, string>>,
  filePath: string,
  transform: (record: Record<string, unknown>) => Record<string, unknown>
): string {
  const parsed: unknown = JSON.parse(requireFile(files, filePath));
  if (!isRecord(parsed)) {
    throw new ModuleStarterError(
      `Module template file ${JSON.stringify(filePath)} is not a JSON object`
    );
  }
  return formatJson(transform(parsed));
}

function injectFiles(
  target: Record<string, string>,
  prefix: string,
  source: Readonly<Record<string, string>>
): void {
  for (const [filePath, content] of Object.entries(source)) {
    if (!isPortableRelativePath(filePath)) {
      throw new ModuleStarterError(
        `Injected file path ${JSON.stringify(filePath)} is not portable`
      );
    }
    const destination = `${prefix}/${filePath}`;
    if (target[destination] !== undefined) {
      throw new ModuleStarterError(
        `Module starter path collision at ${destination}`
      );
    }
    target[destination] = content;
  }
}

const AUTHORED_PLACEHOLDER_REPLACEMENTS: Readonly<Record<string, string>> = {
  [MODULE_MANIFEST_SOURCE_PATH]: DISPLAY_NAME_PLACEHOLDER,
  "package.json": `${PLACEHOLDER_PREFIX}PACKAGE_NAME__`,
  "packages/app/package.json": `${PLACEHOLDER_PREFIX}PACKAGE_NAME__`,
  "packages/app/src/App.tsx": QUOTED_DISPLAY_NAME_PLACEHOLDER,
  "README.md": DISPLAY_NAME_PLACEHOLDER,
};

function assertAuthoredTemplatePlaceholders(
  files: Readonly<Record<string, string>>
): void {
  for (const [filePath, content] of Object.entries(files)) {
    const allowed = AUTHORED_PLACEHOLDER_REPLACEMENTS[filePath];
    const remaining =
      allowed === undefined ? content : content.replaceAll(allowed, "");
    if (remaining.includes(PLACEHOLDER_PREFIX)) {
      throw new ModuleStarterError(
        `Unreplaced template placeholder remains in ${JSON.stringify(filePath)}`
      );
    }
  }
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
