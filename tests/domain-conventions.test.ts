import { existsSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  PACKAGES_DIR,
  packageDirs,
  parseModuleImports,
  parseSourceFile,
  readManifest,
  resolveExportTarget,
  sourceFiles,
} from "./helpers/scan";

const NON_PUBLIC_DIRS = ["node_modules", "dist", "test"];
const SNAKE_CASE_CODE = /^[a-z][a-z0-9_]*$/;
const STORE_PORT_NAME = /Store(?:Service)?$/;
const FORBIDDEN_STORE_MUTATION = /^(?:create|update|delete|remove)(?:[A-Z]|$)/;
const FORBIDDEN_LOAD_METHOD = /^load(?:[A-Z]|$)/;
const FORBIDDEN_FIND_BY_METHOD = /^find[A-Za-z0-9]*By[A-Z]/;

const ALLOWED_DOMAIN_LOAD_METHODS: Readonly<Record<string, readonly string[]>> =
  {
    "@foundry/workspaces": ["Workspaces.load"],
  };

interface DomainPackage {
  readonly dir: string;
  readonly name: string;
  readonly storeTarget: string;
}

function domainPackages(): DomainPackage[] {
  const domains: DomainPackage[] = [];
  for (const dir of packageDirs()) {
    const manifest = readManifest(dir);
    const storeExport = manifest.exports?.["./store"];
    if (storeExport === undefined) {
      continue;
    }
    const target = resolveExportTarget(storeExport);
    if (target === undefined) {
      continue;
    }
    domains.push({
      dir,
      name: manifest.name ?? basename(dir),
      storeTarget: resolve(dir, target),
    });
  }
  return domains;
}

function isExported(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
    )
  );
}

function memberName(name: ts.PropertyName | undefined): string | null {
  if (name === undefined) {
    return null;
  }
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
    return name.text;
  }
  return null;
}

interface MemberInfo {
  readonly name: string;
  readonly optional: boolean;
}

function interfaceMembers(node: ts.InterfaceDeclaration): MemberInfo[] {
  const members: MemberInfo[] = [];
  for (const member of node.members) {
    if (ts.isMethodSignature(member) || ts.isPropertySignature(member)) {
      const name = memberName(member.name);
      if (name !== null) {
        members.push({ name, optional: member.questionToken !== undefined });
      }
    }
  }
  return members;
}

function classPublicMembers(node: ts.ClassDeclaration): MemberInfo[] {
  const members: MemberInfo[] = [];
  for (const member of node.members) {
    if (
      !(
        ts.isMethodDeclaration(member) ||
        ts.isPropertyDeclaration(member) ||
        ts.isGetAccessorDeclaration(member)
      )
    ) {
      continue;
    }
    const modifiers = ts.getModifiers(member) ?? [];
    const isPrivate = modifiers.some(
      (modifier) =>
        modifier.kind === ts.SyntaxKind.PrivateKeyword ||
        modifier.kind === ts.SyntaxKind.ProtectedKeyword
    );
    if (isPrivate) {
      continue;
    }
    if (ts.isPrivateIdentifier(member.name)) {
      continue;
    }
    const name = memberName(member.name);
    if (name !== null) {
      members.push({ name, optional: member.questionToken !== undefined });
    }
  }
  return members;
}

function heritageExpressionText(clause: ts.HeritageClause): string[] {
  return clause.types.map((type) => type.expression.getText());
}

function collectStringLiterals(node: ts.Node): string[] {
  const values: string[] = [];
  const visit = (current: ts.Node): void => {
    if (
      ts.isStringLiteral(current) ||
      ts.isNoSubstitutionTemplateLiteral(current)
    ) {
      values.push(current.text);
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return values;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    if (
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function stringLiteralText(node: ts.Expression): string | null {
  const unwrapped = unwrapExpression(node);
  return ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
    ? unwrapped.text
    : null;
}

function moduleVariableInitializers(
  sourceFile: ts.SourceFile
): Map<string, ts.Expression> {
  const vars = new Map<string, ts.Expression>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
        vars.set(decl.name.text, decl.initializer);
      }
    }
  }
  return vars;
}

function collectErrorCodes(
  node: ts.Expression,
  vars: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>()
): string[] {
  const expr = unwrapExpression(node);
  if (ts.isIdentifier(expr)) {
    if (seen.has(expr.text)) {
      return [];
    }
    const target = vars.get(expr.text);
    if (target === undefined) {
      return [];
    }
    seen.add(expr.text);
    return collectErrorCodes(target, vars, seen);
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return collectStringLiterals(expr);
  }
  if (ts.isObjectLiteralExpression(expr)) {
    const codes: string[] = [];
    for (const prop of expr.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        continue;
      }
      const value = unwrapExpression(prop.initializer);
      const direct = stringLiteralText(value);
      if (direct !== null) {
        codes.push(direct);
      } else if (ts.isCallExpression(value) && value.arguments.length > 0) {
        const [firstArg] = value.arguments;
        const argCode = firstArg ? stringLiteralText(firstArg) : null;
        if (argCode !== null) {
          codes.push(argCode);
        }
      }
    }
    return codes;
  }
  if (ts.isCallExpression(expr)) {
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "Object" &&
      expr.expression.name.text === "values" &&
      expr.arguments[0] !== undefined
    ) {
      return collectErrorCodes(expr.arguments[0], vars, seen);
    }
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === "map"
    ) {
      return collectErrorCodes(expr.expression.expression, vars, seen);
    }
  }
  return collectStringLiterals(expr);
}

interface ErrorModuleTarget {
  readonly dir: string;
  readonly isBaseDefinition: boolean;
  readonly name: string;
  readonly targetPath: string;
}

function errorModuleTargets(domains: readonly DomainPackage[]): {
  readonly missing: string[];
  readonly targets: ErrorModuleTarget[];
} {
  const missing: string[] = [];
  const targets: ErrorModuleTarget[] = [];
  const seen = new Set<string>();

  for (const { dir, name } of domains) {
    const errorsPath = join(dir, "src/errors.ts");
    const domainPath = join(dir, "src/domain.ts");
    let targetPath: string | null = null;
    if (existsSync(errorsPath)) {
      targetPath = errorsPath;
    } else if (existsSync(domainPath)) {
      targetPath = domainPath;
    }
    if (targetPath === null) {
      missing.push(`${name}: missing src/errors.ts or src/domain.ts`);
      continue;
    }
    seen.add(targetPath);
    targets.push({ dir, isBaseDefinition: false, name, targetPath });
  }

  for (const dir of packageDirs()) {
    const errorsPath = join(dir, "src/errors.ts");
    if (!existsSync(errorsPath) || seen.has(errorsPath)) {
      continue;
    }
    const manifest = readManifest(dir);
    const name = manifest.name ?? basename(dir);
    seen.add(errorsPath);
    targets.push({
      dir,
      isBaseDefinition: name === "@foundry/core",
      name,
      targetPath: errorsPath,
    });
  }

  return { missing, targets };
}

describe("ADR-0003 domain CRUD, store port, and error conventions", () => {
  const domains = domainPackages();

  it("enforces commit-based store ports with no per-entity create/update/delete or required snapshot() methods", () => {
    const violations: string[] = [];

    for (const { name, storeTarget } of domains) {
      if (!existsSync(storeTarget)) {
        violations.push(`${name}: missing ./store target ${storeTarget}`);
        continue;
      }
      const sourceFile = parseSourceFile(storeTarget);
      const storeInterfaces = sourceFile.statements.filter(
        (statement): statement is ts.InterfaceDeclaration =>
          ts.isInterfaceDeclaration(statement) &&
          isExported(statement) &&
          STORE_PORT_NAME.test(statement.name.text)
      );

      if (storeInterfaces.length === 0) {
        violations.push(
          `${name}: ./store exports no *Store or *StoreService interface`
        );
        continue;
      }

      for (const iface of storeInterfaces) {
        const members = interfaceMembers(iface);
        const memberNames = new Set(members.map((m) => m.name));
        if (!memberNames.has("commit")) {
          violations.push(
            `${name}: ${iface.name.text} must declare a commit(...) method`
          );
        }
        for (const member of members) {
          if (FORBIDDEN_STORE_MUTATION.test(member.name)) {
            violations.push(
              `${name}: ${iface.name.text}.${member.name} violates atomic commit(write) rule`
            );
          }
          if (member.name === "snapshot" && !member.optional) {
            violations.push(
              `${name}: ${iface.name.text}.snapshot() must not be required on a store port`
            );
          }
          if (FORBIDDEN_LOAD_METHOD.test(member.name)) {
            violations.push(
              `${name}: ${iface.name.text}.${member.name} uses load*; use get* instead`
            );
          }
          if (FORBIDDEN_FIND_BY_METHOD.test(member.name)) {
            violations.push(
              `${name}: ${iface.name.text}.${member.name} uses find*By*; use get*(selector) instead`
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("enforces the get/list/find Read Triad on domain public classes and interfaces (no load* or find*By*)", () => {
    const violations: string[] = [];

    for (const { dir, name } of domains) {
      const allowed = new Set(ALLOWED_DOMAIN_LOAD_METHODS[name] ?? []);
      const srcDir = join(dir, "src");
      const files = sourceFiles(srcDir, {
        extensions: [".ts"],
        skipDirs: [...NON_PUBLIC_DIRS, "sdk"],
      });

      for (const file of files) {
        const rel = relative(PACKAGES_DIR, file).replaceAll("\\", "/");
        const sourceFile = parseSourceFile(file);
        for (const statement of sourceFile.statements) {
          if (!isExported(statement)) {
            continue;
          }
          let containerName: string | undefined;
          let members: MemberInfo[] = [];
          if (ts.isClassDeclaration(statement) && statement.name) {
            containerName = statement.name.text;
            members = classPublicMembers(statement);
          } else if (ts.isInterfaceDeclaration(statement)) {
            containerName = statement.name.text;
            members = interfaceMembers(statement);
          }
          if (containerName === undefined) {
            continue;
          }
          for (const member of members) {
            const qualified = `${containerName}.${member.name}`;
            if (
              FORBIDDEN_LOAD_METHOD.test(member.name) &&
              !allowed.has(qualified)
            ) {
              violations.push(
                `${rel}: ${qualified} uses load*; use get* instead (or document live-handle exemption)`
              );
            }
            if (FORBIDDEN_FIND_BY_METHOD.test(member.name)) {
              violations.push(
                `${rel}: ${qualified} uses find*By*; use get*(selector) instead`
              );
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("enforces DomainError or Effect Data.TaggedError with snake_case codes in package error modules", () => {
    const { missing, targets } = errorModuleTargets(domains);
    const violations: string[] = [...missing];

    for (const { isBaseDefinition, targetPath } of targets) {
      const rel = relative(PACKAGES_DIR, targetPath).replaceAll("\\", "/");
      if (!isBaseDefinition) {
        const imports = parseModuleImports(targetPath);
        const usesDomainError = imports.some(
          ({ specifier }) =>
            specifier === "@foundry/core/errors" ||
            specifier === "@foundry/lib/errors"
        );
        const usesEffect = imports.some(
          ({ specifier }) => specifier === "effect"
        );
        if (!(usesDomainError || usesEffect)) {
          violations.push(
            `${rel}: must base domain errors on @foundry/core/errors, @foundry/lib/errors, or Effect Data.TaggedError`
          );
          continue;
        }
      }

      const sourceFile = parseSourceFile(targetPath);
      const moduleVars = moduleVariableInitializers(sourceFile);
      for (const statement of sourceFile.statements) {
        if (ts.isVariableStatement(statement)) {
          for (const decl of statement.declarationList.declarations) {
            if (
              ts.isIdentifier(decl.name) &&
              decl.name.text.endsWith("_ERROR_CODES") &&
              decl.initializer !== undefined
            ) {
              const codes = collectErrorCodes(decl.initializer, moduleVars);
              if (codes.length === 0) {
                violations.push(
                  `${rel}: ${decl.name.text} yielded no statically verifiable error codes`
                );
              }
              for (const literal of codes) {
                if (!SNAKE_CASE_CODE.test(literal)) {
                  violations.push(
                    `${rel}: ${decl.name.text} contains non-snake_case code "${literal}"`
                  );
                }
              }
            }
          }
        }
        if (!isExported(statement)) {
          continue;
        }
        if (
          !isBaseDefinition &&
          ts.isClassDeclaration(statement) &&
          statement.name?.text.endsWith("Error")
        ) {
          const extendsClause = statement.heritageClauses?.find(
            (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword
          );
          const bases = extendsClause
            ? heritageExpressionText(extendsClause)
            : [];
          if (bases.includes("Error")) {
            violations.push(
              `${rel}: ${statement.name.text} extends bare Error instead of DomainError or Data.TaggedError`
            );
          }
        }
        if (
          ts.isTypeAliasDeclaration(statement) &&
          statement.name.text.endsWith("ErrorCode") &&
          (ts.isUnionTypeNode(statement.type) ||
            ts.isLiteralTypeNode(statement.type))
        ) {
          for (const literal of collectStringLiterals(statement.type)) {
            if (!SNAKE_CASE_CODE.test(literal)) {
              violations.push(
                `${rel}: ${statement.name.text} contains non-snake_case code "${literal}"`
              );
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
