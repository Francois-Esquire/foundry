import { existsSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import {
  type ClassDeclaration,
  type HeritageClause,
  type InterfaceDeclaration,
  isClassDeclaration,
  isExpressionWithTypeArguments,
  isGetAccessorDeclaration,
  isIdentifier,
  isInterfaceDeclaration,
  isMethodDeclaration,
  isMethodSignatureDeclaration,
  isNoSubstitutionTemplateLiteral,
  isPrivateIdentifier,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isStringLiteral,
  isTypeAliasDeclaration,
  isUnionTypeNode,
  isVariableStatement,
  type Node,
  type PropertyName,
  type SourceFile,
  SyntaxKind,
} from "typescript/ast";
import { describe, expect, it } from "vitest";
import {
  nodeModifiers,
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

function isExported(node: Node): boolean {
  return nodeModifiers(node).some(
    (modifier) => modifier.kind === SyntaxKind.ExportKeyword
  );
}

function memberName(name: PropertyName | undefined): string | null {
  if (name === undefined) {
    return null;
  }
  if (isIdentifier(name) || isStringLiteral(name)) {
    return name.text;
  }
  return null;
}

interface MemberInfo {
  readonly name: string;
  readonly optional: boolean;
}

function interfaceMembers(node: InterfaceDeclaration): MemberInfo[] {
  const members: MemberInfo[] = [];
  for (const member of node.members) {
    if (
      isMethodSignatureDeclaration(member) ||
      isPropertySignatureDeclaration(member)
    ) {
      const name = memberName(member.name);
      if (name !== null) {
        members.push({
          name,
          optional: member.postfixToken?.kind === SyntaxKind.QuestionToken,
        });
      }
    }
  }
  return members;
}

function classPublicMembers(node: ClassDeclaration): MemberInfo[] {
  const members: MemberInfo[] = [];
  for (const member of node.members) {
    if (
      !(
        isMethodDeclaration(member) ||
        isPropertyDeclaration(member) ||
        isGetAccessorDeclaration(member)
      )
    ) {
      continue;
    }
    const isPrivate = nodeModifiers(member).some(
      (modifier) =>
        modifier.kind === SyntaxKind.PrivateKeyword ||
        modifier.kind === SyntaxKind.ProtectedKeyword
    );
    if (isPrivate) {
      continue;
    }
    if (isPrivateIdentifier(member.name)) {
      continue;
    }
    const name = memberName(member.name);
    if (name !== null) {
      members.push({
        name,
        optional:
          "postfixToken" in member &&
          member.postfixToken?.kind === SyntaxKind.QuestionToken,
      });
    }
  }
  return members;
}

function heritageExpressionText(
  clause: HeritageClause,
  sourceFile: SourceFile
): string[] {
  return clause.types.map((type) =>
    isExpressionWithTypeArguments(type)
      ? type.expression.getText(sourceFile)
      : type.getText(sourceFile)
  );
}

function collectStringLiterals(node: Node): string[] {
  const values: string[] = [];
  const visit = (current: Node): void => {
    if (isStringLiteral(current) || isNoSubstitutionTemplateLiteral(current)) {
      values.push(current.text);
      return;
    }
    current.forEachChild(visit);
  };
  visit(node);
  return values;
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
        (statement): statement is InterfaceDeclaration =>
          isInterfaceDeclaration(statement) &&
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
          if (isClassDeclaration(statement) && statement.name) {
            containerName = statement.name.text;
            members = classPublicMembers(statement);
          } else if (isInterfaceDeclaration(statement)) {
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

  it("enforces DomainError or Effect Data.TaggedError with snake_case codes in domain error modules", () => {
    const violations: string[] = [];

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
        violations.push(`${name}: missing src/errors.ts or src/domain.ts`);
        continue;
      }

      const rel = relative(PACKAGES_DIR, targetPath).replaceAll("\\", "/");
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

      const sourceFile = parseSourceFile(targetPath);
      for (const statement of sourceFile.statements) {
        if (!isExported(statement)) {
          continue;
        }
        if (
          isClassDeclaration(statement) &&
          statement.name?.text.endsWith("Error")
        ) {
          const extendsClause = statement.heritageClauses?.find(
            (clause) => clause.token === SyntaxKind.ExtendsKeyword
          );
          const bases = extendsClause
            ? heritageExpressionText(extendsClause, sourceFile)
            : [];
          if (bases.includes("Error")) {
            violations.push(
              `${rel}: ${statement.name.text} extends bare Error instead of DomainError or Data.TaggedError`
            );
          }
        }
        if (
          isTypeAliasDeclaration(statement) &&
          statement.name.text.endsWith("ErrorCode") &&
          isUnionTypeNode(statement.type)
        ) {
          for (const literal of collectStringLiterals(statement.type)) {
            if (!SNAKE_CASE_CODE.test(literal)) {
              violations.push(
                `${rel}: ${statement.name.text} contains non-snake_case code "${literal}"`
              );
            }
          }
        }
        if (isVariableStatement(statement)) {
          for (const decl of statement.declarationList.declarations) {
            if (
              isIdentifier(decl.name) &&
              decl.name.text.endsWith("_ERROR_CODES") &&
              decl.initializer !== undefined
            ) {
              for (const literal of collectStringLiterals(decl.initializer)) {
                if (!SNAKE_CASE_CODE.test(literal)) {
                  violations.push(
                    `${rel}: ${decl.name.text} contains non-snake_case code "${literal}"`
                  );
                }
              }
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
