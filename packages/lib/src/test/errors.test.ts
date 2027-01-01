import { DomainError, hasErrorCode } from "@foundry/core/errors";
import { defineDomainErrors, tryAsync, trySync } from "@foundry/lib/errors";
import { expect, it } from "vitest";

it("returns the operation result or undefined after a synchronous failure", () => {
  expect(trySync(() => false)).toBe(false);
  expect(
    trySync(() => {
      throw new Error("unavailable");
    })
  ).toBeUndefined();
});

it("preserves a resolved value and handles both throws and rejections", async () => {
  await expect(tryAsync(() => Promise.resolve(0))).resolves.toBe(0);
  await expect(
    tryAsync(() => Promise.reject(new Error("offline")))
  ).resolves.toBeUndefined();
  await expect(
    tryAsync(() => {
      throw new Error("unavailable");
    })
  ).resolves.toBeUndefined();
});

type WidgetCode =
  | "conflict"
  | "invalid_state"
  | "not_found"
  | "quota_exceeded"
  | "revision_conflict"
  | "validation";

const WidgetErrors = defineDomainErrors<WidgetCode>("Widget");

function failWith(kind: string): never {
  const cause = new Error("root cause");
  switch (kind) {
    case "missing":
      throw new WidgetErrors.NotFoundError("widget_1 not found", {
        details: { widgetId: "widget_1" },
      });
    case "duplicate":
      throw new WidgetErrors.ConflictError("duplicate widget", { cause });
    case "stale":
      throw new WidgetErrors.RevisionConflictError("stale write", {
        actualRevision: 4,
        details: { widgetId: "widget_1" },
        expectedRevision: 3,
      });
    case "stale-unknown":
      throw new WidgetErrors.RevisionConflictError("stale write", {
        actualRevision: null,
        cause,
      });
    case "bare-stale":
      throw new WidgetErrors.RevisionConflictError("stale write");
    case "invalid":
      throw new WidgetErrors.ValidationError("invalid name");
    case "closed":
      throw new WidgetErrors.StateError("already closed");
    default:
      throw new WidgetErrors.BaseError("quota_exceeded", "limit hit");
  }
}

function caught(kind: string) {
  try {
    failWith(kind);
  } catch (error) {
    if (!(error instanceof WidgetErrors.BaseError)) {
      throw error;
    }
    const revision = error as InstanceType<
      typeof WidgetErrors.RevisionConflictError
    >;
    return {
      actual: revision.actualRevision,
      cause: error.cause === undefined ? undefined : "set",
      code: error.code,
      domain: error instanceof DomainError,
      expected: revision.expectedRevision,
      json: error.toJSON(),
      name: error.name,
      notFound: hasErrorCode(error, "not_found"),
    };
  }
}

it("throws each widget failure as a coded domain error a caller can catch, branch on, and serialise", () => {
  const seen = Object.fromEntries(
    [
      "missing",
      "duplicate",
      "stale",
      "stale-unknown",
      "bare-stale",
      "invalid",
      "closed",
      "quota",
    ].map((kind) => [kind, caught(kind)])
  );

  expect(seen.missing, "not found").toEqual({
    actual: undefined,
    cause: undefined,
    code: "not_found",
    domain: true,
    expected: undefined,
    json: {
      code: "not_found",
      details: { widgetId: "widget_1" },
      message: "widget_1 not found",
      name: "WidgetNotFoundError",
    },
    name: "WidgetNotFoundError",
    notFound: true,
  });
  expect(seen.duplicate, "conflict").toMatchObject({
    cause: "set",
    code: "conflict",
    json: { name: "WidgetConflictError" },
    notFound: false,
  });
  expect(seen.stale, "revision conflict").toMatchObject({
    actual: 4,
    code: "revision_conflict",
    expected: 3,
    json: {
      details: { actualRevision: 4, expectedRevision: 3, widgetId: "widget_1" },
      name: "WidgetRevisionConflictError",
    },
  });
  expect(
    seen["stale-unknown"],
    "revision conflict, unknown actual"
  ).toMatchObject({
    actual: null,
    cause: "set",
    expected: undefined,
    json: { details: { actualRevision: null } },
  });
  expect(seen["bare-stale"]?.json, "revision conflict, no details").toEqual({
    code: "revision_conflict",
    message: "stale write",
    name: "WidgetRevisionConflictError",
  });
  expect(
    [
      seen.invalid?.name,
      seen.invalid?.code,
      seen.closed?.name,
      seen.closed?.code,
    ],
    "validation and state"
  ).toEqual([
    "WidgetValidationError",
    "validation",
    "WidgetStateError",
    "invalid_state",
  ]);
  expect([seen.quota?.name, seen.quota?.code], "domain-specific code").toEqual([
    "WidgetError",
    "quota_exceeded",
  ]);
});
